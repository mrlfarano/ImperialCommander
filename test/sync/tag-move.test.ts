import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MIN_WATCH_INTERVAL_MS,
  parseInterval,
  watchTargetSync,
} from "../../src/commands/tracker-sync.js";
import type { Task } from "../../src/schemas/index.js";
import { FileTaskRepository } from "../../src/storage/index.js";
import { runSyncEngine } from "../../src/sync/engine.js";
import { GitHubAdapter } from "../../src/sync/github/adapter.js";
import { GitHubClient, createGitHubScheduler } from "../../src/sync/github/client.js";
import { GitLabAdapter } from "../../src/sync/gitlab/adapter.js";
import { GitLabClient, createGitLabScheduler } from "../../src/sync/gitlab/client.js";
import { RequestScheduler } from "../../src/sync/http/scheduler.js";
import { JiraAdapter } from "../../src/sync/jira/adapter.js";
import { JiraClient } from "../../src/sync/jira/client.js";
import { LinearAdapter } from "../../src/sync/linear/adapter.js";
import { LinearClient, createLinearScheduler } from "../../src/sync/linear/client.js";
import { type SyncState, emptySyncState } from "../../src/sync/state.js";
import {
  type TrackerTarget,
  engineOptionsFor,
  parseTrackerTargets,
} from "../../src/sync/targets.js";
import { type TrackerAdapter, UnsupportedOperationError } from "../../src/sync/tracker.js";
import { FakeGitHub } from "../support/fake-github.js";
import { FakeGitLab } from "../support/fake-gitlab.js";
import { FakeJira } from "../support/fake-jira.js";
import { FakeLinear } from "../support/fake-linear.js";

/** A clock that moves forward when the scheduler sleeps, so rate windows drain at once. */
function advancing() {
  let now = 0;
  return {
    now: () => now,
    sleep: async (ms: number) => {
      now += ms;
    },
  };
}

function target(config: Record<string, unknown>): TrackerTarget {
  const { targets, errors } = parseTrackerTargets({ t: config });
  const found = targets[0];
  if (!found) throw new Error(errors.map((e) => e.message).join("; "));
  return found;
}

/** Runs one target over several tags of one task store, the way `sync --all-tags` does. */
async function harness(makeAdapter: (target: TrackerTarget) => TrackerAdapter, config: object) {
  const t = target(config as Record<string, unknown>);
  const adapter = makeAdapter(t);
  const storePath = join(await mkdtemp(join(tmpdir(), "imperial-move-")), "tasks.json");
  const repo = (now = new Date("2026-12-09T08:00:00Z")) =>
    new FileTaskRepository({ storePath, now });
  let state: SyncState = emptySyncState();
  const run = async (tag: string, dryRun = false) => {
    const options = engineOptionsFor(t, tag);
    const result = await runSyncEngine({
      ...options,
      selector: options.selector as NonNullable<typeof options.selector>,
      adapter,
      repository: repo(),
      state,
      importRemote: false,
      dryRun,
      persist: async (next) => {
        state = next;
      },
    });
    state = result.state;
    return result;
  };
  const move = (id: number, from: string, to: string) =>
    repo().move(id, { tag: to }, { tag: from });
  return { adapter, repo, run, move, state: () => state };
}

function task(id: number): Task {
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

describe("tag moves with GitHub", () => {
  function github() {
    const fake = new FakeGitHub();
    const make = (t: TrackerTarget) =>
      new GitHubAdapter({
        client: new GitHubClient({
          token: "t",
          apiUrl: fake.apiUrl,
          fetch: fake.fetch,
          scheduler: createGitHubScheduler({ clock: advancing() }),
        }),
        target: t,
      });
    return { fake, make };
  }
  const config = {
    provider: "github",
    repo: "acme/app",
    tags: {
      master: { label: "ic:master" },
      auth: { label: "ic:auth" },
    },
  };

  it("relabels the issue and carries the binding, whichever tag syncs first", async () => {
    const { fake, make } = github();
    const h = await harness(make, config);
    await h.repo().create(task(1), { tag: "master" });
    await h.run("master");
    await h.move(1, "master", "auth");

    const old = await h.run("master");
    expect(old.plan).toEqual([expect.objectContaining({ action: "moved" })]);
    expect(old.plan[0]?.detail).toMatch(/moved to tag auth; it is re-scoped when that tag syncs/);
    expect(fake.get(1)?.labels).toContain("ic:master");

    const moved = await h.run("auth");
    expect(moved.errors).toBe(0);
    expect(moved.plan).toEqual([
      expect.objectContaining({ action: "moved", detail: "from tag master" }),
    ]);
    expect(fake.all()).toHaveLength(1);
    expect(fake.get(1)?.labels).toEqual(["priority:medium", "ic:auth"]);
    expect(h.state().bindings).toEqual([expect.objectContaining({ tag: "auth", state: "active" })]);

    // Both tags settle: no duplicate, no close, nothing left to do.
    expect((await h.run("master")).plan).toEqual([]);
    expect((await h.run("auth")).plan).toEqual([]);
  });

  it("keeps syncing the moved task's edits", async () => {
    const { fake, make } = github();
    const h = await harness(make, config);
    await h.repo().create(task(1), { tag: "master" });
    await h.run("master");
    await h.move(1, "master", "auth");
    await h.run("auth");
    await h
      .repo(new Date("2026-12-09T13:00:00Z"))
      .update(1, { title: "Renamed after the move" }, { tag: "auth" });

    expect((await h.run("auth")).plan).toEqual([
      expect.objectContaining({ action: "push", fields: ["title"] }),
    ]);
    expect(fake.get(1)?.title).toBe("Renamed after the move");
  });

  it("moves the binding but leaves the issue when the tracker cannot move it", async () => {
    const { fake, make } = github();
    // As for a move to another repo, which GitHubAdapter.moveScope refuses.
    const refusing = (t: TrackerTarget) =>
      Object.assign(make(t), {
        moveScope: async () => {
          throw new UnsupportedOperationError("github", "moving issues between repositories");
        },
      });
    const h = await harness(refusing, config);
    await h.repo().create(task(1), { tag: "master" });
    await h.run("master");
    await h.move(1, "master", "auth");

    const moved = await h.run("auth");

    expect(moved.errors).toBe(0);
    expect(moved.plan[0]?.detail).toMatch(
      /from tag master; github does not support moving issues between repositories, so the issue keeps its old scope/,
    );
    expect(fake.all()).toHaveLength(1);
    expect(fake.get(1)?.labels).toEqual(["ic:master", "priority:medium"]);
  });

  it("lets go of the issue when the task moves to a tag the target does not sync", async () => {
    const { fake, make } = github();
    const h = await harness(make, config);
    await h.repo().create(task(1), { tag: "master" });
    await h.run("master");
    await h.move(1, "master", "unmapped");

    const result = await h.run("master");

    expect(result.plan).toEqual([
      expect.objectContaining({
        action: "tombstone",
        detail: "task 1 moved to tag unmapped, which t does not sync",
      }),
    ]);
    expect(fake.get(1)?.state).toBe("open");
  });

  it("plans the move without writing on a dry run", async () => {
    const { fake, make } = github();
    const h = await harness(make, config);
    await h.repo().create(task(1), { tag: "master" });
    await h.run("master");
    await h.move(1, "master", "auth");

    const plan = await h.run("auth", true);

    expect(plan.plan).toEqual([
      expect.objectContaining({ action: "moved", detail: "from tag master" }),
    ]);
    expect(fake.get(1)?.labels).toEqual(["ic:master", "priority:medium"]);
    expect(h.state().bindings[0]?.tag).toBe("master");
  });
});

describe("tag moves in the other trackers", () => {
  it("GitLab swaps the label and sets the milestone", async () => {
    const fake = new FakeGitLab();
    const milestone = fake.addMilestone("v1.0");
    const h = await harness(
      (t) =>
        new GitLabAdapter({
          client: new GitLabClient({
            token: "t",
            apiUrl: fake.apiUrl,
            fetch: fake.fetch,
            scheduler: createGitLabScheduler({ clock: advancing() }),
          }),
          target: t,
        }),
      {
        provider: "gitlab",
        project: fake.project,
        tags: { master: { label: "ic::master" }, release: { milestone: "v1.0" } },
      },
    );
    await h.repo().create(task(1), { tag: "master" });
    await h.run("master");
    await h.move(1, "master", "release");

    expect((await h.run("release")).errors).toBe(0);

    expect(fake.get(1)?.milestone).toBe(milestone);
    expect(fake.get(1)?.labels).toEqual(["priority::medium"]);
    expect(fake.all()).toHaveLength(1);
  });

  it("Linear swaps the label for a project", async () => {
    const fake = new FakeLinear();
    const project = fake.addProject("Checkout v2");
    const h = await harness(
      (t) =>
        new LinearAdapter({
          client: new LinearClient({
            apiKey: "k",
            url: fake.url,
            fetch: fake.fetch,
            scheduler: createLinearScheduler({ clock: advancing() }),
          }),
          target: t,
        }),
      {
        provider: "linear",
        team: "ENG",
        tags: { master: { label: "ic:master" }, checkout: { project: "Checkout v2" } },
      },
    );
    await h.repo().create(task(1), { tag: "master" });
    await h.run("master");
    await h.move(1, "master", "checkout");

    expect((await h.run("checkout")).errors).toBe(0);

    expect(fake.all()).toHaveLength(1);
    expect(fake.all()[0]).toMatchObject({ labelIds: [], projectId: project });
  });

  it("Jira swaps the label for an epic", async () => {
    const fake = new FakeJira();
    fake.put({ key: "ICM-120", summary: "Auth v2", issueType: "Epic" });
    const h = await harness(
      (t) =>
        new JiraAdapter({
          client: new JiraClient({
            site: fake.site,
            email: "bot@example.com",
            token: "t",
            gateway: "site",
            fetch: fake.fetch,
            scheduler: new RequestScheduler({ clock: advancing() }),
          }),
          target: t,
          clock: { now: () => Date.now(), sleep: async () => undefined },
        }),
      {
        provider: "jira",
        site: fake.site,
        project: "ICM",
        tags: { master: { label: "ic-master" }, auth: { epic: "ICM-120" } },
      },
    );
    await h.repo().create(task(1), { tag: "master" });
    await h.run("master");
    await h.move(1, "master", "auth");

    expect((await h.run("auth")).errors).toBe(0);

    const issue = fake.all().find((i) => i.key !== "ICM-120");
    expect(issue?.fields.labels).not.toContain("ic-master");
    expect(issue?.fields.parent?.key).toBe("ICM-120");
    expect(fake.all()).toHaveLength(2);
  });
});

describe("sync --watch", () => {
  it("parses intervals and refuses ones that poll too hard", () => {
    expect(parseInterval(undefined)).toBe(300_000);
    expect(parseInterval("90")).toBe(90_000);
    expect(parseInterval("45s")).toBe(45_000);
    expect(parseInterval("5m")).toBe(300_000);
    expect(parseInterval("1.5h")).toBe(5_400_000);
    expect(() => parseInterval("10s")).toThrow(/at least 30s/);
    expect(() => parseInterval("soon")).toThrow(/like 30s, 5m or 1h/);
    expect(MIN_WATCH_INTERVAL_MS).toBe(30_000);
  });

  it("syncs every interval, reports a failed round and keeps going, and stops when aborted", async () => {
    const reports: string[] = [];
    const sleeps: number[] = [];
    const controller = new AbortController();
    let round = 0;
    const rounds = await watchTargetSync({
      target: "jira-main",
      interval: "2m",
      onRound: (report) => reports.push(report),
      signal: controller.signal,
      now: () => new Date("2026-12-09T10:00:00Z"),
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      run: async () => {
        round += 1;
        if (round === 2) throw new Error("Jira rate limit reached");
        if (round === 3) controller.abort();
        return `round ${round} up to date`;
      },
    });

    expect(rounds).toBe(3);
    expect(reports).toEqual([
      "[2026-12-09T10:00:00.000Z] round 1 up to date",
      "[2026-12-09T10:00:00.000Z] Sync failed: Jira rate limit reached",
      "[2026-12-09T10:00:00.000Z] round 3 up to date",
    ]);
    expect(sleeps).toEqual([120_000, 120_000, 120_000]);
  });
});
