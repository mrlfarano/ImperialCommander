import type { TrackerTarget } from "../targets.js";
import {
  type CanonicalFields,
  type Cursor,
  type RemoteDraft,
  type RemoteIssue,
  type RemoteRef,
  type ResolvedScope,
  type TagSelector,
  type TrackerAdapter,
  type TrackerCapabilities,
  UnsupportedOperationError,
} from "../tracker.js";
import { adfToMarkdown } from "./adf.js";
import { JiraApiError, type JiraClient } from "./client.js";
import {
  JIRA_SYNC_PROPERTY,
  type JiraStatus,
  jiraMarkerLabel,
  jiraTimestamp,
  jqlSince,
  jqlString,
  priorityFromJira,
  selectorJql,
  statusFromJira,
} from "./mapping.js";

/**
 * Jira Cloud adapter, pull side (design doc 4.4, 4.7). Push (create, update, transitions, ADF
 * out) arrives in tracker-sync 11 and dependencies in 12; until then those calls are unsupported
 * and the adapter is not registered, so `sync --target` keeps reporting "no adapter yet".
 */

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
    update: false,
    statuses: "workflow",
    priority: "native",
    subtasks: false,
    dependencies: false,
    comments: false,
  };

  private readonly client: JiraClient;
  private readonly target: TrackerTarget;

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

  create(_scope: ResolvedScope, _draft: RemoteDraft): Promise<RemoteIssue> {
    return Promise.reject(new UnsupportedOperationError(this.provider, "creating issues yet"));
  }

  update(_ref: RemoteRef, _patch: Partial<CanonicalFields>): Promise<RemoteIssue> {
    return Promise.reject(new UnsupportedOperationError(this.provider, "updating issues yet"));
  }

  close(_ref: RemoteRef, _reason: "done" | "cancelled"): Promise<RemoteIssue> {
    return Promise.reject(new UnsupportedOperationError(this.provider, "closing issues yet"));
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

function syncIdFrom(property: unknown): string | undefined {
  if (typeof property !== "object" || property === null) return undefined;
  const syncId = (property as { syncId?: unknown }).syncId;
  return typeof syncId === "string" && syncId ? syncId : undefined;
}
