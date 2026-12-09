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
import { GitLabApiError, type GitLabClient } from "./client.js";
import {
  type LabelScheme,
  PROJECT_PATTERN,
  composeBody,
  issueKey,
  labelScheme,
  nativeStatus,
  parseBody,
  parseIssueKey,
  priorityFromGitLab,
  statusFromGitLab,
  statusToGitLab,
} from "./mapping.js";

/**
 * GitLab Issues through REST v4 (design 4.6, task 17).
 *
 * Status is opened/closed plus `status::*` labels, priority `priority::*`, the marker a hidden
 * comment in the description. Pulls use keyset pagination ordered by updated_at (offset paging on
 * instances older than 18.3, which ignore it; both page by Link header). Dependencies are
 * `is_blocked_by` issue links, which need Premium: where the tier refuses or ignores them, the
 * adapter falls back to `relates_to` links people can see, and keeps the blocker ids in a hidden
 * description marker so dependencies still round-trip.
 */

/** The parts of a GitLab issue the adapter reads. */
export interface GitLabIssue {
  id: number;
  iid: number;
  project_id: number;
  title: string;
  description?: string | null;
  state: "opened" | "closed";
  labels: string[];
  web_url: string;
  updated_at: string;
  created_at?: string;
  milestone?: { id: number; title: string } | null;
  moved_to_id?: number | null;
  author?: { username?: string } | null;
}

/** An issue as the links API lists it: the linked issue plus the link. */
interface LinkedIssue {
  id: number;
  iid: number;
  project_id: number;
  issue_link_id: number;
  link_type: "relates_to" | "blocks" | "is_blocked_by";
}

interface ScopeData {
  project: string;
  milestoneId?: number;
}

export interface GitLabAdapterOptions {
  client: GitLabClient;
  target: TrackerTarget;
  dryRun?: boolean;
}

const SUPPORTED_SELECTOR_KEYS = new Set(["label", "milestone", "project"]);

export class GitLabAdapter implements TrackerAdapter {
  readonly provider = "gitlab" as const;
  readonly dryRun: boolean;
  readonly capabilities: TrackerCapabilities = {
    pull: true,
    update: true,
    statuses: "open-closed",
    priority: "label",
    subtasks: false,
    dependencies: true,
    comments: false,
  };

  private readonly client: GitLabClient;
  private readonly target: TrackerTarget;
  private readonly scheme: LabelScheme;
  /**
   * Whether this instance stores `is_blocked_by` links: unknown until the first write, false on
   * Free (or when `options.blockingLinks` is false).
   */
  private blockingLinks?: boolean;
  private username?: string | null;

  constructor(options: GitLabAdapterOptions) {
    this.client = options.client;
    this.target = options.target;
    this.dryRun = options.dryRun ?? false;
    this.scheme = labelScheme(options.target.statusMap, options.target.priorityMap);
    if (options.target.options.blockingLinks === false) this.blockingLinks = false;
  }

  async resolveScope(selector: TagSelector): Promise<ResolvedScope> {
    const unsupported = Object.keys(selector).filter((key) => !SUPPORTED_SELECTOR_KEYS.has(key));
    if (unsupported.length > 0) {
      throw new Error(
        `GitLab selectors support label, milestone and project; not ${unsupported.join(", ")}.`,
      );
    }
    const project = selector.project ?? this.target.project;
    if (!project || !PROJECT_PATTERN.test(project)) {
      throw new Error(
        `GitLab target ${this.target.name} needs a project path like "group/project".`,
      );
    }
    try {
      await this.client.get(projectPath(project));
    } catch (error) {
      if (error instanceof GitLabApiError && error.status === 404) {
        throw new Error(`GitLab project ${project} was not found, or the token cannot see it.`);
      }
      throw error;
    }
    const data: ScopeData = { project };
    if (selector.milestone) data.milestoneId = await this.milestoneId(project, selector.milestone);
    return { provider: this.provider, selector, data: { ...data } };
  }

  async *listChanged(scope: ResolvedScope, cursor: Cursor): AsyncIterable<RemoteIssue> {
    const { project } = scope.data as unknown as ScopeData;
    let page = await this.client.request<GitLabIssue[]>("GET", `${projectPath(project)}/issues`, {
      query: {
        pagination: "keyset",
        order_by: "updated_at",
        sort: "asc",
        per_page: 100,
        labels: scope.selector.label,
        milestone: scope.selector.milestone,
        updated_after: cursor.since,
      },
    });
    for (;;) {
      for (const issue of page.data) yield await this.toRemote(project, issue);
      if (!page.next) return;
      page = await this.client.request<GitLabIssue[]>("GET", page.next);
    }
  }

  async findByMarker(scope: ResolvedScope, syncId: string): Promise<RemoteIssue | undefined> {
    const { project } = scope.data as unknown as ScopeData;
    const path = `${projectPath(project)}/issues`;
    // The newest issues this account opened first: a create from a crashed run is there at once.
    const recent = await this.client.get<GitLabIssue[]>(path, {
      query: { scope: "created_by_me", order_by: "created_at", sort: "desc", per_page: 100 },
    });
    const hit = recent.find((issue) => parseBody(issue.description).syncId === syncId);
    if (hit) return this.toRemote(project, hit);
    // Then a search of titles and descriptions, for older or adopted issues.
    const found = await this.client.get<GitLabIssue[]>(path, {
      query: { search: `impcom:sync-id=${syncId}`, per_page: 20 },
    });
    const match = found.find((issue) => parseBody(issue.description).syncId === syncId);
    return match ? this.toRemote(project, match) : undefined;
  }

  async create(scope: ResolvedScope, draft: RemoteDraft): Promise<RemoteIssue> {
    const { project, milestoneId } = scope.data as unknown as ScopeData;
    const target = statusToGitLab(draft.status, this.scheme);
    const labels = [
      scope.selector.label,
      target.label,
      draft.priority ? this.scheme.priority[draft.priority] : undefined,
    ].filter((label): label is string => Boolean(label));
    const issueType = this.target.options.issueType;

    let issue = await this.client
      .post<GitLabIssue>(`${projectPath(project)}/issues`, {
        title: draft.title,
        description: composeBody(draft.description, draft.syncId),
        // GitLab creates labels that do not exist yet.
        ...(labels.length > 0 ? { labels: labels.join(",") } : {}),
        ...(milestoneId ? { milestone_id: milestoneId } : {}),
        ...(typeof issueType === "string" && issueType ? { issue_type: issueType } : {}),
      })
      .catch((error: unknown) => {
        if (error instanceof GitLabApiError && isRejection(error.status)) {
          throw new RemoteRejectedError(error.message, { cause: error });
        }
        throw error;
      });
    if (target.state === "closed") {
      issue = await this.client.put<GitLabIssue>(issuePath(project, issue.iid), {
        state_event: "close",
      });
    }
    return this.toRemote(project, issue, []);
  }

  async update(ref: RemoteRef, patch: Partial<CanonicalFields>): Promise<RemoteIssue> {
    const { project, iid } = this.address(ref);
    const current = await this.notFoundAsRemote(ref, () =>
      this.client.get<GitLabIssue>(issuePath(project, iid)),
    );
    if (current.moved_to_id) {
      throw new RemoteNotFoundError(this.provider, ref.externalKey ?? ref.externalId);
    }
    const body: Record<string, unknown> = {};
    if (patch.title !== undefined && patch.title !== current.title) body.title = patch.title;
    if (patch.description !== undefined) {
      const { description, syncId, blockedBy } = parseBody(current.description);
      if (patch.description !== description) {
        body.description = composeBody(patch.description, syncId, blockedBy);
      }
    }

    const add: string[] = [];
    const remove: string[] = [];
    const has = (label: string) =>
      current.labels.some((l) => l.toLowerCase() === label.toLowerCase());
    const replace = (managed: string[], wanted: string | undefined) => {
      for (const label of managed) {
        if (label.toLowerCase() !== wanted?.toLowerCase() && has(label)) remove.push(label);
      }
      if (wanted && !has(wanted)) add.push(wanted);
    };
    if (patch.status !== undefined) {
      const target = statusToGitLab(patch.status, this.scheme);
      replace(Object.values(this.scheme.status), target.label);
      if (target.state !== current.state) {
        body.state_event = target.state === "closed" ? "close" : "reopen";
      }
    }
    if (patch.priority !== undefined) {
      replace(
        Object.values(this.scheme.priority),
        patch.priority ? this.scheme.priority[patch.priority] : undefined,
      );
    }
    // add_labels / remove_labels leave labels people added, even ones added meanwhile.
    if (add.length > 0) body.add_labels = add.join(",");
    if (remove.length > 0) body.remove_labels = remove.join(",");

    const updated =
      Object.keys(body).length > 0
        ? await this.notFoundAsRemote(ref, () =>
            this.client.put<GitLabIssue>(issuePath(project, iid), body),
          )
        : current;
    return this.toRemote(project, updated);
  }

  close(ref: RemoteRef, reason: "done" | "cancelled"): Promise<RemoteIssue> {
    return this.update(ref, { status: reason });
  }

  /** A tag move: swap the tag label and the milestone. Moving between projects is not done here. */
  async moveScope(ref: RemoteRef, from: ResolvedScope, to: ResolvedScope): Promise<RemoteIssue> {
    const source = from.data as unknown as ScopeData;
    const dest = to.data as unknown as ScopeData;
    if (source.project !== dest.project) {
      throw new UnsupportedOperationError(this.provider, "moving issues between projects");
    }
    const { project, iid } = this.address(ref);
    const current = await this.notFoundAsRemote(ref, () =>
      this.client.get<GitLabIssue>(issuePath(project, iid)),
    );
    const has = (label: string) =>
      current.labels.some((l) => l.toLowerCase() === label.toLowerCase());
    const fromLabel = from.selector.label;
    const toLabel = to.selector.label;
    const body: Record<string, unknown> = {};
    if (fromLabel && fromLabel.toLowerCase() !== toLabel?.toLowerCase() && has(fromLabel)) {
      body.remove_labels = fromLabel;
    }
    if (toLabel && !has(toLabel)) body.add_labels = toLabel;
    if ((current.milestone?.id ?? undefined) !== dest.milestoneId) {
      if (dest.milestoneId !== undefined || source.milestoneId !== undefined) {
        body.milestone_id = dest.milestoneId ?? 0;
      }
    }
    const updated =
      Object.keys(body).length > 0
        ? await this.notFoundAsRemote(ref, () =>
            this.client.put<GitLabIssue>(issuePath(project, iid), body),
          )
        : current;
    return this.toRemote(project, updated);
  }

  async setRelations(
    ref: RemoteRef,
    relations: { blockedBy: RemoteRef[]; isManaged?: (ref: RemoteRef) => boolean },
  ): Promise<void> {
    const { project, iid } = this.address(ref);
    const issue = await this.notFoundAsRemote(ref, () =>
      this.client.get<GitLabIssue>(issuePath(project, iid)),
    );
    const links = await this.links(project, iid);
    const wanted = new Set(relations.blockedBy.map((blocker) => blocker.externalId));
    const blocking = links.filter((link) => link.link_type === "is_blocked_by");
    const blockingIds = new Set(blocking.map((link) => String(link.id)));
    const otherLinked = new Set(
      links.filter((link) => link.link_type !== "is_blocked_by").map((link) => String(link.id)),
    );

    // Blockers that cannot get an is_blocked_by link are kept in the description marker.
    const marker: string[] = [];
    for (const blocker of relations.blockedBy) {
      const id = blocker.externalId;
      if (blockingIds.has(id)) continue;
      // GitLab allows one link per pair: an existing relates_to (ImpCom's fallback, or a
      // person's) cannot become a blocking link without deleting it, so the marker carries it.
      if (this.blockingLinks === false || otherLinked.has(id)) {
        marker.push(id);
        if (!otherLinked.has(id)) await this.link(project, iid, blocker, "relates_to");
        continue;
      }
      const result = await this.link(project, iid, blocker, "is_blocked_by");
      if (result === "linked") continue;
      marker.push(id);
      // Refused outright: still show people the relation.
      if (result === "refused") await this.link(project, iid, blocker, "relates_to");
    }
    for (const link of blocking) {
      const id = String(link.id);
      if (wanted.has(id)) continue;
      // Never drop a dependency on an issue ImpCom does not sync: no task can express it.
      if (relations.isManaged && !relations.isManaged({ externalId: id })) continue;
      await this.client.delete(`${issuePath(project, iid)}/links/${link.issue_link_id}`);
    }
    await this.writeBlockedMarker(project, issue, marker);
  }

  async discover(): Promise<TrackerSnapshot> {
    const project = this.target.project as string;
    const path = projectPath(project);
    const username = await this.viewer();
    const since = new Date(Date.now() - 30 * 86_400_000).toISOString();
    const [milestones, labels, recent] = await Promise.all([
      this.client.get<Array<{ id: number; title: string }>>(`${path}/milestones`, {
        query: { state: "active", per_page: 100 },
      }),
      this.client
        .get<Array<{ name: string }>>(`${path}/labels`, { query: { per_page: 100 } })
        .catch(() => []),
      this.client
        .get<GitLabIssue[]>(`${path}/issues`, {
          query: { order_by: "updated_at", sort: "desc", updated_after: since, per_page: 20 },
        })
        .catch(() => []),
    ]);
    return {
      provider: this.provider,
      account: username ? { id: username, name: username } : undefined,
      project,
      projects: [{ key: project, name: project }],
      // Label mode has no workflow for setup to map.
      statuses: [],
      issueTypes: [],
      priorities: [],
      linkTypes: [],
      containers: milestones.map((m) => ({
        kind: "milestone" as const,
        key: m.title,
        name: m.title,
      })),
      labels: labels.map((label) => label.name),
      activity: await this.activity(project, recent, username),
    };
  }

  isStaleVersion(seen: string, known: string): boolean {
    const a = Date.parse(seen);
    const b = Date.parse(known);
    return Number.isFinite(a) && Number.isFinite(b) && a < b;
  }

  // ── helpers ────────────────────────────────────────────────────────────────

  private async toRemote(
    project: string,
    issue: GitLabIssue,
    knownBlockers?: string[],
  ): Promise<RemoteIssue> {
    const { description, syncId, blockedBy } = parseBody(issue.description);
    const state = { state: issue.state, labels: issue.labels };
    const blockers =
      knownBlockers ??
      (
        await this.links(project, issue.iid).catch((error: unknown) => {
          if (error instanceof GitLabApiError && error.status === 404) return [];
          throw error;
        })
      )
        .filter((link) => link.link_type === "is_blocked_by")
        .map((link) => String(link.id));
    return {
      externalId: String(issue.id),
      externalKey: issueKey(project, issue.iid),
      url: issue.web_url,
      title: issue.title,
      description,
      status: statusFromGitLab(state, this.scheme),
      nativeStatus: nativeStatus(state, this.scheme),
      priority: priorityFromGitLab(issue.labels, this.scheme),
      blockedBy: [],
      // Links where the tier has them, the marker where it does not; both after a tier change.
      blockedByExternalIds: [...new Set([...blockers, ...(blockedBy ?? [])])],
      updatedAt: issue.updated_at,
      version: issue.updated_at,
      // A moved issue is closed here and lives on in another project.
      archived: Boolean(issue.moved_to_id),
      ...(syncId ? { syncId } : {}),
    };
  }

  private async links(project: string, iid: number): Promise<LinkedIssue[]> {
    return this.client.get<LinkedIssue[]>(`${issuePath(project, iid)}/links`);
  }

  /**
   * Links `blocker` to the issue. For a blocking link: "linked", "converted" when the tier stored
   * it as relates_to (Free), or "refused"; either of the last two switches the run to the fallback.
   */
  private async link(
    project: string,
    iid: number,
    blocker: RemoteRef,
    type: "is_blocked_by" | "relates_to",
  ): Promise<"linked" | "converted" | "refused"> {
    const target = parseIssueKey(blocker.externalKey);
    if (!target) return "refused";
    try {
      const created = await this.client.post<{ link_type?: string }>(
        `${issuePath(project, iid)}/links`,
        { target_project_id: target.project, target_issue_iid: target.iid, link_type: type },
      );
      if (type === "is_blocked_by") {
        if (created?.link_type && created.link_type !== type) {
          this.blockingLinks = false;
          return "converted";
        }
        this.blockingLinks = true;
      }
      return "linked";
    } catch (error) {
      if (!(error instanceof GitLabApiError)) throw error;
      if (type === "is_blocked_by" && [400, 403, 422].includes(error.status)) {
        this.blockingLinks = false;
        return "refused";
      }
      // A relates_to only helps people; never fail the sync over one.
      if (type === "relates_to") return "linked";
      throw error;
    }
  }

  private async writeBlockedMarker(
    project: string,
    issue: GitLabIssue,
    blockedBy: string[],
  ): Promise<void> {
    const parsed = parseBody(issue.description);
    const before = [...(parsed.blockedBy ?? [])].sort().join(",");
    const after = [...blockedBy].sort().join(",");
    if (before === after) return;
    await this.client.put(issuePath(project, issue.iid), {
      description: composeBody(parsed.description, parsed.syncId, blockedBy),
    });
  }

  private address(ref: RemoteRef): { project: string; iid: number } {
    const parsed = parseIssueKey(ref.externalKey);
    if (!parsed) throw new RemoteNotFoundError(this.provider, ref.externalKey ?? ref.externalId);
    return parsed;
  }

  private async milestoneId(project: string, title: string): Promise<number> {
    const milestones = await this.client.get<Array<{ id: number; title: string }>>(
      `${projectPath(project)}/milestones`,
      { query: { title, per_page: 100 } },
    );
    const found = milestones.find((m) => m.title.toLowerCase() === title.toLowerCase());
    if (!found) throw new Error(`GitLab project ${project} has no milestone "${title}".`);
    return found.id;
  }

  /** The token's username, or null when it has none (some bot tokens cannot read /user). */
  private async viewer(): Promise<string | null> {
    if (this.username === undefined) {
      this.username = await this.client
        .get<{ username: string }>("/user")
        .then((user) => user.username)
        .catch(() => null);
    }
    return this.username;
  }

  /** Who changes status and priority, from state and label events of recently updated issues. */
  private async activity(
    project: string,
    issues: GitLabIssue[],
    username: string | null,
  ): Promise<TrackerSnapshot["activity"]> {
    const edits: TrackerSnapshot["activity"]["edits"] = {};
    const statusLabels = new Set(Object.values(this.scheme.status).map((l) => l.toLowerCase()));
    const priorityLabels = new Set(Object.values(this.scheme.priority).map((l) => l.toLowerCase()));
    const count = (field: CanonicalFieldName, user: string | undefined) => {
      const counts = edits[field] ?? { people: 0, impcom: 0 };
      if (username && user === username) counts.impcom += 1;
      else counts.people += 1;
      edits[field] = counts;
    };
    for (const issue of issues) {
      const path = issuePath(project, issue.iid);
      const [states, labels] = await Promise.all([
        this.client
          .get<Array<{ user?: { username?: string } | null }>>(`${path}/resource_state_events`)
          .catch(() => []),
        this.client
          .get<Array<{ user?: { username?: string } | null; label?: { name?: string } | null }>>(
            `${path}/resource_label_events`,
          )
          .catch(() => []),
      ]);
      for (const event of states) count("status", event.user?.username);
      for (const event of labels) {
        const name = event.label?.name?.toLowerCase() ?? "";
        if (statusLabels.has(name)) count("status", event.user?.username);
        else if (priorityLabels.has(name)) count("priority", event.user?.username);
      }
    }
    return {
      issues: issues.length,
      days: 30,
      edits,
      // State and label events do not record title, description or link edits.
      tracked: ["status", "priority"],
    };
  }

  private async notFoundAsRemote<T>(ref: RemoteRef, run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (error) {
      if (error instanceof GitLabApiError && (error.status === 404 || error.status === 410)) {
        throw new RemoteNotFoundError(this.provider, ref.externalKey ?? ref.externalId);
      }
      throw error;
    }
  }
}

function projectPath(project: string): string {
  return `/projects/${encodeURIComponent(project)}`;
}

function issuePath(project: string, iid: number): string {
  return `${projectPath(project)}/issues/${iid}`;
}

/** A refusal of the request as such, not a failure to answer it. */
function isRejection(status: number): boolean {
  return status >= 400 && status < 500 && ![408, 409, 429].includes(status);
}
