import type { Task, TaskPriority, TaskStatus } from "../schemas/index.js";
import type { SyncProviderName } from "./adapters.js";

/**
 * Provider-neutral model for two-way tracker sync. The SyncEngine owns all merge, conflict and
 * identity logic; a TrackerAdapter only translates this model to and from one tracker's API.
 * See docs/research/2026-12-09-bidirectional-tracker-sync.md (section 4.4).
 */

/** The fields that are compared, merged and stored in a binding's base snapshot. */
export interface CanonicalFields {
  title: string;
  /** Free text the user wrote. Generated sections (details, test strategy) are not part of it. */
  description: string;
  status: TaskStatus;
  /** The tracker's own status name, kept so pulls do not lose detail (e.g. "Ready for QA"). */
  nativeStatus?: string;
  /** null = the tracker has no priority for this issue. */
  priority: TaskPriority | null;
  /** Parent issue as a syncId. */
  parent?: string;
  /** Issues that block this one, as syncIds. Order is not significant. */
  blockedBy: string[];
}

export const CANONICAL_FIELD_NAMES = [
  "title",
  "description",
  "status",
  "priority",
  "parent",
  "blockedBy",
] as const satisfies ReadonlyArray<keyof CanonicalFields>;

export type CanonicalFieldName = (typeof CANONICAL_FIELD_NAMES)[number];

/** How to address an issue in the tracker. */
export interface RemoteRef {
  /** Stable internal id (Jira issue id, GitHub issue id, Linear uuid, GitLab iid). */
  externalId: string;
  /** Human key where the tracker has one (Jira "ICM-12", GitHub number). */
  externalKey?: string;
  url?: string;
}

export interface RemoteIssue extends CanonicalFields, RemoteRef {
  url: string;
  /** Tracker-reported last modification time, ISO 8601. */
  updatedAt: string;
  /** Opaque change token (etag or updated timestamp) used to skip unchanged issues. */
  version: string;
  /** Archived or deleted in the tracker. Pulls must surface these so they can be tombstoned. */
  archived: boolean;
  /** The ImpCom sync id found on the issue through the provider's marker, if any. */
  syncId?: string;
  /**
   * Blockers by the tracker's own issue ids, for trackers that cannot see the blockers' markers
   * (Jira issue links). The engine maps them to sync ids through its bindings, and ignores
   * blockers it does not sync. When set, it replaces `blockedBy`.
   */
  blockedByExternalIds?: string[];
  /**
   * The parent issue, for a native child issue (Jira sub-task, Linear sub-issue, GitHub
   * sub-issue). Not set for epic membership, which is a scope, not a parent task.
   */
  parentRef?: RemoteRef;
}

/** What the engine asks an adapter to create. */
export interface RemoteDraft extends CanonicalFields {
  syncId: string;
  /** Create the issue as a native child of this one (an ImpCom subtask of a synced task). */
  parentRef?: RemoteRef;
  /**
   * The source task. Only push-only shims (hermes-kanban, t3-code) need it, because their legacy
   * adapters render the whole task themselves.
   */
  source?: Task;
}

/** A read-only picture of a tracker, for `sync setup` to propose a target from (design 4.11). */
export interface TrackerSnapshot {
  provider: SyncProviderName;
  account?: { id: string; name?: string };
  /** The project setup looked at closely (statuses, containers, activity). */
  project?: string;
  projects: Array<{ key: string; name: string }>;
  /**
   * Workflow statuses. `maps` is what the adapter already reads the status as without a
   * statusMap entry (omit it when the adapter maps by well-known names, like Jira).
   */
  statuses: Array<{
    name: string;
    category: "new" | "indeterminate" | "done";
    maps?: TaskStatus;
  }>;
  issueTypes: string[];
  /** Highest first. */
  priorities: string[];
  linkTypes: Array<{ name: string; inward: string; outward: string }>;
  /**
   * Things a tag could bind to: epics, milestones, projects. `deliverable` marks a container that
   * holds one piece of work (Linear projects), which setup binds to like an epic.
   */
  containers: Array<{
    kind: "epic" | "milestone" | "project";
    key: string;
    name: string;
    deliverable?: boolean;
  }>;
  labels: string[];
  /** Recent edits by field: by people, and by this account (ImpCom's own writes). */
  activity: {
    issues: number;
    days: number;
    edits: Partial<Record<CanonicalFieldName, { people: number; impcom: number }>>;
    /** Fields the activity sample can see. Omitted: all of them. A field not listed is unknown. */
    tracked?: CanonicalFieldName[];
  };
}

/** Where a tag lives in a tracker. Which keys apply depends on the provider. */
export interface TagSelector {
  label?: string;
  epic?: string;
  project?: string;
  component?: string;
  milestone?: string;
  team?: string;
  repo?: string;
}

/** A selector after the adapter validated it and cached what it needs (workflow, link types...). */
export interface ResolvedScope {
  provider: SyncProviderName;
  selector: TagSelector;
  /** Adapter-private data. The engine never reads it. */
  data: Record<string, unknown>;
}

/** Pull position for one target and tag. Each provider uses the parts it supports. */
export interface Cursor {
  since?: string;
  etag?: string;
  nextPageToken?: string;
}

export interface RemoteComment {
  id: string;
  author?: string;
  body: string;
  createdAt: string;
}

export interface TrackerCapabilities {
  /** Can the adapter list remote issues? False for push-only shims. */
  pull: boolean;
  /** Can the adapter modify an issue after creating it? */
  update: boolean;
  /** "workflow" = many statuses reached by transitions; "open-closed" = two states plus labels. */
  statuses: "workflow" | "open-closed";
  priority: "native" | "label" | "none";
  /** ImpCom subtasks become native child issues (create with `RemoteDraft.parentRef`). */
  subtasks: boolean;
  dependencies: boolean;
  comments: boolean;
}

export interface TrackerAdapter {
  readonly provider: SyncProviderName;
  readonly dryRun: boolean;
  readonly capabilities: TrackerCapabilities;

  /** Validate a tag's selector and cache whatever later calls need. Throws on a bad selector. */
  resolveScope(selector: TagSelector): Promise<ResolvedScope>;

  /** Issues in scope that changed since the cursor, archived ones included. */
  listChanged(scope: ResolvedScope, cursor: Cursor): AsyncIterable<RemoteIssue>;

  /** Look up an issue by its marker, so a retried create cannot make a duplicate. */
  findByMarker(
    scope: ResolvedScope,
    syncId: string,
    options?: FindByMarkerOptions,
  ): Promise<RemoteIssue | undefined>;

  create(scope: ResolvedScope, draft: RemoteDraft): Promise<RemoteIssue>;

  /** Only the fields present in `patch` change. Status changes may take several transitions. */
  update(ref: RemoteRef, patch: Partial<CanonicalFields>): Promise<RemoteIssue>;

  /**
   * Replace the issue's parent and blockers. Targets are refs, already resolved by the engine.
   * `isManaged` says whether ImpCom syncs an issue: adapters must not remove a relation to an
   * issue it does not manage, because local tasks cannot express it.
   */
  setRelations?(
    ref: RemoteRef,
    relations: {
      parent?: RemoteRef | null;
      blockedBy: RemoteRef[];
      isManaged?: (ref: RemoteRef) => boolean;
    },
  ): Promise<void>;

  /**
   * Move an issue from one tag's scope to another's (design 4.1: relabel, change epic, milestone
   * or project) when its task moves between tags. Throw UnsupportedOperationError for a move the
   * tracker cannot make (e.g. to another project); the engine then keeps the issue where it is.
   */
  moveScope?(ref: RemoteRef, from: ResolvedScope, to: ResolvedScope): Promise<RemoteIssue>;

  /** Close without deleting. Used when the local task is removed. */
  close(ref: RemoteRef, reason: "done" | "cancelled"): Promise<RemoteIssue>;

  /** Inspect the tracker without changing anything, for `sync setup`. */
  discover?(): Promise<TrackerSnapshot>;

  /**
   * How a value reads back after this adapter writes it, for trackers that store text or status
   * in their own format (Jira: Markdown → ADF → Markdown). The engine uses it so a lossy round
   * trip is not mistaken for a remote edit. Omit it when values round-trip exactly.
   */
  roundTrip?(field: "title" | "description", value: string): string;

  /**
   * True when `seen` is an older read of an issue than `known`. Search indexes can lag a write
   * (Jira's /search/jql has no read-after-write consistency), so a pull right after a push can
   * return the issue as it was before. Without this, that stale copy would look like a remote edit
   * and undo the push. Omit it when versions are not ordered.
   */
  isStaleVersion?(seen: string, known: string): boolean;

  /**
   * Extra cursor parts to save after a complete listChanged (e.g. GitHub's ETag for the listing
   * URL). The engine owns `since`; this cannot override it.
   */
  pullCursor?(): Partial<Cursor> | undefined;

  listComments?(ref: RemoteRef, since?: string): Promise<RemoteComment[]>;
  addComment?(ref: RemoteRef, markdown: string): Promise<void>;
}

/** The issue no longer exists in the tracker (deleted, or never existed). The engine tombstones it. */
export interface FindByMarkerOptions {
  /**
   * ISO time after which the issue may have been created. When that is recent, an adapter whose
   * search index lags writes can wait for it to catch up before saying the issue does not exist.
   */
  createdAfter?: string;
}

/** The tracker refused a write outright (validation, permissions), so nothing was created. */
export class RemoteRejectedError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "RemoteRejectedError";
  }
}

export class RemoteNotFoundError extends Error {
  constructor(provider: SyncProviderName, ref: string) {
    super(`${provider} issue ${ref} was not found.`);
    this.name = "RemoteNotFoundError";
  }
}

export class UnsupportedOperationError extends Error {
  constructor(provider: SyncProviderName, operation: string) {
    super(`${provider} does not support ${operation}.`);
    this.name = "UnsupportedOperationError";
  }
}
