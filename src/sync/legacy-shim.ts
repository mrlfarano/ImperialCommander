import type { SyncAdapter } from "./adapters.js";
import {
  type RemoteDraft,
  type RemoteIssue,
  type ResolvedScope,
  type TagSelector,
  type TrackerAdapter,
  type TrackerCapabilities,
  UnsupportedOperationError,
} from "./tracker.js";

const PUSH_ONLY: TrackerCapabilities = {
  pull: false,
  update: false,
  statuses: "workflow",
  priority: "none",
  subtasks: false,
  dependencies: false,
  comments: false,
};

/**
 * Wraps a legacy one-way adapter (hermes-kanban, t3-code, the local skeleton) as a push-only
 * TrackerAdapter. It can create issues from a draft's source task and nothing else, so the engine
 * must check `capabilities` and never ask it to pull or update.
 */
export function legacyToTracker(legacy: SyncAdapter): TrackerAdapter {
  const provider = legacy.provider;

  return {
    provider,
    dryRun: legacy.dryRun,
    capabilities: PUSH_ONLY,

    async resolveScope(selector: TagSelector): Promise<ResolvedScope> {
      return { provider, selector, data: {} };
    },

    // Legacy adapters have no pull.
    async *listChanged() {},

    async findByMarker() {
      return undefined;
    },

    async create(_scope: ResolvedScope, draft: RemoteDraft): Promise<RemoteIssue> {
      if (!draft.source) {
        throw new Error(`${provider} is a push-only adapter and needs draft.source.`);
      }
      const item = await legacy.push(draft.source);
      return {
        title: draft.title,
        description: draft.description,
        status: draft.status,
        priority: draft.priority,
        parent: draft.parent,
        blockedBy: draft.blockedBy,
        externalId: item.externalId,
        url: item.url ?? "",
        updatedAt: new Date().toISOString(),
        version: "legacy",
        archived: false,
        syncId: draft.syncId,
      };
    },

    async update() {
      throw new UnsupportedOperationError(provider, "update");
    },

    async close() {
      throw new UnsupportedOperationError(provider, "close");
    },
  };
}
