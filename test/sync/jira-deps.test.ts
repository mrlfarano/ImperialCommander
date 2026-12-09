import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Task } from "../../src/schemas/index.js";
import { FileTaskRepository } from "../../src/storage/index.js";
import { type SyncEngineOptions, runSyncEngine } from "../../src/sync/engine.js";
import { RequestScheduler } from "../../src/sync/http/scheduler.js";
import { JiraAdapter } from "../../src/sync/jira/adapter.js";
import { JiraClient } from "../../src/sync/jira/client.js";
import { type SyncState, emptySyncState } from "../../src/sync/state.js";
import { type TrackerTarget, parseTrackerTargets } from "../../src/sync/targets.js";
import type { RemoteIssue, RemoteRef } from "../../src/sync/tracker.js";
import { FakeJira, type FakeJiraOptions } from "../support/fake-jira.js";
import { draft } from "../support/tracker-contract.js";

function makeTarget(overrides: Record<string, unknown> = {}): TrackerTarget {
  const { targets, errors } = parseTrackerTargets({
    "jira-main": {
      provider: "jira",
      site: "https://example.atlassian.net",
      project: "ICM",
      tags: { master: { label: "ic-master" } },
      ...overrides,
    },
  });
  const target = targets[0];
  if (!target) throw new Error(errors.map((e) => e.message).join("; "));
  return target;
}

function setup(options: FakeJiraOptions = {}, targetOverrides: Record<string, unknown> = {}) {
  const jira = new FakeJira({ pageSize: 50, ...options });
  const client = new JiraClient({
    site: jira.site,
    email: "bot@example.com",
    token: "t",
    gateway: "site",
    fetch: jira.fetch,
    scheduler: new RequestScheduler({ clock: { now: () => 0, sleep: async () => undefined } }),
  });
  const adapter = new JiraAdapter({
    client,
    target: makeTarget(targetOverrides),
    clock: { now: () => Date.now(), sleep: async () => undefined },
  });
  return { jira, adapter };
}

async function issues(adapter: JiraAdapter, count: number) {
  const scope = await adapter.resolveScope({ label: "ic-master" });
  const out: RemoteIssue[] = [];
  for (let i = 0; i < count; i++)
    out.push(await adapter.create(scope, draft({ title: `Issue ${i + 1}` })));
  return { scope, issues: out };
}

async function listed(adapter: JiraAdapter): Promise<Map<string, RemoteIssue>> {
  const scope = await adapter.resolveScope({ label: "ic-master" });
  const out = new Map<string, RemoteIssue>();
  for await (const issue of adapter.listChanged(scope, {})) out.set(issue.externalKey ?? "", issue);
  return out;
}

const POST_SOURCES = ["inwardIssue", "outwardIssue"] as const;

describe.each(POST_SOURCES)("Jira Blocks links when POST treats %s as the source", (source) => {
  it("creates 'A blocks B' the right way round, correcting itself once if needed", async () => {
    const { jira, adapter } = setup({ linkPostSource: source });
    const {
      issues: [a, b, c],
    } = await issues(adapter, 3);
    const ref = (issue: RemoteIssue | undefined): RemoteRef => issue as RemoteRef;

    await adapter.setRelations(ref(b), { blockedBy: [ref(a)] });
    await adapter.setRelations(ref(c), { blockedBy: [ref(a)] });

    expect(jira.linkList()).toEqual([
      { type: "Blocks", source: "ICM-1", destination: "ICM-2" },
      { type: "Blocks", source: "ICM-1", destination: "ICM-3" },
    ]);
    // A wrong first guess is undone; after that the direction is known, so no more read-backs.
    const deletes = jira.writes().filter((r) => r.method === "DELETE");
    expect(deletes).toHaveLength(source === "inwardIssue" ? 0 : 1);
    expect(jira.writes().filter((r) => r.path === "/rest/api/3/issueLink")).toHaveLength(
      source === "inwardIssue" ? 2 : 3,
    );

    const read = await listed(adapter);
    expect(read.get("ICM-2")?.blockedByExternalIds).toEqual([a?.externalId]);
    expect(read.get("ICM-3")?.blockedByExternalIds).toEqual([a?.externalId]);
    expect(read.get("ICM-1")?.blockedByExternalIds).toEqual([]);
  });
});

describe("JiraAdapter.setRelations", () => {
  it("reads links people made in Jira", async () => {
    const { jira, adapter } = setup();
    const {
      issues: [a],
    } = await issues(adapter, 2);
    jira.addBlock("ICM-1", "ICM-2");
    jira.addBlock("ICM-1", "ICM-2", "Relates");

    const read = await listed(adapter);
    expect(read.get("ICM-2")?.blockedByExternalIds).toEqual([a?.externalId]);
  });

  it("removes links ImpCom no longer wants, but never one to an issue it does not manage", async () => {
    const { jira, adapter } = setup();
    const {
      issues: [a, b, c],
    } = await issues(adapter, 3);
    jira.put({ key: "ICM-99", summary: "Not synced" });
    jira.addBlock("ICM-1", "ICM-3");
    jira.addBlock("ICM-99", "ICM-3");
    jira.addBlock("ICM-2", "ICM-3", "Relates");
    const managed = new Set([a, b, c].map((issue) => issue?.externalId));

    await adapter.setRelations(c as RemoteRef, {
      blockedBy: [b as RemoteRef],
      isManaged: (ref) => managed.has(ref.externalId),
    });

    expect(jira.linkList()).toEqual(
      expect.arrayContaining([
        { type: "Blocks", source: "ICM-99", destination: "ICM-3" },
        { type: "Relates", source: "ICM-2", destination: "ICM-3" },
        { type: "Blocks", source: "ICM-2", destination: "ICM-3" },
      ]),
    );
    expect(jira.linkList()).not.toContainEqual({
      type: "Blocks",
      source: "ICM-1",
      destination: "ICM-3",
    });
  });

  it("uses a named link type, reading its labels to tell which side is the blocker", async () => {
    const depends = { id: "20000", name: "Depends", inward: "blocks", outward: "is blocked by" };
    const { adapter } = setup(
      { linkTypes: [depends], linkPostSource: "outwardIssue" },
      { options: { blocksLinkType: "Depends" } },
    );
    const {
      issues: [a, b],
    } = await issues(adapter, 2);

    await adapter.setRelations(b as RemoteRef, { blockedBy: [a as RemoteRef] });

    const read = await listed(adapter);
    expect(read.get("ICM-2")?.blockedByExternalIds).toEqual([a?.externalId]);
    expect(read.get("ICM-1")?.blockedByExternalIds).toEqual([]);
  });

  it.each([
    ["issue linking is switched off", { linkingDisabled: true }],
    [
      "the site has no Blocks type",
      { linkTypes: [{ id: "1", name: "Relates", inward: "relates to", outward: "relates to" }] },
    ],
  ])("turns dependencies off when %s", async (_why, options) => {
    const { adapter } = setup(options);
    const {
      issues: [a, b],
    } = await issues(adapter, 2);

    expect(adapter.capabilities.dependencies).toBe(false);
    expect(b?.blockedByExternalIds).toBeUndefined();
    await expect(
      adapter.setRelations(b as RemoteRef, { blockedBy: [a as RemoteRef] }),
    ).rejects.toThrow(/no "Blocks" issue link type/);
  });
});

// ── through the engine ───────────────────────────────────────────────────────

const LOCAL_OLD = new Date("2026-12-09T08:00:00.000Z");
const LOCAL_NEW = new Date("2026-12-09T12:00:00.000Z");

function localTask(id: number, dependencies: number[] = []): Task {
  return {
    id,
    title: `Task ${id}`,
    description: "",
    details: "",
    testStrategy: "",
    status: "pending",
    priority: "medium",
    dependencies,
    subtasks: [],
  };
}

async function engineHarness(options: FakeJiraOptions = {}) {
  const { jira, adapter } = setup(options);
  const storePath = join(await mkdtemp(join(tmpdir(), "imperial-jira-deps-")), "tasks.json");
  const repo = (now = LOCAL_OLD) => new FileTaskRepository({ storePath, now });
  let state: SyncState = emptySyncState();
  const run = async (overrides: Partial<SyncEngineOptions> = {}) => {
    const result = await runSyncEngine({
      target: "jira-main",
      tag: "master",
      selector: { label: "ic-master" },
      adapter,
      repository: repo(),
      state,
      persist: async (next) => {
        state = next;
      },
      ...overrides,
    });
    state = result.state;
    return result;
  };
  const task = async (id: number) =>
    (await repo().findAll({ tag: "master" })).find((t) => t.id === id) as Task;
  return { jira, repo, run, task };
}

describe.each(POST_SOURCES)("Jira dependencies through the engine (POST source %s)", (source) => {
  it("turns task dependencies into Blocks links, and a re-run writes nothing", async () => {
    const h = await engineHarness({ linkPostSource: source });
    await h.repo().create(localTask(1));
    await h.repo().create(localTask(2, [1]));

    const first = await h.run();

    expect(first.errors).toBe(0);
    expect(first.plan.map((p) => p.action)).toEqual(["create", "create", "relations"]);
    expect(h.jira.linkList()).toEqual([{ type: "Blocks", source: "ICM-1", destination: "ICM-2" }]);

    const writes = h.jira.writes().length;
    expect((await h.run()).plan).toEqual([]);
    expect(h.jira.writes()).toHaveLength(writes);
  });
});

describe("Jira dependencies through the engine", () => {
  it("keeps ImpCom's dependencies by default and suggests a link made in Jira", async () => {
    const h = await engineHarness();
    await h.repo().create(localTask(1));
    await h.repo().create(localTask(2));
    await h.run();

    h.jira.addBlock("ICM-1", "ICM-2");
    const result = await h.run();

    expect(result.plan).toMatchObject([{ action: "suggestion", fields: ["blockedBy"] }]);
    expect((await h.task(2)).dependencies).toEqual([]);
  });

  it("pulls a link made in Jira when dependencies are owned by the newest edit", async () => {
    const h = await engineHarness();
    await h.repo().create(localTask(1));
    await h.repo().create(localTask(2));
    await h.run({ fieldOwner: { blockedBy: "newest" } });

    h.jira.addBlock("ICM-1", "ICM-2");
    const result = await h.run({ fieldOwner: { blockedBy: "newest" } });

    expect(result.plan).toMatchObject([{ action: "pull", fields: ["blockedBy"] }]);
    expect((await h.task(2)).dependencies).toEqual([1]);
  });

  it("removes the link when the dependency is dropped locally, keeping a person's link to an unsynced issue", async () => {
    const h = await engineHarness();
    await h.repo().create(localTask(1));
    await h.repo().create(localTask(2, [1]));
    await h.run();
    h.jira.put({ key: "ICM-99", summary: "Not synced", labels: ["elsewhere"] });
    h.jira.addBlock("ICM-99", "ICM-2");

    await h.repo(LOCAL_NEW).update(2, { dependencies: [] });
    const result = await h.run();

    expect(result.errors).toBe(0);
    expect(h.jira.linkList()).toEqual([{ type: "Blocks", source: "ICM-99", destination: "ICM-2" }]);
    expect((await h.run()).plan).toEqual([]);
  });
});
