import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Subtask, Task } from "../../src/schemas/index.js";
import { FileTaskRepository } from "../../src/storage/index.js";
import { runSyncEngine } from "../../src/sync/engine.js";
import { GitHubAdapter } from "../../src/sync/github/adapter.js";
import { GitHubClient, createGitHubScheduler } from "../../src/sync/github/client.js";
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
import type { TrackerAdapter } from "../../src/sync/tracker.js";
import { FakeGitHub } from "../support/fake-github.js";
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

/** One target, the master tag, one task store. */
async function harness(makeAdapter: (target: TrackerTarget) => TrackerAdapter, config: object) {
  const t = target(config as Record<string, unknown>);
  const adapter = makeAdapter(t);
  const storePath = join(await mkdtemp(join(tmpdir(), "imperial-subtasks-")), "tasks.json");
  const repo = (now = new Date("2026-12-09T08:00:00Z")) =>
    new FileTaskRepository({ storePath, now });
  let state: SyncState = emptySyncState();
  const run = async (opts: { dryRun?: boolean; importRemote?: boolean } = {}) => {
    const options = engineOptionsFor(t, "master");
    const result = await runSyncEngine({
      ...options,
      selector: options.selector as NonNullable<typeof options.selector>,
      adapter,
      // A later clock than the store's, so a write that stamps updatedAt would show.
      repository: repo(new Date("2026-12-09T09:30:00Z")),
      state,
      importRemote: opts.importRemote ?? false,
      dryRun: opts.dryRun ?? false,
      persist: async (next) => {
        state = next;
      },
    });
    state = result.state;
    return result;
  };
  const load = async (id = 1) => (await repo().findById(id, { tag: "master" })) as Task;
  return { adapter, repo, run, load, state: () => state };
}

function subtask(id: number, title = `Sub ${id}`): Subtask {
  return { id, title, description: "", details: "", status: "pending", dependencies: [] };
}

function task(id: number, subtasks: Subtask[] = []): Task {
  return {
    id,
    title: `Task ${id}`,
    description: "Description",
    details: "",
    testStrategy: "",
    status: "pending",
    priority: "medium",
    dependencies: [],
    subtasks,
  };
}

describe("native subtasks in Jira", () => {
  function jira() {
    const fake = new FakeJira();
    const make = (t: TrackerTarget) =>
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
      });
    const config = {
      provider: "jira",
      site: fake.site,
      project: "ICM",
      tags: { master: { label: "ic-master" } },
    };
    const parentKey = () => fake.all().find((i) => !i.fields.issuetype?.subtask)?.key as string;
    const children = () => fake.all().filter((i) => i.fields.issuetype?.subtask);
    return { fake, make, config, parentKey, children };
  }

  it("creates each subtask as a sub-task of its task's issue, once", async () => {
    const { fake, make, config, parentKey, children } = jira();
    const h = await harness(make, config);
    await h.repo().create(task(1, [subtask(1, "Write schema"), subtask(2, "Wire it up")]), {
      tag: "master",
    });

    const first = await h.run();
    expect(first.errors).toBe(0);
    expect(first.plan.map((p) => [p.action, p.taskId])).toEqual([
      ["create", "1"],
      ["create", "1.1"],
      ["create", "1.2"],
    ]);
    expect(children().map((c) => [c.fields.summary, c.fields.parent?.key])).toEqual([
      ["Write schema", parentKey()],
      ["Wire it up", parentKey()],
    ]);
    expect(fake.get(children()[0]?.key as string)?.issueType).toBe("Sub-task");
    expect(children()[0]?.fields.labels).toContain("ic-master");

    // The sync ids live on the subtasks, and the parent was not touched as an edit.
    const stored = await h.load();
    expect(stored.subtasks.map((s) => typeof s.metadata?.syncId)).toEqual(["string", "string"]);
    expect(
      h
        .state()
        .bindings.map((b) => b.taskId)
        .sort(),
    ).toEqual(["1", "1.1", "1.2"]);

    const second = await h.run();
    expect(second.plan).toEqual([]);
    expect(fake.all()).toHaveLength(3);
  });

  it("pulls a person's edit of a sub-task into the subtask, and pushes local ones", async () => {
    const { fake, make, config, children } = jira();
    const h = await harness(make, config);
    await h.repo().create(task(1, [subtask(1)]), { tag: "master" });
    await h.run();
    const childKey = children()[0]?.key as string;
    const parentUpdated = (await h.load()).updatedAt;

    fake.edit(childKey, { summary: "Sub 1, renamed", status: { name: "Done", category: "done" } });
    const pulled = await h.run();
    expect(pulled.errors).toBe(0);
    expect(pulled.plan).toEqual([expect.objectContaining({ action: "pull", taskId: "1.1" })]);
    const after = await h.load();
    expect(after.subtasks[0]).toMatchObject({ title: "Sub 1, renamed", status: "done" });
    expect(after.updatedAt).toBe(parentUpdated);

    const stored = await h.load();
    await h
      .repo(new Date("2026-12-09T12:00:00Z"))
      .update(
        1,
        { subtasks: stored.subtasks.map((s) => ({ ...s, status: "in-progress" as const })) },
        { tag: "master" },
      );
    const pushed = await h.run();
    expect(pushed.errors).toBe(0);
    expect(pushed.plan).toContainEqual(expect.objectContaining({ action: "push", taskId: "1.1" }));
    expect(fake.get(childKey)?.fields.status?.name).toBe("In Progress");
  });

  it("closes a sub-task when its subtask is deleted locally", async () => {
    const { fake, make, config, children } = jira();
    const h = await harness(make, config);
    await h.repo().create(task(1, [subtask(1), subtask(2)]), { tag: "master" });
    await h.run();
    const gone = children().find((c) => c.fields.summary === "Sub 2")?.key as string;

    const stored = await h.load();
    await h.repo().update(1, { subtasks: stored.subtasks.slice(0, 1) }, { tag: "master" });
    const result = await h.run();

    expect(result.errors).toBe(0);
    expect(result.plan).toContainEqual(expect.objectContaining({ action: "close" }));
    expect(fake.get(gone)?.fields.status?.statusCategory?.key).toBe("done");
    expect(h.state().bindings.find((b) => b.taskId === "1.2")?.state).toBe("tombstoned");
  });

  it("imports a sub-task a person adds under a synced issue as a subtask", async () => {
    const { fake, make, config, parentKey } = jira();
    const h = await harness(make, config);
    await h.repo().create(task(1, [subtask(1)]), { tag: "master" });
    await h.run();

    fake.put({
      key: "ICM-90",
      summary: "Found while testing",
      issueType: "Sub-task",
      parent: parentKey(),
      labels: ["ic-master"],
    });
    const result = await h.run({ importRemote: true });

    expect(result.errors).toBe(0);
    expect(result.plan).toEqual([
      expect.objectContaining({
        action: "import",
        taskId: "1.2",
        externalKey: "ICM-90",
        detail: "subtask of task 1",
      }),
    ]);
    const stored = await h.load();
    expect(stored.subtasks.map((s) => s.title)).toEqual(["Sub 1", "Found while testing"]);
    expect((await h.repo().findAll({ tag: "master" })).map((t) => t.id)).toEqual([1]);
    expect((await h.run({ importRemote: true })).plan).toEqual([]);
  });

  it("keeps sub-tasks out of task dependencies", async () => {
    const { fake, make, config, parentKey, children } = jira();
    const h = await harness(make, config);
    await h.repo().create(task(1, [subtask(1)]), { tag: "master" });
    await h.run();

    fake.addBlock(children()[0]?.key as string, parentKey());
    // A link to the task's own sub-task is not a blocker: no pull, no suggestion, no removal.
    expect((await h.run()).plan).toEqual([]);
    expect((await h.run()).plan).toEqual([]);

    expect((await h.load()).dependencies).toEqual([]);
    expect(fake.linkList()).toHaveLength(1);
  });

  it("writes nothing in a dry run", async () => {
    const { fake, make, config } = jira();
    const h = await harness(make, config);
    await h.repo().create(task(1, [subtask(1)]), { tag: "master" });

    const result = await h.run({ dryRun: true });

    expect(result.plan.map((p) => [p.action, p.taskId])).toEqual([
      ["create", "1"],
      ["create", "1.1"],
    ]);
    expect(fake.all()).toEqual([]);
    expect((await h.load()).subtasks[0]?.metadata).toBeUndefined();
  });

  it("holds a subtask back until its task has an issue", async () => {
    const { fake, make, config } = jira();
    const h = await harness(make, config);
    await h.repo().create(task(1, [subtask(1)]), { tag: "master" });
    fake.failNextCreate("reject");

    const first = await h.run();
    expect(first.plan).toContainEqual(
      expect.objectContaining({
        action: "error",
        taskId: "1.1",
        detail: expect.stringMatching(/task 1 has no issue yet, so its subtask waits/),
      }),
    );
    expect(fake.all()).toEqual([]);

    const second = await h.run();
    expect(second.errors).toBe(0);
    expect(fake.all()).toHaveLength(2);
  });
});

describe("native subtasks in Linear", () => {
  function linear() {
    const fake = new FakeLinear();
    const make = (t: TrackerTarget) =>
      new LinearAdapter({
        client: new LinearClient({
          apiKey: "k",
          url: fake.url,
          fetch: fake.fetch,
          scheduler: createLinearScheduler({ clock: advancing() }),
        }),
        target: t,
      });
    const config = { provider: "linear", team: "ENG", tags: { master: { label: "ic:master" } } };
    return { fake, make, config };
  }

  it("creates the subtask as a child issue and reads it back as one", async () => {
    const { fake, make, config } = linear();
    const h = await harness(make, config);
    await h.repo().create(task(1, [subtask(1)]), { tag: "master" });

    expect((await h.run()).errors).toBe(0);

    const parent = fake.all().find((i) => !i.parentId);
    const child = fake.all().find((i) => i.parentId);
    expect(child).toMatchObject({ title: "Sub 1", parentId: parent?.id });
    expect((await h.run()).plan).toEqual([]);
  });

  it("imports a child a person adds as a subtask", async () => {
    const { fake, make, config } = linear();
    const h = await harness(make, config);
    await h.repo().create(task(1), { tag: "master" });
    await h.run();
    const parent = fake.all()[0];

    fake.seed({ title: "Edge case", labels: ["ic:master"], parentId: parent?.id });
    const result = await h.run({ importRemote: true });

    expect(result.plan).toEqual([
      expect.objectContaining({ action: "import", taskId: "1.1", detail: "subtask of task 1" }),
    ]);
    expect((await h.load()).subtasks.map((s) => s.title)).toEqual(["Edge case"]);
  });
});

describe("sub-issues in GitHub", () => {
  function github(options: { noSubIssues?: boolean } = {}) {
    const fake = new FakeGitHub(options);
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
    const config = {
      provider: "github",
      repo: "acme/app",
      tags: { master: { label: "ic:master" } },
    };
    return { fake, make, config };
  }

  it("hangs each subtask's issue under its task's issue", async () => {
    const { fake, make, config } = github();
    const h = await harness(make, config);
    await h.repo().create(task(1, [subtask(1), subtask(2)]), { tag: "master" });

    expect((await h.run()).errors).toBe(0);

    expect(fake.all().map((i) => [i.title, fake.parentOf(i.number)])).toEqual([
      ["Task 1", undefined],
      ["Sub 1", 1],
      ["Sub 2", 1],
    ]);
    expect((await h.run()).plan).toEqual([]);
  });

  it("still creates the issues where sub-issues do not exist, and stops asking", async () => {
    const { fake, make, config } = github({ noSubIssues: true });
    const h = await harness(make, config);
    await h.repo().create(task(1, [subtask(1), subtask(2)]), { tag: "master" });

    const result = await h.run();

    expect(result.errors).toBe(0);
    expect(fake.all()).toHaveLength(3);
    expect(fake.requests.filter((r) => r.path.endsWith("/sub_issues"))).toHaveLength(1);
  });
});
