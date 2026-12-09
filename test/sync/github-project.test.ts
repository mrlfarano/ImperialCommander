import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Task } from "../../src/schemas/index.js";
import { FileTaskRepository } from "../../src/storage/index.js";
import { runSyncEngine } from "../../src/sync/engine.js";
import { GitHubAdapter } from "../../src/sync/github/adapter.js";
import { GitHubClient } from "../../src/sync/github/client.js";
import { projectStatusConfig } from "../../src/sync/github/project.js";
import { RequestScheduler } from "../../src/sync/http/scheduler.js";
import { type SyncState, emptySyncState } from "../../src/sync/state.js";
import { type TrackerTarget, parseTrackerTargets } from "../../src/sync/targets.js";
import { FakeGitHub } from "../support/fake-github.js";
import { draft, runTrackerContract } from "../support/tracker-contract.js";

const FULL_BOARD = ["Backlog", "Todo", "In Progress", "In Review", "Done", "Won't Do"];

function makeTarget(overrides: Record<string, unknown> = {}): TrackerTarget {
  const { targets, errors } = parseTrackerTargets({
    gh: {
      provider: "github",
      repo: "acme/app",
      tags: { master: { label: "ic:master" } },
      options: { status: { via: "project", project: 7 } },
      ...overrides,
    },
  });
  const target = targets[0];
  if (!target) throw new Error(errors.map((e) => e.message).join("; "));
  return target;
}

function setup(
  board: Parameters<FakeGitHub["addProject"]>[0] | null = {
    owner: "acme",
    number: 7,
    options: FULL_BOARD,
  },
  targetOverrides: Record<string, unknown> = {},
) {
  const github = new FakeGitHub({ pageSize: 2 });
  if (board) github.addProject(board);
  let now = 0;
  const client = new GitHubClient({
    token: "t",
    apiUrl: github.apiUrl,
    fetch: github.fetch,
    scheduler: new RequestScheduler({
      clock: {
        now: () => now,
        sleep: async (ms) => {
          now += ms;
        },
      },
    }),
  });
  const adapter = new GitHubAdapter({ client, target: makeTarget(targetOverrides) });
  return { github, adapter };
}

describe("projectStatusConfig", () => {
  it("defaults the owner to the repo owner and the field to Status", () => {
    expect(projectStatusConfig({ status: { via: "project", project: 12 } }, "acme/app")).toEqual({
      project: 12,
      owner: "acme",
      field: "Status",
    });
    expect(
      projectStatusConfig(
        { status: { via: "project", project: "3", owner: "me", field: "Stage" } },
        "a/b",
      ),
    ).toEqual({ project: 3, owner: "me", field: "Stage" });
  });

  it("means label mode when unset or labels, and rejects nonsense", () => {
    expect(projectStatusConfig({}, "a/b")).toBeUndefined();
    expect(projectStatusConfig({ status: { via: "labels" } }, "a/b")).toBeUndefined();
    expect(() => projectStatusConfig({ status: { via: "board" } }, "a/b")).toThrow(
      /labels" or "project/,
    );
    expect(() => projectStatusConfig({ status: { via: "project" } }, "a/b")).toThrow(
      /project number/,
    );
    expect(() => projectStatusConfig({ status: "project" }, "a/b")).toThrow(/must be an object/);
  });
});

runTrackerContract("github with a Projects v2 status field (fake)", async () => {
  const { adapter } = setup();
  return { adapter, selector: { label: "ic:contract" } };
});

describe("GitHub Projects v2 status", () => {
  it("puts new issues on the board with the status's option, and no status labels", async () => {
    const { github, adapter } = setup();
    const scope = await adapter.resolveScope({ label: "ic:master" });

    const review = await adapter.create(scope, draft({ status: "review" }));
    const done = await adapter.create(scope, draft({ status: "done" }));

    expect(github.projectOption(1)).toBe("In Review");
    expect(github.get(1)?.labels.some((l) => l.startsWith("status:"))).toBe(false);
    expect(review).toMatchObject({ status: "review", nativeStatus: "open:project:In Review" });
    expect(github.projectOption(2)).toBe("Done");
    expect(github.get(2)).toMatchObject({ state: "closed", state_reason: "completed" });
    expect(done.status).toBe("done");
  });

  it("uses statusMap for option names, and says which options exist when one is missing", async () => {
    const custom = setup(
      { owner: "acme", number: 7, options: ["Todo", "QA", "Shipped"] },
      { statusMap: { review: "QA", done: "Shipped" } },
    );
    const scope = await custom.adapter.resolveScope({ label: "ic:master" });
    const created = await custom.adapter.create(scope, draft({ status: "review" }));
    expect(custom.github.projectOption(1)).toBe("QA");
    await custom.adapter.update(created, { status: "done" });
    expect(custom.github.projectOption(1)).toBe("Shipped");

    const broken = setup(
      { owner: "acme", number: 7, options: ["Todo"] },
      { statusMap: { review: "QA" } },
    );
    const brokenScope = await broken.adapter.resolveScope({ label: "ic:master" });
    await expect(broken.adapter.create(brokenScope, draft({ status: "review" }))).rejects.toThrow(
      /no option "QA".*Options: Todo/,
    );
  });

  it("finds a user-owned project, and explains a missing project or field", async () => {
    const user = setup({ owner: "acme", number: 7, ownerType: "user", options: FULL_BOARD });
    await expect(user.adapter.resolveScope({ label: "ic:master" })).resolves.toBeDefined();

    const missing = setup(null);
    await expect(missing.adapter.resolveScope({ label: "ic:master" })).rejects.toThrow(
      /project acme\/7 was not found.*"project" scope/,
    );

    const wrongField = setup({ owner: "acme", number: 7, field: "Stage" });
    await expect(wrongField.adapter.resolveScope({ label: "ic:master" })).rejects.toThrow(
      /no single-select field "Status" \(have: Stage\)/,
    );
  });

  it("reports the board's options as statuses for setup", async () => {
    const { adapter } = setup();
    const snap = await adapter.discover();
    expect(snap.statuses).toEqual([
      { name: "Backlog", category: "new", maps: "deferred" },
      { name: "Todo", category: "new", maps: "pending" },
      { name: "In Progress", category: "indeterminate", maps: "in-progress" },
      { name: "In Review", category: "indeterminate", maps: "review" },
      { name: "Done", category: "done", maps: "done" },
      { name: "Won't Do", category: "done", maps: "cancelled" },
    ]);
  });
});

describe("GitHub Projects v2 status through the engine", () => {
  it("pulls a card moved on the board even though the issue itself did not change", async () => {
    const h = await engineHarness();
    await h.repo().create(localTask(1));
    await h.run();
    await h.run();
    await h.run(); // settled: the issue listing now answers 304

    const issueTime = h.github.get(1)?.updated;
    h.github.moveCard(1, "In Progress");
    expect(h.github.get(1)?.updated).toBe(issueTime);

    const result = await h.run();

    expect(result.plan.map((p) => p.action)).toEqual(["pull"]);
    expect((await h.task(1)).status).toBe("in-progress");
    expect((await h.run()).plan).toEqual([]);
  });

  it("keeps a status the board has no option for, without flip-flopping", async () => {
    const h = await engineHarness({
      owner: "acme",
      number: 7,
      options: ["Todo", "In Progress", "Done"],
    });
    await h.repo().create({ ...localTask(1), status: "review" });
    await h.run();

    expect(h.github.onProject(1)).toBe(true);
    expect(h.github.projectOption(1)).toBeUndefined();
    expect((await h.run()).plan).toEqual([]);
    expect((await h.task(1)).status).toBe("review");
  });
});

async function engineHarness(board?: Parameters<FakeGitHub["addProject"]>[0]) {
  const { github, adapter } = setup(board);
  const storePath = join(await mkdtemp(join(tmpdir(), "imperial-gh-project-")), "tasks.json");
  const repo = () => new FileTaskRepository({ storePath, now: new Date("2026-12-09T08:00:00Z") });
  let state: SyncState = emptySyncState();
  const run = async () => {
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
    });
    state = result.state;
    return result;
  };
  const task = async (id: number) =>
    (await repo().findAll({ tag: "master" })).find((t) => t.id === id) as Task;
  return { github, adapter, repo, run, task };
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
