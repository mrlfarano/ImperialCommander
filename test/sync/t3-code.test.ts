import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { syncCommand } from "../../src/commands/sync.js";
import type { Task } from "../../src/schemas/index.js";
import { FileTaskRepository } from "../../src/storage/index.js";
import { type SyncCommandRunner, runExternalSync } from "../../src/sync/sync.js";

describe("T3 Code sync", () => {
  let root: string;
  let storePath: string;
  let repository: FileTaskRepository;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "imperial-t3-code-"));
    storePath = join(root, "tasks.json");
    repository = new FileTaskRepository({ storePath });
    await repository.create(task(1, { status: "done" }));
    await repository.create(task(2, { dependencies: [1] }));
    await repository.create(task(3, { dependencies: [2] }));
  });

  it("launches a thread only for ready tasks and records the mapping", async () => {
    const calls: string[][] = [];
    const commandRunner: SyncCommandRunner = async (command, args) => {
      calls.push([command, ...args]);
      return result(JSON.stringify({ threadId: "thr_2" }));
    };

    const syncResult = await runExternalSync(repository, {
      provider: "t3-code",
      projectRoot: root,
      dryRun: false,
      worktreeBase: "main",
      t3Provider: "claudeAgent",
      t3Model: "claude-opus-5-5",
      commandRunner,
    });

    expect(syncResult).toMatchObject({ provider: "t3-code", pushed: 1, linked: 0 });
    expect(calls).toHaveLength(1);
    const [command, sub, start, project, prompt, ...flags] = calls[0];
    expect([command, sub, start, project]).toEqual(["t3", "thread", "start", root]);
    expect(prompt).toContain("Imperial Commander task 2");
    expect(prompt).toContain("set-status 2 done");
    expect(flags).toEqual([
      "--title",
      "IC#2 — Task 2",
      "--worktree",
      "main",
      "--provider",
      "claudeAgent",
      "--model",
      "claude-opus-5-5",
      "--json",
    ]);

    const mappings = JSON.parse(
      await readFile(join(root, ".imperial-commander", "sync-mappings.json"), "utf8"),
    );
    expect(mappings).toEqual([
      expect.objectContaining({ provider: "t3-code", taskId: "2", externalId: "thr_2" }),
    ]);
  });

  it("does not launch a second thread for an already-synced task", async () => {
    const commandRunner: SyncCommandRunner = async () => result(JSON.stringify({ id: "thr_2" }));
    const options = {
      provider: "t3-code" as const,
      projectRoot: root,
      dryRun: false,
      commandRunner,
    };
    await runExternalSync(repository, options);

    const calls: string[][] = [];
    const again = await runExternalSync(repository, {
      ...options,
      commandRunner: async (command, args) => {
        calls.push([command, ...args]);
        return result("{}");
      },
    });

    expect(calls).toEqual([]);
    expect(again.mappings).toEqual([expect.objectContaining({ taskId: "2", externalId: "thr_2" })]);
  });

  it("accepts a bare thread id when --json output is not structured", async () => {
    const out = await runExternalSync(repository, {
      provider: "t3-code",
      projectRoot: root,
      dryRun: false,
      commandRunner: async () => result("thr_bare\n"),
    });
    expect(out.mappings[0]?.externalId).toBe("thr_bare");
  });

  it("is a dry run by default and never invokes t3", async () => {
    const out = await syncCommand({
      file: storePath,
      provider: "t3-code",
      projectRoot: root,
      json: true,
      commandRunner: async () => {
        throw new Error("t3 must not be invoked during a dry run");
      },
    });
    expect(out).toContain('"dryRun": true');
    expect(out).toContain('"pushed": 1');
  });

  it("surfaces CLI failures", async () => {
    await expect(
      runExternalSync(repository, {
        provider: "t3-code",
        projectRoot: root,
        dryRun: false,
        commandRunner: async () => ({ exitCode: 1, stdout: "", stderr: "not logged in" }),
      }),
    ).rejects.toThrow(/not logged in/);
  });
});

function result(stdout: string, exitCode = 0) {
  return { exitCode, stdout, stderr: "" };
}

function task(id: number, overrides: Partial<Task> = {}): Task {
  return {
    id,
    title: `Task ${id}`,
    description: "Description",
    details: "Details",
    testStrategy: "Test strategy",
    status: "pending",
    priority: "medium",
    dependencies: [],
    subtasks: [],
    ...overrides,
  };
}
