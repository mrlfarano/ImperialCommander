import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { type ProjectPathOptions, resolveProjectConfigDir } from "../config/paths.js";
import type { Task } from "../schemas/index.js";
import { isDependencySatisfiedStatus } from "../schemas/status.js";
import { DEFAULT_TASK_TAG, type TaskRepository } from "../storage/index.js";
import {
  type SyncAdapterOptions,
  type SyncCommandRunner,
  type SyncProviderName,
  type SyncScope,
  createSyncAdapter,
  filterTasksForSync,
} from "./adapters.js";

export type { SyncCommandRunner, SyncProviderName, SyncScope } from "./adapters.js";

export interface SyncOptions extends ProjectPathOptions, SyncAdapterOptions {
  provider: SyncProviderName;
  tag?: string;
  dryRun?: boolean;
  mappingPath?: string;
}

export interface SyncMapping {
  provider: SyncProviderName;
  taskId: string;
  /** Task ids are scoped per tag; legacy mappings without a tag belong to the default tag. */
  tag?: string;
  externalId: string;
  url?: string;
  lastSyncedAt: string;
}

export interface SyncResult {
  provider: SyncProviderName;
  dryRun: boolean;
  pushed: number;
  pulled: number;
  linked: number;
  mappings: SyncMapping[];
}

export async function runExternalSync(
  repository: TaskRepository,
  options: SyncOptions,
): Promise<SyncResult> {
  const tag = options.tag ?? DEFAULT_TASK_TAG;
  const existing = await readMappings(options);
  const knownMappings = new Map(
    existing
      .filter(
        (mapping) =>
          mapping.provider === options.provider &&
          (mapping.tag ?? DEFAULT_TASK_TAG) === tag &&
          // Never trust placeholder ids left by a dry run.
          !mapping.externalId.startsWith("dryrun-"),
      )
      .map((mapping) => [mapping.taskId, mapping.externalId] as const),
  );
  const adapter = createSyncAdapter(options.provider, { ...options, knownMappings });
  const scope = options.scope ?? defaultScopeFor(options.provider);
  const allTasks = await repository.findAll({ tag: options.tag });
  let tasks = filterTasksForSync(allTasks, scope);
  if (options.provider === "t3-code") {
    tasks = filterLaunchableTasks(tasks, allTasks, knownMappings);
  }
  const mappings = [...existing];
  const now = new Date().toISOString();
  const taskIdToExternalId = new Map<string, string>();
  // Only a real run (adapter.dryRun === false) may touch the mapping file.
  const persist = !adapter.dryRun;
  let linked = 0;
  let pulled: unknown[] = [];

  try {
    for (const task of tasks) {
      const item = await adapter.push(task);
      const taskId = String(task.id);
      taskIdToExternalId.set(taskId, item.externalId);
      const next: SyncMapping = {
        provider: options.provider,
        taskId,
        tag,
        externalId: item.externalId,
        url: item.url,
        lastSyncedAt: now,
      };
      const index = mappings.findIndex(
        (mapping) =>
          mapping.provider === next.provider &&
          mapping.taskId === next.taskId &&
          (mapping.tag ?? DEFAULT_TASK_TAG) === tag,
      );

      if (index === -1) {
        mappings.push(next);
      } else {
        mappings[index] = next;
      }
    }

    linked = (await adapter.linkDependencies?.(tasks, taskIdToExternalId)) ?? 0;
    pulled = await adapter.pull();
  } finally {
    // Persist even when a later push fails: earlier pushes may have launched live work.
    if (persist) {
      await writeMappings(mappings, options);
    }
  }

  return {
    provider: options.provider,
    dryRun: adapter.dryRun,
    pushed: tasks.length,
    pulled: pulled.length,
    linked,
    mappings,
  };
}

/**
 * t3-code launches a live agent per task, so only never-started work goes out:
 * pending tasks whose dependencies are all done (cancelled does not unblock), plus
 * tasks that already have a thread (returned as no-op mappings).
 */
function filterLaunchableTasks(
  tasks: Task[],
  allTasks: Task[],
  known: ReadonlyMap<string, string>,
): Task[] {
  const byId = new Map(allTasks.map((task) => [String(task.id), task]));
  return tasks.filter(
    (task) =>
      known.has(String(task.id)) ||
      (task.status === "pending" &&
        task.dependencies.every((dependency) =>
          isDependencySatisfiedStatus(byId.get(String(dependency))?.status),
        )),
  );
}

function defaultScopeFor(provider: SyncProviderName): SyncScope {
  // t3-code launches a live agent per task, so only unblocked work is sent by default.
  if (provider === "t3-code") return "ready";
  return provider === "hermes-kanban" ? "open" : "all";
}

export function resolveSyncMappingPath(options: SyncOptions): string {
  return options.mappingPath ?? join(resolveProjectConfigDir(options), "sync-mappings.json");
}

async function readMappings(options: SyncOptions): Promise<SyncMapping[]> {
  try {
    const parsed = JSON.parse(await readFile(resolveSyncMappingPath(options), "utf8"));
    return Array.isArray(parsed) ? parsed.filter(isSyncMapping) : [];
  } catch {
    return [];
  }
}

async function writeMappings(mappings: SyncMapping[], options: SyncOptions): Promise<void> {
  const path = resolveSyncMappingPath(options);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(mappings, null, 2)}\n`, "utf8");
}

function isSyncMapping(value: unknown): value is SyncMapping {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as SyncMapping).provider === "string" &&
    typeof (value as SyncMapping).taskId === "string" &&
    typeof (value as SyncMapping).externalId === "string"
  );
}
