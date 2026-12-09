import { resolve, sep } from "node:path";
import { getConfig } from "../config/config-manager.js";
import { DEFAULT_CONFIG_DIR_NAME } from "../config/paths.js";
import type { StorageChangeEvent, TaskRepository, TaskStoreOptions } from "../storage/index.js";
import { DEFAULT_TASK_TAG } from "../storage/index.js";
import { hasTrackerAdapter } from "./registry.js";
import { syncTarget } from "./run-target.js";
import { runExternalSync } from "./sync.js";
import { parseTrackerTargets, selectorForTag } from "./targets.js";

/**
 * Best-effort sync after local task writes, debounced per (project, tag). Runs Hermes Kanban when
 * enabled, and every tracker target with `autoSync: true` that maps the written tag. Never breaks
 * the write that triggered it, and never reacts to writes made by sync itself (echo suppression).
 */

interface AutoSyncOptions extends TaskStoreOptions {
  currentTag?: string;
}

interface PendingSync {
  repository: TaskRepository;
  projectRoot: string;
  tag: string;
}

const pending = new Map<string, PendingSync>();
const timers = new Map<string, NodeJS.Timeout>();
const autoSyncOperations = new Set([
  "task.created",
  "task.updated",
  "task.removed",
  "task.moved",
  "tag.created",
  "tag.removed",
  "undo.applied",
]);

export function queueAutoSync(
  repository: TaskRepository,
  options: AutoSyncOptions,
  event: StorageChangeEvent,
): void {
  if (!autoSyncOperations.has(event.operation)) {
    return;
  }
  // Writes made by tracker sync itself already match the tracker; syncing them again would echo.
  if (event.source === "sync") {
    return;
  }

  const projectRoot = resolveAutoSyncProjectRoot(options);
  if (!projectRoot) {
    return;
  }

  const tag = event.tag ?? options.currentTag ?? DEFAULT_TASK_TAG;
  const key = `${projectRoot}\u0000${tag}`;
  pending.set(key, { repository, projectRoot, tag });

  const existing = timers.get(key);
  if (existing) {
    clearTimeout(existing);
  }

  timers.set(
    key,
    setTimeout(() => {
      timers.delete(key);
      void flushOne(key).catch(() => {
        // Auto-sync is best-effort and must never break the originating write.
      });
    }, 50),
  );
}

export async function flushAutoSyncs(): Promise<void> {
  const keys = Array.from(pending.keys());
  for (const key of keys) {
    const timer = timers.get(key);
    if (timer) {
      clearTimeout(timer);
      timers.delete(key);
    }
    await flushOne(key);
  }
}

/** @deprecated Use queueAutoSync. Kept for existing callers. */
export const queueHermesKanbanAutoSync = queueAutoSync;
/** @deprecated Use flushAutoSyncs. Kept for existing callers. */
export const flushHermesKanbanAutoSyncs = flushAutoSyncs;

async function flushOne(key: string): Promise<void> {
  const item = pending.get(key);
  if (!item) {
    return;
  }
  pending.delete(key);

  const config = await getConfig({
    projectRoot: item.projectRoot,
    forceReload: true,
    suppressWarnings: true,
  });
  const hermesKanban = config.integrations.hermesKanban;

  if (hermesKanban.enabled && hermesKanban.autoSync) {
    await runExternalSync(item.repository, {
      provider: "hermes-kanban",
      projectRoot: item.projectRoot,
      tag: item.tag,
      dryRun: false,
      board: hermesKanban.board,
      scope: hermesKanban.scope,
      assignee: hermesKanban.assignee ?? undefined,
      goal: hermesKanban.goal,
      hermesCommand: hermesKanban.hermesCommand,
    }).catch(() => undefined);
  }

  const { targets } = parseTrackerTargets(config.integrations.trackers);
  for (const target of targets) {
    if (
      !target.enabled ||
      !target.autoSync ||
      !selectorForTag(target, item.tag) ||
      !hasTrackerAdapter(target.provider)
    ) {
      continue;
    }
    // Each target is independent: one failing tracker must not stop the others.
    await syncTarget({
      projectRoot: item.projectRoot,
      repository: item.repository,
      targetName: target.name,
      tag: item.tag,
    }).catch(() => undefined);
  }
}

function resolveAutoSyncProjectRoot(options: AutoSyncOptions): string | undefined {
  if (options.projectRoot) {
    return resolve(options.projectRoot);
  }

  if (!options.storePath) {
    return undefined;
  }

  const absolute = resolve(options.storePath);
  const parts = absolute.split(sep);
  const configIndex = parts.lastIndexOf(DEFAULT_CONFIG_DIR_NAME);
  if (configIndex <= 0) {
    return undefined;
  }

  return parts.slice(0, configIndex).join(sep) || sep;
}
