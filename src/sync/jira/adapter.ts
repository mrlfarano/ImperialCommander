import { markdownToAdf } from "marklassian";
import type { TaskStatus } from "../../schemas/status.js";
import type { TrackerTarget } from "../targets.js";
import {
  type CanonicalFields,
  type Cursor,
  type RemoteDraft,
  type RemoteIssue,
  RemoteNotFoundError,
  type RemoteRef,
  type ResolvedScope,
  type TagSelector,
  type TrackerAdapter,
  type TrackerCapabilities,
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
 * one, else any status of the right category, walking up to four hops. Dependencies arrive in
 * tracker-sync 12.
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
] as const;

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
    parent?: { key?: string };
  };
  properties?: Record<string, unknown>;
}

interface SearchPage {
  issues?: JiraIssue[];
  nextPageToken?: string;
  isLast?: boolean;
}

interface ScopeData extends Record<string, unknown> {
  jql: string;
  project?: string;
}

export interface JiraAdapterOptions {
  client: JiraClient;
  target: TrackerTarget;
  dryRun?: boolean;
}

export class JiraAdapter implements TrackerAdapter {
  readonly provider = "jira" as const;
  readonly dryRun: boolean;
  readonly capabilities: TrackerCapabilities = {
    pull: true,
    update: true,
    statuses: "workflow",
    priority: "native",
    subtasks: false,
    dependencies: false,
    comments: false,
  };

  private readonly client: JiraClient;
  private readonly target: TrackerTarget;
  /** False once Jira says priority is not on this project's screens; then it is not sent. */
  private priorityWritable = true;

  constructor(options: JiraAdapterOptions) {
    this.client = options.client;
    this.target = options.target;
    this.dryRun = options.dryRun ?? false;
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

  async findByMarker(_scope: ResolvedScope, syncId: string): Promise<RemoteIssue | undefined> {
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
    if (selector.epic) fields.parent = { key: selector.epic };
    if (selector.component) fields.components = [{ name: selector.component }];

    const created = await this.withPriorityFallback(fields, (body) =>
      this.client.post<{ id: string; key: string }>("/rest/api/3/issue", { fields: body }),
    );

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

  close(ref: RemoteRef, reason: "done" | "cancelled"): Promise<RemoteIssue> {
    return this.notFoundAsRemote(ref, async () => {
      await this.moveTo(ref.externalId, ref.externalKey, reason);
      return this.fetchIssue(ref.externalId);
    });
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
      // Dependencies arrive with tracker-sync 12.
      blockedBy: [],
      updatedAt: updated,
      version: fields.updated ?? updated,
      // Jira search never returns archived issues; deleted ones simply disappear.
      archived: false,
      syncId: syncIdFrom(issue.properties?.[JIRA_SYNC_PROPERTY]),
    };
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

  private async *search(jql: string): AsyncIterable<JiraIssue> {
    let nextPageToken: string | undefined;
    do {
      const page = await this.client.get<SearchPage>("/rest/api/3/search/jql", {
        query: {
          jql,
          fields: [...ISSUE_FIELDS],
          properties: [JIRA_SYNC_PROPERTY],
          maxResults: PAGE_SIZE,
          nextPageToken,
        },
      });
      for (const issue of page.issues ?? []) yield issue;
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
