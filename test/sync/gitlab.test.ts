import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Task } from "../../src/schemas/index.js";
import { FileTaskRepository } from "../../src/storage/index.js";
import { type SyncEngineOptions, runSyncEngine } from "../../src/sync/engine.js";
import { GitLabAdapter } from "../../src/sync/gitlab/adapter.js";
import { GitLabClient, createGitLabScheduler } from "../../src/sync/gitlab/client.js";
import { createGitLabAdapter } from "../../src/sync/gitlab/index.js";
import {
  composeBody,
  labelScheme,
  parseBody,
  parseIssueKey,
  statusFromGitLab,
  statusToGitLab,
} from "../../src/sync/gitlab/mapping.js";
import { RateLimitError } from "../../src/sync/http/scheduler.js";
import { createTrackerAdapter } from "../../src/sync/registry.js";
import { type SyncState, emptySyncState } from "../../src/sync/state.js";
import { type TrackerTarget, parseTrackerTargets } from "../../src/sync/targets.js";
import type { RemoteIssue, ResolvedScope } from "../../src/sync/tracker.js";
import { BOT, FakeGitLab, type FakeGitLabOptions } from "../support/fake-gitlab.js";
import { draft, runTrackerContract } from "../support/tracker-contract.js";

const SYNC_ID = "3f2a9c1e-7b4d-4e8a-9c0f-1234567890ab";
const PROJECT = "acme/platform/app";

function makeTarget(overrides: Record<string, unknown> = {}): TrackerTarget {
  const { targets, errors } = parseTrackerTargets({
    gl: {
      provider: "gitlab",
      project: PROJECT,
      tags: { master: { label: "ic::master" } },
      ...overrides,
    },
  });
  const target = targets[0];
  if (!target) throw new Error(errors.map((e) => e.message).join("; "));
  return target;
}

/** A clock that moves forward when the scheduler sleeps, so rate windows drain. */
function testClock() {
  let now = 0;
  const sleeps: number[] = [];
  return {
    sleeps,
    clock: {
      now: () => now,
      sleep: async (ms: number) => {
        sleeps.push(ms);
        now += ms;
      },
    },
  };
}

function setup(options: FakeGitLabOptions = {}, targetOverrides: Record<string, unknown> = {}) {
  const gitlab = new FakeGitLab(options);
  const { clock, sleeps } = testClock();
  const client = new GitLabClient({
    token: "glpat-test",
    apiUrl: gitlab.apiUrl,
    fetch: gitlab.fetch,
    scheduler: createGitLabScheduler({ clock }),
  });
  const adapter = new GitLabAdapter({ client, target: makeTarget(targetOverrides) });
  return { gitlab, adapter, client, sleeps };
}

async function collect(iterable: AsyncIterable<RemoteIssue>): Promise<RemoteIssue[]> {
  const out: RemoteIssue[] = [];
  for await (const item of iterable) out.push(item);
  return out;
}

const iidOf = (issue: { externalKey?: string }) => parseIssueKey(issue.externalKey)?.iid as number;

for (const tier of ["premium", "free"] as const) {
  runTrackerContract(`gitlab ${tier} (fake REST API)`, async () => {
    const { adapter, gitlab } = setup({ pageSize: 2, tier });
    return {
      adapter,
      selector: { label: "ic::contract" },
      invalidSelector: { epic: "X-1" },
      archive: async (ref) => gitlab.move(iidOf(ref)),
    };
  });
}

describe("GitLab mapping", () => {
  it("keeps the markers out of the description and finds them again", () => {
    const body = composeBody("Fix it.\n\n- a\n", SYNC_ID, ["12", "3"]);
    expect(body).toBe(
      `Fix it.\n\n- a\n\n<!-- impcom:sync-id=${SYNC_ID} -->\n<!-- impcom:blocked-by=12,3 -->`,
    );
    expect(parseBody(body)).toEqual({
      description: "Fix it.\n\n- a",
      syncId: SYNC_ID,
      blockedBy: ["12", "3"],
    });
    expect(parseBody(composeBody("x", SYNC_ID, []))).toEqual({ description: "x", syncId: SYNC_ID });
    expect(parseBody(null)).toEqual({ description: "" });
  });

  it("reads status from state and scoped labels, with cancelled as a closed label", () => {
    const scheme = labelScheme({ review: "workflow::in review" });
    const read = (state: "opened" | "closed", labels: string[]) =>
      statusFromGitLab({ state, labels }, scheme);
    expect(read("opened", [])).toBe("pending");
    expect(read("opened", ["bug", "status::in-progress"])).toBe("in-progress");
    expect(read("opened", ["Workflow::In Review"])).toBe("review");
    expect(read("opened", ["status::deferred"])).toBe("deferred");
    expect(read("closed", [])).toBe("done");
    expect(read("closed", ["status::cancelled"])).toBe("cancelled");
    // Reopened but still labelled cancelled: open work again.
    expect(read("opened", ["status::cancelled"])).toBe("pending");
    expect(statusToGitLab("cancelled", scheme)).toEqual({
      state: "closed",
      label: "status::cancelled",
    });
    expect(statusToGitLab("done", scheme)).toEqual({ state: "closed" });
  });

  it("parses keys with nested groups", () => {
    expect(parseIssueKey("acme/platform/app#12")).toEqual({
      project: "acme/platform/app",
      iid: 12,
    });
    expect(parseIssueKey("app#12")).toBeUndefined();
  });
});

describe("GitLabAdapter pull", () => {
  it("lists the tag's issues with keyset paging, from the cursor on", async () => {
    const { gitlab, adapter } = setup({ pageSize: 2 });
    const scope = await adapter.resolveScope({ label: "ic::master" });
    for (let i = 1; i <= 3; i++) await adapter.create(scope, draft({ title: `Mine ${i}` }));
    gitlab.put({ title: "Theirs", labels: ["ic::master", "priority::high", "status::review"] });
    gitlab.put({ title: "Untagged" });

    const all = await collect(adapter.listChanged(scope, {}));

    expect(all.map((i) => i.title)).toEqual(["Mine 1", "Mine 2", "Mine 3", "Theirs"]);
    expect(all.at(-1)).toMatchObject({
      externalKey: `${PROJECT}#4`,
      status: "review",
      nativeStatus: "opened:status::review",
      priority: "high",
    });
    const first = gitlab.requests.find((r) => r.path.endsWith("/issues") && r.method === "GET");
    expect(Object.fromEntries(first?.query ?? [])).toMatchObject({
      pagination: "keyset",
      order_by: "updated_at",
      sort: "asc",
      labels: "ic::master",
    });
    expect(gitlab.requests.filter((r) => r.query.has("cursor"))).toHaveLength(1);

    gitlab.edit(2, { title: "Mine 2, edited" });
    const since = new Date(Date.parse(all.at(-1)?.updatedAt as string) + 1).toISOString();
    expect((await collect(adapter.listChanged(scope, { since }))).map((i) => i.title)).toEqual([
      "Mine 2, edited",
    ]);
  });

  it("reports a moved issue as archived", async () => {
    const { gitlab, adapter } = setup();
    const scope = await adapter.resolveScope({ label: "ic::master" });
    const created = await adapter.create(scope, draft());
    gitlab.move(iidOf(created));

    const [listed] = await collect(adapter.listChanged(scope, {}));
    expect(listed?.archived).toBe(true);
    await expect(adapter.update(created, { title: "x" })).rejects.toMatchObject({
      name: "RemoteNotFoundError",
    });
  });

  it("filters by milestone and rejects an unknown one", async () => {
    const { gitlab, adapter } = setup();
    const id = gitlab.addMilestone("v1.0");
    const scope = await adapter.resolveScope({ milestone: "v1.0" });
    expect(scope.data).toMatchObject({ milestoneId: id });
    await adapter.create(scope, draft());
    expect(gitlab.all()[0]?.milestone).toBe(id);
    await expect(adapter.resolveScope({ milestone: "v9" })).rejects.toThrow(/no milestone "v9"/);
    await expect(adapter.resolveScope({ project: "nope/nope" })).rejects.toThrow(/was not found/);
  });
});

describe("GitLabAdapter push", () => {
  let gitlab: FakeGitLab;
  let adapter: GitLabAdapter;
  let scope: ResolvedScope;

  beforeEach(async () => {
    ({ gitlab, adapter } = setup({}, { priorityMap: { high: "P::1" } }));
    scope = await adapter.resolveScope({ label: "ic::master" });
  });

  it("creates with marker and labels, and closes a cancelled task with its label", async () => {
    const created = await adapter.create(
      scope,
      draft({ syncId: SYNC_ID, status: "in-progress", priority: "high" }),
    );
    expect(gitlab.get(1)?.labels).toEqual(["ic::master", "status::in-progress", "P::1"]);
    expect(gitlab.get(1)?.description).toContain(`<!-- impcom:sync-id=${SYNC_ID} -->`);
    expect(created).toMatchObject({ syncId: SYNC_ID, status: "in-progress", priority: "high" });
    expect(gitlab.requests.at(-1)?.headers.get("private-token")).toBe("glpat-test");

    const cancelled = await adapter.create(scope, draft({ status: "cancelled" }));
    expect(cancelled.status).toBe("cancelled");
    expect(gitlab.get(2)).toMatchObject({ state: "closed" });
  });

  it("changes only ImpCom's labels, with add_labels and remove_labels", async () => {
    const created = await adapter.create(scope, draft({ status: "review", priority: "low" }));
    gitlab.edit(1, { add_labels: "bug,team::web" });

    const updated = await adapter.update(created, { status: "deferred", priority: null });

    const put = gitlab.requests.filter((r) => r.method === "PUT").at(-1)?.body;
    expect(put).toEqual({
      add_labels: "status::deferred",
      remove_labels: "status::review,priority::low",
    });
    expect(gitlab.get(1)?.labels.sort()).toEqual(
      ["bug", "ic::master", "status::deferred", "team::web"].sort(),
    );
    expect(updated).toMatchObject({ status: "deferred", priority: null });
  });

  it("switches between done and cancelled, and reopens", async () => {
    const created = await adapter.create(scope, draft());
    expect((await adapter.close(created, "done")).status).toBe("done");
    expect((await adapter.close(created, "cancelled")).status).toBe("cancelled");
    expect((await adapter.close(created, "done")).status).toBe("done");
    const reopened = await adapter.update(created, { status: "in-progress" });
    expect(reopened.status).toBe("in-progress");
    expect(gitlab.get(1)?.state).toBe("opened");
  });

  it("keeps the markers when the description changes, and sends nothing for no change", async () => {
    const created = await adapter.create(scope, draft({ syncId: SYNC_ID }));
    gitlab.edit(1, { description: `${gitlab.get(1)?.description}\n<!-- impcom:blocked-by=5 -->` });
    await adapter.update(created, { description: "New text" });
    expect(parseBody(gitlab.get(1)?.description)).toEqual({
      description: "New text",
      syncId: SYNC_ID,
      blockedBy: ["5"],
    });

    const puts = gitlab.count("PUT", /issues\/1$/);
    await adapter.update(created, { title: created.title, description: "New text" });
    expect(gitlab.count("PUT", /issues\/1$/)).toBe(puts);
  });

  it("reports a refused create as RemoteRejectedError and a deleted issue as not found", async () => {
    gitlab.failNextCreate("reject");
    await expect(adapter.create(scope, draft())).rejects.toMatchObject({
      name: "RemoteRejectedError",
      message: expect.stringMatching(/title is too long/),
    });
    const created = await adapter.create(scope, draft());
    gitlab.remove(1);
    await expect(adapter.update(created, { title: "x" })).rejects.toMatchObject({
      name: "RemoteNotFoundError",
    });
  });
});

describe("GitLabAdapter.findByMarker", () => {
  it("finds a fresh create among this account's newest issues without searching", async () => {
    const { gitlab, adapter } = setup();
    const scope = await adapter.resolveScope({ label: "ic::master" });
    await adapter.create(scope, draft({ syncId: SYNC_ID }));

    expect((await adapter.findByMarker(scope, SYNC_ID))?.externalKey).toBe(`${PROJECT}#1`);
    expect(gitlab.requests.some((r) => r.query.has("search"))).toBe(false);
  });

  it("searches descriptions for issues someone else opened", async () => {
    const { gitlab, adapter } = setup();
    const scope = await adapter.resolveScope({ label: "ic::master" });
    gitlab.put({ title: "Adopted", description: composeBody("x", SYNC_ID) });

    expect((await adapter.findByMarker(scope, SYNC_ID))?.title).toBe("Adopted");
    expect(await adapter.findByMarker(scope, "unknown-id")).toBeUndefined();
  });
});

describe("GitLab dependencies", () => {
  async function linked(options: FakeGitLabOptions) {
    const h = setup(options);
    const scope = await h.adapter.resolveScope({ label: "ic::master" });
    const blocker = await h.adapter.create(scope, draft({ title: "Blocker" }));
    const other = await h.adapter.create(scope, draft({ title: "Other" }));
    const blocked = await h.adapter.create(scope, draft({ title: "Blocked" }));
    return { ...h, scope, blocker, other, blocked };
  }

  it("uses is_blocked_by links on Premium and keeps ones to issues ImpCom does not sync", async () => {
    const { gitlab, adapter, scope, blocker, blocked } = await linked({ tier: "premium" });
    const outsider = gitlab.put({ title: "Outside ImpCom" });
    gitlab.addLink(3, outsider.iid, "is_blocked_by");
    const isManaged = (ref: { externalId: string }) => ref.externalId !== String(outsider.id);

    await adapter.setRelations(blocked, { blockedBy: [blocker], isManaged });
    expect(gitlab.linksOf(3).sort()).toEqual([
      [1, "is_blocked_by"],
      [outsider.iid, "is_blocked_by"],
    ]);
    expect(gitlab.linksOf(1)).toEqual([[3, "blocks"]]);

    await adapter.setRelations(blocked, { blockedBy: [], isManaged });
    expect(gitlab.linksOf(3)).toEqual([[outsider.iid, "is_blocked_by"]]);
    expect(parseBody(gitlab.get(3)?.description).blockedBy).toBeUndefined();
    expect(
      (await adapter.findByMarker(scope, blocked.syncId as string))?.blockedByExternalIds,
    ).toEqual([String(outsider.id)]);
  });

  for (const tier of ["free", "free-strict"] as const) {
    it(`falls back to relates_to links and the marker on ${tier}, across runs`, async () => {
      const { gitlab, adapter, client, scope, blocker, other, blocked } = await linked({ tier });

      await adapter.setRelations(blocked, { blockedBy: [blocker] });
      expect(gitlab.linksOf(3)).toEqual([[1, "relates_to"]]);
      expect(parseBody(gitlab.get(3)?.description).blockedBy).toEqual([blocker.externalId]);
      let reread = await adapter.findByMarker(scope, blocked.syncId as string);
      expect(reread?.blockedByExternalIds).toEqual([blocker.externalId]);

      // A new run (fresh adapter) tries blocking links again, and must not lose the blocker.
      const next = new GitLabAdapter({ client, target: makeTarget() });
      await next.setRelations(blocked, { blockedBy: [blocker, other] });
      reread = await next.findByMarker(scope, blocked.syncId as string);
      expect(reread?.blockedByExternalIds?.sort()).toEqual(
        [blocker.externalId, other.externalId].sort(),
      );
      expect(gitlab.linksOf(3).sort()).toEqual([
        [1, "relates_to"],
        [2, "relates_to"],
      ]);

      await next.setRelations(blocked, { blockedBy: [other] });
      reread = await next.findByMarker(scope, blocked.syncId as string);
      expect(reread?.blockedByExternalIds).toEqual([other.externalId]);
    });
  }

  it("goes straight to the fallback when options.blockingLinks is false", async () => {
    const { gitlab, client, scope } = await linked({ tier: "premium" });
    const adapter = new GitLabAdapter({
      client,
      target: makeTarget({ options: { blockingLinks: false } }),
    });
    const [blocker, , blocked] = await collect(adapter.listChanged(scope, {}));

    await adapter.setRelations(blocked as RemoteIssue, { blockedBy: [blocker as RemoteIssue] });

    expect(gitlab.linksOf(3)).toEqual([[1, "relates_to"]]);
    expect(gitlab.count("POST", /links$/)).toBe(1);
  });

  it("pushes local dependencies through the engine on Free and reads them back", async () => {
    const h = await engineHarness({ tier: "free" });
    await h.repo().create(localTask(1));
    await h.repo().create({ ...localTask(2), dependencies: [1] });
    await h.run();
    const second = await h.run();

    expect(second.errors).toBe(0);
    // The marker write is not mistaken for a remote edit, and the blocker reads back.
    expect(second.plan).toEqual([]);
    expect((await h.task(2)).dependencies).toEqual([1]);
    expect(parseBody(h.gitlab.get(2)?.description).blockedBy).toEqual([
      String(h.gitlab.get(1)?.id),
    ]);
  });
});

describe("GitLab rate limits", () => {
  it("waits out an issue-creation 429 without headers for a minute", async () => {
    const { gitlab, adapter, sleeps } = setup();
    const scope = await adapter.resolveScope({ label: "ic::master" });
    gitlab.failNextCreate("limit");

    await adapter.create(scope, draft());

    expect(sleeps).toContain(60_000);
    expect(gitlab.all()).toHaveLength(1);
  });

  it("stops the run on a long limit and resumes on the next run without duplicates", async () => {
    const h = await engineHarness();
    for (let id = 1; id <= 4; id++) await h.repo().create(localTask(id));
    const reset = String(Math.ceil(Date.now() / 1000) + 3600);
    // Scope and pull, then two creates, then a limit an hour long.
    h.gitlab.rateLimitAfter(4, { "ratelimit-reset": reset });

    const first = await h.run();

    expect(first.errors).toBe(1);
    expect(first.plan.at(-1)?.detail).toMatch(/rate limit.*next sync resumes/i);
    expect(h.sleeps.filter((ms) => ms > 60_000)).toEqual([]);
    expect(h.gitlab.all().length).toBeLessThan(4);

    h.gitlab.rateLimitAfter(Number.POSITIVE_INFINITY);
    const second = await h.run();

    expect(second.errors).toBe(0);
    expect(
      h.gitlab
        .all()
        .map((i) => i.title)
        .sort(),
    ).toEqual(["Task 1", "Task 2", "Task 3", "Task 4"]);
  });

  it("turns a long Retry-After into RateLimitError", async () => {
    const { gitlab, adapter } = setup();
    gitlab.rateLimitAfter(0, { "retry-after": "900" });
    await expect(adapter.resolveScope({})).rejects.toBeInstanceOf(RateLimitError);
  });
});

describe("GitLab through the engine", () => {
  it("pulls a label and state change made in GitLab", async () => {
    const h = await engineHarness();
    await h.repo().create(localTask(1));
    await h.run();
    h.gitlab.edit(1, { add_labels: "status::review", title: "Renamed in GitLab" });

    const result = await h.run();

    expect(result.errors).toBe(0);
    expect(await h.task(1)).toMatchObject({ status: "review", title: "Renamed in GitLab" });
  });
});

describe("GitLabAdapter.discover", () => {
  it("reports milestones, labels, and who changes status and priority", async () => {
    const { gitlab, adapter } = setup();
    gitlab.addMilestone("v1.0");
    gitlab.addMilestone("old", "closed");
    const scope = await adapter.resolveScope({ label: "ic::master" });
    const created = await adapter.create(scope, draft({ title: "Mine" }));
    await adapter.update(created, { status: "review" });
    gitlab.put({ title: "Theirs", labels: ["bug"] });
    gitlab.edit(2, { add_labels: "priority::high", state_event: "close" });

    const snap = await adapter.discover();

    expect(snap).toMatchObject({
      provider: "gitlab",
      account: { id: BOT },
      project: PROJECT,
      statuses: [],
      containers: [{ kind: "milestone", key: "v1.0", name: "v1.0" }],
    });
    expect(snap.labels).toEqual(expect.arrayContaining(["bug", "ic::master", "priority::high"]));
    expect(snap.activity.edits).toMatchObject({
      status: { people: 1, impcom: 1 },
      priority: { people: 1, impcom: 0 },
    });
    expect(snap.activity.tracked).toEqual(["status", "priority"]);
  });
});

describe("GitLab adapter factory", () => {
  const context = (overrides: Record<string, unknown> = {}, token?: string) => ({
    target: makeTarget(overrides),
    credentials: { token, missing: token ? [] : ["GITLAB_TOKEN"] },
    dryRun: true,
  });

  it("is built in", async () => {
    expect(await createTrackerAdapter(context({}, "t"))).toBeInstanceOf(GitLabAdapter);
  });

  it("names the env var when there is no token", () => {
    expect(() => createGitLabAdapter(context({ auth: { tokenEnv: "MY_GL" } }))).toThrow(
      /set MY_GL/,
    );
  });
});

// ── engine harness ───────────────────────────────────────────────────────────

const LOCAL_OLD = new Date("2026-12-09T08:00:00.000Z");

async function engineHarness(options: FakeGitLabOptions = {}) {
  const { gitlab, adapter, sleeps } = setup({ pageSize: 2, ...options });
  const storePath = join(await mkdtemp(join(tmpdir(), "imperial-gitlab-")), "tasks.json");
  const repo = (now = LOCAL_OLD) => new FileTaskRepository({ storePath, now });
  let state: SyncState = emptySyncState();
  const run = async (overrides: Partial<SyncEngineOptions> = {}) => {
    const result = await runSyncEngine({
      target: "gl",
      tag: "master",
      selector: { label: "ic::master" },
      adapter,
      repository: repo(),
      state,
      importRemote: false,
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
  return { gitlab, adapter, sleeps, repo, run, task, state: () => state };
}

function localTask(id: number): Task {
  return {
    id,
    title: `Task ${id}`,
    description: "Description",
    details: "",
    testStrategy: "",
    status: "pending",
    priority: "medium",
    dependencies: [],
    subtasks: [],
  };
}
