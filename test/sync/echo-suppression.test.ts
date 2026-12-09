import { chmod, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig } from "../../src/config/config-manager.js";
import { readHistory } from "../../src/history/audit-log.js";
import type { Task } from "../../src/schemas/index.js";
import {
  FileTaskRepository,
  type StorageChangeEvent,
  onStorageChange,
} from "../../src/storage/index.js";
import { flushHermesKanbanAutoSyncs } from "../../src/sync/auto-sync.js";
import { runSyncEngine } from "../../src/sync/engine.js";
import { emptySyncState } from "../../src/sync/state.js";
import { FakeTracker } from "../support/fake-tracker.js";

describe("echo suppression", () => {
  const unsubscribers: Array<() => void> = [];
  afterEach(() => {
    for (const off of unsubscribers.splice(0)) off();
  });

  function capture(): StorageChangeEvent[] {
    const events: StorageChangeEvent[] = [];
    unsubscribers.push(onStorageChange((event) => void events.push(event)));
    return events;
  }

  it("tags repository writes with their source, defaulting to repository", async () => {
    const storePath = join(await mkdtemp(join(tmpdir(), "imperial-echo-")), "tasks.json");
    const repo = new FileTaskRepository({ storePath, currentTag: "master" });
    const events = capture();

    await repo.create(task(1));
    await repo.create(task(2), { source: "sync" });
    await repo.update(1, { title: "x" }, { source: "sync" });
    await repo.delete(2, { source: "sync" });
    await repo.move(1, { tag: "other" }, { source: "sync" });

    expect(events.map((e) => [e.operation, e.source])).toEqual([
      ["task.created", "repository"],
      ["task.created", "sync"],
      ["task.updated", "sync"],
      ["task.removed", "sync"],
      ["task.moved", "sync"],
    ]);
    // History keeps sync writes, so `impcom undo` can still revert a pulled change.
    const history = await readHistory({ storePath });
    expect(history.map((entry) => entry.source)).toContain("sync");
  });

  it("auto-sync ignores writes made by sync, but still runs for user writes", async () => {
    const { projectRoot, logPath } = await hermesProject();
    const repo = new FileTaskRepository({ projectRoot });

    await repo.create(task(1), { source: "sync" });
    await flushHermesKanbanAutoSyncs();
    await expect(readFile(logPath, "utf8")).rejects.toMatchObject({ code: "ENOENT" });

    await repo.update(1, { title: "User edit" });
    await flushHermesKanbanAutoSyncs();
    await expect(readFile(logPath, "utf8")).resolves.toContain("kanban");
  });

  it("every task write the engine makes is tagged as sync", async () => {
    const storePath = join(await mkdtemp(join(tmpdir(), "imperial-echo-engine-")), "tasks.json");
    const repo = new FileTaskRepository({ storePath, currentTag: "master" });
    await repo.create(task(1));
    await repo.create(task(2));
    const fake = new FakeTracker();
    let state = emptySyncState();
    let seq = 0;
    const run = async () => {
      const result = await runSyncEngine({
        target: "fake",
        tag: "master",
        selector: { label: "ic" },
        adapter: fake,
        repository: repo,
        state,
        generateSyncId: () => `sid-${++seq}`,
      });
      state = result.state;
      return result;
    };
    await run(); // creates; assigns sync ids
    const one = fake.all().find((i) => i.syncId === "sid-1");
    const two = fake.all().find((i) => i.syncId === "sid-2");
    fake.remoteEdit(one?.externalId as string, { title: "Pulled" }); // pull
    fake.archive(two?.externalId as string); // cancel
    fake.seedRemote(
      { label: "ic" },
      {
        title: "Imported",
        description: "",
        status: "pending",
        priority: null,
        blockedBy: [],
      },
    ); // import

    const events = capture();
    const result = await run();

    expect(result.errors).toBe(0);
    expect(events.length).toBeGreaterThanOrEqual(3);
    expect(events.every((event) => event.source === "sync")).toBe(true);
  });
});

async function hermesProject(): Promise<{ projectRoot: string; logPath: string }> {
  const projectRoot = await mkdtemp(join(tmpdir(), "imperial-echo-hermes-"));
  const configDir = join(projectRoot, ".imperial-commander");
  const logPath = join(projectRoot, "hermes-calls.ndjson");
  const fakeHermes = join(projectRoot, "fake-hermes.mjs");
  await mkdir(configDir, { recursive: true });
  await writeFile(
    join(configDir, "config.json"),
    `${JSON.stringify({
      ...defaultConfig,
      integrations: {
        hermesKanban: {
          enabled: true,
          board: "echo",
          scope: "open",
          autoSync: true,
          assignee: null,
          goal: false,
          hermesCommand: fakeHermes,
        },
      },
    })}\n`,
    "utf8",
  );
  await writeFile(
    fakeHermes,
    `#!/usr/bin/env node\nimport { appendFileSync } from "node:fs";\nconst args = process.argv.slice(2);\nappendFileSync(${JSON.stringify(logPath)}, JSON.stringify(args) + "\\n");\nconst joined = args.join(" ");\nif (joined === "kanban boards list --json") console.log(JSON.stringify([{ slug: "echo" }]));\nelse if (joined === "kanban --board echo list --json --archived") console.log(JSON.stringify([]));\nelse if (joined.includes("create")) console.log(JSON.stringify({ id: "t_1" }));\nelse console.log("ok");\n`,
    "utf8",
  );
  await chmod(fakeHermes, 0o755);
  return { projectRoot, logPath };
}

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
