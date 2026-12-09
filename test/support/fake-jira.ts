import type { JiraIssue } from "../../src/sync/jira/adapter.js";

/**
 * An in-memory Jira Cloud REST API behind a fetch function, for adapter tests. It understands the
 * JQL the adapter writes (`field = "v"` clauses joined by AND, `updated >= "yyyy-MM-dd HH:mm"`,
 * `ORDER BY`), pages with nextPageToken, and records every request.
 */

export interface FakeJiraIssueInput {
  key: string;
  project?: string;
  summary?: string;
  description?: unknown;
  status?: { name: string; category: "new" | "indeterminate" | "done" };
  priority?: string | null;
  labels?: string[];
  parent?: string;
  component?: string;
  /** ISO time. Defaults to the fake clock. */
  updated?: string;
  properties?: Record<string, unknown>;
}

interface StoredIssue {
  id: string;
  key: string;
  project: string;
  summary: string;
  description: unknown;
  status: { name: string; category: string };
  priority: string | null;
  labels: string[];
  parent?: string;
  component?: string;
  updated: number;
  properties: Record<string, unknown>;
}

export interface FakeJiraOptions {
  projects?: string[];
  pageSize?: number;
  /** Repeat the last issue of each page at the start of the next, as a shifting listing would. */
  overlap?: boolean;
  timeZone?: string;
  startAt?: string;
}

export interface FakeJiraRequest {
  method: string;
  path: string;
  query: URLSearchParams;
}

export class FakeJira {
  readonly site = "https://example.atlassian.net";
  readonly requests: FakeJiraRequest[] = [];
  private readonly issues = new Map<string, StoredIssue>();
  private readonly projects: Set<string>;
  private readonly pageSize: number;
  private readonly overlap: boolean;
  private readonly timeZone: string;
  private clock: number;
  private nextId = 10_000;

  constructor(options: FakeJiraOptions = {}) {
    this.projects = new Set(options.projects ?? ["ICM"]);
    this.pageSize = options.pageSize ?? 2;
    this.overlap = options.overlap ?? false;
    this.timeZone = options.timeZone ?? "UTC";
    this.clock = Date.parse(options.startAt ?? "2026-12-09T09:00:00.000Z");
  }

  /** Create or replace an issue. Every write moves the clock on by a second. */
  put(input: FakeJiraIssueInput): JiraIssue {
    const existing = this.issues.get(input.key);
    this.clock += 1000;
    const issue: StoredIssue = {
      id: existing?.id ?? String(this.nextId++),
      key: input.key,
      project: input.project ?? input.key.split("-")[0] ?? "ICM",
      summary: input.summary ?? existing?.summary ?? input.key,
      description: input.description ?? existing?.description ?? null,
      status: input.status ?? existing?.status ?? { name: "To Do", category: "new" },
      priority: input.priority === undefined ? (existing?.priority ?? "Medium") : input.priority,
      labels: input.labels ?? existing?.labels ?? [],
      parent: input.parent ?? existing?.parent,
      component: input.component ?? existing?.component,
      updated: input.updated ? Date.parse(input.updated) : this.clock,
      properties: input.properties ?? existing?.properties ?? {},
    };
    this.issues.set(issue.key, issue);
    return this.toJson(issue);
  }

  /** Edit fields as a person would in Jira. */
  edit(key: string, patch: Omit<FakeJiraIssueInput, "key">): JiraIssue {
    return this.put({ key, ...patch, updated: undefined });
  }

  searches(): string[] {
    return this.requests
      .filter((r) => r.path === "/rest/api/3/search/jql")
      .map((r) => r.query.get("jql") ?? "");
  }

  readonly fetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const method = init.method ?? "GET";
    const path = url.pathname;
    this.requests.push({ method, path, query: url.searchParams });

    if (path === "/rest/api/3/myself") {
      return json(200, { accountId: "acc-1", displayName: "Sync Bot", timeZone: this.timeZone });
    }
    const project = /^\/rest\/api\/3\/project\/([^/]+)$/.exec(path);
    if (project && method === "GET") {
      const key = decodeURIComponent(project[1] ?? "");
      return this.projects.has(key)
        ? json(200, { id: "1", key })
        : json(404, { errorMessages: [`No project could be found with key '${key}'.`] });
    }
    const issue = /^\/rest\/api\/3\/issue\/([^/]+)$/.exec(path);
    if (issue && method === "GET") {
      const found = this.find(decodeURIComponent(issue[1] ?? ""));
      return found
        ? json(200, this.toJson(found))
        : json(404, {
            errorMessages: ["Issue does not exist or you do not have permission to see it."],
          });
    }
    if (path === "/rest/api/3/search/jql" && method === "GET") {
      return this.search(url.searchParams);
    }
    return json(404, { errorMessages: [`FakeJira has no route for ${method} ${path}`] });
  }) as typeof fetch;

  private search(query: URLSearchParams): Response {
    const jql = query.get("jql") ?? "";
    const [where = "", order = ""] = jql.split(/ ORDER BY /i);
    const filters = [...where.matchAll(/(\w+) (=|>=) "((?:[^"\\]|\\.)*)"/g)].map((m) => ({
      field: m[1] ?? "",
      op: m[2] ?? "",
      value: (m[3] ?? "").replace(/\\(.)/g, "$1"),
    }));
    const matches = [...this.issues.values()].filter((issue) =>
      filters.every(({ field, op, value }) => this.matches(issue, field, op, value)),
    );
    matches.sort(
      /created/i.test(order)
        ? (a, b) => Number(a.id) - Number(b.id)
        : (a, b) => a.updated - b.updated || a.key.localeCompare(b.key),
    );
    const start = Number(query.get("nextPageToken") ?? 0);
    const size = Math.min(Number(query.get("maxResults") ?? 50), this.pageSize);
    const from = this.overlap && start > 0 ? start - 1 : start;
    const end = start + size;
    const page = matches.slice(from, end);
    const isLast = end >= matches.length;
    return json(200, {
      issues: page.map((issue) => this.toJson(issue)),
      ...(isLast ? { isLast: true } : { nextPageToken: String(end), isLast: false }),
    });
  }

  private matches(issue: StoredIssue, field: string, op: string, value: string): boolean {
    switch (field) {
      case "project":
        return issue.project === value;
      case "labels":
        return issue.labels.includes(value);
      case "parent":
        return issue.parent === value;
      case "component":
        return issue.component === value;
      case "updated":
        // The fake reads JQL dates as UTC; tests that use another zone do not filter by date.
        return op === ">=" && issue.updated >= Date.parse(`${value.replace(" ", "T")}:00Z`);
      default:
        throw new Error(`FakeJira does not understand JQL field ${field}`);
    }
  }

  private find(idOrKey: string): StoredIssue | undefined {
    return this.issues.get(idOrKey) ?? [...this.issues.values()].find((i) => i.id === idOrKey);
  }

  private toJson(issue: StoredIssue): JiraIssue {
    return {
      id: issue.id,
      key: issue.key,
      fields: {
        summary: issue.summary,
        description: issue.description,
        status: { name: issue.status.name, statusCategory: { key: issue.status.category } },
        priority: issue.priority === null ? null : { name: issue.priority },
        labels: [...issue.labels],
        updated: jiraTime(issue.updated),
        issuetype: { name: "Task", subtask: false },
        ...(issue.parent ? { parent: { key: issue.parent } } : {}),
      },
      properties: { ...issue.properties },
    };
  }
}

/** Jira's timestamp style: 2026-12-09T09:00:01.000+0000 */
function jiraTime(ms: number): string {
  return new Date(ms).toISOString().replace("Z", "+0000");
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}
