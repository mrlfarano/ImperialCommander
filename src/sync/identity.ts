import { randomUUID } from "node:crypto";
import type { Task } from "../schemas/index.js";
import type { RepositoryTagOptions, TaskRepository } from "../storage/repository.js";

/** Key under `task.metadata` that holds a task's tracker-independent sync identity. */
export const SYNC_ID_KEY = "syncId";

/**
 * Task ids are only unique within a tag and change on renumbering, so sync binds remote issues
 * to this UUID instead. It is assigned lazily the first time a task is synced and never changes.
 */
export function getSyncId(task: Task): string | undefined {
  const value = task.metadata?.[SYNC_ID_KEY];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/** Returns the task's existing sync id, or a patch that adds one. Pure: writes nothing. */
export function ensureSyncId(
  task: Task,
  generate: () => string = randomUUID,
): { syncId: string; metadata?: Record<string, unknown> } {
  const existing = getSyncId(task);
  if (existing) {
    return { syncId: existing };
  }
  const syncId = generate();
  return { syncId, metadata: { ...task.metadata, [SYNC_ID_KEY]: syncId } };
}

/**
 * Persists a sync id on the task if it has none. Assigning an identity is bookkeeping, not a
 * user edit, so the task's `updatedAt` is preserved (it feeds newest-edit-wins conflict handling).
 */
export async function assignSyncId(
  repository: TaskRepository,
  task: Task,
  options: RepositoryTagOptions = {},
  generate?: () => string,
): Promise<string> {
  const { syncId, metadata } = ensureSyncId(task, generate);
  if (metadata) {
    await repository.update(task.id, { metadata }, { ...options, touch: false, source: "sync" });
  }
  return syncId;
}
