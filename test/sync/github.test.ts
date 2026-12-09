import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Task } from "../../src/schemas/index.js";
import { FileTaskRepository } from "../../src/storage/index.js";
import { type SyncEngineOptions, runSyncEngine } from "../../src/sync/engine.js";
import { GitHubAdapter } from "../../src/sync/github/adapter.js";
import {
  GitHubApiError,
  GitHubClient,
  createGitHubScheduler,
} from "../../src/sync/github/client.js";
import { createGitHubAdapter, ghCliToken } from "../../src/sync/github/index.js";
import {
  composeBody,
  labelScheme,
  parseBody,
  statusFromGitHub,
} from "../../src/sync/github/mapping.js";
import { RateLimitError, RequestScheduler } from "../../src/sync/http/scheduler.js";
import { createTrackerAdapter } from "../../src/sync/registry.js";
import { type SyncState, emptySyncState } from "../../src/sync/state.js";
import { type TrackerTarget, parseTrackerTargets } from "../../src/sync/targets.js";
import type { ResolvedScope } from "../../src/sync/tracker.js";
import { BOT, FakeGitHub, type FakeGitHubOptions } from "../support/fake-github.js";
import { draft, runTrackerContract } from "../support/tracker-contract.js";

const SYNC_ID = "3f2a9c1e-7b4d-4e8a-9c0f-1234567890ab";

function makeTarget(overrides: Record<string, unknown> = {}): TrackerTarget {
  const { targets, errors } = parseTrackerTargets({
    gh: {
      provider: "github",
      repo: "acme/app",
      tags: { master: { label: "ic:master" } },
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

function setup(options: FakeGitHubOptions = {}, targetOverrides: Record<string, unknown> = {}) {
  const github = new FakeGitHub(options);
  const { clock, sleeps } = testClock();
  const client = new GitHubClient({
    token: "t",
    apiUrl: github.apiUrl,
    fetch: github.fetch,
    scheduler: createGitHubScheduler({ clock }),
  });
  const adapter = new GitHubAdapter({ client, target: makeTarget(targetOverrides) });
  return { github, adapter, client, sleeps };
}

runTrackerContract("github (fake REST API)", async () => {
  const { adapter } = setup({ pageSize: 2 });
  return { adapter, selector: { label: "ic:contract" }, invalidSelector: { epic: "X-1" } };
});

describe("GitHub mapping", () => {
  it("keeps the marker out of the description and finds it again", () => {
    const body = composeBody("Fix the thing.\n\n- a\n- b\n", SYNC_ID);
    expect(body).toBe(`Fix the thing.\n\n- a\n- b\n\n<!-- impcom:sync-id=${SYNC_ID} -->`);
    expect(parseBody(body)).toEqual({ description: "Fix the thing.\n\n- a\n- b", syncId: SYNC_ID });
    expect(
      parseBody(`Text\r\n\r\n<!-- impcom:sync-id=${SYNC_ID} -->\r\n\r\nPeople wrote below`),
    ).toEqual({
      description: "Text\n\nPeople wrote below",
      syncId: SYNC_ID,
    });
    expect(parseBody(null)).toEqual({ description: "" });
    expect(composeBody("", SYNC_ID)).toBe(`<!-- impcom:sync-id=${SYNC_ID} -->`);
  });

  it("reads status from state, reason and labels, with statusMap renaming labels", () => {
    const scheme = labelScheme({ review: "Needs review", done: "ignored" });
    expect(statusFromGitHub({ state: "open", labels: [] }, scheme)).toBe("pending");
    expect(statusFromGitHub({ state: "open", labels: ["needs REVIEW"] }, scheme)).toBe("review");
    expect(statusFromGitHub({ state: "open", labels: ["status:review"] }, scheme)).toBe("pending");
    expect(statusFromGitHub({ state: "open", labels: ["status:in-progress"] }, scheme)).toBe(
      "in-progress",
    );
    expect(
      statusFromGitHub({ state: "closed", state_reason: "completed", labels: [] }, scheme),
    ).toBe("done");
    expect(
      statusFromGitHub({ state: "closed", state_reason: "not_planned", labels: [] }, scheme),
    ).toBe("cancelled");
    expect(
      statusFromGitHub({ state: "closed", state_reason: "duplicate", labels: [] }, scheme),
    ).toBe("cancelled");
  });
});

describe("GitHubAdapter pull", () => {
  it("lists issues in scope, skips pull requests, and reads labels, marker and milestone", async () => {
    const { github, adapter } = setup();
    const m = github.addMilestone("v1.0");
    github.put({
      title: "In scope",
      labels: ["ic:master", "priority:high", "status:review"],
      milestone: m,
      body: composeBody("Body", SYNC_ID),
    });
    github.put({ title: "A PR", labels: ["ic:master"], pullRequest: true });
    github.put({ title: "Other label", labels: ["bug"] });

    const scope = await adapter.resolveScope({ label: "ic:master" });
    const listed = [];
    for await (const issue of adapter.listChanged(scope, {})) listed.push(issue);

    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({
      externalKey: "acme/app#1",
      title: "In scope",
      description: "Body",
      syncId: SYNC_ID,
      status: "review",
      nativeStatus: "open:status:review",
      priority: "high",
      blockedByExternalIds: [],
    });

    const byMilestone = await adapter.resolveScope({ milestone: "V1.0" });
    expect(byMilestone.data).toMatchObject({ milestone: m });
    await expect(adapter.resolveScope({ milestone: "v9" })).rejects.toThrow(/no milestone "v9"/);
    await expect(adapter.resolveScope({ repo: "acme/missing" })).rejects.toThrow(/not found/);
  });

  it("does not ask for blockers when the summary says there are none", async () => {
    const { github, adapter } = setup();
    for (let i = 0; i < 3; i++) github.put({ title: `I${i}`, labels: ["ic:master"] });
    github.addBlock(2, 1);
    const scope = await adapter.resolveScope({ label: "ic:master" });
    const listed = [];
    for await (const issue of adapter.listChanged(scope, {})) listed.push(issue);

    const blockerCalls = github.requests.filter((r) => r.path.endsWith("/dependencies/blocked_by"));
    expect(blockerCalls.map((r) => r.path)).toEqual([
      "/repos/acme/app/issues/2/dependencies/blocked_by",
    ]);
    expect(listed.find((i) => i.externalKey === "acme/app#2")?.blockedByExternalIds).toEqual([
      String(github.get(1)?.id),
    ]);
  });

  it("answers an unchanged listing from its ETag", async () => {
    const h = await engineHarness();
    await h.repo().create(localTask(1));
    await h.run();
    // The ETag belongs to the listing URL, which includes `since`: it pays off once `since` stops
    // moving, i.e. from the second run without changes.
    await h.run();
    await h.run();

    const before = h.github.requests.length;
    const third = await h.run();
    const listing = h.github.requests
      .slice(before)
      .find((r) => r.path === "/repos/acme/app/issues");
    expect(listing?.headers.get("if-none-match")).toMatch(/^W\//);
    expect(third.plan).toEqual([]);

    h.github.edit(1, { title: "Edited on GitHub" });
    const fourth = await h.run();
    expect(fourth.plan.map((p) => p.action)).toEqual(["pull"]);
    expect((await h.task(1)).title).toBe("Edited on GitHub");
  });
});

describe("GitHubAdapter push", () => {
  let github: FakeGitHub;
  let adapter: GitHubAdapter;
  let scope: ResolvedScope;

  beforeEach(async () => {
    ({ github, adapter } = setup({}, { priorityMap: { high: "P1" } }));
    scope = await adapter.resolveScope({ label: "ic:master" });
  });

  it("creates the labels it needs, then the issue with marker, labels and milestone", async () => {
    const m = github.addMilestone("v1.0");
    const milestoneScope = await adapter.resolveScope({ label: "ic:master", milestone: "v1.0" });
    const created = await adapter.create(
      milestoneScope,
      draft({ syncId: SYNC_ID, title: "New", priority: "high", status: "in-progress" }),
    );

    expect(["ic:master", "status:in-progress", "P1"].every((l) => github.hasLabel(l))).toBe(true);
    const stored = github.get(1);
    expect(stored?.labels).toEqual(["ic:master", "status:in-progress", "P1"]);
    expect(stored?.milestone).toBe(m);
    expect(stored?.body).toContain(`<!-- impcom:sync-id=${SYNC_ID} -->`);
    expect(created).toMatchObject({ status: "in-progress", priority: "high", syncId: SYNC_ID });
  });

  it("creates a done task as a closed issue", async () => {
    const created = await adapter.create(scope, draft({ status: "done" }));
    expect(github.get(1)).toMatchObject({ state: "closed", state_reason: "completed" });
    expect(created.status).toBe("done");
  });

  it("changes only ImpCom's labels and keeps the marker when the description changes", async () => {
    const created = await adapter.create(scope, draft({ syncId: SYNC_ID, status: "review" }));
    github.edit(1, { labels: [...(github.get(1)?.labels ?? []), "bug", "good first issue"] });

    await adapter.update(created, {
      status: "in-progress",
      priority: "low",
      description: "New text",
    });
    const stored = github.get(1);

    expect(stored?.labels).toEqual(
      expect.arrayContaining([
        "ic:master",
        "bug",
        "good first issue",
        "status:in-progress",
        "priority:low",
      ]),
    );
    expect(stored?.labels).not.toContain("status:review");
    expect(stored?.labels).not.toContain("priority:medium");
    expect(stored?.body).toBe(`New text\n\n<!-- impcom:sync-id=${SYNC_ID} -->`);
  });

  it("closes, switches between done and cancelled, and reopens", async () => {
    const created = await adapter.create(scope, draft({ status: "review" }));
    expect((await adapter.close(created, "done")).status).toBe("done");
    expect(github.get(1)?.labels).not.toContain("status:review");
    expect((await adapter.update(created, { status: "cancelled" })).status).toBe("cancelled");
    expect(github.get(1)).toMatchObject({ state: "closed", state_reason: "not_planned" });
    expect((await adapter.update(created, { status: "deferred" })).status).toBe("deferred");
    expect(github.get(1)).toMatchObject({ state: "open" });
  });

  it("sends nothing when nothing changes", async () => {
    const created = await adapter.create(scope, draft({ title: "Same" }));
    const writes = github.writes().length;
    await adapter.update(created, { title: "Same", status: "pending" });
    expect(github.writes()).toHaveLength(writes);
  });

  it("reports a refused create as RemoteRejectedError and a deleted issue as not found", async () => {
    await expect(adapter.create(scope, draft({ title: "" }))).rejects.toMatchObject({
      name: "RemoteRejectedError",
    });
    const created = await adapter.create(scope, draft());
    github.remove(1);
    await expect(adapter.update(created, { title: "x" })).rejects.toMatchObject({
      name: "RemoteNotFoundError",
    });
  });
});

describe("GitHubAdapter.findByMarker", () => {
  it("finds a fresh create in this account's newest issues, even while search lags", async () => {
    const { github, adapter } = setup();
    const scope = await adapter.resolveScope({ label: "ic:master" });
    await adapter.create(scope, draft({ syncId: SYNC_ID }));
    github.setSearchLag(true);

    expect((await adapter.findByMarker(scope, SYNC_ID))?.externalKey).toBe("acme/app#1");
    expect(github.requests.some((r) => r.path === "/search/issues")).toBe(false);
  });

  it("uses the search API for issues someone else opened", async () => {
    const { github, adapter } = setup();
    const scope = await adapter.resolveScope({ label: "ic:master" });
    github.put({ title: "Adopted", body: composeBody("x", SYNC_ID) });

    expect((await adapter.findByMarker(scope, SYNC_ID))?.title).toBe("Adopted");
    expect(await adapter.findByMarker(scope, "unknown-id")).toBeUndefined();
  });
});

describe("GitHub rate limits", () => {
  it("stops the run at the create cap and resumes on the next run without duplicates", async () => {
    const h = await engineHarness();
    for (let id = 1; id <= 4; id++) await h.repo().create(localTask(id));
    h.github.limitCreatesAfter(2);

    const first = await h.run();

    expect(h.github.all()).toHaveLength(2);
    expect(first.errors).toBe(1);
    expect(first.plan.at(-1)).toMatchObject({ action: "error", taskId: "3" });
    expect(first.plan.at(-1)?.detail).toMatch(/rate limit.*next sync resumes/);
    expect(h.state().bindings.find((b) => b.taskId === "3")?.state).toBe("pending-create");
    expect(h.state().bindings.find((b) => b.taskId === "4")).toBeUndefined();
    // The hour-long Retry-After is not waited out.
    expect(h.sleeps.filter((ms) => ms >= 60_000)).toEqual([]);

    h.github.limitCreatesAfter(Number.POSITIVE_INFINITY);
    const second = await h.run();

    expect(second.errors).toBe(0);
    expect(
      h.github
        .all()
        .map((i) => i.title)
        .sort(),
    ).toEqual(["Task 1", "Task 2", "Task 3", "Task 4"]);
  });

  it("retries a secondary limit without Retry-After after GitHub's minute", async () => {
    const { clock, sleeps } = testClock();
    let calls = 0;
    const client = new GitHubClient({
      token: "t",
      apiUrl: "https://api.github.test",
      scheduler: new RequestScheduler({ clock }),
      fetch: (async () => {
        calls += 1;
        return calls === 1
          ? new Response(JSON.stringify({ message: "You have exceeded a secondary rate limit." }), {
              status: 403,
            })
          : new Response(JSON.stringify({ login: "x" }), { status: 200 });
      }) as typeof fetch,
    });

    expect(await client.get("/user")).toEqual({ login: "x" });
    expect(sleeps).toEqual([60_000]);
  });

  it("waits for x-ratelimit-reset when the primary limit is spent, then gives up", async () => {
    const { clock } = testClock();
    const client = new GitHubClient({
      token: "t",
      apiUrl: "https://api.github.test",
      scheduler: new RequestScheduler({ clock, maxRetries: 1 }),
      fetch: (async () =>
        new Response("{}", {
          status: 403,
          headers: {
            "x-ratelimit-remaining": "0",
            "x-ratelimit-reset": String(Math.floor(Date.now() / 1000) + 30),
          },
        })) as typeof fetch,
    });
    await expect(client.get("/user")).rejects.toBeInstanceOf(RateLimitError);
  });

  it("leaves a permission 403 as an error", async () => {
    const client = new GitHubClient({
      token: "t",
      apiUrl: "https://api.github.test",
      fetch: (async () =>
        new Response(JSON.stringify({ message: "Resource not accessible by integration" }), {
          status: 403,
        })) as typeof fetch,
    });
    await expect(client.get("/user")).rejects.toBeInstanceOf(GitHubApiError);
  });
});

describe("GitHub dependencies through the engine", () => {
  it("pushes blocked-by relations and keeps ones to issues ImpCom does not sync", async () => {
    const h = await engineHarness();
    await h.repo().create(localTask(1));
    await h.repo().create({ ...localTask(2), dependencies: [1] });
    await h.run();

    const blocked = h.github.all().find((i) => i.title === "Task 2");
    const blocker = h.github.all().find((i) => i.title === "Task 1");
    expect(blocked?.blockedBy).toEqual([blocker?.id]);

    const outsider = h.github.put({ title: "Outside ImpCom" });
    h.github.addBlock(blocked?.number as number, outsider.number);
    await h.repo(LOCAL_NEW).update(2, { dependencies: [] });
    await h.run();

    expect(blocked?.blockedBy).toEqual([outsider.id]);
  });

  it("turns dependencies off on a GitHub without the API, without failing the run", async () => {
    const h = await engineHarness({ noDependencies: true });
    await h.repo().create(localTask(1));
    await h.repo().create({ ...localTask(2), dependencies: [1] });

    const first = await h.run();
    const second = await h.run();

    expect(first.errors + second.errors).toBe(0);
    expect(h.adapter.capabilities.dependencies).toBe(false);
  });
});

describe("GitHubAdapter.discover", () => {
  it("reports milestones, labels, and who changes what from issue events", async () => {
    const { github, adapter } = setup();
    github.addMilestone("v1.0");
    github.addMilestone("old", "closed");
    const scope = await adapter.resolveScope({ label: "ic:master" });
    const created = await adapter.create(scope, draft({ title: "Mine" }));
    await adapter.update(created, { title: "Mine, renamed", status: "review" });
    github.put({ title: "Theirs", labels: ["bug"] });
    github.edit(2, { title: "Theirs, renamed", labels: ["bug", "priority:high"] });

    const snap = await adapter.discover();

    expect(snap).toMatchObject({
      provider: "github",
      account: { id: BOT },
      project: "acme/app",
      statuses: [],
      containers: [{ kind: "milestone", key: "v1.0", name: "v1.0" }],
    });
    expect(snap.labels).toEqual(expect.arrayContaining(["bug", "ic:master", "priority:high"]));
    expect(snap.activity.edits).toMatchObject({
      title: { people: 1, impcom: 1 },
      status: { people: 0, impcom: 1 },
      priority: { people: 1, impcom: 0 },
    });
    expect(snap.activity.tracked).not.toContain("description");
  });
});

describe("GitHub adapter factory", () => {
  const context = (overrides: Record<string, unknown> = {}, token?: string) => ({
    target: makeTarget(overrides),
    credentials: { token, missing: token ? [] : ["GITHUB_TOKEN"] },
    dryRun: true,
  });

  it("is built in", async () => {
    expect(await createTrackerAdapter(context({}, "t"))).toBeInstanceOf(GitHubAdapter);
  });

  it("names the env var when there is no token", async () => {
    await expect(createGitHubAdapter(context({ auth: { tokenEnv: "MY_GH" } }))).rejects.toThrow(
      /set MY_GH/,
    );
  });

  it("reads `gh auth token` and copes with gh missing", async () => {
    expect(await ghCliToken(async () => ({ stdout: "gho_abc\n" }))).toBe("gho_abc");
    expect(
      await ghCliToken(async () => {
        throw new Error("ENOENT");
      }),
    ).toBeUndefined();
  });
});

// ── engine harness ───────────────────────────────────────────────────────────

const LOCAL_OLD = new Date("2026-12-09T08:00:00.000Z");
const LOCAL_NEW = new Date("2026-12-09T12:00:00.000Z");

async function engineHarness(options: FakeGitHubOptions = {}) {
  const { github, adapter, sleeps } = setup({ pageSize: 2, ...options });
  const storePath = join(await mkdtemp(join(tmpdir(), "imperial-github-")), "tasks.json");
  const repo = (now = LOCAL_OLD) => new FileTaskRepository({ storePath, now });
  let state: SyncState = emptySyncState();
  const run = async (overrides: Partial<SyncEngineOptions> = {}) => {
    const result = await runSyncEngine({
      target: "gh",
      tag: "master",
      selector: { label: "ic:master" },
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
  return { github, adapter, sleeps, repo, run, task, state: () => state };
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
