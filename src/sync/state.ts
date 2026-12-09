import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import { type ProjectPathOptions, resolveProjectConfigDir } from "../config/paths.js";
import { TaskStatusSchema } from "../schemas/status.js";
import { TaskPrioritySchema } from "../schemas/task.js";
import { DEFAULT_TASK_TAG } from "../storage/task-store.js";
import type { SyncMapping } from "./sync.js";
import { CANONICAL_FIELD_NAMES } from "./tracker.js";

/**
 * Sync state v2: one binding per (target, tag, task) holding the remote ids and a base snapshot of
 * the last agreed values, plus a pull cursor per (target, tag). The base snapshot is what makes
 * three-way merge and echo suppression possible. See the design doc, section 4.3.
 *
 * It lives in `sync-state.json`. The v1 `sync-mappings.json` is read once to seed bindings and is
 * never written by v2 code, so a half-migrated project cannot lose data to the old writer.
 */

export const SYNC_STATE_FILE_NAME = "sync-state.json";
export const LEGACY_MAPPINGS_FILE_NAME = "sync-mappings.json";

const CanonicalFieldsSchema = z.object({
  title: z.string(),
  description: z.string(),
  status: TaskStatusSchema,
  nativeStatus: z.string().optional(),
  priority: TaskPrioritySchema.nullable(),
  parent: z.string().optional(),
  blockedBy: z.array(z.string()),
});

const FieldConflictSchema = z.object({
  field: z.enum(CANONICAL_FIELD_NAMES),
  local: z.unknown(),
  remote: z.unknown(),
  detectedAt: z.string(),
});

const BindingSchema = z
  .object({
    /** Name of the configured tracker target. Seeded from the provider name for v1 rows. */
    target: z.string().min(1),
    provider: z.string().min(1),
    tag: z.string().min(1),
    taskId: z.string().min(1),
    /** Absent on rows migrated from v1 until the first v2 run assigns one. */
    syncId: z.string().min(1).optional(),
    /** Empty only while `pending-create`: the intent is recorded before the remote create runs. */
    externalId: z.string(),
    externalKey: z.string().optional(),
    url: z.string().optional(),
    /** Remote `version` (etag or updated timestamp) seen at the last sync. */
    remoteVersion: z.string().optional(),
    /** Values both sides agreed on at the last sync. null = unknown, so local wins once. */
    base: CanonicalFieldsSchema.nullable(),
    baseHash: z.string().nullable(),
    state: z.enum(["active", "pending-create", "tombstoned"]),
    conflicts: z.array(FieldConflictSchema).optional(),
    tombstonedAt: z.string().optional(),
    lastSyncedAt: z.string(),
  })
  .superRefine((binding, ctx) => {
    if (binding.state !== "pending-create" && binding.externalId.length === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["externalId"],
        message: `A ${binding.state} binding needs an externalId.`,
      });
    }
    if (binding.state === "pending-create" && !binding.syncId) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["syncId"],
        message: "A pending-create binding needs a syncId so a retry can find the issue by marker.",
      });
    }
  });

const CursorSchema = z.object({
  since: z.string().optional(),
  etag: z.string().optional(),
  nextPageToken: z.string().optional(),
});

const SyncStateSchema = z.object({
  version: z.literal(2),
  cursors: z.record(CursorSchema),
  bindings: z.array(BindingSchema),
});

export type Binding = z.infer<typeof BindingSchema>;
export type SyncState = z.infer<typeof SyncStateSchema>;
export type BindingState = Binding["state"];
export type FieldConflict = z.infer<typeof FieldConflictSchema>;

export interface SyncStatePathOptions extends ProjectPathOptions {
  statePath?: string;
  /** Override where the v1 file is read from when seeding. */
  legacyMappingPath?: string;
}

export class SyncStateError extends Error {
  constructor(path: string, reason: string) {
    super(
      [
        `Sync state at ${path} is unreadable (${reason}).`,
        "Not continuing: treating it as empty would forget which tasks are already synced",
        "and create duplicate issues. Fix or remove the file.",
      ].join(" "),
    );
    this.name = "SyncStateError";
  }
}

export function emptySyncState(): SyncState {
  return { version: 2, cursors: {}, bindings: [] };
}

export function resolveSyncStatePath(options: SyncStatePathOptions = {}): string {
  return options.statePath ?? join(resolveProjectConfigDir(options), SYNC_STATE_FILE_NAME);
}

function resolveLegacyPath(options: SyncStatePathOptions): string {
  return (
    options.legacyMappingPath ?? join(resolveProjectConfigDir(options), LEGACY_MAPPINGS_FILE_NAME)
  );
}

export interface LoadedSyncState {
  state: SyncState;
  /** True when the state was seeded from the v1 file and has not been written yet. */
  migrated: boolean;
}

export async function readSyncState(options: SyncStatePathOptions = {}): Promise<LoadedSyncState> {
  const path = resolveSyncStatePath(options);
  const raw = await readIfExists(path);

  if (raw !== undefined) {
    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch (error) {
      throw new SyncStateError(path, error instanceof Error ? error.message : "invalid JSON");
    }
    const parsed = SyncStateSchema.safeParse(json);
    if (!parsed.success) {
      throw new SyncStateError(path, parsed.error.issues[0]?.message ?? "invalid shape");
    }
    return { state: parsed.data, migrated: false };
  }

  const legacy = await readIfExists(resolveLegacyPath(options));
  if (legacy === undefined) {
    return { state: emptySyncState(), migrated: false };
  }
  return { state: migrateLegacyMappings(parseLegacy(legacy)), migrated: true };
}

/** Validates, then writes through a temp file and rename so a crash never leaves a torn file. */
export async function writeSyncState(
  state: SyncState,
  options: SyncStatePathOptions = {},
): Promise<void> {
  const path = resolveSyncStatePath(options);
  const valid = SyncStateSchema.parse(state);
  const temp = `${path}.${randomUUID()}.tmp`;

  await mkdir(dirname(path), { recursive: true });
  try {
    await writeFile(temp, `${JSON.stringify(valid, null, 2)}\n`, "utf8");
    await rename(temp, path);
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
}

/**
 * v1 rows have no base snapshot and no sync id. They become active bindings with `base: null`, so
 * the first v2 run knows the remote side is unknown and pushes local values once.
 */
export function migrateLegacyMappings(mappings: SyncMapping[]): SyncState {
  const bindings = mappings
    // Placeholder ids from a dry run never pointed at a real issue.
    .filter((mapping) => !mapping.externalId.startsWith("dryrun-"))
    .map(
      (mapping): Binding => ({
        target: mapping.provider,
        provider: mapping.provider,
        tag: mapping.tag ?? DEFAULT_TASK_TAG,
        taskId: mapping.taskId,
        externalId: mapping.externalId,
        url: mapping.url,
        base: null,
        baseHash: null,
        state: "active",
        // v1 never required this field; dropping a row over it would forget a real issue.
        lastSyncedAt:
          typeof mapping.lastSyncedAt === "string"
            ? mapping.lastSyncedAt
            : new Date(0).toISOString(),
      }),
    );
  return { version: 2, cursors: {}, bindings };
}

export function cursorKey(target: string, tag: string): string {
  return `${target}:${tag}`;
}

export function findBinding(
  state: SyncState,
  target: string,
  tag: string,
  taskId: string,
): Binding | undefined {
  return state.bindings.find(
    (binding) => binding.target === target && binding.tag === tag && binding.taskId === taskId,
  );
}

/** Returns a new state with the binding added or replaced. The input is not mutated. */
export function upsertBinding(state: SyncState, binding: Binding): SyncState {
  const index = state.bindings.findIndex(
    (existing) =>
      existing.target === binding.target &&
      existing.tag === binding.tag &&
      existing.taskId === binding.taskId,
  );
  const bindings =
    index === -1
      ? [...state.bindings, binding]
      : state.bindings.map((existing, i) => (i === index ? binding : existing));
  return { ...state, bindings };
}

export function setCursor(
  state: SyncState,
  target: string,
  tag: string,
  cursor: SyncState["cursors"][string],
): SyncState {
  return { ...state, cursors: { ...state.cursors, [cursorKey(target, tag)]: cursor } };
}

function parseLegacy(raw: string): SyncMapping[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter(isLegacyMapping) : [];
  } catch {
    // The v1 reader treated an unreadable file as empty too; nothing is lost by matching it.
    return [];
  }
}

function isLegacyMapping(value: unknown): value is SyncMapping {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as SyncMapping).provider === "string" &&
    typeof (value as SyncMapping).taskId === "string" &&
    typeof (value as SyncMapping).externalId === "string"
  );
}

async function readIfExists(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return undefined;
    }
    throw error;
  }
}
