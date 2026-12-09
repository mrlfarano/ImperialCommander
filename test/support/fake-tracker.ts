import type { SyncProviderName } from "../../src/sync/adapters.js";
import {
  type CanonicalFields,
  type Cursor,
  type RemoteComment,
  type RemoteDraft,
  type RemoteIssue,
  RemoteNotFoundError,
  type RemoteRef,
  type ResolvedScope,
  type TagSelector,
  type TrackerAdapter,
  type TrackerCapabilities,
} from "../../src/sync/tracker.js";

/**
 * In-memory tracker for engine tests and as the reference implementation of the adapter contract.
 * Besides the adapter API it exposes "out of band" hooks that act like a person using the tracker's
 * web UI (remoteEdit, archive) and failure injection for crash and retry scenarios.
 */

export type FakeOperation = "create" | "update" | "close" | "setRelations" | "listChanged";

/** "before": throw without changing anything. "after": apply the change, then throw (a timeout). */
export type FailureMode = "before" | "after";

interface StoredIssue {
  externalId: string;
  externalKey: string;
  fields: CanonicalFields;
  labels: Set<string>;
  project?: string;
  syncId?: string;
  archived: boolean;
  updatedAt: string;
  revision: number;
  comments: RemoteComment[];
}

export interface FakeTrackerOptions {
  provider?: SyncProviderName;
  capabilities?: Partial<TrackerCapabilities>;
  /** Issues per page in listChanged. Small by default so pagination is always exercised. */
  pageSize?: number;
  /** Start of the fake clock. Every mutation advances it by one second. */
  startAt?: string;
}

export class FakeTracker implements TrackerAdapter {
  readonly provider: SyncProviderName;
  readonly dryRun = false;
  readonly capabilities: TrackerCapabilities;

  /** Every adapter call, in order, for assertions. */
  readonly calls: Array<{ op: string; args: unknown[] }> = [];

  private readonly issues = new Map<string, StoredIssue>();
  private readonly failures = new Map<FakeOperation, FailureMode[]>();
  private readonly pageSize: number;
  private clock: number;
  private nextId = 1;

  constructor(options: FakeTrackerOptions = {}) {
    this.provider = options.provider ?? "local";
    this.capabilities = {
      pull: true,
      update: true,
      statuses: "workflow",
      priority: "native",
      subtasks: true,
      dependencies: true,
      comments: true,
      ...options.capabilities,
    };
    this.pageSize = options.pageSize ?? 2;
    this.clock = Date.parse(options.startAt ?? "2026-12-09T09:00:00.000Z");
  }

  // ── adapter API ────────────────────────────────────────────────────────────

  async resolveScope(selector: TagSelector): Promise<ResolvedScope> {
    this.calls.push({ op: "resolveScope", args: [selector] });
    if (!selector.label && !selector.project) {
      throw new Error("Fake tracker scopes need a label or a project.");
    }
    return { provider: this.provider, selector, data: {} };
  }

  async *listChanged(scope: ResolvedScope, cursor: Cursor): AsyncIterable<RemoteIssue> {
    this.calls.push({ op: "listChanged", args: [scope.selector, cursor] });
    this.maybeFail("listChanged", "before");
    const since = cursor.since ? Date.parse(cursor.since) : Number.NEGATIVE_INFINITY;
    const matching = [...this.issues.values()]
      .filter((issue) => this.inScope(issue, scope) && Date.parse(issue.updatedAt) > since)
      .sort(
        (a, b) =>
          a.updatedAt.localeCompare(b.updatedAt) || a.externalId.localeCompare(b.externalId),
      );

    // Yield page by page, like a real paginated API.
    for (let offset = 0; offset < matching.length; offset += this.pageSize) {
      for (const issue of matching.slice(offset, offset + this.pageSize)) {
        yield this.toRemote(issue);
      }
    }
  }

  async findByMarker(scope: ResolvedScope, syncId: string): Promise<RemoteIssue | undefined> {
    this.calls.push({ op: "findByMarker", args: [scope.selector, syncId] });
    const issue = [...this.issues.values()].find(
      (candidate) => candidate.syncId === syncId && this.inScope(candidate, scope),
    );
    return issue ? this.toRemote(issue) : undefined;
  }

  async create(scope: ResolvedScope, draft: RemoteDraft): Promise<RemoteIssue> {
    this.calls.push({ op: "create", args: [scope.selector, draft] });
    this.maybeFail("create", "before");
    const id = this.nextId++;
    const { syncId, source: _source, ...fields } = draft;
    const issue: StoredIssue = {
      externalId: String(10_000 + id),
      externalKey: `FAKE-${id}`,
      fields: { ...fields, blockedBy: [...fields.blockedBy] },
      labels: new Set(scope.selector.label ? [scope.selector.label] : []),
      project: scope.selector.project,
      syncId,
      archived: false,
      updatedAt: this.tick(),
      revision: 1,
      comments: [],
    };
    this.issues.set(issue.externalId, issue);
    this.maybeFail("create", "after");
    return this.toRemote(issue);
  }

  async update(ref: RemoteRef, patch: Partial<CanonicalFields>): Promise<RemoteIssue> {
    this.calls.push({ op: "update", args: [ref, patch] });
    this.maybeFail("update", "before");
    const issue = this.require(ref);
    this.apply(issue, patch);
    this.maybeFail("update", "after");
    return this.toRemote(issue);
  }

  async setRelations(
    ref: RemoteRef,
    relations: { parent?: RemoteRef | null; blockedBy: RemoteRef[] },
  ): Promise<void> {
    this.calls.push({ op: "setRelations", args: [ref, relations] });
    this.maybeFail("setRelations", "before");
    const issue = this.require(ref);
    const syncIdOf = (target: RemoteRef) => {
      const found = this.require(target);
      return found.syncId ?? found.externalId;
    };
    this.apply(issue, {
      blockedBy: relations.blockedBy.map(syncIdOf),
      ...(relations.parent === undefined
        ? {}
        : { parent: relations.parent === null ? undefined : syncIdOf(relations.parent) }),
    });
  }

  async close(ref: RemoteRef, reason: "done" | "cancelled"): Promise<RemoteIssue> {
    this.calls.push({ op: "close", args: [ref, reason] });
    this.maybeFail("close", "before");
    const issue = this.require(ref);
    this.apply(issue, { status: reason });
    return this.toRemote(issue);
  }

  async listComments(ref: RemoteRef, since?: string): Promise<RemoteComment[]> {
    const issue = this.require(ref);
    return issue.comments.filter((comment) => !since || comment.createdAt > since);
  }

  async addComment(ref: RemoteRef, markdown: string): Promise<void> {
    const issue = this.require(ref);
    issue.comments.push({
      id: `c${issue.comments.length + 1}`,
      body: markdown,
      createdAt: this.tick(),
    });
  }

  // ── out-of-band hooks (a person using the tracker) ────────────────────────

  /** Edit an issue as if in the tracker's UI. Bumps updatedAt and version. */
  remoteEdit(externalId: string, patch: Partial<CanonicalFields>): RemoteIssue {
    const issue = this.require({ externalId });
    this.apply(issue, patch);
    return this.toRemote(issue);
  }

  /** Archive or delete in the tracker. Still listed, with archived: true. */
  archive(externalId: string): void {
    const issue = this.require({ externalId });
    issue.archived = true;
    issue.updatedAt = this.tick();
    issue.revision += 1;
  }

  /** Hard delete: gone from listings and lookups entirely. */
  purge(externalId: string): void {
    this.issues.delete(externalId);
  }

  /** Create an issue directly in the tracker, with no ImpCom marker. */
  seedRemote(scopeSelector: TagSelector, fields: CanonicalFields): RemoteIssue {
    const id = this.nextId++;
    const issue: StoredIssue = {
      externalId: String(10_000 + id),
      externalKey: `FAKE-${id}`,
      fields: { ...fields, blockedBy: [...fields.blockedBy] },
      labels: new Set(scopeSelector.label ? [scopeSelector.label] : []),
      project: scopeSelector.project,
      archived: false,
      updatedAt: this.tick(),
      revision: 1,
      comments: [],
    };
    this.issues.set(issue.externalId, issue);
    return this.toRemote(issue);
  }

  /** Queue a failure for the next call of `op`. Several calls queue several failures. */
  failNext(op: FakeOperation, mode: FailureMode = "before"): void {
    this.failures.set(op, [...(this.failures.get(op) ?? []), mode]);
  }

  get(externalId: string): RemoteIssue | undefined {
    const issue = this.issues.get(externalId);
    return issue ? this.toRemote(issue) : undefined;
  }

  all(): RemoteIssue[] {
    return [...this.issues.values()].map((issue) => this.toRemote(issue));
  }

  count(op: string): number {
    return this.calls.filter((call) => call.op === op).length;
  }

  /** Current fake time, ISO 8601. */
  now(): string {
    return new Date(this.clock).toISOString();
  }

  // ── internals ──────────────────────────────────────────────────────────────

  private apply(issue: StoredIssue, patch: Partial<CanonicalFields>): void {
    if (issue.archived) {
      throw new RemoteNotFoundError(this.provider, issue.externalKey);
    }
    const next = { ...issue.fields };
    for (const [key, value] of Object.entries(patch) as Array<[keyof CanonicalFields, unknown]>) {
      (next as Record<string, unknown>)[key] = Array.isArray(value) ? [...value] : value;
    }
    issue.fields = next;
    issue.updatedAt = this.tick();
    issue.revision += 1;
  }

  private require(ref: RemoteRef): StoredIssue {
    const issue = this.issues.get(ref.externalId);
    if (!issue) {
      throw new RemoteNotFoundError(this.provider, ref.externalKey ?? ref.externalId);
    }
    return issue;
  }

  private inScope(issue: StoredIssue, scope: ResolvedScope): boolean {
    const { label, project } = scope.selector;
    return (!label || issue.labels.has(label)) && (!project || issue.project === project);
  }

  private maybeFail(op: FakeOperation, phase: FailureMode): void {
    const queue = this.failures.get(op);
    if (queue?.[0] === phase) {
      queue.shift();
      throw new Error(`Injected ${op} failure (${phase === "after" ? "after commit" : "before"})`);
    }
  }

  private tick(): string {
    this.clock += 1000;
    return new Date(this.clock).toISOString();
  }

  private toRemote(issue: StoredIssue): RemoteIssue {
    return {
      ...issue.fields,
      blockedBy: [...issue.fields.blockedBy],
      externalId: issue.externalId,
      externalKey: issue.externalKey,
      url: `https://fake.tracker/${issue.externalKey}`,
      updatedAt: issue.updatedAt,
      version: `r${issue.revision}`,
      archived: issue.archived,
      syncId: issue.syncId,
    };
  }
}
