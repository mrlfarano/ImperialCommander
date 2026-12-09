import { markdownToAdf } from "marklassian";
import type { TaskStatus } from "../../schemas/status.js";
import { type SchedulerClock, systemClock } from "../http/scheduler.js";
import type { TrackerTarget } from "../targets.js";
import {
  type CanonicalFieldName,
  type CanonicalFields,
  type Cursor,
  type FindByMarkerOptions,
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
import { adfToMarkdown } from "./adf.js";
import { JiraApiError, type JiraClient } from "./client.js";
import {
  JIRA_SYNC_PROPERTY,
  type JiraStatus,
  type JiraStatusGoal,
  jiraMarkerLabel,
  jiraTimestamp,
  jqlSince,
  jqlString,
  priorityFromJira,
  priorityToJira,
  projectFromKey,
  resolutionPreferences,
  selectorJql,
  statusFromJira,
  statusGoal,
} from "./mapping.js";

/**
 * Jira Cloud adapter (design doc 4.2, 4.4, 4.6, 4.7).
 *
 * Pull: /search/jql with a 2-minute lookback. Push: create and update with Markdown → ADF
 * descriptions; the marker is the `ic-<8 hex>` label (sent in the create request itself, so even
 * a create that times out is findable) plus the `impcom.sync` entity property with the full
 * syncId. Status moves through workflow transitions: an exact status name if the workflow has
 * one, else any status of the right category, walking up to four hops.
 *
 * Dependencies are "Blocks" issue links, with the link type found at run time (or named by
 * `options.blocksLinkType`). Reading follows the link type's labels: on issue X, the other issue
 * sits on the side labelled "is blocked by" when it blocks X. Which side of POST /issueLink makes
 * that true is documented inconsistently, so the first link of each run is read back and, if it
 * landed the wrong way round, replaced the other way and the direction remembered.
 */

/** No status change takes more transitions than this. */
const MAX_TRANSITION_HOPS = 4;

const CATEGORY_ORDER = ["new", "indeterminate", "done"] as const;

/** The workflow offers no way to reach the wanted status from where the issue is. */
export class JiraTransitionError extends Error {
  constructor(issue: string, from: string, goal: JiraStatusGoal) {
    super(
      `Jira issue ${issue} cannot move from "${from}" to ${goal.local} (tried ${goal.names
        .map((name) => `"${name}"`)
        .join(
          ", ",
        )}, then any "${goal.category}" status). Map it under statusMap, or move it by hand.`,
    );
    this.name = "JiraTransitionError";
  }
}

interface JiraTransition {
  id: string;
  name?: string;
  isAvailable?: boolean;
  to?: JiraStatus;
  fields?: Record<string, { required?: boolean; allowedValues?: Array<{ name?: string }> }>;
}

/** How far before the cursor to search again. JQL has minute precision and the index lags. */
export const JIRA_PULL_LOOKBACK_MS = 2 * 60_000;

const PAGE_SIZE = 100;

const ISSUE_FIELDS = [
  "summary",
  "description",
  "status",
  "priority",
  "labels",
  "updated",
  "issuetype",
  "parent",
  "issuelinks",
] as const;

type LinkSide = "inwardIssue" | "outwardIssue";

const OTHER_SIDE: Record<LinkSide, LinkSide> = {
  inwardIssue: "outwardIssue",
  outwardIssue: "inwardIssue",
};

interface JiraLinkType {
  id: string;
  name?: string;
  inward?: string;
  outward?: string;
}

interface JiraIssueLink {
  id: string;
  type?: JiraLinkType;
  inwardIssue?: { id?: string; key?: string };
  outwardIssue?: { id?: string; key?: string };
}

/** The Blocks link type, and which side of a link shows an issue's blockers. */
interface BlocksLink {
  type: JiraLinkType;
  /** On issue X, a blocker of X appears on this side of the link. */
  blockerSide: LinkSide;
}

export interface JiraIssue {
  id: string;
  key: string;
  fields: {
    summary?: string;
    description?: unknown;
    status?: JiraStatus;
    priority?: { name?: string } | null;
    labels?: string[];
    updated?: string;
    issuetype?: { name?: string; subtask?: boolean };
    parent?: { id?: string; key?: string };
    issuelinks?: JiraIssueLink[];
  };
  properties?: Record<string, unknown>;
}

interface SearchPage {
  issues?: Array<JiraIssue & { changelog?: JiraChangelog }>;
  nextPageToken?: string;
  isLast?: boolean;
}

interface JiraChangelog {
  histories?: Array<{
    author?: { accountId?: string };
    items?: Array<{ field?: string; fieldId?: string }>;
  }>;
}

interface SearchOptions {
  fields?: readonly string[];
  /** Stop after this many issues. */
  limit?: number;
  expand?: string;
}

/** How many days of activity setup samples, and how many issues at most. */
const ACTIVITY_DAYS = 30;
const ACTIVITY_SAMPLE = 50;

/** Jira changelog field names → canonical fields. */
const CHANGELOG_FIELDS: Record<string, CanonicalFieldName> = {
  summary: "title",
  description: "description",
  status: "status",
  priority: "priority",
  link: "blockedBy",
  issuelinks: "blockedBy",
};

interface ScopeData extends Record<string, unknown> {
  jql: string;
  project?: string;
}

export interface JiraAdapterOptions {
  client: JiraClient;
  target: TrackerTarget;
  dryRun?: boolean;
  /**
   * Waits between marker searches while a create is recent. /search/jql is eventually
   * consistent, so an issue created seconds ago may not be found yet. Default 1, 2, 4 and 8 s.
   */
  markerSettleMs?: readonly number[];
  clock?: SchedulerClock;
}

/** How long after a write the search index may still miss it. */
const INDEX_LAG_WINDOW_MS = 120_000;
const MARKER_SETTLE_MS = [1_000, 2_000, 4_000, 8_000];

export class JiraAdapter implements TrackerAdapter {
  readonly provider = "jira" as const;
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

  private readonly client: JiraClient;
  private readonly target: TrackerTarget;
  /** False once Jira says priority is not on this project's screens; then it is not sent. */
  private priorityWritable = true;
  /** undefined: not looked up yet; null: this site has no Blocks link type. */
  private blocks?: BlocksLink | null;
  /** Sub-task issue type name per project. */
  private readonly subtaskTypes = new Map<string, string>();
  /** In POST /issueLink, the side the blocker goes on. Checked against a read-back once a run. */
  private postBlockerSide?: LinkSide;
  private directionVerified = false;

  private readonly markerSettleMs: readonly number[];
  private readonly clock: SchedulerClock;

  constructor(options: JiraAdapterOptions) {
    this.client = options.client;
    this.target = options.target;
    this.dryRun = options.dryRun ?? false;
    this.markerSettleMs = options.markerSettleMs ?? MARKER_SETTLE_MS;
    this.clock = options.clock ?? systemClock;
  }

  async resolveScope(selector: TagSelector): Promise<ResolvedScope> {
    const jql = selectorJql(selector, this.target.project);
    const project = selector.project ?? this.target.project;
    if (project) {
      await this.expectExists(
        `/rest/api/3/project/${encodeURIComponent(project)}`,
        `Jira project ${project}`,
      );
    }
    if (selector.epic) {
      await this.expectExists(
        `/rest/api/3/issue/${encodeURIComponent(selector.epic)}`,
        `Jira epic ${selector.epic}`,
        { fields: "issuetype" },
      );
    }
    await this.blocksLink();
    const data: ScopeData = { jql, project };
    return { provider: this.provider, selector, data };
  }

  async *listChanged(scope: ResolvedScope, cursor: Cursor): AsyncIterable<RemoteIssue> {
    const { jql: base } = scope.data as ScopeData;
    const { timeZone } = await this.client.connect();
    const since = cursor.since
      ? ` AND updated >= ${jqlString(jqlSince(cursor.since, JIRA_PULL_LOOKBACK_MS, timeZone))}`
      : "";
    const jql = `${base}${since} ORDER BY updated ASC, key ASC`;

    // Pages can shift while we read them (an issue edited mid-listing moves to the end), so the
    // same (key, updated) may come back twice. Yield it once.
    const seen = new Set<string>();
    for await (const issue of this.search(jql)) {
      const id = `${issue.key}@${issue.fields.updated ?? ""}`;
      if (seen.has(id)) continue;
      seen.add(id);
      yield this.toRemote(issue);
    }
  }

  async findByMarker(
    _scope: ResolvedScope,
    syncId: string,
    options: FindByMarkerOptions = {},
  ): Promise<RemoteIssue | undefined> {
    // A create from moments ago may not be indexed yet. Saying "not found" then would make a
    // duplicate, so wait for the index while the create is recent.
    const age = options.createdAfter
      ? this.clock.now() - Date.parse(options.createdAfter)
      : Number.NaN;
    const waits = age >= 0 && age < INDEX_LAG_WINDOW_MS ? this.markerSettleMs : [];
    for (let attempt = 0; ; attempt++) {
      const found = await this.searchMarker(syncId);
      const wait = waits[attempt];
      if (found || wait === undefined) return found;
      await this.clock.sleep(wait);
    }
  }

  /** Jira versions are `updated` timestamps, so an older one is a stale search result. */
  isStaleVersion(seen: string, known: string): boolean {
    const a = Date.parse(seen);
    const b = Date.parse(known);
    return Number.isFinite(a) && Number.isFinite(b) && a < b;
  }

  private async searchMarker(syncId: string): Promise<RemoteIssue | undefined> {
    // Searched site-wide, not just in scope: the issue may have been moved to another project.
    const jql = `labels = ${jqlString(jiraMarkerLabel(syncId))} ORDER BY created ASC`;
    let labelOnly: RemoteIssue | undefined;
    for await (const issue of this.search(jql)) {
      const remote = this.toRemote(issue);
      if (remote.syncId === syncId) return remote;
      // The label is a short form; without the property it is the best evidence there is.
      if (remote.syncId === undefined) labelOnly ??= remote;
    }
    return labelOnly;
  }

  async create(scope: ResolvedScope, draft: RemoteDraft): Promise<RemoteIssue> {
    const { selector } = scope;
    const project = (scope.data as ScopeData).project ?? projectFromKey(selector.epic);
    if (!project) {
      throw new Error(
        `Jira needs a project to create issues in: set "project" on target ${this.target.name} or in the tag mapping.`,
      );
    }
    const labels = [jiraMarkerLabel(draft.syncId)];
    if (selector.label && !labels.includes(selector.label)) labels.push(selector.label);

    const fields: Record<string, unknown> = {
      project: { key: project },
      issuetype: { name: this.target.defaults.issueType ?? "Task" },
      summary: draft.title,
      labels,
    };
    if (draft.description.trim()) fields.description = markdownToAdf(draft.description);
    if (draft.priority) {
      fields.priority = { name: priorityToJira(draft.priority, this.target.priorityMap) };
    }
    if (draft.parentRef) {
      // A sub-task's parent is its task; it inherits the epic through it.
      fields.issuetype = { name: await this.subtaskType(project) };
      fields.parent = { key: draft.parentRef.externalKey ?? draft.parentRef.externalId };
    } else if (selector.epic) {
      fields.parent = { key: selector.epic };
    }
    if (selector.component) fields.components = [{ name: selector.component }];

    const created = await this.withPriorityFallback(fields, (body) =>
      this.client.post<{ id: string; key: string }>("/rest/api/3/issue", { fields: body }),
    ).catch((error: unknown) => {
      // A 4xx means Jira refused the create, so there is nothing to look for afterwards.
      if (error instanceof JiraApiError && isRejection(error.status)) {
        throw new RemoteRejectedError(error.message, { cause: error });
      }
      throw error;
    });

    // Best effort: the label already marks the issue, and findByMarker accepts it alone.
    await this.client
      .put(`/rest/api/3/issue/${created.id}/properties/${JIRA_SYNC_PROPERTY}`, {
        syncId: draft.syncId,
      })
      .catch(() => undefined);

    await this.moveTo(created.id, created.key, draft.status);
    return this.fetchIssue(created.id);
  }

  async update(ref: RemoteRef, patch: Partial<CanonicalFields>): Promise<RemoteIssue> {
    const fields: Record<string, unknown> = {};
    if (patch.title !== undefined) fields.summary = patch.title;
    if (patch.description !== undefined) {
      fields.description = patch.description.trim() ? markdownToAdf(patch.description) : null;
    }
    if (patch.priority) {
      fields.priority = { name: priorityToJira(patch.priority, this.target.priorityMap) };
    }
    return this.notFoundAsRemote(ref, async () => {
      if (Object.keys(fields).length > 0) {
        await this.withPriorityFallback(fields, (body) =>
          this.client.put(`/rest/api/3/issue/${ref.externalId}`, { fields: body }),
        );
      }
      if (patch.status) await this.moveTo(ref.externalId, ref.externalKey, patch.status);
      return this.fetchIssue(ref.externalId);
    });
  }

  /**
   * A tag move: swap the tag label, epic and component. Moving between projects needs Jira's
   * bulk move, which ImpCom does not do.
   */
  async moveScope(ref: RemoteRef, from: ResolvedScope, to: ResolvedScope): Promise<RemoteIssue> {
    const fromProject = (from.data as ScopeData).project ?? projectFromKey(from.selector.epic);
    const toProject = (to.data as ScopeData).project ?? projectFromKey(to.selector.epic);
    if (fromProject && toProject && fromProject !== toProject) {
      throw new UnsupportedOperationError(this.provider, "moving issues between Jira projects");
    }
    const fields: Record<string, unknown> = {};
    const update: Record<string, unknown[]> = {};
    const fromLabel = from.selector.label;
    const toLabel = to.selector.label;
    if (fromLabel !== toLabel) {
      update.labels = [
        ...(fromLabel ? [{ remove: fromLabel }] : []),
        ...(toLabel ? [{ add: toLabel }] : []),
      ];
    }
    if (from.selector.epic !== to.selector.epic) {
      fields.parent = to.selector.epic ? { key: to.selector.epic } : null;
    }
    if (from.selector.component !== to.selector.component) {
      update.components = [
        ...(from.selector.component ? [{ remove: { name: from.selector.component } }] : []),
        ...(to.selector.component ? [{ add: { name: to.selector.component } }] : []),
      ];
    }
    return this.notFoundAsRemote(ref, async () => {
      if (Object.keys(fields).length > 0 || Object.keys(update).length > 0) {
        await this.client.put(`/rest/api/3/issue/${ref.externalId}`, { fields, update });
      }
      return this.fetchIssue(ref.externalId);
    });
  }

  close(ref: RemoteRef, reason: "done" | "cancelled"): Promise<RemoteIssue> {
    return this.notFoundAsRemote(ref, async () => {
      await this.moveTo(ref.externalId, ref.externalKey, reason);
      return this.fetchIssue(ref.externalId);
    });
  }

  /**
   * Makes the issue's Blocks links match `blockedBy`. Links to issues ImpCom does not manage are
   * left alone. Parent stays untouched until native subtasks (tracker-sync 18).
   */
  async setRelations(
    ref: RemoteRef,
    relations: {
      parent?: RemoteRef | null;
      blockedBy: RemoteRef[];
      isManaged?: (ref: RemoteRef) => boolean;
    },
  ): Promise<void> {
    const blocks = await this.blocksLink();
    if (!blocks) {
      throw new Error(
        `Jira site ${this.client.site} has no "Blocks" issue link type; set options.blocksLinkType on target ${this.target.name} to the type to use.`,
      );
    }
    await this.notFoundAsRemote(ref, async () => {
      const current = await this.blockerLinks(ref.externalId, blocks);
      const wanted = new Set(relations.blockedBy.map((blocker) => blocker.externalId));
      for (const blocker of relations.blockedBy) {
        if (!current.has(blocker.externalId)) await this.addBlock(blocker, ref, blocks);
      }
      for (const [blockerId, linkId] of current) {
        if (wanted.has(blockerId)) continue;
        if (relations.isManaged && !relations.isManaged({ externalId: blockerId })) continue;
        await this.client.delete(`/rest/api/3/issueLink/${linkId}`);
      }
    });
  }

  /**
   * A read-only look at the site for `sync setup`: projects, the default project's statuses and
   * issue types, priorities, link types, open epics, labels, and who edited what lately.
   */
  async discover(): Promise<TrackerSnapshot> {
    const me = await this.client.connect();
    const projects = (
      (
        await this.client.get<{ values?: Array<{ key?: string; name?: string }> }>(
          "/rest/api/3/project/search",
          { query: { maxResults: 50 } },
        )
      ).values ?? []
    )
      .filter((p): p is { key: string; name?: string } => typeof p.key === "string")
      .map((p) => ({ key: p.key, name: p.name ?? p.key }));
    const project = this.target.project ?? projects[0]?.key;

    const [statusesByType, priorities, linkTypes, labels] = await Promise.all([
      project
        ? this.client.get<
            Array<{
              name?: string;
              subtask?: boolean;
              statuses?: Array<{ name?: string; statusCategory?: { key?: string } }>;
            }>
          >(`/rest/api/3/project/${encodeURIComponent(project)}/statuses`)
        : Promise.resolve([]),
      this.client.get<{ values?: Array<{ name?: string }> }>("/rest/api/3/priority/search", {
        query: { maxResults: 50 },
      }),
      this.client
        .get<{ issueLinkTypes?: JiraLinkType[] }>("/rest/api/3/issueLinkType")
        .catch(() => ({ issueLinkTypes: [] })),
      this.client
        .get<{ values?: string[] }>("/rest/api/3/label", { query: { maxResults: 1000 } })
        .catch(() => ({ values: [] })),
    ]);

    const statuses = new Map<string, TrackerSnapshot["statuses"][number]>();
    for (const type of statusesByType) {
      for (const status of type.statuses ?? []) {
        const category = status.statusCategory?.key;
        if (!status.name || statuses.has(status.name.toLowerCase())) continue;
        if (category === "new" || category === "indeterminate" || category === "done") {
          statuses.set(status.name.toLowerCase(), { name: status.name, category });
        }
      }
    }

    const containers: TrackerSnapshot["containers"] = projects.map((p) => ({
      kind: "project" as const,
      key: p.key,
      name: p.name,
    }));
    const activity: TrackerSnapshot["activity"] = { issues: 0, days: ACTIVITY_DAYS, edits: {} };
    if (project) {
      const inProject = `project = ${jqlString(project)}`;
      for await (const epic of this.search(
        `${inProject} AND issuetype = "Epic" AND statusCategory != "Done" ORDER BY updated DESC`,
        { fields: ["summary"], limit: 50 },
      )) {
        containers.push({ kind: "epic", key: epic.key, name: epic.fields.summary ?? epic.key });
      }
      for await (const issue of this.search(
        `${inProject} AND updated >= "-${ACTIVITY_DAYS}d" ORDER BY updated DESC`,
        { fields: ["summary"], limit: ACTIVITY_SAMPLE, expand: "changelog" },
      )) {
        activity.issues += 1;
        for (const history of (issue as { changelog?: JiraChangelog }).changelog?.histories ?? []) {
          const who = history.author?.accountId === me.accountId ? "impcom" : "people";
          for (const item of history.items ?? []) {
            const field = CHANGELOG_FIELDS[(item.fieldId ?? item.field ?? "").toLowerCase()];
            if (!field) continue;
            const counts = activity.edits[field] ?? { people: 0, impcom: 0 };
            counts[who] += 1;
            activity.edits[field] = counts;
          }
        }
      }
    }

    return {
      provider: this.provider,
      account: { id: me.accountId, name: me.displayName },
      project,
      projects,
      statuses: [...statuses.values()],
      issueTypes: [
        ...new Set(
          statusesByType
            .filter((type) => !type.subtask && type.name)
            .map((type) => type.name as string),
        ),
      ],
      priorities: (priorities.values ?? [])
        .map((p) => p.name)
        .filter((name): name is string => Boolean(name)),
      linkTypes: (linkTypes.issueLinkTypes ?? []).map((t) => ({
        name: t.name ?? t.id,
        inward: t.inward ?? "",
        outward: t.outward ?? "",
      })),
      containers,
      labels: labels.values ?? [],
      activity,
    };
  }

  /** Markdown goes to Jira as ADF and comes back through adfToMarkdown, not always identical. */
  roundTrip(field: "title" | "description", value: string): string {
    if (field !== "description" || !value.trim()) return value;
    return adfToMarkdown(markdownToAdf(value));
  }

  /** A Jira issue in the canonical model. */
  toRemote(issue: JiraIssue): RemoteIssue {
    const fields = issue.fields;
    const updated = fields.updated ? jiraTimestamp(fields.updated) : new Date(0).toISOString();
    return {
      externalId: issue.id,
      externalKey: issue.key,
      url: `${this.client.site}/browse/${issue.key}`,
      title: fields.summary ?? "",
      description: adfToMarkdown(fields.description),
      status: statusFromJira(fields.status, this.target.statusMap),
      nativeStatus: fields.status?.name,
      priority: priorityFromJira(fields.priority, this.target.priorityMap),
      blockedBy: [],
      blockedByExternalIds: this.blocks
        ? [...blockersIn(fields.issuelinks ?? [], this.blocks).keys()]
        : undefined,
      updatedAt: updated,
      version: fields.updated ?? updated,
      // Jira search never returns archived issues; deleted ones simply disappear.
      archived: false,
      syncId: syncIdFrom(issue.properties?.[JIRA_SYNC_PROPERTY]),
      // Only a sub-task's parent is a parent task; an epic is the tag's scope.
      ...(fields.issuetype?.subtask && fields.parent?.id
        ? { parentRef: { externalId: fields.parent.id, externalKey: fields.parent.key } }
        : {}),
    };
  }

  /**
   * The project's sub-task issue type: `options.subtaskIssueType`, else the first type Jira marks
   * as a sub-task ("Subtask" in team-managed projects, "Sub-task" in company-managed ones).
   */
  private async subtaskType(project: string): Promise<string> {
    const configured = this.target.options.subtaskIssueType;
    if (typeof configured === "string" && configured) return configured;
    if (this.subtaskTypes.has(project)) return this.subtaskTypes.get(project) as string;
    const types = await this.client
      .get<Array<{ name?: string; subtask?: boolean }>>(
        `/rest/api/3/project/${encodeURIComponent(project)}/statuses`,
      )
      .catch((error: unknown) => {
        // Unreadable statuses: fall back to the team-managed name. Rate limits still stop the run.
        if (error instanceof JiraApiError) return [];
        throw error;
      });
    const name = types.find((type) => type.subtask && type.name)?.name ?? "Subtask";
    this.subtaskTypes.set(project, name);
    return name;
  }

  /** Finds the Blocks link type once per adapter. */
  private async blocksLink(): Promise<BlocksLink | null> {
    if (this.blocks !== undefined) return this.blocks;
    const wanted =
      typeof this.target.options.blocksLinkType === "string"
        ? this.target.options.blocksLinkType.toLowerCase()
        : undefined;
    let types: JiraLinkType[] = [];
    try {
      const response = await this.client.get<{ issueLinkTypes?: JiraLinkType[] }>(
        "/rest/api/3/issueLinkType",
      );
      types = response.issueLinkTypes ?? [];
    } catch (error) {
      // Issue linking can be switched off for a site (404). Then there are no dependencies.
      if (!(error instanceof JiraApiError && error.status === 404)) throw error;
    }
    const label = (text: string | undefined) => (text ?? "").toLowerCase();
    const type = wanted
      ? types.find((t) => label(t.name) === wanted)
      : (types.find((t) => label(t.name) === "blocks") ??
        types.find(
          (t) => /blocked by/.test(label(t.inward)) || /blocked by/.test(label(t.outward)),
        ));
    if (!type) {
      // Without a link type there are no dependencies to read; say so, so the engine does not
      // mistake "no links" for "every blocker was removed in Jira".
      this.capabilities.dependencies = false;
      this.blocks = null;
      return null;
    }
    // Usually inward = "is blocked by". A custom type may have the labels the other way round.
    const blockerSide: LinkSide = /blocked by/.test(label(type.outward))
      ? "outwardIssue"
      : "inwardIssue";
    this.blocks = { type, blockerSide };
    return this.blocks;
  }

  /** blocker id → link id, for the issue's current Blocks links. */
  private async blockerLinks(id: string, blocks: BlocksLink): Promise<Map<string, string>> {
    const issue = await this.client.get<JiraIssue>(`/rest/api/3/issue/${id}`, {
      query: { fields: "issuelinks" },
    });
    return blockersIn(issue.fields.issuelinks ?? [], blocks);
  }

  /** Creates "blocker blocks blocked", checking the direction on the first link of the run. */
  private async addBlock(blocker: RemoteRef, blocked: RemoteRef, blocks: BlocksLink) {
    // Jira's own examples put the blocker on the side whose label reads "is blocked by" from the
    // blocked issue; the read-back below corrects this if the site disagrees.
    const side = this.postBlockerSide ?? blocks.blockerSide;
    await this.postLink(blocker, blocked, blocks, side);
    if (this.directionVerified) return;

    const issue = await this.client.get<JiraIssue>(`/rest/api/3/issue/${blocked.externalId}`, {
      query: { fields: "issuelinks" },
    });
    const links = (issue.fields.issuelinks ?? []).filter(
      (link) => link.type?.id === blocks.type.id,
    );
    if (links.some((link) => link[blocks.blockerSide]?.id === blocker.externalId)) {
      this.postBlockerSide = side;
      this.directionVerified = true;
      return;
    }
    const reversed = links.find(
      (link) => link[OTHER_SIDE[blocks.blockerSide]]?.id === blocker.externalId,
    );
    if (!reversed) {
      throw new Error(
        `Jira did not show the new link between ${blocker.externalKey ?? blocker.externalId} and ${blocked.externalKey ?? blocked.externalId}.`,
      );
    }
    // It landed as "blocked blocks blocker". Replace it the other way round, and keep that.
    await this.client.delete(`/rest/api/3/issueLink/${reversed.id}`);
    this.postBlockerSide = OTHER_SIDE[side];
    this.directionVerified = true;
    await this.postLink(blocker, blocked, blocks, this.postBlockerSide);
  }

  private postLink(blocker: RemoteRef, blocked: RemoteRef, blocks: BlocksLink, side: LinkSide) {
    return this.client.post("/rest/api/3/issueLink", {
      type: { id: blocks.type.id },
      [side]: { id: blocker.externalId },
      [OTHER_SIDE[side]]: { id: blocked.externalId },
    });
  }

  private async fetchIssue(id: string): Promise<RemoteIssue> {
    const issue = await this.client.get<JiraIssue>(`/rest/api/3/issue/${id}`, {
      query: { fields: [...ISSUE_FIELDS], properties: [JIRA_SYNC_PROPERTY] },
    });
    return this.toRemote(issue);
  }

  /**
   * Walks the workflow toward a local status. Each hop takes a transition to a status with a
   * preferred name if one is offered, else to a status of the right category, else (when the
   * workflow needs an intermediate step, e.g. To Do → In Progress → Done) to an unvisited status
   * one category closer. Stops early once the issue reads back as the wanted status, or sits in
   * the right category with no preferred name reachable.
   */
  private async moveTo(id: string, key: string | undefined, local: TaskStatus): Promise<void> {
    const goal = statusGoal(local, this.target.statusMap);
    const wanted = new Set(goal.names.map((name) => name.toLowerCase()));
    const visited = new Set<string>();
    let current = "";
    for (let hop = 0; hop <= MAX_TRANSITION_HOPS; hop++) {
      const [issue, offered] = await Promise.all([
        this.client.get<JiraIssue>(`/rest/api/3/issue/${id}`, { query: { fields: "status" } }),
        this.client.get<{ transitions?: JiraTransition[] }>(`/rest/api/3/issue/${id}/transitions`, {
          query: { expand: "transitions.fields" },
        }),
      ]);
      const status = issue.fields.status;
      current = status?.name ?? "";
      visited.add(current.toLowerCase());
      if (statusFromJira(status, this.target.statusMap) === local) return;

      const transitions = (offered.transitions ?? []).filter(
        (t) => t.isAvailable !== false && t.to?.name && !visited.has(t.to.name.toLowerCase()),
      );
      const category = (t: JiraTransition) => t.to?.statusCategory?.key;
      const named = transitions.find((t) => wanted.has((t.to?.name ?? "").toLowerCase()));
      const currentCategory = status?.statusCategory?.key;
      if (!named && currentCategory === goal.category) return; // closest the workflow allows

      const pick =
        named ??
        transitions.find(
          (t) =>
            category(t) === goal.category && statusFromJira(t.to, this.target.statusMap) === local,
        ) ??
        transitions.find((t) => category(t) === goal.category) ??
        transitions.find((t) => isCloser(category(t), currentCategory, goal.category));
      if (!pick) break;
      await this.client.post(`/rest/api/3/issue/${id}/transitions`, {
        transition: { id: pick.id },
        ...this.transitionFields(pick, local),
      });
    }
    throw new JiraTransitionError(key ?? id, current, goal);
  }

  /** A transition that insists on a resolution gets the most fitting allowed one. */
  private transitionFields(transition: JiraTransition, local: TaskStatus) {
    const resolution = transition.fields?.resolution;
    if (!resolution?.required) return {};
    const allowed = (resolution.allowedValues ?? [])
      .map((value) => value.name)
      .filter((name): name is string => Boolean(name));
    const name =
      resolutionPreferences(local).find((preferred) =>
        allowed.some((value) => value.toLowerCase() === preferred.toLowerCase()),
      ) ?? allowed[0];
    return name ? { fields: { resolution: { name } } } : {};
  }

  /** Sends `fields`; if Jira rejects priority (not on the screen), sends them again without it. */
  private async withPriorityFallback<T>(
    fields: Record<string, unknown>,
    send: (fields: Record<string, unknown>) => Promise<T>,
  ): Promise<T> {
    const { priority, ...rest } = fields;
    if (!this.priorityWritable || priority === undefined) return send(rest);
    try {
      return await send(fields);
    } catch (error) {
      const rejected =
        error instanceof JiraApiError &&
        error.status === 400 &&
        error.messages.some((message) => message.startsWith("priority:"));
      if (!rejected) throw error;
      this.priorityWritable = false;
      return send(rest);
    }
  }

  private async notFoundAsRemote<T>(ref: RemoteRef, run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (error) {
      if (error instanceof JiraApiError && error.status === 404) {
        throw new RemoteNotFoundError(this.provider, ref.externalKey ?? ref.externalId);
      }
      throw error;
    }
  }

  private async *search(jql: string, options: SearchOptions = {}): AsyncIterable<JiraIssue> {
    let nextPageToken: string | undefined;
    let yielded = 0;
    const limit = options.limit ?? Number.POSITIVE_INFINITY;
    do {
      const page = await this.client.get<SearchPage>("/rest/api/3/search/jql", {
        query: {
          jql,
          fields: [...(options.fields ?? ISSUE_FIELDS)],
          properties: [JIRA_SYNC_PROPERTY],
          maxResults: Math.min(PAGE_SIZE, limit - yielded),
          nextPageToken,
          expand: options.expand,
        },
      });
      for (const issue of page.issues ?? []) {
        yield issue;
        if (++yielded >= limit) return;
      }
      nextPageToken = page.isLast === true ? undefined : page.nextPageToken;
    } while (nextPageToken);
  }

  private async expectExists(
    path: string,
    what: string,
    query?: Record<string, string>,
  ): Promise<void> {
    try {
      await this.client.get(path, { query });
    } catch (error) {
      if (error instanceof JiraApiError && error.status === 404) {
        throw new Error(`${what} was not found, or this account cannot see it.`);
      }
      throw error;
    }
  }
}

/** blocker id → link id, from an issue's links. */
function blockersIn(links: JiraIssueLink[], blocks: BlocksLink): Map<string, string> {
  const out = new Map<string, string>();
  for (const link of links) {
    const blocker = link[blocks.blockerSide]?.id;
    if (link.type?.id === blocks.type.id && blocker) out.set(blocker, link.id);
  }
  return out;
}

/** Is a status of category `to` one step from `from` toward `goal`? */
function isCloser(to: string | undefined, from: string | undefined, goal: string): boolean {
  const index = (key: string | undefined) => CATEGORY_ORDER.indexOf(key as never);
  const [t, f, g] = [index(to), index(from), index(goal)];
  if (t < 0 || f < 0 || g < 0) return false;
  return Math.abs(g - t) < Math.abs(g - f);
}

function syncIdFrom(property: unknown): string | undefined {
  if (typeof property !== "object" || property === null) return undefined;
  const syncId = (property as { syncId?: unknown }).syncId;
  return typeof syncId === "string" && syncId ? syncId : undefined;
}

/** Client errors that mean the request was refused, not that its outcome is unknown. */
function isRejection(status: number): boolean {
  return status >= 400 && status < 500 && status !== 408 && status !== 409 && status !== 429;
}
