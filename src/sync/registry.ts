import type { TargetCredentials, TrackerProvider, TrackerTarget } from "./targets.js";
import type { TrackerAdapter } from "./tracker.js";

/**
 * Maps a provider to the code that builds its adapter. Built-in adapters load lazily on first
 * use (no import cycle, no startup cost); registerTrackerAdapter overrides one, e.g. with a fake
 * in tests, and unregistering brings the built-in back.
 */
export interface AdapterContext {
  target: TrackerTarget;
  credentials: TargetCredentials;
  dryRun: boolean;
}

export type TrackerAdapterFactory = (
  context: AdapterContext,
) => TrackerAdapter | Promise<TrackerAdapter>;

const factories = new Map<TrackerProvider, TrackerAdapterFactory>();

const BUILT_IN: Partial<Record<TrackerProvider, () => Promise<TrackerAdapterFactory>>> = {
  jira: async () => (await import("./jira/index.js")).createJiraAdapter,
  github: async () => (await import("./github/index.js")).createGitHubAdapter,
  linear: async () => (await import("./linear/index.js")).createLinearAdapter,
  gitlab: async () => (await import("./gitlab/index.js")).createGitLabAdapter,
};

export function registerTrackerAdapter(
  provider: TrackerProvider,
  factory: TrackerAdapterFactory,
): () => void {
  factories.set(provider, factory);
  return () => {
    if (factories.get(provider) === factory) factories.delete(provider);
  };
}

export function hasTrackerAdapter(provider: TrackerProvider): boolean {
  return factories.has(provider) || BUILT_IN[provider] !== undefined;
}

export class AdapterUnavailableError extends Error {
  constructor(provider: TrackerProvider) {
    super(`No ${provider} adapter is available in this version of ImpCom yet.`);
    this.name = "AdapterUnavailableError";
  }
}

export async function createTrackerAdapter(context: AdapterContext): Promise<TrackerAdapter> {
  const provider = context.target.provider;
  const factory = factories.get(provider) ?? (await BUILT_IN[provider]?.());
  if (!factory) throw new AdapterUnavailableError(provider);
  return factory(context);
}
