import { mkdir, mkdtemp, readFile, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProgram } from "../../src/cli/program.js";
import { runInitCommand } from "../../src/commands/init.js";
import { loadTaskStore, resolveTaskStorePath } from "../../src/storage/task-store.js";

const task = {
  id: "1",
  title: "Plan",
  status: "pending",
  priority: "high",
  complexity: 2,
  recommendedSubtasks: 0,
  subtasks: [{ id: 1, title: "Draft", status: "done", testStrategy: "review" }],
};

describe("Task Master onboarding", () => {
  let projectRoot: string;
  let path: string;
  beforeEach(async () => {
    projectRoot = await mkdtemp(join(tmpdir(), "impcom-import-"));
    const dir = join(projectRoot, ".taskmaster/tasks");
    await mkdir(dir, { recursive: true });
    path = join(dir, "tasks.json");
  });

  it("imports every tag and keeps upstream IDs and extras through a CLI write", async () => {
    const input = JSON.stringify({ master: { tasks: [task] }, feature: { tasks: [] } });
    await writeFile(path, input);
    const options = { projectRoot, minimal: true, fromTaskMaster: true };
    await runInitCommand({ ...options, dryRun: true });
    expect(await readdir(projectRoot)).toEqual([".taskmaster"]);
    await runInitCommand(options);
    expect(await readdir(projectRoot)).toEqual(expect.not.arrayContaining(["README.md"]));
    const file = resolveTaskStorePath({ projectRoot });
    await createProgram().parseAsync(
      ["--file", file, "add-task", "--no-ai", "--title", "Build", "--description", "Implement"],
      { from: "user" },
    );
    const { store } = await loadTaskStore({ projectRoot });
    expect(store.feature.tasks).toEqual([]);
    expect(store.master.tasks[0]).toMatchObject({
      id: "1",
      complexity: { recommendedSubtasks: 0 },
      subtasks: [{ id: 1, metadata: { taskMaster: { testStrategy: "review" } } }],
    });
    expect(store.master.tasks[1].id).toBe(2);
    expect(store.master.tasks[1].complexity).toBeUndefined();
    const saved = await readFile(file, "utf8");
    await expect(runInitCommand(options)).rejects.toThrow(/already exists/);
    expect(await readFile(file, "utf8")).toBe(saved);
    expect(await readFile(path, "utf8")).toBe(input);
  });

  it.each([[task], { tasks: [task] }].map((input) => [input]))(
    "imports a legacy list into master",
    async (input) => {
      await writeFile(path, JSON.stringify(input));
      await runInitCommand({ projectRoot, fromTaskMaster: path });
      expect((await loadTaskStore({ projectRoot })).store.master.tasks).toHaveLength(1);
    },
  );

  it("rejects tags that cannot be selected by name", async () => {
    await writeFile(path, JSON.stringify({ " release ": { tasks: [task] } }));
    await expect(runInitCommand({ projectRoot, fromTaskMaster: true })).rejects.toThrow(
      /Unsupported tag/,
    );
    expect(await readdir(projectRoot)).toEqual([".taskmaster"]);
  });

  it("rejects an invalid second tag before creating project files", async () => {
    await writeFile(
      path,
      JSON.stringify({
        master: { tasks: [task] },
        broken: { tasks: [{ ...task, dependencies: [9] }] },
      }),
    );
    await expect(runInitCommand({ projectRoot, fromTaskMaster: true })).rejects.toThrow(
      /broken.*unknown dependency/,
    );
    expect(await readdir(projectRoot)).toEqual([".taskmaster"]);
    await expect(
      runInitCommand({ projectRoot, fromTaskMaster: true, importTag: "missing" }),
    ).rejects.toThrow(/was not found/);
    await runInitCommand({ projectRoot, fromTaskMaster: true, importTag: "master" });
    expect(Object.keys((await loadTaskStore({ projectRoot })).store)).toEqual(["master"]);
  });
});
