import { FileTaskRepository } from "../storage/index.js";
import type { SyncDirection } from "../sync/engine.js";
import {
  type SyncCommandRunner,
  type SyncProviderName,
  type SyncScope,
  runExternalSync,
} from "../sync/sync.js";
import type { TaskCommandOptions } from "./tasks.js";
import { targetSyncCommand, watchTargetSync } from "./tracker-sync.js";

export interface SyncCommandOptions extends TaskCommandOptions {
  provider?: SyncProviderName;
  dryRun?: boolean;
  write?: boolean;
  json?: boolean;
  projectRoot?: string;
  mappingPath?: string;
  board?: string;
  scope?: SyncScope;
  assignee?: string;
  goal?: boolean;
  hermesCommand?: string;
  t3Command?: string;
  worktree?: string;
  t3Provider?: string;
  t3Model?: string;
  commandRunner?: SyncCommandRunner;
  /** A tracker target from integrations.trackers; replaces --provider. */
  target?: string;
  /** With --target: every tag the target maps (or every tag, when it maps "*"). */
  allTags?: boolean;
  direction?: SyncDirection;
  /** With --target: sync again every --interval until stopped. */
  watch?: boolean;
  /** Polling interval for --watch, e.g. "5m". Default 5m, at least 30s. */
  interval?: string;
  /** Where --watch prints each round. Default console.log. */
  onRound?: (report: string) => void;
  /** Stops --watch. The CLI aborts it on Ctrl-C. */
  signal?: AbortSignal;
}

export async function syncCommand(options: SyncCommandOptions = {}): Promise<string> {
  if (options.watch) {
    if (!options.target) throw new Error("--watch needs --target.");
    const rounds = await watchTargetSync({
      target: options.target,
      tag: options.tag,
      allTags: options.allTags,
      direction: options.direction,
      dryRun: options.dryRun,
      write: options.write,
      json: options.json,
      file: options.file,
      projectRoot: options.projectRoot,
      interval: options.interval,
      signal: options.signal,
      onRound: options.onRound ?? ((report) => console.log(report)),
    });
    return `Stopped watching ${options.target} after ${rounds} round(s).`;
  }
  if (options.interval) throw new Error("--interval needs --watch.");
  if (options.target) {
    return targetSyncCommand({
      target: options.target,
      tag: options.tag,
      allTags: options.allTags,
      direction: options.direction,
      dryRun: options.dryRun,
      write: options.write,
      json: options.json,
      file: options.file,
      projectRoot: options.projectRoot,
    });
  }
  if (options.allTags || options.direction) {
    throw new Error("--all-tags and --direction need --target.");
  }
  const provider = options.provider ?? "local";
  const repository = new FileTaskRepository({
    storePath: options.file,
    currentTag: options.tag,
    projectRoot: options.projectRoot,
  });
  const result = await runExternalSync(repository, {
    provider,
    tag: options.tag,
    // An explicit --dry-run always wins over --write.
    dryRun: options.dryRun === true ? true : !options.write,
    projectRoot: options.projectRoot,
    mappingPath: options.mappingPath,
    board: options.board,
    scope: options.scope,
    assignee: options.assignee,
    goal: options.goal,
    hermesCommand: options.hermesCommand,
    t3Command: options.t3Command,
    worktreeBase: options.worktree,
    t3Provider: options.t3Provider,
    t3Model: options.t3Model,
    commandRunner: options.commandRunner,
  });

  if (options.json) {
    return JSON.stringify(result, null, 2);
  }

  const linked = result.linked > 0 ? ` linked ${result.linked} dependencies;` : "";
  return `${result.dryRun ? "Planned" : "Synced"} ${result.pushed} tasks with ${provider};${linked} pulled ${result.pulled} items.`;
}
