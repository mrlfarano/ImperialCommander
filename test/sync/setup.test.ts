import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { syncSetupCommand } from "../../src/commands/sync-setup.js";
import { clearConfigCache, defaultConfig } from "../../src/config/config-manager.js";
import { toolRegistry } from "../../src/mcp-server/tool-registry.js";
import type { Task } from "../../src/schemas/index.js";
import { FileTaskRepository } from "../../src/storage/index.js";
import { RequestScheduler } from "../../src/sync/http/scheduler.js";
import { JiraAdapter } from "../../src/sync/jira/adapter.js";
import { JiraClient } from "../../src/sync/jira/client.js";
import { registerTrackerAdapter } from "../../src/sync/registry.js";
import { configDiff, formatConfigDiff } from "../../src/sync/setup/diff.js";
import { classifyStatus, proposeTarget, similarity } from "../../src/sync/setup/propose.js";
import { parseTrackerTargets } from "../../src/sync/targets.js";
import type { TrackerSnapshot } from "../../src/sync/tracker.js";
import { FakeJira, type FakeJiraOptions } from "../support/fake-jira.js";
import { draft } from "../support/tracker-contract.js";

function snapshot(overrides: Partial<TrackerSnapshot> = {}): TrackerSnapshot {
  return {
    provider: "jira",
    project: "ICM",
    projects: [
      { key: "ICM", name: "Imperial" },
      { key: "MOB", name: "Mobile App" },
    ],
    statuses: [
      { name: "To Do", category: "new" },
      { name: "In Progress", category: "indeterminate" },
      { name: "Ready for QA", category: "indeterminate" },
      { name: "Done", category: "done" },
      { name: "Won't Fix", category: "done" },
    ],
    issueTypes: ["Task", "Epic"],
    priorities: ["High", "Medium", "Low"],
    linkTypes: [{ name: "Blocks", inward: "is blocked by", outward: "blocks" }],
    containers: [
      { kind: "project", key: "ICM", name: "Imperial" },
      { kind: "project", key: "MOB", name: "Mobile App" },
      { kind: "epic", key: "ICM-120", name: "Auth v2" },
      { kind: "epic", key: "ICM-130", name: "Billing revamp" },
    ],
    labels: [],
    activity: { issues: 20, days: 30, edits: { status: { people: 5, impcom: 9 } } },
    ...overrides,
  };
}

const tag = (name: string, description?: string) => ({ name, description, taskCount: 3 });

describe("similarity", () => {
  it("scores names the way people would match them", () => {
    expect(similarity("auth-v2", "Auth v2")).toBe(1);
    expect(similarity("mobile", "Mobile App")).toBeGreaterThanOrEqual(0.85);
    expect(similarity("billing", "Billing revamp")).toBeGreaterThanOrEqual(0.85);
    expect(similarity("auth-v2", "Billing revamp")).toBeLessThan(0.3);
    expect(similarity("", "x")).toBe(0);
  });
});

describe("classifyStatus", () => {
  it("uses standard names, then name rules checked against the category, then the category", () => {
    expect(classifyStatus("To Do", "new")).toMatchObject({ status: "pending", confidence: 1 });
    expect(classifyStatus("Ready for QA", "indeterminate")).toMatchObject({
      status: "review",
      confidence: 0.85,
    });
    expect(classifyStatus("Won't Fix", "done")).toMatchObject({
      status: "cancelled",
      confidence: 0.85,
    });
    expect(classifyStatus("Icebox", "new")).toMatchObject({ status: "deferred" });
    expect(classifyStatus("Testing", "new")).toMatchObject({ status: "review", confidence: 0.55 });
    expect(classifyStatus("Blocked", "indeterminate")).toMatchObject({
      status: "in-progress",
      confidence: 0.6,
    });
  });
});

describe("proposeTarget", () => {
  const base = { provider: "jira", site: "https://example.atlassian.net" };

  it("binds tags to the strongest match: catch-all label, epic, product-area project, else a label", () => {
    const { config, notes } = proposeTarget({
      base,
      snapshot: snapshot(),
      tags: [
        tag("master"),
        tag("auth-v2"),
        tag("mobile"),
        tag("docs"),
        tag("payments", "Billing revamp"),
      ],
    });

    expect(config.project).toBe("ICM");
    expect(config.tags).toEqual({
      master: { label: "ic-master" },
      "auth-v2": { epic: "ICM-120" },
      mobile: { project: "MOB", label: "ic-mobile" },
      docs: { label: "ic-docs" },
      payments: { epic: "ICM-130" },
    });
    const note = (path: string) => notes.find((n) => n.path === path);
    expect(note("tags.auth-v2")).toMatchObject({
      reason: 'matched epic ICM-120 "Auth v2" (score 1.00)',
      review: false,
    });
    expect(note("tags.mobile")?.review).toBe(true);
    expect(note("tags.docs")).toMatchObject({
      reason: "no matching epic, milestone or project, so using a label",
    });
  });

  it("flags a near miss instead of guessing", () => {
    const { config, notes } = proposeTarget({
      base,
      snapshot: snapshot({ containers: [{ kind: "epic", key: "ICM-9", name: "Onboarding flow" }] }),
      tags: [tag("onboard")],
    });
    expect(config.tags).toEqual({ onboard: { label: "ic-onboard" } });
    expect(notes.find((n) => n.path === "tags.onboard")).toMatchObject({ review: true });
    expect(notes.find((n) => n.path === "tags.onboard")?.reason).toMatch(/closest was epic ICM-9/);
  });

  it("never re-routes a tag that already has a selector", () => {
    const { config } = proposeTarget({
      base: { ...base, project: "ICM", tags: { "auth-v2": { label: "keep-me" } } },
      snapshot: snapshot(),
      tags: [tag("auth-v2")],
    });
    expect(config.tags).toEqual({ "auth-v2": { label: "keep-me" } });
  });

  it("maps custom statuses with confidence, and only where the defaults would not", () => {
    const { config, notes } = proposeTarget({
      base,
      snapshot: snapshot({
        statuses: [...snapshot().statuses, { name: "Testing", category: "new" }],
      }),
      tags: [],
    });
    expect(config.statusMap).toEqual({ review: "Ready for QA", cancelled: "Won't Fix" });
    expect(notes.find((n) => n.path === "statusMap.review")).toMatchObject({
      confidence: 0.85,
      review: false,
    });
    expect(notes.find((n) => n.path === "statuses.Testing")).toMatchObject({ review: true });
  });

  it("keeps a statusMap entry the user already chose", () => {
    const { config } = proposeTarget({
      base: { ...base, statusMap: { review: "Peer Review" } },
      snapshot: snapshot(),
      tags: [],
    });
    expect(config.statusMap).toEqual({ review: "Peer Review", cancelled: "Won't Fix" });
  });

  it("maps a non-standard priority scheme by rank and asks for a look", () => {
    const { config, notes } = proposeTarget({
      base,
      snapshot: snapshot({ priorities: ["P0", "P1", "P2", "P3", "P4"] }),
      tags: [],
    });
    expect(config.priorityMap).toEqual({ high: "P1", medium: "P2", low: "P3" });
    expect(notes.find((n) => n.path === "priorityMap")?.review).toBe(true);
    expect(
      proposeTarget({ base, snapshot: snapshot(), tags: [] }).config.priorityMap,
    ).toBeUndefined();
  });

  it("binds a tag to a matching milestone", () => {
    const { config, notes } = proposeTarget({
      base: { provider: "github", repo: "acme/app" },
      snapshot: snapshot({
        provider: "github",
        project: "acme/app",
        projects: [{ key: "acme/app", name: "acme/app" }],
        statuses: [],
        containers: [{ kind: "milestone", key: "Release 1", name: "Release 1" }],
      }),
      tags: [tag("release-1")],
    });
    expect(config.tags).toEqual({ "release-1": { milestone: "Release 1" } });
    expect(notes.find((n) => n.path === "tags.release-1")?.reason).toMatch(/^matched milestone/);
    expect(config.statusMap).toBeUndefined();
  });

  it("binds a tag to a matching Linear project and maps no state the type already covers", () => {
    const { config, notes } = proposeTarget({
      base: { provider: "linear", team: "ENG" },
      snapshot: snapshot({
        provider: "linear",
        project: "ENG",
        projects: [{ key: "ENG", name: "Engineering" }],
        statuses: [
          { name: "Backlog", category: "new", maps: "deferred" },
          { name: "Ready", category: "new", maps: "pending" },
          { name: "Building", category: "indeterminate", maps: "in-progress" },
          { name: "In QA", category: "indeterminate", maps: "review" },
          { name: "Shipped", category: "done", maps: "done" },
          { name: "Won't Fix", category: "done", maps: "cancelled" },
        ],
        priorities: ["Urgent", "High", "Medium", "Low"],
        linkTypes: [],
        issueTypes: [],
        containers: [
          { kind: "project", key: "Checkout v2", name: "Checkout v2", deliverable: true },
        ],
      }),
      tags: [tag("checkout-v2"), tag("misc")],
    });
    expect(config.tags).toEqual({
      "checkout-v2": { project: "Checkout v2" },
      misc: { label: "ic-misc" },
    });
    expect(notes.find((n) => n.path === "tags.checkout-v2")?.reason).toMatch(/^matched project/);
    expect(config.statusMap).toBeUndefined();
    expect(config.priorityMap).toBeUndefined();
  });

  it("leaves description ownership alone when the tracker cannot see description edits", () => {
    const { config, notes } = proposeTarget({
      base: { provider: "github", repo: "acme/app" },
      snapshot: snapshot({
        provider: "github",
        activity: {
          issues: 40,
          days: 30,
          edits: { priority: { people: 3, impcom: 0 } },
          tracked: ["title", "status", "priority", "blockedBy"],
        },
      }),
      tags: [],
    });
    expect(config.fieldOwner).toBeUndefined();
    expect(notes.find((n) => n.path === "fieldOwner.priority")?.reason).toMatch(/in GitHub/);
  });

  it("tunes ownership from activity: unedited descriptions become ImpCom's", () => {
    const busy = proposeTarget({
      base,
      snapshot: snapshot({
        activity: {
          issues: 25,
          days: 30,
          edits: { priority: { people: 4, impcom: 0 }, blockedBy: { people: 2, impcom: 3 } },
        },
      }),
      tags: [],
    });
    expect(busy.config.fieldOwner).toEqual({ description: "local" });
    expect(busy.notes.map((n) => n.path)).toEqual(
      expect.arrayContaining([
        "fieldOwner.description",
        "fieldOwner.priority",
        "fieldOwner.blockedBy",
      ]),
    );

    const quiet = proposeTarget({
      base,
      snapshot: snapshot({ activity: { issues: 3, days: 30, edits: {} } }),
      tags: [],
    });
    expect(quiet.config.fieldOwner).toBeUndefined();
    expect(quiet.notes.find((n) => n.path === "fieldOwner")?.reason).toMatch(/too few/);
  });

  it("picks an issue type when there is no Task, and warns when there is no Blocks link type", () => {
    const { config, notes } = proposeTarget({
      base,
      snapshot: snapshot({
        issueTypes: ["Epic", "Story", "Bug"],
        linkTypes: [{ name: "Relates", inward: "relates to", outward: "relates to" }],
      }),
      tags: [],
    });
    expect(config.defaults).toEqual({ issueType: "Story" });
    expect(notes.find((n) => n.path === "options.blocksLinkType")?.review).toBe(true);
  });

  it("always produces a valid target", () => {
    const { config } = proposeTarget({
      base,
      snapshot: snapshot({ priorities: ["P1", "P2"] }),
      tags: [tag("master"), tag("auth-v2")],
    });
    expect(parseTrackerTargets({ t: config }).errors).toEqual([]);
  });
});

describe("configDiff", () => {
  it("lists added, removed and changed paths", () => {
    const changes = configDiff(
      { provider: "jira", tags: { master: { label: "a" } }, gone: true },
      { provider: "jira", tags: { master: { label: "b" }, x: { epic: "E-1" } }, list: [1, 2] },
    );
    expect(formatConfigDiff(changes)).toEqual([
      "- gone (was true)",
      "+ list = [1,2]",
      '~ tags.master.label: "a" → "b"',
      '+ tags.x.epic = "E-1"',
    ]);
  });
});

// ── against the fake Jira ────────────────────────────────────────────────────

function fakeAdapter(
  jira: FakeJira,
  target = parseTrackerTargets({
    t: { provider: "jira", site: jira.site, project: "ICM" },
  }).targets[0],
) {
  const client = new JiraClient({
    site: jira.site,
    email: "bot@example.com",
    token: "t",
    gateway: "site",
    fetch: jira.fetch,
    scheduler: new RequestScheduler({ clock: { now: () => 0, sleep: async () => undefined } }),
  });
  if (!target) throw new Error("target");
  return new JiraAdapter({
    client,
    target,
    clock: { now: () => Date.now(), sleep: async () => undefined },
  });
}

function richJira(options: FakeJiraOptions = {}): FakeJira {
  const jira = new FakeJira({
    projects: ["ICM", "MOB"],
    projectNames: { ICM: "Imperial", MOB: "Mobile App" },
    pageSize: 50,
    ...options,
  });
  jira.put({ key: "ICM-120", summary: "Auth v2", issueType: "Epic" });
  jira.put({
    key: "ICM-121",
    summary: "Old epic",
    issueType: "Epic",
    status: { name: "Done", category: "done" },
  });
  jira.put({ key: "ICM-5", summary: "Login page", labels: ["frontend"] });
  return jira;
}

describe("JiraAdapter.discover", () => {
  it("reports projects, workflow, priorities, link types, open epics, labels and who edits what", async () => {
    const jira = richJira();
    const adapter = fakeAdapter(jira);
    const scope = await adapter.resolveScope({ label: "ic-master" });
    const mine = await adapter.create(scope, draft({ title: "From ImpCom" }));
    await adapter.update(mine, { title: "Renamed by ImpCom", status: "in-progress" });
    jira.edit("ICM-5", { summary: "Login page v2", priority: "High" });
    jira.addBlock("ICM-5", "ICM-120");

    const snap = await adapter.discover();

    expect(snap).toMatchObject({
      provider: "jira",
      account: { id: "acc-1", name: "Sync Bot" },
      project: "ICM",
      projects: [
        { key: "ICM", name: "Imperial" },
        { key: "MOB", name: "Mobile App" },
      ],
      issueTypes: ["Task", "Epic"],
      priorities: ["Highest", "High", "Medium", "Low", "Lowest"],
    });
    expect(snap.statuses).toContainEqual({ name: "In Review", category: "indeterminate" });
    expect(snap.linkTypes.map((t) => t.name)).toEqual(["Blocks", "Relates"]);
    expect(snap.containers.filter((c) => c.kind === "epic")).toEqual([
      { kind: "epic", key: "ICM-120", name: "Auth v2" },
    ]);
    expect(snap.labels).toEqual(expect.arrayContaining(["frontend", "ic-master"]));
    expect(snap.activity.issues).toBeGreaterThanOrEqual(3);
    expect(snap.activity.edits).toMatchObject({
      title: { people: 1, impcom: 1 },
      priority: { people: 1, impcom: 0 },
      status: { impcom: 1 },
      blockedBy: { people: 2 },
    });
  });

  it("writes nothing", async () => {
    const jira = richJira();
    await fakeAdapter(jira).discover();
    expect(jira.writes()).toEqual([]);
  });
});

describe("impcom sync-setup", () => {
  let projectRoot: string;
  let jira: FakeJira;
  let unregister: () => void;
  const env = { processEnv: { IMPCOM_JIRA_TOKEN: "t", IMPCOM_JIRA_EMAIL: "e@example.com" } };

  beforeEach(async () => {
    projectRoot = await mkdtemp(join(tmpdir(), "imperial-setup-"));
    await mkdir(join(projectRoot, ".imperial-commander"), { recursive: true });
    await writeFile(
      join(projectRoot, ".imperial-commander", "config.json"),
      JSON.stringify(defaultConfig),
    );
    clearConfigCache();
    jira = richJira();
    unregister = registerTrackerAdapter("jira", (context) => fakeAdapter(jira, context.target));

    const repo = new FileTaskRepository({ projectRoot });
    await repo.create(task(1));
    await repo.create(task(2));
    await repo.createTag("auth-v2", { description: "Second version of login" });
    await repo.create(task(1), { tag: "auth-v2" });
  });

  afterEach(() => unregister());

  const savedTrackers = async () =>
    JSON.parse(await readFile(join(projectRoot, ".imperial-commander", "config.json"), "utf8"))
      .integrations?.trackers ?? {};

  it("proposes a target with reasons, a config diff and a dry-run plan, and saves nothing", async () => {
    const output = await syncSetupCommand("jira", {
      projectRoot,
      env,
      site: "https://example.atlassian.net",
    });

    expect(output).toContain('Proposed jira target "jira-main":');
    expect(output).toContain('• tags.auth-v2: matched epic ICM-120 "Auth v2" (score 1.00)');
    expect(output).toContain('+ tags.auth-v2.epic = "ICM-120"');
    expect(output).toContain('+ tags.master.label = "ic-master"');
    expect(output).toMatch(/master: 2 create/);
    expect(output).toMatch(/auth-v2: 1 create/);
    expect(output).toContain("Nothing saved.");
    expect(await savedTrackers()).toEqual({});
    expect(jira.writes()).toEqual([]);
  });

  it("saves with --write, and a refresh afterwards keeps the saved selectors", async () => {
    await syncSetupCommand("jira", {
      projectRoot,
      env,
      site: "https://example.atlassian.net",
      write: true,
    });
    const saved = await savedTrackers();
    expect(saved["jira-main"]).toMatchObject({
      provider: "jira",
      site: "https://example.atlassian.net",
      project: "ICM",
      tags: { master: { label: "ic-master" }, "auth-v2": { epic: "ICM-120" } },
    });
    expect(parseTrackerTargets(saved).errors).toEqual([]);

    jira.edit("ICM-120", { summary: "Renamed epic" });
    const refreshed = JSON.parse(
      await syncSetupCommand("jira", { projectRoot, env, refresh: true, json: true }),
    );
    expect(refreshed.diff).toEqual([]);
    expect(refreshed.config.tags["auth-v2"]).toEqual({ epic: "ICM-120" });
    expect(jira.writes()).toEqual([]);
  });

  it("can limit setup to some tags", async () => {
    const result = JSON.parse(
      await syncSetupCommand("jira", {
        projectRoot,
        env,
        site: "https://example.atlassian.net",
        tags: "auth-v2",
        json: true,
      }),
    );
    expect(Object.keys(result.config.tags)).toEqual(["auth-v2"]);
    expect(result.plans.map((p: { tag: string }) => p.tag)).toEqual(["auth-v2"]);
  });

  it("explains what is missing", async () => {
    await expect(syncSetupCommand("trello", { projectRoot, env })).rejects.toThrow(
      /Unknown provider/,
    );
    await expect(syncSetupCommand("jira", { projectRoot, env })).rejects.toThrow(/site/);
    await expect(
      syncSetupCommand("jira", {
        projectRoot,
        env,
        refresh: true,
        site: "https://x.atlassian.net",
      }),
    ).rejects.toThrow(/--refresh needs an existing target/);
    await expect(
      syncSetupCommand("jira", {
        projectRoot,
        env: { processEnv: {} },
        site: "https://example.atlassian.net",
      }),
    ).rejects.toThrow(/IMPCOM_JIRA_TOKEN, IMPCOM_JIRA_EMAIL/);
    await expect(
      syncSetupCommand("gitlab", {
        projectRoot,
        env: { processEnv: { GITLAB_TOKEN: "k" } },
        project: "acme/app",
      }),
    ).rejects.toThrow(/No gitlab adapter/);
  });

  it("is an MCP tool that writes config only when asked", () => {
    expect(toolRegistry["sync-setup"]?.destructive).toBe(true);
  });
});

function task(id: number): Task {
  return {
    id,
    title: `Task ${id}`,
    description: "",
    details: "",
    testStrategy: "",
    status: "pending",
    priority: "medium",
    dependencies: [],
    subtasks: [],
  };
}
