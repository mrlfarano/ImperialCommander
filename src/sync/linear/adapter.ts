import { randomUUID } from "node:crypto";
import { RateLimitError } from "../http/scheduler.js";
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
import { LinearApiError, type LinearClient } from "./client.js";
import {
  type LinearState,
  issueIdFor,
  markerUrl,
  priorityFromLinear,
  priorityToLinear,
  stateFor,
  statusFromLinear,
  syncIdFromUrl,
} from "./mapping.js";

/**
 * Linear through its GraphQL API (design 4.6, task 16).
 *
 * Identity: ImpCom picks the issue's UUID itself (derived from the target and sync id), so a create
 * retried after a crash cannot make a second issue, and adds an attachment whose URL carries the
 * sync id, so people can see the link and findByMarker can look it up by URL. Status comes from
 * the workflow state's type, so custom state names need no statusMap. Pulls include archived
 * issues, because Linear archives and trashes instead of deleting.
 */

/** The parts of a Linear issue the adapter reads. */
export interface LinearIssue {
  id: string;
  identifier: string;
  url: string;
  title: string;
  description?: string | null;
  priority?: number | null;
  updatedAt: string;
  archivedAt?: string | null;
  trashed?: boolean | null;
  state: LinearState;
  team: { id: string };
  parent?: { id: string; identifier?: string } | null;
  attachments?: { nodes: Array<{ url: string }> };
  inverseRelations?: { nodes: Array<{ id: string; type: string; issue: { id: string } }> };
}

interface ScopeData {
  teamId: string;
  teamKey: string;
  projectId?: string;
}

export interface LinearAdapterOptions {
  client: LinearClient;
  target: TrackerTarget;
  dryRun?: boolean;
}

const SUPPORTED_SELECTOR_KEYS = new Set(["team", "label", "project"]);
const PAGE_SIZE = 50;
const CLOSED_TYPES = new Set(["completed", "canceled", "duplicate"]);

const ISSUE_FIELDS = `
fragment IssueFields on Issue {
  id identifier url title description priority updatedAt archivedAt trashed
  state { id name type position }
  team { id }
  parent { id identifier }
  attachments(first: 10) { nodes { url } }
  inverseRelations(first: 50) { nodes { id type issue { id } } }
}`;

const TEAM_QUERY = `query Team($key: String!) {
  teams(filter: { key: { eq: $key } }) {
    nodes { id key name states(first: 100) { nodes { id name type position } } }
  }
}`;

const TEAM_STATES_QUERY = `query TeamStates($id: String!) {
  team(id: $id) { id states(first: 100) { nodes { id name type position } } }
}`;

const PROJECT_QUERY = `query ProjectByName($team: String!, $name: String!) {
  team(id: $team) {
    projects(first: 5, filter: { name: { eqIgnoreCase: $name } }) { nodes { id name } }
  }
}`;

const ISSUES_QUERY = `query Issues($filter: IssueFilter, $after: String) {
  issues(filter: $filter, first: ${PAGE_SIZE}, after: $after, includeArchived: true, orderBy: updatedAt) {
    pageInfo { hasNextPage endCursor }
    nodes { ...IssueFields }
  }
}
${ISSUE_FIELDS}`;

const ISSUE_QUERY = `query Issue($id: String!) { issue(id: $id) { ...IssueFields } }
${ISSUE_FIELDS}`;

const MARKER_QUERY = `query MarkerAttachments($url: String!) {
  attachmentsForURL(url: $url, first: 10) { nodes { issue { ...IssueFields } } }
}
${ISSUE_FIELDS}`;

const CREATE_ISSUE = `mutation CreateIssue($input: IssueCreateInput!) {
  issueCreate(input: $input) { success issue { ...IssueFields } }
}
${ISSUE_FIELDS}`;

const ATTACH_MARKER = `mutation AttachMarker($input: AttachmentCreateInput!) {
  attachmentCreate(input: $input) { success attachment { issue { ...IssueFields } } }
}
${ISSUE_FIELDS}`;

const UPDATE_ISSUE = `mutation UpdateIssue($id: String!, $input: IssueUpdateInput!) {
  issueUpdate(id: $id, input: $input) { success issue { ...IssueFields } }
}
${ISSUE_FIELDS}`;

const LABEL_QUERY = `query Label($name: String!) {
  issueLabels(first: 20, filter: { name: { eqIgnoreCase: $name } }) {
    nodes { id name team { id } }
  }
}`;

const CREATE_LABEL = `mutation CreateLabel($input: IssueLabelCreateInput!) {
  issueLabelCreate(input: $input) { success issueLabel { id } }
}`;

const CREATE_RELATION = `mutation CreateRelation($input: IssueRelationCreateInput!) {
  issueRelationCreate(input: $input) { success }
}`;

const DELETE_RELATION = `mutation DeleteRelation($id: String!) {
  issueRelationDelete(id: $id) { success }
}`;

const DISCOVER_QUERY = `query Discover($key: String!) {
  viewer { id name }
  teams(first: 100) { nodes { id key name } }
  team: teams(filter: { key: { eq: $key } }) {
    nodes {
      id key name
      states(first: 100) { nodes { id name type position } }
      projects(first: 100) { nodes { id name completedAt canceledAt } }
      labels(first: 100) { nodes { name } }
    }
  }
}`;

const ACTIVITY_QUERY = `query Activity($team: ID!, $since: DateTimeOrDuration!) {
  issues(filter: { team: { id: { eq: $team } }, updatedAt: { gte: $since } }, first: 50) {
    nodes {
      id
      history(first: 20) {
        nodes {
          actorId createdAt fromTitle toTitle fromStateId toStateId fromPriority toPriority
          updatedDescription relationChanges { type }
        }
      }
    }
  }
}`;

interface TeamNode {
  id: string;
  key: string;
  name: string;
  states: { nodes: LinearState[] };
}

interface HistoryNode {
  actorId?: string | null;
  createdAt: string;
  fromTitle?: string | null;
  toTitle?: string | null;
  fromStateId?: string | null;
  toStateId?: string | null;
  fromPriority?: number | null;
  toPriority?: number | null;
  updatedDescription?: boolean | null;
  relationChanges?: Array<{ type: string }> | null;
}

export class LinearAdapter implements TrackerAdapter {
  readonly provider = "linear" as const;
  readonly dryRun: boolean;
  readonly capabilities: TrackerCapabilities = {
    pull: true,
    update: true,
    statuses: "workflow",
    priority: "native",
    subtasks: true,
    dependencies: true,
    comments: false,
  };

  private readonly client: LinearClient;
  private readonly target: TrackerTarget;
  /** Workflow states by team id. */
  private readonly states = new Map<string, LinearState[]>();
  /** Label ids by lower-cased name and team id. */
  private readonly labelIds = new Map<string, string>();

  constructor(options: LinearAdapterOptions) {
    this.client = options.client;
    this.target = options.target;
    this.dryRun = options.dryRun ?? false;
  }

  async resolveScope(selector: TagSelector): Promise<ResolvedScope> {
    const unsupported = Object.keys(selector).filter((key) => !SUPPORTED_SELECTOR_KEYS.has(key));
    if (unsupported.length > 0) {
      throw new Error(
        `Linear selectors support team, label and project; not ${unsupported.join(", ")}.`,
      );
    }
    const key = selector.team ?? this.target.team;
    if (!key) throw new Error(`Linear target ${this.target.name} needs a team key.`);
    const team = await this.team(key);
    const data: ScopeData = { teamId: team.id, teamKey: team.key };
    if (selector.project) data.projectId = await this.projectId(team, selector.project);
    return { provider: this.provider, selector, data: { ...data } };
  }

  async *listChanged(scope: ResolvedScope, cursor: Cursor): AsyncIterable<RemoteIssue> {
    const filter = this.filter(scope, cursor.since);
    let after: string | null = null;
    for (;;) {
      const data: {
        issues: {
          pageInfo: { hasNextPage: boolean; endCursor?: string | null };
          nodes: LinearIssue[];
        };
      } = await this.client.request(ISSUES_QUERY, { filter, after });
      for (const issue of data.issues.nodes) yield this.toRemote(issue);
      const { hasNextPage, endCursor } = data.issues.pageInfo;
      if (!hasNextPage || !endCursor) return;
      after = endCursor;
    }
  }

  async findByMarker(scope: ResolvedScope, syncId: string): Promise<RemoteIssue | undefined> {
    // The id ImpCom asked for: exact and read-after-write, so a crashed create is found at once.
    const own = await this.issue(issueIdFor(this.target.name, syncId));
    if (own && !own.trashed) return this.toRemote(own, syncId);
    // Issues ImpCom adopted, or created before it picked ids, carry only the attachment.
    const { teamId } = scope.data as unknown as ScopeData;
    const data = await this.client.request<{
      attachmentsForURL: { nodes: Array<{ issue?: LinearIssue | null }> };
    }>(MARKER_QUERY, { url: markerUrl(syncId) });
    const issues = data.attachmentsForURL.nodes
      .map((node) => node.issue)
      .filter((issue): issue is LinearIssue => Boolean(issue) && !issue?.trashed);
    const match = issues.find((issue) => issue.team.id === teamId) ?? issues[0];
    return match ? this.toRemote(match, syncId) : undefined;
  }

  async create(scope: ResolvedScope, draft: RemoteDraft): Promise<RemoteIssue> {
    const { teamId, projectId } = scope.data as unknown as ScopeData;
    const states = await this.teamStates(teamId);
    const labelId = scope.selector.label
      ? await this.labelId(scope.selector.label, teamId)
      : undefined;
    let id = issueIdFor(this.target.name, draft.syncId);
    const previous = await this.issue(id);
    if (previous && !previous.trashed) return this.withMarker(previous, draft.syncId);
    // The id belongs to a deleted issue from an earlier binding; Linear will not reuse it.
    if (previous?.trashed) id = randomUUID();

    const input = {
      id,
      teamId,
      title: draft.title,
      description: draft.description,
      priority: draft.priority ? priorityToLinear(draft.priority, this.target.priorityMap) : 0,
      stateId: stateFor(draft.status, states, this.target.statusMap).id,
      ...(projectId ? { projectId } : {}),
      ...(labelId ? { labelIds: [labelId] } : {}),
      ...(draft.parentRef ? { parentId: draft.parentRef.externalId } : {}),
    };
    let created: LinearIssue | undefined;
    try {
      const data = await this.client.request<{
        issueCreate: { success: boolean; issue?: LinearIssue | null };
      }>(CREATE_ISSUE, { input });
      created = data.issueCreate.issue ?? undefined;
    } catch (error) {
      if (error instanceof RateLimitError) throw error;
      // A reply lost after Linear made the issue: the id says whether it exists.
      const existing = await this.issue(id).catch(() => undefined);
      if (existing) return this.withMarker(existing, draft.syncId);
      if (error instanceof LinearApiError && error.rejected) {
        throw new RemoteRejectedError(error.message, { cause: error });
      }
      throw error;
    }
    if (!created) {
      created = await this.issue(id);
      if (!created) throw new RemoteRejectedError("Linear did not create the issue.");
    }
    return this.withMarker(created, draft.syncId);
  }

  async update(ref: RemoteRef, patch: Partial<CanonicalFields>): Promise<RemoteIssue> {
    const current = await this.issue(ref.externalId);
    if (!current || current.trashed) {
      throw new RemoteNotFoundError(this.provider, ref.externalKey ?? ref.externalId);
    }
    const input: Record<string, unknown> = {};
    if (patch.title !== undefined && patch.title !== current.title) input.title = patch.title;
    if (patch.description !== undefined && patch.description !== (current.description ?? "")) {
      input.description = patch.description;
    }
    if (patch.status !== undefined) {
      // Keep a state that already means this status ("In QA" for review), so detail survives.
      if (statusFromLinear(current.state, this.target.statusMap) !== patch.status) {
        const states = await this.teamStates(current.team.id);
        input.stateId = stateFor(patch.status, states, this.target.statusMap).id;
      }
    }
    if (patch.priority !== undefined) {
      const priority = patch.priority
        ? priorityToLinear(patch.priority, this.target.priorityMap)
        : 0;
      if (priorityFromLinear(current.priority) !== patch.priority) input.priority = priority;
    }
    if (Object.keys(input).length === 0) return this.toRemote(current);
    try {
      const data = await this.client.request<{
        issueUpdate: { success: boolean; issue?: LinearIssue | null };
      }>(UPDATE_ISSUE, { id: current.id, input });
      return this.toRemote(data.issueUpdate.issue ?? current);
    } catch (error) {
      if (error instanceof LinearApiError && error.notFound) {
        throw new RemoteNotFoundError(this.provider, ref.externalKey ?? ref.externalId);
      }
      throw error;
    }
  }

  close(ref: RemoteRef, reason: "done" | "cancelled"): Promise<RemoteIssue> {
    return this.update(ref, { status: reason });
  }

  /** A tag move: swap the tag label and the project. Moving between teams is not done here. */
  async moveScope(ref: RemoteRef, from: ResolvedScope, to: ResolvedScope): Promise<RemoteIssue> {
    const source = from.data as unknown as ScopeData;
    const dest = to.data as unknown as ScopeData;
    if (source.teamId !== dest.teamId) {
      throw new UnsupportedOperationError(this.provider, "moving issues between teams");
    }
    const current = await this.issue(ref.externalId);
    if (!current || current.trashed) {
      throw new RemoteNotFoundError(this.provider, ref.externalKey ?? ref.externalId);
    }
    const input: Record<string, unknown> = {};
    const fromLabel = from.selector.label;
    const toLabel = to.selector.label;
    if (fromLabel?.toLowerCase() !== toLabel?.toLowerCase()) {
      const removed = fromLabel ? await this.labelId(fromLabel, dest.teamId, false) : undefined;
      if (removed) input.removedLabelIds = [removed];
      if (toLabel) input.addedLabelIds = [await this.labelId(toLabel, dest.teamId)];
    }
    if (source.projectId !== dest.projectId) input.projectId = dest.projectId ?? null;
    if (Object.keys(input).length === 0) return this.toRemote(current);
    const data = await this.client.request<{
      issueUpdate: { success: boolean; issue?: LinearIssue | null };
    }>(UPDATE_ISSUE, { id: current.id, input });
    return this.toRemote(data.issueUpdate.issue ?? current);
  }

  async setRelations(
    ref: RemoteRef,
    relations: { blockedBy: RemoteRef[]; isManaged?: (ref: RemoteRef) => boolean },
  ): Promise<void> {
    const issue = await this.issue(ref.externalId);
    if (!issue) throw new RemoteNotFoundError(this.provider, ref.externalKey ?? ref.externalId);
    const current = blockingRelations(issue);
    const wanted = new Set(relations.blockedBy.map((blocker) => blocker.externalId));
    const have = new Set(current.map((relation) => relation.issue.id));
    for (const blocker of relations.blockedBy) {
      if (have.has(blocker.externalId)) continue;
      // "A blocks B" is stored on A: issueId blocks relatedIssueId.
      await this.client.request(CREATE_RELATION, {
        input: { issueId: blocker.externalId, relatedIssueId: issue.id, type: "blocks" },
      });
    }
    for (const relation of current) {
      if (wanted.has(relation.issue.id)) continue;
      // Never drop a relation to an issue ImpCom does not sync: no task can express it.
      if (relations.isManaged && !relations.isManaged({ externalId: relation.issue.id })) continue;
      await this.client.request(DELETE_RELATION, { id: relation.id });
    }
  }

  async discover(): Promise<TrackerSnapshot> {
    const key = this.target.team as string;
    const data = await this.client.request<{
      viewer: { id: string; name?: string };
      teams: { nodes: Array<{ id: string; key: string; name: string }> };
      team: {
        nodes: Array<
          TeamNode & {
            projects: {
              nodes: Array<{
                id: string;
                name: string;
                completedAt?: string | null;
                canceledAt?: string | null;
              }>;
            };
            labels: { nodes: Array<{ name: string }> };
          }
        >;
      };
    }>(DISCOVER_QUERY, { key });
    const team = data.team.nodes[0];
    if (!team) throw new Error(`Linear has no team with key "${key}".`);
    const states = [...team.states.nodes].sort((a, b) => a.position - b.position);
    this.states.set(team.id, states);
    return {
      provider: this.provider,
      account: { id: data.viewer.id, name: data.viewer.name },
      project: team.key,
      projects: data.teams.nodes.map((t) => ({ key: t.key, name: t.name })),
      statuses: states.map((state) => ({
        name: state.name,
        category: stateCategory(state.type),
        maps: statusFromLinear(state, this.target.statusMap),
      })),
      issueTypes: [],
      priorities: ["Urgent", "High", "Medium", "Low"],
      linkTypes: [],
      containers: team.projects.nodes
        .filter((project) => !project.completedAt && !project.canceledAt)
        .map((project) => ({
          kind: "project" as const,
          key: project.name,
          name: project.name,
          deliverable: true,
        })),
      labels: team.labels.nodes.map((label) => label.name),
      activity: await this.activity(team.id, data.viewer.id),
    };
  }

  isStaleVersion(seen: string, known: string): boolean {
    const a = Date.parse(seen);
    const b = Date.parse(known);
    return Number.isFinite(a) && Number.isFinite(b) && a < b;
  }

  // ── helpers ────────────────────────────────────────────────────────────────

  private toRemote(issue: LinearIssue, knownSyncId?: string): RemoteIssue {
    const syncId =
      (issue.attachments?.nodes ?? [])
        .map((attachment) => syncIdFromUrl(attachment.url))
        .find((id): id is string => Boolean(id)) ?? knownSyncId;
    return {
      externalId: issue.id,
      externalKey: issue.identifier,
      url: issue.url,
      title: issue.title,
      description: issue.description ?? "",
      status: statusFromLinear(issue.state, this.target.statusMap),
      nativeStatus: issue.state.name,
      priority: priorityFromLinear(issue.priority),
      blockedBy: [],
      blockedByExternalIds: blockingRelations(issue).map((relation) => relation.issue.id),
      updatedAt: issue.updatedAt,
      version: issue.updatedAt,
      // Linear auto-archives closed issues after a while; that is history, not a deletion.
      archived: Boolean(issue.trashed || (issue.archivedAt && !CLOSED_TYPES.has(issue.state.type))),
      ...(issue.parent
        ? { parentRef: { externalId: issue.parent.id, externalKey: issue.parent.identifier } }
        : {}),
      ...(syncId ? { syncId } : {}),
    };
  }

  /** Adds the marker attachment if missing. Attachments are unique per URL and issue. */
  private async withMarker(issue: LinearIssue, syncId: string): Promise<RemoteIssue> {
    const url = markerUrl(syncId);
    if (issue.attachments?.nodes.some((attachment) => attachment.url === url)) {
      return this.toRemote(issue, syncId);
    }
    try {
      const data = await this.client.request<{
        attachmentCreate: { attachment?: { issue?: LinearIssue | null } | null };
      }>(ATTACH_MARKER, {
        input: { issueId: issue.id, url, title: "ImpCom task", subtitle: syncId },
      });
      return this.toRemote(data.attachmentCreate.attachment?.issue ?? issue, syncId);
    } catch (error) {
      // The issue id already identifies it; the attachment only helps people and adopted issues.
      if (error instanceof LinearApiError) return this.toRemote(issue, syncId);
      throw error;
    }
  }

  private filter(scope: ResolvedScope, since: string | undefined): Record<string, unknown> {
    const { teamId, projectId } = scope.data as unknown as ScopeData;
    const filter: Record<string, unknown> = { team: { id: { eq: teamId } } };
    if (scope.selector.label) {
      filter.labels = { some: { name: { eqIgnoreCase: scope.selector.label } } };
    }
    if (projectId) filter.project = { id: { eq: projectId } };
    if (since) filter.updatedAt = { gte: since };
    return filter;
  }

  /** The issue, or undefined when Linear has none with this id (or identifier). */
  private async issue(id: string): Promise<LinearIssue | undefined> {
    try {
      const data = await this.client.request<{ issue?: LinearIssue | null }>(ISSUE_QUERY, { id });
      return data.issue ?? undefined;
    } catch (error) {
      if (error instanceof LinearApiError && (error.notFound || isBadId(error))) return undefined;
      throw error;
    }
  }

  private async team(key: string): Promise<TeamNode> {
    const data = await this.client.request<{ teams: { nodes: TeamNode[] } }>(TEAM_QUERY, { key });
    const team = data.teams.nodes[0];
    if (!team) {
      throw new Error(`Linear has no team with key "${key}", or the API key cannot see it.`);
    }
    this.states.set(team.id, team.states.nodes);
    return team;
  }

  private async teamStates(teamId: string): Promise<LinearState[]> {
    const cached = this.states.get(teamId);
    if (cached) return cached;
    const data = await this.client.request<{
      team?: { states: { nodes: LinearState[] } } | null;
    }>(TEAM_STATES_QUERY, { id: teamId });
    const states = data.team?.states.nodes ?? [];
    this.states.set(teamId, states);
    return states;
  }

  private async projectId(team: TeamNode, name: string): Promise<string> {
    const data = await this.client.request<{
      team?: { projects: { nodes: Array<{ id: string; name: string }> } } | null;
    }>(PROJECT_QUERY, { team: team.id, name });
    const project = data.team?.projects.nodes[0];
    if (!project) throw new Error(`Linear team ${team.key} has no project "${name}".`);
    return project.id;
  }

  /** A label for the tag: the team's own, else a workspace label, else a new team label. */
  private async labelId(name: string, teamId: string): Promise<string>;
  private async labelId(name: string, teamId: string, create: false): Promise<string | undefined>;
  private async labelId(name: string, teamId: string, create = true): Promise<string | undefined> {
    const key = `${teamId}:${name.toLowerCase()}`;
    const cached = this.labelIds.get(key);
    if (cached) return cached;
    const data = await this.client.request<{
      issueLabels: { nodes: Array<{ id: string; name: string; team?: { id: string } | null }> };
    }>(LABEL_QUERY, { name });
    const found =
      data.issueLabels.nodes.find((label) => label.team?.id === teamId) ??
      data.issueLabels.nodes.find((label) => !label.team);
    let id = found?.id;
    if (!id && !create) return undefined;
    if (!id) {
      const created = await this.client.request<{
        issueLabelCreate: { issueLabel?: { id: string } | null };
      }>(CREATE_LABEL, { input: { name, teamId, description: "Managed by ImpCom sync" } });
      id = created.issueLabelCreate.issueLabel?.id;
      if (!id) throw new Error(`Linear did not create the label "${name}".`);
    }
    this.labelIds.set(key, id);
    return id;
  }

  private async activity(teamId: string, viewerId: string): Promise<TrackerSnapshot["activity"]> {
    const days = 30;
    const data = await this.client
      .request<{ issues: { nodes: Array<{ id: string; history: { nodes: HistoryNode[] } }> } }>(
        ACTIVITY_QUERY,
        { team: teamId, since: `-P${days}D` },
      )
      .catch((error: unknown) => {
        if (error instanceof LinearApiError) return { issues: { nodes: [] } };
        throw error;
      });
    const edits: TrackerSnapshot["activity"]["edits"] = {};
    const count = (field: CanonicalFieldName, actor: string | null | undefined) => {
      const counts = edits[field] ?? { people: 0, impcom: 0 };
      if (actor && actor === viewerId) counts.impcom += 1;
      else counts.people += 1;
      edits[field] = counts;
    };
    for (const issue of data.issues.nodes) {
      for (const entry of issue.history.nodes) {
        if (entry.toTitle != null && entry.fromTitle != null) count("title", entry.actorId);
        if (entry.toStateId != null && entry.fromStateId != null) count("status", entry.actorId);
        if (entry.toPriority != null && entry.fromPriority != null) {
          count("priority", entry.actorId);
        }
        if (entry.updatedDescription) count("description", entry.actorId);
        if (entry.relationChanges?.some((change) => /block/i.test(change.type))) {
          count("blockedBy", entry.actorId);
        }
      }
    }
    return {
      issues: data.issues.nodes.length,
      days,
      edits,
      tracked: ["title", "description", "status", "priority", "blockedBy"],
    };
  }
}

function blockingRelations(
  issue: LinearIssue,
): Array<{ id: string; type: string; issue: { id: string } }> {
  return (issue.inverseRelations?.nodes ?? []).filter((relation) => relation.type === "blocks");
}

function stateCategory(type: string): "new" | "indeterminate" | "done" {
  if (type === "started") return "indeterminate";
  if (CLOSED_TYPES.has(type)) return "done";
  return "new";
}

/** Linear answers an id that is not a UUID or identifier with a validation error. */
function isBadId(error: LinearApiError): boolean {
  return error.errors.some((e) =>
    /argument validation|invalid.*id|must be a uuid/i.test(
      `${e.message} ${e.extensions?.userPresentableMessage ?? ""}`,
    ),
  );
}
