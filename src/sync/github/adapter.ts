import type { TrackerTarget } from "../targets.js";
import {
  type CanonicalFieldName,
  type CanonicalFields,
  type Cursor,
  type RemoteDraft,
  type RemoteIssue,
  RemoteNotFoundError,
  type RemoteRef,
  RemoteRejectedError,
  type ResolvedScope,
  type TagSelector,
  type TrackerAdapter,
  type TrackerCapabilities,
  type TrackerSnapshot,
  UnsupportedOperationError,
} from "../tracker.js";
import { GitHubApiError, type GitHubClient } from "./client.js";
import {
  type LabelScheme,
  REPO_PATTERN,
  composeBody,
  issueKey,
  labelScheme,
  nativeStatus,
  parseBody,
  parseIssueKey,
  priorityFromGitHub,
  statusFromGitHub,
  statusToGitHub,
  withLabel,
} from "./mapping.js";
import { type ProjectItem, ProjectStatus, projectStatusConfig } from "./project.js";

/** The parts of a GitHub issue the adapter reads. */
export interface GitHubIssue {
  id: number;
  node_id?: string;
  number: number;
  title: string;
  body?: string | null;
  state: "open" | "closed";
  state_reason?: string | null;
  labels: Array<string | { name?: string }>;
  html_url: string;
  updated_at: string;
  created_at?: string;
  milestone?: { number: number; title: string } | null;
  pull_request?: unknown;
  user?: { login?: string } | null;
  issue_dependencies_summary?: { total_blocked_by?: number };
}

interface ScopeData {
  repo: string;
  /** Milestone number for `selector.milestone` (a title). */
  milestone?: number;
}

export interface GitHubAdapterOptions {
  client: GitHubClient;
  target: TrackerTarget;
  dryRun?: boolean;
}

const SUPPORTED_SELECTOR_KEYS = new Set(["label", "milestone", "repo"]);
const LABEL_COLORS = { tag: "1d76db", status: "fbca04", priority: "d93f0b" } as const;

export class GitHubAdapter implements TrackerAdapter {
  readonly provider = "github" as const;
  readonly dryRun: boolean;
  readonly capabilities: TrackerCapabilities = {
    pull: true,
    update: true,
    statuses: "open-closed",
    priority: "label",
    subtasks: true,
    dependencies: true,
    comments: false,
  };

  private readonly client: GitHubClient;
  private readonly target: TrackerTarget;
  private readonly scheme: LabelScheme;
  /** Labels known to exist, per repo. Missing ones are created before they are applied. */
  private readonly knownLabels = new Map<string, Set<string>>();
  private login?: string | null;
  /** False once GitHub answers that sub-issues do not exist here. */
  private subIssues = true;
  /** `<since> <etag>` of the first listing page, saved in the cursor for the next run. */
  private listingEtag?: string;
  /** Status through a Projects v2 field instead of labels, when options.status says so. */
  private readonly project?: ProjectStatus;
  /** Project items by issue node id, from the last listing. */
  private items = new Map<string, ProjectItem>();

  constructor(options: GitHubAdapterOptions) {
    this.client = options.client;
    this.target = options.target;
    this.dryRun = options.dryRun ?? false;
    const scheme = labelScheme(options.target.statusMap, options.target.priorityMap);
    const project = projectStatusConfig(options.target.options, options.target.repo ?? "");
    if (project) {
      this.project = new ProjectStatus(options.client, project, options.target.statusMap);
      // The project field holds the status; no status labels.
      this.scheme = { ...scheme, status: {} };
    } else {
      this.scheme = scheme;
    }
  }

  async resolveScope(selector: TagSelector): Promise<ResolvedScope> {
    const unsupported = Object.keys(selector).filter((key) => !SUPPORTED_SELECTOR_KEYS.has(key));
    if (unsupported.length > 0) {
      throw new Error(
        `GitHub selectors support label, milestone and repo; not ${unsupported.join(", ")}.`,
      );
    }
    const repo = selector.repo ?? this.target.repo;
    if (!repo || !REPO_PATTERN.test(repo)) {
      throw new Error(`GitHub target ${this.target.name} needs a repo as "owner/name".`);
    }
    try {
      await this.client.get(`/repos/${repo}`);
    } catch (error) {
      if (error instanceof GitHubApiError && error.status === 404) {
        throw new Error(`GitHub repo ${repo} was not found, or the token cannot see it.`);
      }
      throw error;
    }
    await this.project?.check();
    const data: ScopeData = { repo };
    if (selector.milestone) data.milestone = await this.milestoneNumber(repo, selector.milestone);
    return { provider: this.provider, selector, data: { ...data } };
  }

  async *listChanged(scope: ResolvedScope, cursor: Cursor): AsyncIterable<RemoteIssue> {
    const { repo, milestone } = scope.data as unknown as ScopeData;
    const since = cursor.since;
    // The ETag is only valid for the same URL, i.e. the same `since`.
    const [etagSince, etag] = splitEtag(cursor.etag);
    let page = await this.client.request<GitHubIssue[]>("GET", `/repos/${repo}/issues`, {
      query: {
        state: "all",
        sort: "updated",
        direction: "asc",
        per_page: 100,
        labels: scope.selector.label,
        milestone,
        since,
      },
      etag: etag && etagSince === (since ?? "") ? etag : undefined,
    });
    this.listingEtag = page.etag ? `${since ?? ""} ${page.etag}` : undefined;
    if (this.project) this.items = await this.project.items();
    const seen = new Set<number>();
    while (!page.notModified) {
      for (const issue of page.data) {
        if (issue.pull_request) continue;
        seen.add(issue.number);
        yield await this.toRemote(repo, issue);
      }
      if (!page.next) break;
      page = await this.client.request<GitHubIssue[]>("GET", page.next);
    }
    if (!this.project) return;

    // A project field change need not touch the issue itself, so the issue listing can miss it.
    for (const item of this.items.values()) {
      if (item.repo !== repo || seen.has(item.issueNumber)) continue;
      if (since && Date.parse(item.updatedAt) < Date.parse(since)) continue;
      const issue = await this.client
        .get<GitHubIssue>(`/repos/${repo}/issues/${item.issueNumber}`)
        .catch((error: unknown) => {
          if (error instanceof GitHubApiError && (error.status === 404 || error.status === 410)) {
            return undefined;
          }
          throw error;
        });
      if (!issue || issue.pull_request || !inScope(issue, scope.selector.label, milestone))
        continue;
      yield await this.toRemote(repo, issue);
    }
  }

  pullCursor(): Partial<Cursor> | undefined {
    return this.listingEtag ? { etag: this.listingEtag } : undefined;
  }

  async findByMarker(scope: ResolvedScope, syncId: string): Promise<RemoteIssue | undefined> {
    const { repo } = scope.data as unknown as ScopeData;
    // Listings are read from the database, so a create from a crashed run shows up at once.
    // Search the newest issues this account opened first; the search API (indexed, so it can
    // lag) covers older or adopted ones.
    const login = await this.viewer();
    const recent = await this.client.get<GitHubIssue[]>(`/repos/${repo}/issues`, {
      query: {
        state: "all",
        sort: "created",
        direction: "desc",
        per_page: 100,
        creator: login ?? undefined,
      },
    });
    const hit = recent.find(
      (issue) => !issue.pull_request && parseBody(issue.body).syncId === syncId,
    );
    if (hit) return this.toRemote(repo, hit);

    const found = await this.client
      .get<{ items: GitHubIssue[] }>("/search/issues", {
        query: { q: `"impcom:sync-id=${syncId}" repo:${repo} in:body is:issue`, per_page: 10 },
      })
      .catch((error: unknown) => {
        if (error instanceof GitHubApiError && error.status === 422) return { items: [] };
        throw error;
      });
    const match = found.items.find((issue) => parseBody(issue.body).syncId === syncId);
    return match ? this.toRemote(repo, match) : undefined;
  }

  async create(scope: ResolvedScope, draft: RemoteDraft): Promise<RemoteIssue> {
    const { repo, milestone } = scope.data as unknown as ScopeData;
    const target = statusToGitHub(draft.status, this.scheme);
    const labels = [
      scope.selector.label,
      target.label,
      draft.priority ? this.scheme.priority[draft.priority] : undefined,
    ].filter((label): label is string => Boolean(label));
    await this.ensureLabels(repo, labels);

    let issue = await this.client
      .post<GitHubIssue>(`/repos/${repo}/issues`, {
        title: draft.title,
        body: composeBody(draft.description, draft.syncId),
        labels,
        ...(milestone ? { milestone } : {}),
      })
      .catch((error: unknown) => {
        if (error instanceof GitHubApiError && error.status >= 400 && error.status < 500) {
          throw new RemoteRejectedError(error.message, { cause: error });
        }
        throw error;
      });
    if (draft.parentRef) await this.linkSubIssue(draft.parentRef, issue);
    const item =
      this.project && issue.node_id
        ? await this.project.set(issue.node_id, draft.status)
        : undefined;
    if (target.state === "closed") {
      issue = await this.client.patch<GitHubIssue>(`/repos/${repo}/issues/${issue.number}`, {
        state: "closed",
        state_reason: target.stateReason,
      });
    }
    return this.toRemote(repo, issue, [], item);
  }

  async update(ref: RemoteRef, patch: Partial<CanonicalFields>): Promise<RemoteIssue> {
    const { repo, number } = this.address(ref);
    const current = await this.notFoundAsRemote(ref, () =>
      this.client.get<GitHubIssue>(`/repos/${repo}/issues/${number}`),
    );
    const body: Record<string, unknown> = {};
    if (patch.title !== undefined && patch.title !== current.title) body.title = patch.title;
    if (patch.description !== undefined) {
      const { description, syncId } = parseBody(current.body);
      if (patch.description !== description) body.body = composeBody(patch.description, syncId);
    }

    const before = labelNames(current.labels);
    let labels = before;
    if (patch.status !== undefined) {
      const target = statusToGitHub(patch.status, this.scheme);
      labels = withLabel(labels, Object.values(this.scheme.status), target.label);
      if (target.state !== current.state) {
        body.state = target.state;
        if (target.stateReason) body.state_reason = target.stateReason;
      } else if (target.state === "closed" && target.stateReason !== current.state_reason) {
        // Reopen-free switch between done and cancelled.
        body.state = "closed";
        body.state_reason = target.stateReason;
      }
    }
    if (patch.priority !== undefined) {
      const label = patch.priority ? this.scheme.priority[patch.priority] : undefined;
      labels = withLabel(labels, Object.values(this.scheme.priority), label);
    }
    if (!sameLabels(before, labels)) {
      await this.ensureLabels(
        repo,
        labels.filter((label) => !before.includes(label)),
      );
      body.labels = labels;
    }

    const item =
      this.project && patch.status !== undefined && current.node_id
        ? await this.project.set(current.node_id, patch.status)
        : undefined;
    const updated =
      Object.keys(body).length > 0
        ? await this.notFoundAsRemote(ref, () =>
            this.client.patch<GitHubIssue>(`/repos/${repo}/issues/${number}`, body),
          )
        : current;
    return this.toRemote(repo, updated, undefined, item);
  }

  close(ref: RemoteRef, reason: "done" | "cancelled"): Promise<RemoteIssue> {
    return this.update(ref, { status: reason });
  }

  /** A tag move: swap the tag label and the milestone. Moving between repos is not done here. */
  async moveScope(ref: RemoteRef, from: ResolvedScope, to: ResolvedScope): Promise<RemoteIssue> {
    const source = from.data as unknown as ScopeData;
    const dest = to.data as unknown as ScopeData;
    if (source.repo !== dest.repo) {
      throw new UnsupportedOperationError(this.provider, "moving issues between repositories");
    }
    const { repo, number } = this.address(ref);
    const current = await this.notFoundAsRemote(ref, () =>
      this.client.get<GitHubIssue>(`/repos/${repo}/issues/${number}`),
    );
    const before = labelNames(current.labels);
    const fromLabel = from.selector.label;
    const toLabel = to.selector.label;
    const labels = withLabel(
      before,
      fromLabel && fromLabel.toLowerCase() !== toLabel?.toLowerCase() ? [fromLabel] : [],
      toLabel && !before.some((l) => l.toLowerCase() === toLabel.toLowerCase())
        ? toLabel
        : undefined,
    );
    const body: Record<string, unknown> = {};
    if (!sameLabels(before, labels)) {
      if (toLabel) await this.ensureLabels(repo, [toLabel]);
      body.labels = labels;
    }
    if ((current.milestone?.number ?? undefined) !== dest.milestone) {
      if (dest.milestone !== undefined || source.milestone !== undefined) {
        body.milestone = dest.milestone ?? null;
      }
    }
    const updated =
      Object.keys(body).length > 0
        ? await this.notFoundAsRemote(ref, () =>
            this.client.patch<GitHubIssue>(`/repos/${repo}/issues/${number}`, body),
          )
        : current;
    return this.toRemote(repo, updated);
  }

  async setRelations(
    ref: RemoteRef,
    relations: { blockedBy: RemoteRef[]; isManaged?: (ref: RemoteRef) => boolean },
  ): Promise<void> {
    if (!this.capabilities.dependencies) return;
    const { repo, number } = this.address(ref);
    const path = `/repos/${repo}/issues/${number}/dependencies/blocked_by`;
    const current = await this.blockers(repo, number);
    if (current === undefined) return;
    const wanted = new Set(relations.blockedBy.map((blocker) => blocker.externalId));
    for (const blocker of relations.blockedBy) {
      if (!current.includes(blocker.externalId)) {
        await this.client.post(path, { issue_id: Number(blocker.externalId) });
      }
    }
    for (const id of current) {
      if (wanted.has(id)) continue;
      // Never drop a dependency on an issue ImpCom does not sync: no task can express it.
      if (relations.isManaged && !relations.isManaged({ externalId: id })) continue;
      await this.client.delete(`${path}/${id}`);
    }
  }

  async discover(): Promise<TrackerSnapshot> {
    const repo = this.target.repo as string;
    const login = await this.viewer();
    const [milestones, labels, events] = await Promise.all([
      this.client.get<Array<{ number: number; title: string }>>(`/repos/${repo}/milestones`, {
        query: { state: "open", per_page: 100 },
      }),
      this.client
        .get<Array<{ name: string }>>(`/repos/${repo}/labels`, { query: { per_page: 100 } })
        .catch(() => []),
      this.client
        .get<GitHubEvent[]>(`/repos/${repo}/issues/events`, { query: { per_page: 100 } })
        .catch(() => []),
    ]);
    return {
      provider: this.provider,
      account: login ? { id: login, name: login } : undefined,
      project: repo,
      projects: [{ key: repo, name: repo }],
      // Label mode has no workflow for setup to map; a project field does.
      statuses: this.project ? await this.project.statuses() : [],
      issueTypes: [],
      priorities: [],
      linkTypes: [],
      containers: milestones.map((m) => ({
        kind: "milestone" as const,
        key: m.title,
        name: m.title,
      })),
      labels: labels.map((label) => label.name),
      activity: this.activity(events, login),
    };
  }

  isStaleVersion(seen: string, known: string): boolean {
    const a = Date.parse(seen);
    const b = Date.parse(known);
    return Number.isFinite(a) && Number.isFinite(b) && a < b;
  }

  // ── helpers ────────────────────────────────────────────────────────────────

  private async toRemote(
    repo: string,
    issue: GitHubIssue,
    knownBlockers?: string[],
    knownItem?: ProjectItem,
  ): Promise<RemoteIssue> {
    const labels = labelNames(issue.labels);
    const state = { state: issue.state, state_reason: issue.state_reason, labels };
    const { description, syncId } = parseBody(issue.body);
    const item = knownItem ?? (issue.node_id ? this.items.get(issue.node_id) : undefined);
    if (knownItem && issue.node_id) this.items.set(issue.node_id, knownItem);
    // A project edit moves the item's time, not always the issue's: the later one is the version.
    const updatedAt =
      item && Date.parse(item.updatedAt) > Date.parse(issue.updated_at)
        ? item.updatedAt
        : issue.updated_at;
    const remote: RemoteIssue = {
      externalId: String(issue.id),
      externalKey: issueKey(repo, issue.number),
      url: issue.html_url,
      title: issue.title,
      description,
      status:
        this.project && issue.state === "open"
          ? this.project.statusFor(item?.option)
          : statusFromGitHub(state, this.scheme),
      nativeStatus:
        this.project && issue.state === "open"
          ? `open:project:${item?.option ?? ""}`
          : nativeStatus(state, this.scheme),
      priority: priorityFromGitHub(labels, this.scheme),
      blockedBy: [],
      updatedAt,
      version: updatedAt,
      archived: false,
      ...(syncId ? { syncId } : {}),
    };
    if (this.capabilities.dependencies) {
      const total = issue.issue_dependencies_summary?.total_blocked_by;
      const blockers =
        knownBlockers ?? (total === 0 ? [] : await this.blockers(repo, issue.number));
      if (blockers) remote.blockedByExternalIds = blockers;
    }
    return remote;
  }

  /** Blocker issue ids, or undefined when this GitHub has no dependencies API. */
  private async blockers(repo: string, number: number): Promise<string[] | undefined> {
    try {
      const ids: string[] = [];
      let page = await this.client.request<GitHubIssue[]>(
        "GET",
        `/repos/${repo}/issues/${number}/dependencies/blocked_by`,
        { query: { per_page: 100 } },
      );
      for (;;) {
        ids.push(...page.data.map((issue) => String(issue.id)));
        if (!page.next) return ids;
        page = await this.client.request<GitHubIssue[]>("GET", page.next);
      }
    } catch (error) {
      // Older GitHub Enterprise Server versions lack the endpoint: stop syncing dependencies.
      if (error instanceof GitHubApiError && (error.status === 404 || error.status === 410)) {
        const exists = await this.client
          .get(`/repos/${repo}/issues/${number}`)
          .then(() => true)
          .catch(() => false);
        if (exists) {
          (this.capabilities as { dependencies: boolean }).dependencies = false;
          return undefined;
        }
      }
      throw error;
    }
  }

  /**
   * Hangs a new issue under its parent as a sub-issue. The issue already exists, so a refusal
   * leaves it standing on its own rather than failing the create; a GitHub without sub-issues
   * (404/410) turns the link off for the rest of the run.
   */
  private async linkSubIssue(parent: RemoteRef, issue: GitHubIssue): Promise<void> {
    if (!this.subIssues) return;
    const { repo, number } = this.address(parent);
    await this.client
      .post(`/repos/${repo}/issues/${number}/sub_issues`, { sub_issue_id: issue.id })
      .catch((error: unknown) => {
        if (!(error instanceof GitHubApiError)) throw error;
        if (error.status === 404 || error.status === 410) this.subIssues = false;
      });
  }

  private address(ref: RemoteRef): { repo: string; number: number } {
    const parsed = parseIssueKey(ref.externalKey);
    if (!parsed) throw new RemoteNotFoundError(this.provider, ref.externalKey ?? ref.externalId);
    return parsed;
  }

  private async milestoneNumber(repo: string, title: string): Promise<number> {
    if (/^\d+$/.test(title)) return Number(title);
    const milestones = await this.client.get<Array<{ number: number; title: string }>>(
      `/repos/${repo}/milestones`,
      { query: { state: "all", per_page: 100 } },
    );
    const found = milestones.find((m) => m.title.toLowerCase() === title.toLowerCase());
    if (!found) throw new Error(`GitHub repo ${repo} has no milestone "${title}".`);
    return found.number;
  }

  /** The token's login, or null for tokens without a user (GitHub App installations). */
  private async viewer(): Promise<string | null> {
    if (this.login === undefined) {
      this.login = await this.client
        .get<{ login: string }>("/user")
        .then((user) => user.login)
        .catch(() => null);
    }
    return this.login;
  }

  private async ensureLabels(repo: string, labels: string[]): Promise<void> {
    if (labels.length === 0) return;
    let known = this.knownLabels.get(repo);
    if (!known) {
      known = new Set();
      this.knownLabels.set(repo, known);
    }
    for (const label of labels) {
      const key = label.toLowerCase();
      if (known.has(key)) continue;
      try {
        await this.client.get(`/repos/${repo}/labels/${encodeURIComponent(label)}`);
      } catch (error) {
        if (!(error instanceof GitHubApiError && error.status === 404)) throw error;
        await this.client
          .post(`/repos/${repo}/labels`, {
            name: label,
            color: this.labelColor(label),
            description: "Managed by ImpCom sync",
          })
          .catch((createError: unknown) => {
            // Someone else created it meanwhile.
            if (!(createError instanceof GitHubApiError && createError.status === 422)) {
              throw createError;
            }
          });
      }
      known.add(key);
    }
  }

  private labelColor(label: string): string {
    const lower = label.toLowerCase();
    if (Object.values(this.scheme.status).some((l) => l.toLowerCase() === lower)) {
      return LABEL_COLORS.status;
    }
    if (Object.values(this.scheme.priority).some((l) => l.toLowerCase() === lower)) {
      return LABEL_COLORS.priority;
    }
    return LABEL_COLORS.tag;
  }

  private activity(events: GitHubEvent[], login: string | null): TrackerSnapshot["activity"] {
    const edits: TrackerSnapshot["activity"]["edits"] = {};
    const issues = new Set<number>();
    let oldest = Date.now();
    const statusLabels = new Set(Object.values(this.scheme.status).map((l) => l.toLowerCase()));
    const priorityLabels = new Set(Object.values(this.scheme.priority).map((l) => l.toLowerCase()));
    for (const event of events) {
      let field: CanonicalFieldName | undefined;
      const label = event.label?.name?.toLowerCase();
      if (event.event === "renamed") field = "title";
      else if (event.event === "closed" || event.event === "reopened") field = "status";
      else if ((event.event === "labeled" || event.event === "unlabeled") && label) {
        if (statusLabels.has(label)) field = "status";
        else if (priorityLabels.has(label)) field = "priority";
      } else if (event.event === "blocked_by_added" || event.event === "blocked_by_removed") {
        field = "blockedBy";
      }
      if (event.issue?.number) issues.add(event.issue.number);
      const at = Date.parse(event.created_at ?? "");
      if (Number.isFinite(at)) oldest = Math.min(oldest, at);
      if (!field) continue;
      const counts = edits[field] ?? { people: 0, impcom: 0 };
      if (login && event.actor?.login === login) counts.impcom += 1;
      else counts.people += 1;
      edits[field] = counts;
    }
    return {
      issues: issues.size,
      days: Math.max(1, Math.round((Date.now() - oldest) / 86_400_000)),
      edits,
      // Issue events record renames, state and labels, not body edits.
      tracked: ["title", "status", "priority", "blockedBy"],
    };
  }

  private async notFoundAsRemote<T>(ref: RemoteRef, run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (error) {
      if (error instanceof GitHubApiError && (error.status === 404 || error.status === 410)) {
        throw new RemoteNotFoundError(this.provider, ref.externalKey ?? ref.externalId);
      }
      throw error;
    }
  }
}

interface GitHubEvent {
  event: string;
  actor?: { login?: string } | null;
  label?: { name?: string };
  issue?: { number?: number };
  created_at?: string;
}

function labelNames(labels: GitHubIssue["labels"]): string[] {
  return labels
    .map((label) => (typeof label === "string" ? label : label.name))
    .filter((name): name is string => Boolean(name));
}

function sameLabels(a: string[], b: string[]): boolean {
  const left = new Set(a.map((l) => l.toLowerCase()));
  const right = new Set(b.map((l) => l.toLowerCase()));
  return left.size === right.size && [...left].every((l) => right.has(l));
}

function splitEtag(value: string | undefined): [string | undefined, string | undefined] {
  if (!value) return [undefined, undefined];
  const space = value.indexOf(" ");
  return space < 0 ? ["", value] : [value.slice(0, space), value.slice(space + 1)];
}

function inScope(
  issue: GitHubIssue,
  label: string | undefined,
  milestone: number | undefined,
): boolean {
  if (
    label &&
    !labelNames(issue.labels).some((name) => name.toLowerCase() === label.toLowerCase())
  ) {
    return false;
  }
  return milestone === undefined || issue.milestone?.number === milestone;
}
