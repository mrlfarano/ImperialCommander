import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { syncCommand } from "../../src/commands/sync.js";
import {
  syncLinkCommand,
  syncResolveCommand,
  syncStatusCommand,
  syncUnlinkCommand,
  targetSyncCommand,
} from "../../src/commands/tracker-sync.js";
import { clearConfigCache, defaultConfig } from "../../src/config/config-manager.js";
import { toolRegistry } from "../../src/mcp-server/tool-registry.js";
import type { Task } from "../../src/schemas/index.js";
import { FileTaskRepository } from "../../src/storage/index.js";
import { registerTrackerAdapter } from "../../src/sync/registry.js";
import { FakeTracker } from "../support/fake-tracker.js";

const jira = {
  provider: "jira",
  site: "https://example.atlassian.net",
  project: "ICM",
  tags: { master: { label: "ic-master" }, "auth-v2": { epic: "ICM-120" } },
};
const env = { processEnv: { IMPCOM_JIRA_TOKEN: "t", IMPCOM_JIRA_EMAIL: "e@example.com" } };

let projectRoot: string;
let fake: FakeTracker;
let unregister: () => void;

beforeEach(async () => {
  projectRoot = await mkdtemp(join(tmpdir(), "imperial-tracker-cmd-"));
  fake = new FakeTracker({ provider: "jira" });
  unregister = registerTrackerAdapter("jira", () => fake);
  await writeConfig({ "jira-main": jira });
});

afterEach(() => {
  unregister();
});

async function writeConfig(trackers: Record<string, unknown>): Promise<void> {
  await mkdir(join(projectRoot, ".imperial-commander"), { recursive: true });
  await writeFile(
    join(projectRoot, ".imperial-commander", "config.json"),
    JSON.stringify({ ...defaultConfig, integrations: { ...defaultConfig.integrations, trackers } }),
  );
  clearConfigCache();
}

const repository = () => new FileTaskRepository({ projectRoot });
const common = () => ({ projectRoot, env, target: "jira-main" });
const sync = (extra: Partial<Parameters<typeof targetSyncCommand>[0]> = {}) =>
  targetSyncCommand({ ...common(), write: true, ...extra });

async function readState() {
  return JSON.parse(
    await readFile(join(projectRoot, ".imperial-commander", "sync-state.json"), "utf8"),
  );
}

async function localTask(id: number, tag = "master"): Promise<Task> {
  const found = (await repository().findAll({ tag })).find((t) => t.id === id);
  if (!found) throw new Error(`task ${id} missing`);
  return found;
}

/** Edit both sides at the same instant, which the merge cannot order: a conflict. */
async function makeTitleConflict(): Promise<string> {
  await repository().create(task(1), { source: "sync" });
  await sync();
  const [issue] = fake.all();
  if (!issue) throw new Error("no issue");
  const edited = fake.remoteEdit(issue.externalId, { title: "Remote title" });
  await repository().update(1, { title: "Local title", updatedAt: edited.updatedAt });
  const output = await sync();
  expect(output).toMatch(/CONFLICT task 1 → FAKE-1 \(title\)/);
  return issue.externalId;
}

describe("sync --target", () => {
  it("prints a dry-run plan by default, then applies with --write", async () => {
    await repository().create(task(1), { source: "sync" });

    const plan = await targetSyncCommand(common());
    expect(plan).toContain("Plan jira-main ⇄ tag master:");
    expect(plan).toMatch(/create\s+task 1/);
    expect(plan).toContain("Dry run: nothing was changed");
    expect(fake.count("create")).toBe(0);

    const applied = await sync();
    expect(applied).toContain("Synced jira-main ⇄ tag master:");
    expect(fake.all()).toHaveLength(1);
    expect(await sync()).toBe("Synced jira-main ⇄ tag master: up to date.");
  });

  it("prints JSON with the plan per tag", async () => {
    await repository().create(task(1), { source: "sync" });

    const output = JSON.parse(await targetSyncCommand({ ...common(), json: true }));

    expect(output).toMatchObject({ target: "jira-main", dryRun: true });
    expect(output.tags[0].tag).toBe("master");
    expect(output.tags[0].result.plan[0]).toMatchObject({ action: "create", taskId: "1" });
  });

  it("--all-tags syncs only the tags the target maps, and reports a failing tag without stopping", async () => {
    await writeConfig({
      "jira-main": { ...jira, tags: { master: { label: "ic-master" }, "auth-v2": { label: "a" } } },
    });
    const repo = repository();
    await repo.create(task(1), { source: "sync" });
    for (const tag of ["auth-v2", "other"]) {
      await repo.createTag(tag);
      await repo.create(task(1), { tag, source: "sync" });
    }

    const output = await sync({ allTags: true });

    expect(output).toContain("tag master:");
    expect(output).toContain("tag auth-v2:");
    expect(output).not.toContain("tag other");
    expect(fake.all()).toHaveLength(2);

    // The fake tracker cannot scope by epic, so auth-v2 fails; "*" now brings in "other".
    await writeConfig({ "jira-main": { ...jira, tags: { ...jira.tags, "*": { label: "x" } } } });
    const withFailure = await sync({ allTags: true });
    expect(withFailure).toMatch(/tag auth-v2: failed — .*label or a project/);
    expect(withFailure).toMatch(/tag other:\n\s+create\s+task 1/);
    expect(fake.all()).toHaveLength(3);
  });

  it("is reachable from `sync`, and the tracker flags need --target", async () => {
    await repository().create(task(1), { source: "sync" });
    vi.stubEnv("IMPCOM_JIRA_TOKEN", "t");
    vi.stubEnv("IMPCOM_JIRA_EMAIL", "e@example.com");
    try {
      const output = await syncCommand({ projectRoot, target: "jira-main", provider: "local" });
      expect(output).toContain("Plan jira-main ⇄ tag master:");
    } finally {
      vi.unstubAllEnvs();
    }
    await expect(syncCommand({ projectRoot, allTags: true })).rejects.toThrow(/need --target/);
    await expect(sync({ direction: "sideways" as never })).rejects.toThrow(/--direction/);
  });

  it("a push-only run does not pull remote edits", async () => {
    await repository().create(task(1), { source: "sync" });
    await sync();
    const [issue] = fake.all();
    fake.remoteEdit(issue?.externalId ?? "", { title: "Remote" });

    await sync({ direction: "push" });

    expect((await localTask(1)).title).toBe("Task 1");
  });
});

describe("sync-status", () => {
  it("summarises targets, missing credentials, links and conflicts with a resolve hint", async () => {
    await writeConfig({
      "jira-main": jira,
      lin: { provider: "linear", team: "ENG", tags: { master: { label: "x" } } },
      gl: { provider: "gitlab", project: "acme/app", tags: { master: { label: "x" } } },
      broken: { provider: "jira" },
    });
    await makeTitleConflict();

    const text = await syncStatusCommand({ projectRoot, env });

    expect(text).toContain("jira-main (jira) — enabled, auto-sync off");
    expect(text).toMatch(/master → label ic-master: 1 active, 1 conflict\(s\), last sync/);
    expect(text).toContain("auth-v2 → epic ICM-120: not synced yet");
    expect(text).toContain('conflict: task 1 title: local "Local title" vs remote "Remote title"');
    expect(text).toContain(
      "impcom --tag master sync-resolve 1 --target jira-main --field title --take local|remote",
    );
    expect(text).toContain("lin (linear) — enabled, auto-sync off");
    expect(text).not.toContain("lin (linear) — enabled, auto-sync off, no adapter yet");
    expect(text).toContain("missing env: LINEAR_API_KEY");
    expect(text).toContain("gl (gitlab) — enabled, auto-sync off, no adapter yet");
    expect(text).toMatch(/invalid target broken: .*site/);
  });

  it("filters by target and prints JSON", async () => {
    await writeConfig({ "jira-main": jira, other: { ...jira } });
    const json = JSON.parse(
      await syncStatusCommand({ projectRoot, env, target: "jira-main", json: true }),
    );

    expect(json.targets.map((t: { name: string }) => t.name)).toEqual(["jira-main"]);
    expect(json.targets[0]).toMatchObject({ adapterAvailable: true, missingEnv: [] });
  });

  it("says how to start when nothing is configured", async () => {
    await writeConfig({});
    expect(await syncStatusCommand({ projectRoot })).toMatch(/No tracker targets configured/);
  });
});

describe("sync-resolve", () => {
  it("--take local keeps ImpCom's value and the next sync pushes it", async () => {
    const externalId = await makeTitleConflict();

    const message = await syncResolveCommand("1", { ...common(), take: "local" });
    expect(message).toContain("Kept ImpCom's title for task 1");
    expect((await readState()).bindings[0].conflicts).toBeUndefined();

    await sync();
    expect(fake.get(externalId)?.title).toBe("Local title");
    expect((await localTask(1)).title).toBe("Local title");
  });

  it("--take remote writes the tracker's value to the task and nothing is pushed", async () => {
    const externalId = await makeTitleConflict();
    const updates = fake.count("update");

    const message = await syncResolveCommand("1", { ...common(), take: "remote", field: "title" });
    expect(message).toContain("Took jira-main's title for task 1");
    expect((await localTask(1)).title).toBe("Remote title");

    expect(await sync()).toContain("up to date");
    expect(fake.count("update")).toBe(updates);
    expect(fake.get(externalId)?.title).toBe("Remote title");
  });

  it("explains when there is nothing to resolve, and rejects a bad --take", async () => {
    await expect(syncResolveCommand("1", { ...common(), take: "local" })).resolves.toMatch(
      /No conflict for task 1/,
    );
    await expect(syncResolveCommand("1", { ...common(), take: "both" as never })).rejects.toThrow(
      /--take/,
    );
  });
});

describe("sync-link and sync-unlink", () => {
  it("links to an existing issue and, by default, the issue's values win once", async () => {
    await repository().create(task(1), { source: "sync" });
    const issue = fake.seedRemote(
      { label: "ic-master" },
      {
        title: "Issue title",
        description: "From Jira",
        status: "in-progress",
        priority: "high",
        blockedBy: [],
      },
    );

    const message = await syncLinkCommand("1", issue.externalId, {
      ...common(),
      key: issue.externalKey,
    });
    expect(message).toContain("Linked task 1 to FAKE-1 in jira-main; the issue's values win");

    await sync();

    const linked = await localTask(1);
    expect(linked).toMatchObject({ title: "Issue title", status: "in-progress", priority: "high" });
    expect(linked.metadata?.syncId).toEqual(expect.any(String));
    expect(fake.all()).toHaveLength(1);
    expect(fake.count("create")).toBe(0);
  });

  it("--prefer local pushes ImpCom's values once", async () => {
    await repository().create(task(1), { source: "sync" });
    const issue = fake.seedRemote(
      { label: "ic-master" },
      { title: "Issue title", description: "", status: "pending", priority: null, blockedBy: [] },
    );

    await syncLinkCommand("1", issue.externalId, { ...common(), prefer: "local" });
    await sync();

    expect(fake.get(issue.externalId)?.title).toBe("Task 1");
    expect((await localTask(1)).title).toBe("Task 1");
  });

  it("refuses an issue already linked to another task, and unknown tasks or targets", async () => {
    const repo = repository();
    await repo.create(task(1), { source: "sync" });
    await repo.create(task(2), { source: "sync" });
    await sync();
    const [issue] = fake.all();
    const externalId = issue?.externalId ?? "";

    await expect(syncLinkCommand("2", externalId, common())).rejects.toThrow(
      /already linked to task 1/,
    );
    await expect(syncLinkCommand("9", externalId, common())).rejects.toThrow(
      /Task 9 was not found/,
    );
    await expect(syncLinkCommand("1", externalId, { ...common(), target: "nope" })).rejects.toThrow(
      /No tracker target named "nope"/,
    );
  });

  it("unlink stops syncing without touching either side, and is not undone by the marker", async () => {
    await repository().create(task(1), { source: "sync" });
    await sync();
    const [issue] = fake.all();
    const externalId = issue?.externalId ?? "";

    expect(await syncUnlinkCommand("1", common())).toContain("Unlinked task 1 from FAKE-1");
    expect((await readState()).bindings[0].state).toBe("tombstoned");

    await repository().update(1, { title: "Changed locally" });
    fake.remoteEdit(externalId, { title: "Changed remotely" });
    await sync();

    expect(fake.get(externalId)?.title).toBe("Changed remotely");
    expect((await localTask(1)).title).toBe("Changed locally");
    expect(fake.all()).toHaveLength(1);
    expect(await syncUnlinkCommand("1", common())).toMatch(/is not linked/);
  });
});

describe("MCP tools", () => {
  it("exposes the tracker sync tools, with only sync-status read-only", () => {
    for (const name of ["sync", "sync-status", "sync-resolve", "sync-link", "sync-unlink"]) {
      expect(toolRegistry[name], name).toBeDefined();
    }
    expect(toolRegistry["sync-status"]?.destructive).toBe(false);
    expect(toolRegistry["sync-link"]?.destructive).toBe(true);
  });
});

function task(id: number): Task {
  return {
    id,
    title: `Task ${id}`,
    description: "Description",
    details: "Details",
    testStrategy: "Tests",
    status: "pending",
    priority: "medium",
    dependencies: [],
    subtasks: [],
  };
}
