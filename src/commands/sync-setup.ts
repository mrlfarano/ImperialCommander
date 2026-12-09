import { resolve } from "node:path";
import { getConfig, updateConfig } from "../config/config-manager.js";
import type { EnvResolverOptions } from "../config/env-resolver.js";
import { FileTaskRepository } from "../storage/index.js";
import { loadTaskStore } from "../storage/task-store.js";
import type { SyncPlanItem } from "../sync/engine.js";
import { createTrackerAdapter } from "../sync/registry.js";
import { syncTarget } from "../sync/run-target.js";
import { type ConfigChange, configDiff, formatConfigDiff } from "../sync/setup/diff.js";
import { type SetupNote, type SetupTag, proposeTarget } from "../sync/setup/propose.js";
import {
  TRACKER_PROVIDERS,
  type TrackerProvider,
  parseTrackerTargets,
  resolveTargetCredentials,
  tagsForTarget,
} from "../sync/targets.js";

/**
 * `impcom sync-setup <provider>` (design 4.11): inspect the tracker read-only, propose a target
 * (tag selectors, status and priority maps, field ownership), show the config diff and a dry-run
 * plan, and save only with --write. Re-running is safe: saved tag selectors are kept, and sync
 * bindings are never touched.
 */

export interface SyncSetupOptions {
  /** Target name under integrations.trackers. Default: the provider's existing target, else "<provider>-main". */
  name?: string;
  site?: string;
  repo?: string;
  team?: string;
  project?: string;
  /** Comma-separated tags to set up. Default: every tag. */
  tags?: string;
  /** Require an existing target and only propose changes to it. */
  refresh?: boolean;
  write?: boolean;
  json?: boolean;
  file?: string;
  projectRoot?: string;
  env?: EnvResolverOptions;
}

interface TagPlan {
  tag: string;
  counts?: Partial<Record<SyncPlanItem["action"], number>>;
  error?: string;
}

export async function syncSetupCommand(
  provider: string,
  options: SyncSetupOptions = {},
): Promise<string> {
  if (!(TRACKER_PROVIDERS as readonly string[]).includes(provider)) {
    throw new Error(`Unknown provider "${provider}". Use one of: ${TRACKER_PROVIDERS.join(", ")}.`);
  }
  const projectRoot = resolve(options.projectRoot ?? process.cwd());
  const config = await getConfig({ projectRoot, forceReload: true, suppressWarnings: true });
  const trackers = (config.integrations.trackers ?? {}) as Record<string, Record<string, unknown>>;

  const name =
    options.name ??
    Object.keys(trackers).find((key) => trackers[key]?.provider === provider) ??
    `${provider}-main`;
  const existing = trackers[name];
  if (existing && existing.provider !== provider) {
    throw new Error(
      `Tracker target "${name}" is a ${String(existing.provider)} target, not ${provider}.`,
    );
  }
  if (options.refresh && !existing) {
    throw new Error(`--refresh needs an existing target; "${name}" is not configured yet.`);
  }

  const base: Record<string, unknown> = { ...(existing ?? { provider }) };
  for (const key of ["site", "repo", "team", "project"] as const) {
    if (options[key]) base[key] = options[key];
  }
  const parsedBase = parseTrackerTargets({ [name]: base });
  const baseTarget = parsedBase.targets[0];
  if (!baseTarget) {
    throw new Error(`Cannot set up "${name}": ${parsedBase.errors[0]?.message}`);
  }

  const credentials = resolveTargetCredentials(baseTarget, options.env);
  if (credentials.missing.length > 0) {
    throw new Error(`Set these environment variables first: ${credentials.missing.join(", ")}.`);
  }
  const adapter = await createTrackerAdapter({ target: baseTarget, credentials, dryRun: true });
  if (!adapter.discover) {
    throw new Error(`Setup cannot inspect ${provider} yet; write the target by hand for now.`);
  }
  const snapshot = await adapter.discover();

  const tags = await loadTags(options, projectRoot);
  const proposal = proposeTarget({ base, snapshot, tags });
  const parsed = parseTrackerTargets({ [name]: proposal.config });
  const target = parsed.targets[0];
  if (!target) {
    throw new Error(`The proposal is not a valid target: ${parsed.errors[0]?.message}`);
  }
  const diff = configDiff(existing ?? {}, proposal.config);

  // Preview each tag with the unsaved target. Dry runs write nothing, remotely or locally.
  const repository = new FileTaskRepository({ storePath: options.file, projectRoot });
  const plans: TagPlan[] = [];
  for (const tag of tagsForTarget(
    target,
    tags.map((t) => t.name),
  )) {
    try {
      const result = await syncTarget({
        projectRoot,
        repository,
        targetName: name,
        target,
        tag,
        dryRun: true,
        env: options.env,
      });
      const counts: TagPlan["counts"] = {};
      for (const item of result.plan) counts[item.action] = (counts[item.action] ?? 0) + 1;
      plans.push({ tag, counts });
    } catch (error) {
      plans.push({ tag, error: error instanceof Error ? error.message : String(error) });
    }
  }

  let saved = false;
  if (options.write) {
    await updateConfig(
      (current) => ({
        ...current,
        integrations: {
          ...current.integrations,
          trackers: { ...current.integrations.trackers, [name]: proposal.config },
        },
      }),
      { projectRoot },
    );
    saved = true;
  }

  if (options.json) {
    return JSON.stringify(
      { name, config: proposal.config, notes: proposal.notes, diff, plans, saved },
      null,
      2,
    );
  }
  return formatSetup(name, provider as TrackerProvider, proposal.notes, diff, plans, saved);
}

async function loadTags(options: SyncSetupOptions, projectRoot: string): Promise<SetupTag[]> {
  const { store } = await loadTaskStore({ storePath: options.file, projectRoot });
  const wanted = options.tags
    ?.split(",")
    .map((tag) => tag.trim())
    .filter(Boolean);
  return Object.entries(store)
    .filter(([tag]) => !wanted || wanted.includes(tag))
    .map(([tag, tagStore]) => ({
      name: tag,
      description: tagStore.metadata?.description || undefined,
      taskCount: tagStore.tasks.length,
    }));
}

function formatSetup(
  name: string,
  provider: TrackerProvider,
  notes: SetupNote[],
  diff: ConfigChange[],
  plans: TagPlan[],
  saved: boolean,
): string {
  const lines = [`Proposed ${provider} target "${name}":`];
  if (notes.length > 0) {
    lines.push("", "Why:");
    for (const note of notes) {
      const confidence = note.confidence === undefined ? "" : ` [${note.confidence.toFixed(2)}]`;
      lines.push(`  ${note.review ? "⚠ check" : "•"} ${note.path}: ${note.reason}${confidence}`);
    }
  }
  lines.push("", "Config changes:");
  const formatted = formatConfigDiff(diff);
  lines.push(...(formatted.length > 0 ? formatted.map((line) => `  ${line}`) : ["  (none)"]));
  lines.push("", "First sync would:");
  if (plans.length === 0) lines.push("  (no tags mapped)");
  for (const plan of plans) {
    if (plan.error) {
      lines.push(`  ${plan.tag}: cannot preview — ${plan.error}`);
      continue;
    }
    const counts = Object.entries(plan.counts ?? {}).map(([action, n]) => `${n} ${action}`);
    lines.push(`  ${plan.tag}: ${counts.length > 0 ? counts.join(", ") : "nothing to do"}`);
  }
  const review = notes.filter((note) => note.review).length;
  lines.push(
    "",
    saved
      ? `Saved to integrations.trackers.${name}. Run \`impcom sync --target ${name} --all-tags\` to see the full plan.`
      : `Nothing saved.${review > 0 ? ` ${review} item(s) marked ⚠ deserve a look.` : ""} Re-run with --write to save this target.`,
  );
  return lines.join("\n");
}
