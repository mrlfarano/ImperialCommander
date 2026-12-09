import { resolve } from "node:path";
import { getConfig } from "../config/config-manager.js";
import type { EnvResolverOptions } from "../config/env-resolver.js";
import type { Task } from "../schemas/index.js";
import { DEFAULT_TASK_TAG, FileTaskRepository } from "../storage/index.js";
import type { SyncDirection, SyncEngineResult, SyncPlanItem } from "../sync/engine.js";
import { hashFields, taskToCanonical } from "../sync/fields.js";
import { assignSyncId, getSyncId } from "../sync/identity.js";
import { hasTrackerAdapter } from "../sync/registry.js";
import { syncTarget } from "../sync/run-target.js";
import {
  type Binding,
  type SyncState,
  cursorKey,
  readSyncState,
  upsertBinding,
  writeSyncState,
} from "../sync/state.js";
import {
  type TrackerTarget,
  parseTrackerTargets,
  resolveTargetCredentials,
  selectorForTag,
  tagsForTarget,
} from "../sync/targets.js";
import type { CanonicalFieldName, TagSelector } from "../sync/tracker.js";

/**
 * CLI and MCP commands for tracker targets (design doc 4.10):
 * `sync --target`, `sync-status`, `sync-resolve`, `sync-link`, `sync-unlink`.
 */

interface CommonOptions {
  /** Task store path (global --file). */
  file?: string;
  projectRoot?: string;
  json?: boolean;
  env?: EnvResolverOptions;
}

export interface TargetSyncCommandOptions extends CommonOptions {
  target: string;
  tag?: string;
  allTags?: boolean;
  direction?: SyncDirection;
  dryRun?: boolean;
  write?: boolean;
}

interface TagRun {
  tag: string;
  result?: SyncEngineResult;
  error?: string;
}

function projectRootOf(options: CommonOptions): string {
  return resolve(options.projectRoot ?? process.cwd());
}

function repositoryFor(options: CommonOptions): FileTaskRepository {
  return new FileTaskRepository({ storePath: options.file, projectRoot: projectRootOf(options) });
}

async function loadTargets(projectRoot: string) {
  const config = await getConfig({ projectRoot, forceReload: true, suppressWarnings: true });
  return parseTrackerTargets(config.integrations.trackers);
}

async function findTarget(projectRoot: string, name: string): Promise<TrackerTarget> {
  const { targets, errors } = await loadTargets(projectRoot);
  const target = targets.find((candidate) => candidate.name === name);
  if (target) return target;
  const invalid = errors.find((error) => error.name === name);
  throw new Error(
    invalid
      ? `Tracker target "${name}" is invalid: ${invalid.message}`
      : `No tracker target named "${name}" in integrations.trackers.`,
  );
}

export async function targetSyncCommand(options: TargetSyncCommandOptions): Promise<string> {
  if (options.direction && !["both", "push", "pull"].includes(options.direction)) {
    throw new Error('--direction must be "both", "push" or "pull".');
  }
  const projectRoot = projectRootOf(options);
  const repository = repositoryFor(options);
  // Same rule as `sync --provider`: plan unless --write, and an explicit --dry-run always wins.
  const dryRun = options.dryRun === true ? true : !options.write;

  let tags: string[];
  if (options.allTags) {
    const target = await findTarget(projectRoot, options.target);
    tags = tagsForTarget(target, await repository.listTags());
  } else {
    tags = [options.tag ?? DEFAULT_TASK_TAG];
  }

  const runs: TagRun[] = [];
  for (const tag of tags) {
    try {
      const result = await syncTarget({
        projectRoot,
        repository,
        targetName: options.target,
        tag,
        dryRun,
        direction: options.direction,
        env: options.env,
      });
      runs.push({ tag, result });
    } catch (error) {
      if (!options.allTags) throw error;
      runs.push({ tag, error: error instanceof Error ? error.message : String(error) });
    }
  }

  if (options.json) {
    return JSON.stringify({ target: options.target, dryRun, tags: runs }, null, 2);
  }
  return formatRuns(options.target, dryRun, runs);
}

// ── sync --watch ─────────────────────────────────────────────────────────────

/** Shortest polling interval: trackers rate-limit, and Linear asks clients not to poll hard. */
export const MIN_WATCH_INTERVAL_MS = 30_000;
export const DEFAULT_WATCH_INTERVAL_MS = 5 * 60_000;

/** "90", "90s", "5m", "1h" or "500ms" → milliseconds. A bare number is seconds. */
export function parseInterval(value: string | number | undefined): number {
  if (value === undefined || value === "") return DEFAULT_WATCH_INTERVAL_MS;
  const match = /^\s*(\d+(?:\.\d+)?)\s*(ms|s|m|h)?\s*$/i.exec(String(value));
  if (!match) throw new Error(`--interval must look like 30s, 5m or 1h (got "${value}").`);
  const unit = (match[2] ?? "s").toLowerCase();
  const factor = unit === "ms" ? 1 : unit === "s" ? 1000 : unit === "m" ? 60_000 : 3_600_000;
  const ms = Math.round(Number(match[1]) * factor);
  if (ms < MIN_WATCH_INTERVAL_MS) {
    throw new Error(`--interval must be at least ${MIN_WATCH_INTERVAL_MS / 1000}s.`);
  }
  return ms;
}

export interface WatchTargetSyncOptions extends TargetSyncCommandOptions {
  interval?: string | number;
  /** Receives each round's report. */
  onRound: (report: string) => void;
  /** Stops the loop (Ctrl-C in the CLI). */
  signal?: AbortSignal;
  /** Stop after this many rounds (tests). */
  maxRounds?: number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  now?: () => Date;
  /** One round. Default targetSyncCommand. */
  run?: (options: TargetSyncCommandOptions) => Promise<string>;
}

/**
 * `impcom sync --target X --watch`: sync, wait, repeat (design 4.7). A failed round is reported
 * and the next one tries again, so a rate limit or a network blip does not end the watch; the
 * engine resumes where the failed round stopped.
 */
export async function watchTargetSync(options: WatchTargetSyncOptions): Promise<number> {
  const interval = parseInterval(options.interval);
  const sleep = options.sleep ?? abortableSleep;
  const now = options.now ?? (() => new Date());
  let rounds = 0;
  while (!options.signal?.aborted) {
    let report: string;
    try {
      report = await (options.run ?? targetSyncCommand)(options);
    } catch (error) {
      report = `Sync failed: ${error instanceof Error ? error.message : String(error)}`;
    }
    rounds += 1;
    options.onRound(`[${now().toISOString()}] ${report}`);
    if (options.maxRounds !== undefined && rounds >= options.maxRounds) break;
    await sleep(interval, options.signal);
  }
  return rounds;
}

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    }
    signal?.addEventListener("abort", done, { once: true });
  });
}

function formatRuns(target: string, dryRun: boolean, runs: TagRun[]): string {
  if (runs.length === 0) return `No tags to sync with ${target}.`;
  const lines: string[] = [];
  for (const run of runs) {
    const header = `${dryRun ? "Plan" : "Synced"} ${target} ⇄ tag ${run.tag}`;
    if (run.error) {
      lines.push(`${header}: failed — ${run.error}`);
      continue;
    }
    const plan = run.result?.plan ?? [];
    if (plan.length === 0) {
      lines.push(`${header}: up to date.`);
      continue;
    }
    lines.push(`${header}:`);
    for (const item of plan) lines.push(`  ${formatPlanItem(item)}`);
    const errors = run.result?.errors ?? 0;
    if (errors > 0) lines.push(`  ${errors} error(s); the pull cursor was not advanced.`);
  }
  if (dryRun) lines.push("Dry run: nothing was changed. Re-run with --write to apply.");
  return lines.join("\n");
}

const ACTION_LABEL: Record<SyncPlanItem["action"], string> = {
  create: "create  ",
  adopt: "adopt   ",
  push: "push    ",
  pull: "pull    ",
  import: "import  ",
  close: "close   ",
  tombstone: "detach  ",
  conflict: "CONFLICT",
  suggestion: "suggest ",
  relations: "links   ",
  moved: "moved   ",
  error: "ERROR   ",
};

export function formatPlanItem(item: SyncPlanItem): string {
  const who = [
    item.taskId ? `task ${item.taskId}` : undefined,
    item.externalKey ? `→ ${item.externalKey}` : undefined,
  ]
    .filter(Boolean)
    .join(" ");
  const fields = item.fields?.length ? ` (${item.fields.join(", ")})` : "";
  const detail = item.detail ? ` — ${item.detail}` : "";
  return `${ACTION_LABEL[item.action]} ${who}${fields}${detail}`.trimEnd();
}

// ── sync-status ──────────────────────────────────────────────────────────────

export interface SyncStatusCommandOptions extends CommonOptions {
  target?: string;
  tag?: string;
}

interface TagStatus {
  tag: string;
  selector?: TagSelector;
  active: number;
  pendingCreate: number;
  tombstoned: number;
  conflicts: Array<{ taskId: string; field: string; local: unknown; remote: unknown }>;
  lastSyncedAt?: string;
  cursor?: string;
}

export async function syncStatusCommand(options: SyncStatusCommandOptions = {}): Promise<string> {
  const projectRoot = projectRootOf(options);
  const { targets, errors } = await loadTargets(projectRoot);
  const { state } = await readSyncState({ projectRoot });

  const report = targets
    .filter((target) => !options.target || target.name === options.target)
    .map((target) => {
      const tagNames = new Set<string>(Object.keys(target.tags).filter((tag) => tag !== "*"));
      for (const binding of state.bindings) {
        if (binding.target === target.name) tagNames.add(binding.tag);
      }
      const tags = [...tagNames]
        .filter((tag) => !options.tag || tag === options.tag)
        .sort()
        .map((tag) => tagStatus(state, target, tag));
      return {
        name: target.name,
        provider: target.provider,
        enabled: target.enabled,
        autoSync: target.autoSync,
        adapterAvailable: hasTrackerAdapter(target.provider),
        missingEnv: resolveTargetCredentials(target, options.env).missing,
        tags,
      };
    });

  if (options.json) {
    return JSON.stringify({ targets: report, invalidTargets: errors }, null, 2);
  }

  const lines: string[] = [];
  if (report.length === 0 && errors.length === 0) {
    return "No tracker targets configured. Add one under integrations.trackers.";
  }
  for (const target of report) {
    const flags = [
      target.enabled ? "enabled" : "disabled",
      target.autoSync ? "auto-sync on" : "auto-sync off",
      target.adapterAvailable ? undefined : "no adapter yet",
    ].filter(Boolean);
    lines.push(`${target.name} (${target.provider}) — ${flags.join(", ")}`);
    if (target.missingEnv.length > 0) {
      lines.push(`  missing env: ${target.missingEnv.join(", ")}`);
    }
    if (target.tags.length === 0) lines.push("  no tags mapped");
    for (const tag of target.tags) {
      const where = tag.selector ? describeSelector(tag.selector) : "not mapped";
      const counts =
        tag.active + tag.pendingCreate + tag.tombstoned === 0
          ? "not synced yet"
          : [
              `${tag.active} active`,
              tag.pendingCreate ? `${tag.pendingCreate} unfinished create(s)` : undefined,
              tag.tombstoned ? `${tag.tombstoned} detached` : undefined,
              tag.conflicts.length ? `${tag.conflicts.length} conflict(s)` : undefined,
              tag.lastSyncedAt ? `last sync ${tag.lastSyncedAt}` : undefined,
            ]
              .filter(Boolean)
              .join(", ");
      lines.push(`  ${tag.tag} → ${where}: ${counts}`);
      for (const conflict of tag.conflicts) {
        lines.push(
          `    conflict: task ${conflict.taskId} ${conflict.field}: local ${JSON.stringify(conflict.local)} vs remote ${JSON.stringify(conflict.remote)}`,
        );
        lines.push(
          `      resolve: impcom --tag ${tag.tag} sync-resolve ${conflict.taskId} --target ${target.name} --field ${conflict.field} --take local|remote`,
        );
      }
    }
  }
  for (const error of errors) {
    lines.push(`invalid target ${error.name}: ${error.message}`);
  }
  return lines.join("\n");
}

function tagStatus(state: SyncState, target: TrackerTarget, tag: string): TagStatus {
  const bindings = state.bindings.filter((b) => b.target === target.name && b.tag === tag);
  const lastSyncedAt = bindings
    .map((b) => b.lastSyncedAt)
    .sort()
    .at(-1);
  return {
    tag,
    selector: selectorForTag(target, tag),
    active: bindings.filter((b) => b.state === "active").length,
    pendingCreate: bindings.filter((b) => b.state === "pending-create").length,
    tombstoned: bindings.filter((b) => b.state === "tombstoned").length,
    conflicts: bindings.flatMap((b) =>
      (b.conflicts ?? []).map((c) => ({
        taskId: b.taskId,
        field: c.field,
        local: c.local,
        remote: c.remote,
      })),
    ),
    lastSyncedAt,
    cursor: state.cursors[cursorKey(target.name, tag)]?.since,
  };
}

function describeSelector(selector: TagSelector): string {
  return Object.entries(selector)
    .map(([key, value]) => `${key} ${value}`)
    .join(", ");
}

// ── sync-resolve ─────────────────────────────────────────────────────────────

export interface SyncResolveCommandOptions extends CommonOptions {
  target: string;
  tag?: string;
  field?: string;
  take: "local" | "remote";
}

export async function syncResolveCommand(
  taskId: string,
  options: SyncResolveCommandOptions,
): Promise<string> {
  if (options.take !== "local" && options.take !== "remote") {
    throw new Error('--take must be "local" or "remote".');
  }
  const projectRoot = projectRootOf(options);
  const tag = options.tag ?? DEFAULT_TASK_TAG;
  const { state } = await readSyncState({ projectRoot });
  const binding = findTaskBinding(state, options.target, tag, taskId);
  const conflicts = (binding?.conflicts ?? []).filter(
    (conflict) => !options.field || conflict.field === options.field,
  );
  if (!binding || conflicts.length === 0) {
    return `No conflict${options.field ? ` on ${options.field}` : ""} for task ${taskId} with ${options.target}.`;
  }

  const base = { ...(binding.base ?? taskFieldsFallback()) };
  const localPatch: Partial<Task> = {};
  for (const conflict of conflicts) {
    const field = conflict.field as CanonicalFieldName;
    if (options.take === "local") {
      // The tracker's current value becomes the base, so the next sync sees only a local change
      // and pushes it.
      (base as Record<string, unknown>)[field] = conflict.remote;
    } else {
      // Apply the tracker's value now; base and task then agree and nothing is pushed.
      (base as Record<string, unknown>)[field] = conflict.remote;
      Object.assign(localPatch, fieldToTaskPatch(field, conflict.remote));
    }
  }

  if (Object.keys(localPatch).length > 0) {
    await repositoryFor(options).update(parseTaskId(taskId), localPatch, { tag, source: "sync" });
  }

  const remaining = (binding.conflicts ?? []).filter((conflict) => !conflicts.includes(conflict));
  await writeSyncState(
    upsertBinding(state, {
      ...binding,
      base,
      baseHash: hashFields(base),
      conflicts: remaining.length > 0 ? remaining : undefined,
    }),
    { projectRoot },
  );

  const fields = conflicts.map((conflict) => conflict.field).join(", ");
  return options.take === "local"
    ? `Kept ImpCom's ${fields} for task ${taskId}. The next \`impcom --tag ${tag} sync --target ${options.target} --write\` pushes it.`
    : `Took ${options.target}'s ${fields} for task ${taskId}. The task is updated.`;
}

function fieldToTaskPatch(field: CanonicalFieldName, value: unknown): Partial<Task> {
  switch (field) {
    case "title":
    case "description":
      return typeof value === "string" ? { [field]: value } : {};
    case "status":
      return typeof value === "string" ? { status: value as Task["status"] } : {};
    case "priority":
      return typeof value === "string" ? { priority: value as Task["priority"] } : {};
    default:
      // Relations are ImpCom-owned by default and never conflict.
      return {};
  }
}

function taskFieldsFallback() {
  return {
    title: "",
    description: "",
    status: "pending" as const,
    priority: null,
    blockedBy: [] as string[],
  };
}

// ── sync-link / sync-unlink ──────────────────────────────────────────────────

export interface SyncLinkCommandOptions extends CommonOptions {
  target: string;
  tag?: string;
  key?: string;
  url?: string;
  /** Whose values win on the first sync. Default "remote": an existing issue is usually the truth. */
  prefer?: "local" | "remote";
}

export async function syncLinkCommand(
  taskId: string,
  externalId: string,
  options: SyncLinkCommandOptions,
): Promise<string> {
  const projectRoot = projectRootOf(options);
  const tag = options.tag ?? DEFAULT_TASK_TAG;
  const prefer = options.prefer ?? "remote";
  if (prefer !== "local" && prefer !== "remote") {
    throw new Error('--prefer must be "local" or "remote".');
  }
  const target = await findTarget(projectRoot, options.target);
  const repository = repositoryFor(options);
  const tasks = await repository.findAll({ tag });
  const task = tasks.find((candidate) => String(candidate.id) === taskId);
  if (!task) throw new Error(`Task ${taskId} was not found in tag "${tag}".`);

  const { state } = await readSyncState({ projectRoot });
  const taken = state.bindings.find(
    (binding) =>
      binding.target === target.name &&
      binding.externalId === externalId &&
      binding.state !== "tombstoned" &&
      !(binding.tag === tag && binding.taskId === taskId),
  );
  if (taken) {
    throw new Error(
      `${externalId} is already linked to task ${taken.taskId} in tag "${taken.tag}". Unlink it first.`,
    );
  }

  const syncId = await assignSyncId(repository, task, { tag });
  const syncIds = new Map<string, string>();
  for (const candidate of tasks) {
    const id = String(candidate.id) === taskId ? syncId : getSyncId(candidate);
    if (id) syncIds.set(String(candidate.id), id);
  }

  // prefer local: no base, so ImpCom's values are pushed once.
  // prefer remote: base = the task as it is, so the issue's values are pulled once. The cursor is
  // reset so the next run lists the issue even if it has not changed lately.
  const base = prefer === "remote" ? taskToCanonical(task, syncIds) : null;
  const existing = findTaskBinding(state, target.name, tag, taskId);
  const binding: Binding = {
    target: target.name,
    provider: target.provider,
    tag,
    taskId,
    syncId,
    externalId,
    externalKey: options.key,
    url: options.url,
    base,
    baseHash: base ? hashFields(base) : null,
    state: "active",
    lastSyncedAt: new Date().toISOString(),
  };
  let next = existing ? replaceBinding(state, existing, binding) : upsertBinding(state, binding);
  if (prefer === "remote") {
    const { [cursorKey(target.name, tag)]: _dropped, ...cursors } = next.cursors;
    next = { ...next, cursors };
  }
  await writeSyncState(next, { projectRoot });

  const mapped = selectorForTag(target, tag)
    ? ""
    : ` Note: tag "${tag}" is not mapped in ${target.name}; add it under tags before syncing.`;
  return `Linked task ${taskId} to ${options.key ?? externalId} in ${target.name}; ${
    prefer === "remote" ? "the issue's" : "ImpCom's"
  } values win on the next sync.${mapped}`;
}

export interface SyncUnlinkCommandOptions extends CommonOptions {
  target: string;
  tag?: string;
}

export async function syncUnlinkCommand(
  taskId: string,
  options: SyncUnlinkCommandOptions,
): Promise<string> {
  const projectRoot = projectRootOf(options);
  const tag = options.tag ?? DEFAULT_TASK_TAG;
  const { state } = await readSyncState({ projectRoot });
  const binding = findTaskBinding(state, options.target, tag, taskId);
  if (!binding || binding.state === "tombstoned") {
    return `Task ${taskId} is not linked with ${options.target}.`;
  }
  // Tombstoned, not deleted: otherwise the issue's marker would re-link it on the next sync.
  await writeSyncState(
    replaceBinding(state, binding, {
      ...binding,
      state: "tombstoned",
      tombstonedAt: new Date().toISOString(),
      conflicts: undefined,
    }),
    { projectRoot },
  );
  return `Unlinked task ${taskId} from ${binding.externalKey ?? binding.externalId}. Neither side was changed, and sync will leave both alone.`;
}

// ── helpers ──────────────────────────────────────────────────────────────────

function findTaskBinding(
  state: SyncState,
  target: string,
  tag: string,
  taskId: string,
): Binding | undefined {
  return state.bindings.find(
    (binding) => binding.target === target && binding.tag === tag && binding.taskId === taskId,
  );
}

function replaceBinding(state: SyncState, old: Binding, next: Binding): SyncState {
  return {
    ...state,
    bindings: state.bindings.map((binding) => (binding === old ? next : binding)),
  };
}

function parseTaskId(id: string): Task["id"] {
  const numeric = Number(id);
  return Number.isInteger(numeric) && numeric > 0 && String(numeric) === id ? numeric : id;
}
