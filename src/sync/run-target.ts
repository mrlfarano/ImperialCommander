import { getConfig } from "../config/config-manager.js";
import type { EnvResolverOptions } from "../config/env-resolver.js";
import type { TaskRepository } from "../storage/repository.js";
import { type SyncDirection, type SyncEngineResult, runSyncEngine } from "./engine.js";
import { createTrackerAdapter } from "./registry.js";
import { type SyncStatePathOptions, readSyncState, writeSyncState } from "./state.js";
import {
  type TrackerTarget,
  engineOptionsFor,
  parseTrackerTargets,
  resolveTargetCredentials,
} from "./targets.js";

/**
 * Runs one configured tracker target for one tag: loads config, credentials, adapter and state,
 * runs the engine, and saves state (after every create, and at the end). The CLI, MCP tools and
 * auto-sync all go through here.
 */
export interface SyncTargetOptions extends SyncStatePathOptions {
  projectRoot: string;
  repository: TaskRepository;
  targetName: string;
  tag: string;
  dryRun?: boolean;
  /** Overrides the target's configured direction (auto-sync uses "push"). */
  direction?: SyncDirection;
  env?: EnvResolverOptions;
  /** Use this target instead of the saved one (setup previews an unsaved proposal). */
  target?: TrackerTarget;
}

export class TargetConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TargetConfigError";
  }
}

export async function syncTarget(options: SyncTargetOptions): Promise<SyncEngineResult> {
  const target = options.target ?? (await loadTarget(options));
  return runTarget(target, options);
}

async function loadTarget(options: SyncTargetOptions): Promise<TrackerTarget> {
  const config = await getConfig({
    projectRoot: options.projectRoot,
    forceReload: true,
    suppressWarnings: true,
  });
  const { targets, errors } = parseTrackerTargets(config.integrations.trackers);
  const target = targets.find((candidate) => candidate.name === options.targetName);
  if (!target) {
    const invalid = errors.find((error) => error.name === options.targetName);
    throw new TargetConfigError(
      invalid
        ? `Tracker target "${options.targetName}" is invalid: ${invalid.message}`
        : `No tracker target named "${options.targetName}" in integrations.trackers.`,
    );
  }
  return target;
}

async function runTarget(
  target: TrackerTarget,
  options: SyncTargetOptions,
): Promise<SyncEngineResult> {
  if (!target.enabled) {
    throw new TargetConfigError(`Tracker target "${target.name}" is disabled.`);
  }

  const engineOptions = engineOptionsFor(target, options.tag);
  if (!engineOptions.selector) {
    throw new TargetConfigError(
      `Tag "${options.tag}" is not mapped in tracker target "${target.name}". Add it under tags.`,
    );
  }

  const credentials = resolveTargetCredentials(target, options.env);
  if (credentials.missing.length > 0) {
    throw new TargetConfigError(
      `Tracker target "${target.name}" needs these environment variables: ${credentials.missing.join(", ")}.`,
    );
  }

  const dryRun = options.dryRun ?? false;
  const adapter = await createTrackerAdapter({ target, credentials, dryRun });
  const statePaths: SyncStatePathOptions = {
    projectRoot: options.projectRoot,
    statePath: options.statePath,
    legacyMappingPath: options.legacyMappingPath,
  };
  const { state } = await readSyncState(statePaths);

  return runSyncEngine({
    ...engineOptions,
    selector: engineOptions.selector,
    direction: options.direction ?? engineOptions.direction,
    adapter,
    repository: options.repository,
    state,
    dryRun,
    persist: (next) => writeSyncState(next, statePaths),
  });
}
