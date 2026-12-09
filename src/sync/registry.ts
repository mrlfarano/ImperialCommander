import type { TargetCredentials, TrackerProvider, TrackerTarget } from "./targets.js";
import type { TrackerAdapter } from "./tracker.js";

/**
 * Maps a provider to the code that builds its adapter. Jira, GitHub, Linear and GitLab adapters
 * register themselves here (tracker-sync 9 onward); tests register fakes.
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
  return factories.has(provider);
}

export class AdapterUnavailableError extends Error {
  constructor(provider: TrackerProvider) {
    super(`No ${provider} adapter is available in this version of ImpCom yet.`);
    this.name = "AdapterUnavailableError";
  }
}

export async function createTrackerAdapter(context: AdapterContext): Promise<TrackerAdapter> {
  const factory = factories.get(context.target.provider);
  if (!factory) throw new AdapterUnavailableError(context.target.provider);
  return factory(context);
}
