import { readFile } from "node:fs/promises";
import { z } from "zod";
import { complexityLevelForScore } from "../analysis/assess.js";
import { SubtaskSchema, TaskComplexitySchema, TaskSchema } from "../schemas/index.js";
import {
  DEFAULT_TASK_TAG,
  type TaskStore,
  createTaskTagStore,
  validateTaskStore,
} from "./task-store.js";

// Keep upstream-only fields available even after native commands rewrite the store.
function keepExtras(
  row: Record<string, unknown> & { metadata?: Record<string, unknown> },
  fields: Record<string, unknown>,
) {
  const extras = Object.fromEntries(
    Object.entries(row).filter(([key]) => !Object.hasOwn(fields, key)),
  );
  if (!Object.keys(extras).length) return row;
  if (row.metadata && Object.hasOwn(row.metadata, "taskMaster")) {
    throw new Error("Cannot import extra fields into an occupied metadata.taskMaster field.");
  }
  const native = Object.fromEntries(
    Object.entries(row).filter(([key]) => Object.hasOwn(fields, key)),
  );
  return { ...native, metadata: { ...row.metadata, taskMaster: extras } };
}

const subtask = SubtaskSchema.extend({
  description: SubtaskSchema.shape.description.default(""),
  details: SubtaskSchema.shape.details.default(""),
})
  .passthrough()
  .transform((row) => SubtaskSchema.parse(keepExtras(row, SubtaskSchema.shape)));

const { complexity: _complexity, ...nativeFields } = TaskSchema.shape;
const task = TaskSchema.omit({ complexity: true })
  .extend({
    description: TaskSchema.shape.description.default(""),
    details: TaskSchema.shape.details.default(""),
    testStrategy: TaskSchema.shape.testStrategy.default(""),
    subtasks: z.array(subtask).default([]),
  })
  .passthrough()
  .transform((row) => {
    const native = TaskSchema.parse(keepExtras(row, nativeFields));
    if (typeof row.complexity === "number") {
      const converted = TaskComplexitySchema.safeParse({
        score: row.complexity,
        level: complexityLevelForScore(row.complexity),
        recommendedSubtasks: row.recommendedSubtasks,
        reasoning: typeof row.expansionPrompt === "string" ? row.expansionPrompt : "",
      });
      if (converted.success) native.complexity = converted.data;
    }
    return native;
  });

const bucket = z.object({
  tasks: z.array(task),
  metadata: z
    .object({
      description: z.string().optional(),
      created: z.string().datetime().optional(),
      updated: z.string().datetime().optional(),
    })
    .optional(),
});

export async function readTaskMasterStore(
  path: string,
  now?: Date,
  selectedTag?: string,
): Promise<TaskStore> {
  const raw: unknown = JSON.parse(await readFile(path, "utf8"));
  const tagged = Array.isArray(raw)
    ? { [DEFAULT_TASK_TAG]: { tasks: raw } }
    : raw && typeof raw === "object" && "tasks" in raw && Array.isArray(raw.tasks)
      ? { [DEFAULT_TASK_TAG]: raw }
      : raw;
  if (!tagged || typeof tagged !== "object" || !Object.keys(tagged).length) {
    throw new Error("Expected a Task Master task list or tagged store.");
  }
  if (selectedTag !== undefined && !Object.hasOwn(tagged, selectedTag)) {
    throw new Error(`Task Master tag "${selectedTag}" was not found in ${path}.`);
  }
  const store: TaskStore = Object.create(null);
  for (const [tag, data] of Object.entries(tagged)) {
    if (selectedTag !== undefined && tag !== selectedTag) continue;
    if (!tag || tag !== tag.trim() || Object.hasOwn(Object.prototype, tag)) {
      throw new Error(`Unsupported tag "${tag}".`);
    }
    const parsed = bucket.safeParse(data);
    if (!parsed.success)
      throw new Error(`Invalid Task Master tag "${tag}": ${parsed.error.message}`);
    const { tasks, metadata } = parsed.data;
    const entry = createTaskTagStore(tasks, { now });
    store[tag] = { ...entry, metadata: { ...entry.metadata, ...metadata } };
  }
  validateTaskStore(store);
  return store;
}
