import type { JiraIssue } from "../../src/sync/jira/adapter.js";

/**
 * An in-memory Jira Cloud REST API behind a fetch function, for adapter tests.
 *
 * - Reads: myself, project, issue (with properties), and /search/jql. It understands the JQL the
 *   adapter writes (`field = "v"` clauses joined by AND, `updated >= "yyyy-MM-dd HH:mm"`,
 *   `ORDER BY`) and pages with nextPageToken.
 * - Writes: create, edit, entity properties, and workflow transitions over a configurable
 *   workflow (by default every status is reachable from every other, like Jira's simplified
 *   workflow).
 * - Failure injection for creates, a "priority is not on the screen" mode, and request recording.
 */

type Category = "new" | "indeterminate" | "done";

/** Request JSON as the adapter sent it. The fake reads it loosely, like a server would. */
// biome-ignore lint/suspicious/noExplicitAny: a test double parsing arbitrary request bodies
type Body = any;

export interface FakeJiraIssueInput {
  key: string;
  project?: string;
  summary?: string;
  description?: unknown;
  status?: { name: string; category: Category };
  priority?: string | null;
  labels?: string[];
  parent?: string;
  component?: string;
  /** ISO time. Defaults to the fake clock. */
  updated?: string;
  properties?: Record<string, unknown>;
  issueType?: string;
}

/** Who made a change: a person in Jira, or the sync account (the adapter's own requests). */
export const PERSON = "person-1";
export const BOT = "acc-1";

interface HistoryEntry {
  author: { accountId: string };
  created: string;
  items: Array<{ field: string; fieldId?: string }>;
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
  issueType: string;
  updated: number;
  properties: Record<string, unknown>;
  history: HistoryEntry[];
}

export interface FakeWorkflowTransition {
  name?: string;
  /** Statuses it starts from. Omit for "from any status". */
  from?: string[];
  to: string;
  requireResolution?: boolean;
}

export interface FakeWorkflow {
  statuses: Record<string, Category>;
  transitions: FakeWorkflowTransition[];
}

/** Jira's simplified workflow, plus Backlog, In Review and Won't Do. */
export const DEFAULT_WORKFLOW: FakeWorkflow = {
  statuses: {
    "To Do": "new",
    Backlog: "new",
    "In Progress": "indeterminate",
    "In Review": "indeterminate",
    Done: "done",
    "Won't Do": "done",
  },
  transitions: ["To Do", "Backlog", "In Progress", "In Review", "Done", "Won't Do"].map((to) => ({
    to,
  })),
};

export interface FakeLinkType {
  id: string;
  name: string;
  inward: string;
  outward: string;
}

export const DEFAULT_LINK_TYPES: FakeLinkType[] = [
  { id: "10000", name: "Blocks", inward: "is blocked by", outward: "blocks" },
  { id: "10001", name: "Relates", inward: "relates to", outward: "relates to" },
];

interface StoredLink {
  id: string;
  typeId: string;
  /** The link reads "source <outward label> destination", e.g. source blocks destination. */
  source: string;
  destination: string;
}

export interface FakeJiraOptions {
  projects?: string[];
  pageSize?: number;
  /** Repeat the last issue of each page at the start of the next, as a shifting listing would. */
  overlap?: boolean;
  timeZone?: string;
  startAt?: string;
  workflow?: FakeWorkflow;
  /** False: priority is not on the create/edit screens, so Jira rejects it. */
  priorityEditable?: boolean;
  linkTypes?: FakeLinkType[];
  /** Issue linking switched off for the site: /issueLinkType answers 404. */
  linkingDisabled?: boolean;
  /**
   * Which POST /issueLink field is the link's source. Real Jira's behaviour is documented
   * inconsistently, so tests run the adapter against both.
   */
  linkPostSource?: "inwardIssue" | "outwardIssue";
  projectNames?: Record<string, string>;
  /** Issue types per project, for setup. Default Task, Epic, Sub-task. */
  issueTypes?: string[];
  /** Highest first. */
  priorities?: string[];
}

export interface FakeJiraRequest {
  method: string;
  path: string;
  query: URLSearchParams;
  body?: unknown;
}

export class FakeJira {
  readonly site = "https://example.atlassian.net";
  readonly requests: FakeJiraRequest[] = [];
  private readonly issues = new Map<string, StoredIssue>();
  private index?: { issues: Map<string, StoredIssue>; searchesLeft: number };
  private readonly projects: Set<string>;
  private readonly pageSize: number;
  private readonly overlap: boolean;
  private readonly timeZone: string;
  private readonly workflow: FakeWorkflow;
  private readonly priorityEditable: boolean;
  private readonly createFailures: Array<"before" | "after" | "reject"> = [];
  private readonly linkTypes: FakeLinkType[];
  private readonly linkingDisabled: boolean;
  private readonly linkPostSource: "inwardIssue" | "outwardIssue";
  private readonly links: StoredLink[] = [];
  private readonly projectNames: Record<string, string>;
  private readonly issueTypes: string[];
  private readonly priorities: string[];
  private nextLinkId = 50_000;
  private clock: number;
  private nextId = 10_000;

  constructor(options: FakeJiraOptions = {}) {
    this.projects = new Set(options.projects ?? ["ICM"]);
    this.pageSize = options.pageSize ?? 2;
    this.overlap = options.overlap ?? false;
    this.timeZone = options.timeZone ?? "UTC";
    this.workflow = options.workflow ?? DEFAULT_WORKFLOW;
    this.priorityEditable = options.priorityEditable ?? true;
    this.linkTypes = options.linkTypes ?? DEFAULT_LINK_TYPES;
    this.linkingDisabled = options.linkingDisabled ?? false;
    this.linkPostSource = options.linkPostSource ?? "inwardIssue";
    this.projectNames = options.projectNames ?? {};
    this.issueTypes = options.issueTypes ?? ["Task", "Epic", "Sub-task"];
    this.priorities = options.priorities ?? ["Highest", "High", "Medium", "Low", "Lowest"];
    this.clock = Date.parse(options.startAt ?? "2026-12-09T09:00:00.000Z");
  }

  /** Create or replace an issue. Every write moves the clock on by a second. */
  put(input: FakeJiraIssueInput): JiraIssue {
    const existing = this.issues.get(input.key);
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
      issueType: input.issueType ?? existing?.issueType ?? "Task",
      updated: input.updated ? Date.parse(input.updated) : this.tick(),
      properties: input.properties ?? existing?.properties ?? {},
      history: existing?.history ?? [],
    };
    this.issues.set(issue.key, issue);
    return this.toJson(issue);
  }

  /** Edit fields as a person would in Jira. The edit goes into the issue's history. */
  edit(key: string, patch: Omit<FakeJiraIssueInput, "key">): JiraIssue {
    const result = this.put({ key, ...patch, updated: undefined });
    const fields = Object.keys(patch).filter((field) =>
      ["summary", "description", "status", "priority"].includes(field),
    );
    const issue = this.issues.get(key);
    if (issue && fields.length > 0) this.record(issue, PERSON, fields);
    return result;
  }

  /**
   * Make /search/jql lag behind writes, as Jira Cloud's index does: searches see the issues as
   * they are now, without later creates or edits, for the next `searches` searches (default: until
   * `thawIndex`). Reads by key stay current.
   */
  freezeIndex(searches = Number.POSITIVE_INFINITY): void {
    this.index = { issues: structuredClone(this.issues), searchesLeft: searches };
  }

  thawIndex(): void {
    this.index = undefined;
  }

  /** Delete an issue outright. */
  remove(key: string): void {
    this.issues.delete(key);
  }

  get(key: string): (JiraIssue & { issueType: string }) | undefined {
    const issue = this.issues.get(key);
    return issue ? { ...this.toJson(issue), issueType: issue.issueType } : undefined;
  }

  all(): JiraIssue[] {
    return [...this.issues.values()].map((issue) => this.toJson(issue));
  }

  /** Link two issues as a person would in Jira: `blocker` blocks `blocked`. */
  addBlock(blockerKey: string, blockedKey: string, typeName = "Blocks"): void {
    const type = this.linkTypes.find((t) => t.name === typeName);
    const source = this.issues.get(blockerKey);
    const destination = this.issues.get(blockedKey);
    if (!type || !source || !destination) throw new Error("addBlock: unknown type or issue");
    this.links.push({
      id: String(this.nextLinkId++),
      typeId: type.id,
      source: source.id,
      destination: destination.id,
    });
    source.updated = destination.updated = this.tick();
    this.record(source, PERSON, ["Link"]);
    this.record(destination, PERSON, ["Link"]);
  }

  /** The truth: every link as "source <outward> destination", by key. */
  linkList(): Array<{ type: string; source: string; destination: string }> {
    const keyOf = (id: string) => this.find(id)?.key ?? id;
    return this.links.map((link) => ({
      type: this.linkTypes.find((t) => t.id === link.typeId)?.name ?? link.typeId,
      source: keyOf(link.source),
      destination: keyOf(link.destination),
    }));
  }

  /**
   * Make the next create fail: a 500 before or after the issue is stored, or a 400 rejection.
   */
  failNextCreate(mode: "before" | "after" | "reject"): void {
    this.createFailures.push(mode);
  }

  searches(): string[] {
    return this.requests
      .filter((r) => r.path === "/rest/api/3/search/jql")
      .map((r) => r.query.get("jql") ?? "");
  }

  writes(): FakeJiraRequest[] {
    return this.requests.filter((r) => r.method !== "GET");
  }

  readonly fetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const method = init.method ?? "GET";
    const path = url.pathname;
    const body = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
    this.requests.push({ method, path, query: url.searchParams, body });
    return this.route(method, path, url.searchParams, body);
  }) as typeof fetch;

  private route(method: string, path: string, query: URLSearchParams, body: Body): Response {
    if (path === "/rest/api/3/myself") {
      return json(200, { accountId: "acc-1", displayName: "Sync Bot", timeZone: this.timeZone });
    }
    if (path === "/rest/api/3/project/search" && method === "GET") {
      return json(200, {
        values: [...this.projects].map((key) => ({ key, name: this.projectNames[key] ?? key })),
      });
    }
    const project = /^\/rest\/api\/3\/project\/([^/]+)$/.exec(path);
    if (project && method === "GET") {
      const key = decodeURIComponent(project[1] ?? "");
      return this.projects.has(key)
        ? json(200, { id: "1", key })
        : json(404, { errorMessages: [`No project could be found with key '${key}'.`] });
    }
    if (path === "/rest/api/3/search/jql" && method === "GET") return this.search(query);
    const statuses = /^\/rest\/api\/3\/project\/([^/]+)\/statuses$/.exec(path);
    if (statuses && method === "GET") {
      if (!this.projects.has(decodeURIComponent(statuses[1] ?? ""))) {
        return json(404, { errorMessages: ["No project could be found."] });
      }
      const all = Object.entries(this.workflow.statuses).map(([name, key]) => ({
        name,
        statusCategory: { key },
      }));
      return json(
        200,
        this.issueTypes.map((name) => ({ name, subtask: /sub-?task/i.test(name), statuses: all })),
      );
    }
    if (path === "/rest/api/3/priority/search" && method === "GET") {
      return json(200, { values: this.priorities.map((name) => ({ name })) });
    }
    if (path === "/rest/api/3/label" && method === "GET") {
      return json(200, {
        values: [...new Set([...this.issues.values()].flatMap((issue) => issue.labels))].sort(),
      });
    }
    if (path === "/rest/api/3/issueLinkType" && method === "GET") {
      return this.linkingDisabled
        ? json(404, { errorMessages: ["Issue linking is disabled."] })
        : json(200, { issueLinkTypes: this.linkTypes });
    }
    if (path === "/rest/api/3/issueLink" && method === "POST") return this.createLink(body);
    const linkPath = /^\/rest\/api\/3\/issueLink\/([^/]+)$/.exec(path);
    if (linkPath && method === "DELETE") {
      const index = this.links.findIndex((link) => link.id === linkPath[1]);
      if (index < 0) return json(404, { errorMessages: ["No issue link with that id."] });
      const [removed] = this.links.splice(index, 1);
      for (const id of [removed?.source, removed?.destination]) {
        const issue = id ? this.find(id) : undefined;
        if (issue) issue.updated = this.tick();
      }
      return new Response(null, { status: 204 });
    }
    if (path === "/rest/api/3/issue" && method === "POST") return this.create(body);

    const issuePath = /^\/rest\/api\/3\/issue\/([^/]+)(\/.*)?$/.exec(path);
    if (issuePath) {
      const issue = this.find(decodeURIComponent(issuePath[1] ?? ""));
      if (!issue) {
        return json(404, {
          errorMessages: ["Issue does not exist or you do not have permission to see it."],
        });
      }
      const rest = issuePath[2] ?? "";
      if (rest === "" && method === "GET") return json(200, this.toJson(issue));
      if (rest === "" && method === "PUT") return this.editFields(issue, body);
      if (rest === "/transitions" && method === "GET") return this.listTransitions(issue);
      if (rest === "/transitions" && method === "POST") return this.transition(issue, body);
      const property = /^\/properties\/([^/]+)$/.exec(rest);
      if (property && method === "PUT") {
        issue.properties[decodeURIComponent(property[1] ?? "")] = body;
        return new Response(null, { status: 200 });
      }
    }
    return json(404, { errorMessages: [`FakeJira has no route for ${method} ${path}`] });
  }

  private create(body: Body): Response {
    const fields = body?.fields ?? {};
    const project = fields.project?.key;
    if (!this.projects.has(project)) {
      return json(400, { errors: { project: "valid project is required" } });
    }
    if (!fields.summary) return json(400, { errors: { summary: "You must specify a summary." } });
    if (fields.priority && !this.priorityEditable) return priorityRejected();

    const failure = this.createFailures.shift();
    if (failure === "before") return json(500, { errorMessages: ["Internal server error"] });
    if (failure === "reject") {
      return json(400, { errors: { customfield_1: "Team is required." } });
    }

    const number =
      Math.max(
        0,
        ...[...this.issues.values()]
          .filter((issue) => issue.project === project)
          .map((issue) => Number(issue.key.split("-")[1])),
      ) + 1;
    const issue: StoredIssue = {
      id: String(this.nextId++),
      key: `${project}-${number}`,
      project,
      summary: fields.summary,
      description: fields.description ?? null,
      status: { name: "To Do", category: "new" },
      priority: fields.priority?.name ?? "Medium",
      labels: fields.labels ?? [],
      parent: fields.parent?.key,
      component: fields.components?.[0]?.name,
      issueType: fields.issuetype?.name ?? "Task",
      updated: this.tick(),
      properties: {},
      history: [],
    };
    this.issues.set(issue.key, issue);
    if (failure === "after") return json(500, { errorMessages: ["Internal server error"] });
    return json(201, {
      id: issue.id,
      key: issue.key,
      self: `${this.site}/rest/api/3/issue/${issue.id}`,
    });
  }

  private createLink(body: Body): Response {
    const type = this.linkTypes.find(
      (t) => t.id === body?.type?.id || (body?.type?.name && t.name === body.type.name),
    );
    const ref = (side: Body) => (side?.id ? this.find(side.id) : this.find(side?.key ?? ""));
    const inward = ref(body?.inwardIssue);
    const outward = ref(body?.outwardIssue);
    if (!type || !inward || !outward) {
      return json(404, { errorMessages: ["Issue link type or issue does not exist."] });
    }
    const [source, destination] =
      this.linkPostSource === "inwardIssue" ? [inward, outward] : [outward, inward];
    this.links.push({
      id: String(this.nextLinkId++),
      typeId: type.id,
      source: source.id,
      destination: destination.id,
    });
    source.updated = destination.updated = this.tick();
    this.record(source, BOT, ["Link"]);
    this.record(destination, BOT, ["Link"]);
    return new Response(null, { status: 201 });
  }

  /** On issue X: "X <outward> other" shows other as outwardIssue; "X <inward> other" as inwardIssue. */
  private linksOf(issue: StoredIssue): NonNullable<JiraIssue["fields"]["issuelinks"]> {
    const brief = (id: string) => {
      const other = this.find(id);
      return { id, key: other?.key };
    };
    return this.links.flatMap((link): NonNullable<JiraIssue["fields"]["issuelinks"]> => {
      const type = this.linkTypes.find((t) => t.id === link.typeId);
      if (link.source === issue.id)
        return [{ id: link.id, type, outwardIssue: brief(link.destination) }];
      if (link.destination === issue.id)
        return [{ id: link.id, type, inwardIssue: brief(link.source) }];
      return [];
    });
  }

  private editFields(issue: StoredIssue, body: Body): Response {
    const fields = body?.fields ?? {};
    if (fields.priority && !this.priorityEditable) return priorityRejected();
    if ("summary" in fields) issue.summary = fields.summary;
    if ("description" in fields) issue.description = fields.description;
    if (fields.priority) issue.priority = fields.priority.name;
    if ("parent" in fields) issue.parent = fields.parent?.key;
    for (const op of body?.update?.labels ?? []) {
      if (op.remove) issue.labels = issue.labels.filter((label) => label !== op.remove);
      if (op.add && !issue.labels.includes(op.add)) issue.labels.push(op.add);
    }
    for (const op of body?.update?.components ?? []) {
      if (op.remove && issue.component === op.remove.name) issue.component = undefined;
      if (op.add) issue.component = op.add.name;
    }
    issue.updated = this.tick();
    this.record(
      issue,
      BOT,
      ["summary", "description", "priority"].filter((field) => field in fields),
    );
    return new Response(null, { status: 204 });
  }

  private available(issue: StoredIssue) {
    return this.workflow.transitions
      .map((t, index) => ({ ...t, id: String(11 + index) }))
      .filter((t) => t.to !== issue.status.name && (!t.from || t.from.includes(issue.status.name)));
  }

  private listTransitions(issue: StoredIssue): Response {
    return json(200, {
      transitions: this.available(issue).map((t) => ({
        id: t.id,
        name: t.name ?? t.to,
        isAvailable: true,
        to: { name: t.to, statusCategory: { key: this.workflow.statuses[t.to] } },
        ...(t.requireResolution
          ? {
              fields: {
                resolution: {
                  required: true,
                  allowedValues: [{ name: "Done" }, { name: "Won't Do" }, { name: "Duplicate" }],
                },
              },
            }
          : {}),
      })),
    });
  }

  private transition(issue: StoredIssue, body: Body): Response {
    const chosen = this.available(issue).find((t) => t.id === body?.transition?.id);
    if (!chosen) {
      return json(400, { errorMessages: ["Transition id is not valid for this issue."] });
    }
    if (chosen.requireResolution && !body?.fields?.resolution?.name) {
      return json(400, { errors: { resolution: "Resolution is required." } });
    }
    issue.status = { name: chosen.to, category: this.workflow.statuses[chosen.to] ?? "new" };
    issue.updated = this.tick();
    this.record(issue, BOT, ["status"]);
    return new Response(null, { status: 204 });
  }

  private search(query: URLSearchParams): Response {
    const jql = query.get("jql") ?? "";
    const [where = "", order = ""] = jql.split(/ ORDER BY /i);
    const filters = [...where.matchAll(/(\w+) (=|>=|!=) "((?:[^"\\]|\\.)*)"/g)].map((m) => ({
      field: m[1] ?? "",
      op: m[2] ?? "",
      value: (m[3] ?? "").replace(/\\(.)/g, "$1"),
    }));
    const index = this.index;
    if (index && index.searchesLeft-- <= 0) this.index = undefined;
    const source = this.index?.issues ?? this.issues;
    const matches = [...source.values()].filter((issue) =>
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
    const withChangelog = (query.get("expand") ?? "").includes("changelog");
    return json(200, {
      issues: page.map((issue) => ({
        ...this.toJson(issue),
        ...(withChangelog ? { changelog: { histories: structuredClone(issue.history) } } : {}),
      })),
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
      case "issuetype":
        return (issue.issueType === value) === (op === "=");
      case "statusCategory": {
        const category = { "To Do": "new", "In Progress": "indeterminate", Done: "done" }[value];
        return (issue.status.category === category) === (op === "=");
      }
      case "updated": {
        // The fake reads JQL dates as UTC; tests that use another zone do not filter by date.
        const relative = /^-(\d+)d$/.exec(value);
        const since = relative
          ? this.clock - Number(relative[1]) * 86_400_000
          : Date.parse(`${value.replace(" ", "T")}:00Z`);
        return op === ">=" && issue.updated >= since;
      }
      default:
        throw new Error(`FakeJira does not understand JQL field ${field}`);
    }
  }

  private find(idOrKey: string): StoredIssue | undefined {
    return this.issues.get(idOrKey) ?? [...this.issues.values()].find((i) => i.id === idOrKey);
  }

  private record(issue: StoredIssue, accountId: string, fields: string[]): void {
    if (fields.length === 0) return;
    issue.history.push({
      author: { accountId },
      created: jiraTime(this.clock),
      items: fields.map((field) => ({
        field,
        ...(field === "Link" ? { fieldId: "issuelinks" } : {}),
      })),
    });
  }

  private tick(): number {
    this.clock += 1000;
    return this.clock;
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
        issuetype: { name: issue.issueType, subtask: /sub-?task/i.test(issue.issueType) },
        ...(issue.parent
          ? { parent: { key: issue.parent, id: this.issues.get(issue.parent)?.id } }
          : {}),
        issuelinks: this.linksOf(issue),
      },
      properties: structuredClone(issue.properties),
    };
  }
}

/** Jira's timestamp style: 2026-12-09T09:00:01.000+0000 */
function jiraTime(ms: number): string {
  return new Date(ms).toISOString().replace("Z", "+0000");
}

function priorityRejected(): Response {
  return json(400, {
    errors: {
      priority: "Field 'priority' cannot be set. It is not on the appropriate screen, or unknown.",
    },
  });
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}
