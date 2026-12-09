/**
 * An in-memory GitHub REST API for adapter tests: issues (with labels, milestones and paging by
 * Link header), labels, milestones, issue dependencies, issue events, the search API, ETags with
 * 304s, and secondary rate limits. Only the behaviour the GitHub adapter relies on.
 */

export const BOT = "impcom-bot";
export const PERSON = "octocat";

export interface FakeGitHubOptions {
  repo?: string;
  pageSize?: number;
  /** No dependencies API (older GitHub Enterprise Server). */
  noDependencies?: boolean;
  /** No sub-issues API. */
  noSubIssues?: boolean;
}

interface StoredIssue {
  id: number;
  number: number;
  title: string;
  body: string;
  state: "open" | "closed";
  state_reason: string | null;
  labels: string[];
  milestone?: number;
  created: number;
  updated: number;
  creator: string;
  pullRequest: boolean;
  blockedBy: number[];
  deleted: boolean;
  /** Number of the parent issue, for a sub-issue. */
  parent?: number;
}

interface FakeProject {
  owner: string;
  number: number;
  ownerType: "organization" | "user";
  field: string;
  options: Array<{ id: string; name: string }>;
  /** By issue id. */
  items: Map<number, { id: string; optionId?: string; updated: number }>;
}

interface FakeEvent {
  event: string;
  actor: string;
  issue: number;
  label?: string;
  created: number;
}

export interface FakeGitHubRequest {
  method: string;
  path: string;
  query: URLSearchParams;
  body: unknown;
  headers: Headers;
}

// biome-ignore lint/suspicious/noExplicitAny: request bodies are free-form JSON
type Body = any;

const API = "https://api.github.test";
const T0 = Date.parse("2026-12-09T09:00:00Z");

export class FakeGitHub {
  readonly apiUrl = API;
  readonly repo: string;
  readonly requests: FakeGitHubRequest[] = [];
  private readonly pageSize: number;
  private readonly noDependencies: boolean;
  private readonly noSubIssues: boolean;
  private readonly issues = new Map<number, StoredIssue>();
  private readonly labels = new Set<string>();
  private readonly milestones: Array<{ number: number; title: string; state: string }> = [];
  private readonly events: FakeEvent[] = [];
  private clock = T0;
  private nextId = 5000;
  private nextNumber = 1;
  private createsLeft = Number.POSITIVE_INFINITY;
  private limitRetryAfter = 3600;
  private searchLag = false;
  private project?: FakeProject;

  constructor(options: FakeGitHubOptions = {}) {
    this.repo = options.repo ?? "acme/app";
    this.pageSize = options.pageSize ?? 100;
    this.noDependencies = options.noDependencies ?? false;
    this.noSubIssues = options.noSubIssues ?? false;
  }

  /** Number of the issue's parent, for a sub-issue. */
  parentOf(number: number): number | undefined {
    return this.must(number).parent;
  }

  // ── test controls ──────────────────────────────────────────────────────────

  /** A Projects v2 board with one single-select field. */
  addProject(input: {
    owner: string;
    number: number;
    ownerType?: "organization" | "user";
    field?: string;
    options?: string[];
  }): void {
    this.project = {
      owner: input.owner,
      number: input.number,
      ownerType: input.ownerType ?? "organization",
      field: input.field ?? "Status",
      options: (input.options ?? ["Todo", "In Progress", "Done"]).map((name, i) => ({
        id: `opt-${i}`,
        name,
      })),
      items: new Map(),
    };
  }

  /** The option an issue has on the project, if it is on it. */
  projectOption(number: number): string | undefined {
    const item = this.project?.items.get(this.must(number).id);
    return this.project?.options.find((o) => o.id === item?.optionId)?.name;
  }

  onProject(number: number): boolean {
    return this.project?.items.has(this.must(number).id) ?? false;
  }

  /** A person moves the issue's card. Only the item's time moves, not the issue's. */
  moveCard(number: number, option: string): void {
    const project = this.project as FakeProject;
    const issue = this.must(number);
    const optionId = project.options.find((o) => o.name === option)?.id;
    const item = project.items.get(issue.id) ?? {
      id: `item-${issue.id}`,
      optionId: undefined,
      updated: 0,
    };
    item.optionId = optionId;
    item.updated = this.tick();
    project.items.set(issue.id, item);
  }

  addMilestone(title: string, state = "open"): number {
    const number = this.milestones.length + 1;
    this.milestones.push({ number, title, state });
    return number;
  }

  /** An issue made outside ImpCom, e.g. by a person. */
  put(input: {
    title: string;
    body?: string;
    labels?: string[];
    state?: "open" | "closed";
    state_reason?: string | null;
    milestone?: number;
    pullRequest?: boolean;
    creator?: string;
  }): StoredIssue {
    const issue: StoredIssue = {
      id: this.nextId++,
      number: this.nextNumber++,
      title: input.title,
      body: input.body ?? "",
      state: input.state ?? "open",
      state_reason: input.state_reason ?? null,
      labels: input.labels ?? [],
      milestone: input.milestone,
      created: this.tick(),
      updated: this.clock,
      creator: input.creator ?? PERSON,
      pullRequest: input.pullRequest ?? false,
      blockedBy: [],
      deleted: false,
    };
    for (const label of issue.labels) this.labels.add(label);
    this.issues.set(issue.number, issue);
    return issue;
  }

  /** Edit as a person would on github.com. Recorded in the issue events. */
  edit(
    number: number,
    patch: Partial<Pick<StoredIssue, "title" | "body" | "state" | "state_reason" | "labels">>,
  ): void {
    const issue = this.must(number);
    this.apply(issue, patch, PERSON);
  }

  /** A person marks `blocked` as blocked by `blocker`. */
  addBlock(blocked: number, blocker: number): void {
    const issue = this.must(blocked);
    issue.blockedBy.push(this.must(blocker).id);
    this.events.push({
      event: "blocked_by_added",
      actor: PERSON,
      issue: blocked,
      created: this.tick(),
    });
  }

  remove(number: number): void {
    this.must(number).deleted = true;
  }

  get(number: number): StoredIssue | undefined {
    return this.issues.get(number);
  }

  all(): StoredIssue[] {
    return [...this.issues.values()].filter((issue) => !issue.deleted);
  }

  hasLabel(name: string): boolean {
    return this.labels.has(name);
  }

  /** After `count` more creates, answer with GitHub's secondary rate limit. */
  limitCreatesAfter(count: number, retryAfterSeconds = 3600): void {
    this.createsLeft = count;
    this.limitRetryAfter = retryAfterSeconds;
  }

  /** The search API index does not see anything yet. */
  setSearchLag(lagging: boolean): void {
    this.searchLag = lagging;
  }

  writes(): FakeGitHubRequest[] {
    return this.requests.filter((r) => r.method !== "GET");
  }

  readonly fetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const method = init.method ?? "GET";
    const body = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
    const headers = new Headers(init.headers);
    this.requests.push({ method, path: url.pathname, query: url.searchParams, body, headers });
    return this.route(method, url, body, headers);
  }) as typeof fetch;

  // ── routing ────────────────────────────────────────────────────────────────

  private route(method: string, url: URL, body: Body, headers: Headers): Response {
    const path = url.pathname;
    const query = url.searchParams;
    if (path === "/user") return json(200, { login: BOT, id: 1 });
    if (path === "/graphql" && method === "POST") return this.graphql(body);
    if (path === "/search/issues") return this.search(query);

    const repoMatch = /^\/repos\/([^/]+\/[^/]+)(\/.*)?$/.exec(path);
    if (!repoMatch) return notFound();
    if (repoMatch[1] !== this.repo) return notFound();
    const rest = repoMatch[2] ?? "";

    if (rest === "" && method === "GET") return json(200, { full_name: this.repo });
    if (rest === "/milestones" && method === "GET") {
      const state = query.get("state") ?? "open";
      return json(
        200,
        this.milestones.filter((m) => state === "all" || m.state === state),
      );
    }
    if (rest === "/labels" && method === "GET") {
      return json(
        200,
        [...this.labels].map((name) => ({ name })),
      );
    }
    if (rest === "/labels" && method === "POST") {
      if (this.labels.has(body.name)) return json(422, { message: "Validation Failed" });
      this.labels.add(body.name);
      return json(201, { name: body.name });
    }
    const label = /^\/labels\/(.+)$/.exec(rest);
    if (label && method === "GET") {
      const name = decodeURIComponent(label[1] ?? "");
      return this.labels.has(name) ? json(200, { name }) : notFound();
    }
    if (rest === "/issues/events" && method === "GET") {
      return json(
        200,
        [...this.events].reverse().map((e) => ({
          event: e.event,
          actor: { login: e.actor },
          issue: { number: e.issue },
          ...(e.label ? { label: { name: e.label } } : {}),
          created_at: iso(e.created),
        })),
      );
    }
    if (rest === "/issues" && method === "GET") return this.list(url, headers);
    if (rest === "/issues" && method === "POST") return this.create(body);

    const issueMatch = /^\/issues\/(\d+)(\/.*)?$/.exec(rest);
    if (!issueMatch) return notFound();
    const issue = this.issues.get(Number(issueMatch[1]));
    if (!issue) return notFound();
    if (issue.deleted) return json(410, { message: "This issue was deleted" });
    const sub = issueMatch[2] ?? "";

    if (sub === "" && method === "GET") return json(200, this.toJson(issue));
    if (sub === "" && method === "PATCH") {
      this.apply(issue, body, BOT);
      return json(200, this.toJson(issue));
    }
    if (sub === "/sub_issues" && method === "POST") {
      if (this.noSubIssues) return notFound();
      const child = this.byId(Number(body.sub_issue_id));
      if (!child || child.id === issue.id) return json(422, { message: "Validation Failed" });
      child.parent = issue.number;
      return json(201, this.toJson(issue));
    }
    if (sub.startsWith("/dependencies/blocked_by")) {
      if (this.noDependencies) return notFound();
      if (sub === "/dependencies/blocked_by" && method === "GET") {
        return this.page(
          url,
          issue.blockedBy.map((id) => this.toJson(this.byId(id) as StoredIssue)),
        );
      }
      if (sub === "/dependencies/blocked_by" && method === "POST") {
        const blocker = this.byId(Number(body.issue_id));
        if (!blocker) return json(422, { message: "Validation Failed" });
        if (!issue.blockedBy.includes(blocker.id)) issue.blockedBy.push(blocker.id);
        this.events.push({
          event: "blocked_by_added",
          actor: BOT,
          issue: issue.number,
          created: this.tick(),
        });
        return json(201, this.toJson(issue));
      }
      const del = /^\/dependencies\/blocked_by\/(\d+)$/.exec(sub);
      if (del && method === "DELETE") {
        issue.blockedBy = issue.blockedBy.filter((id) => id !== Number(del[1]));
        this.events.push({
          event: "blocked_by_removed",
          actor: BOT,
          issue: issue.number,
          created: this.tick(),
        });
        return json(200, this.toJson(issue));
      }
    }
    return notFound();
  }

  private list(url: URL, headers: Headers): Response {
    const query = url.searchParams;
    const state = query.get("state") ?? "open";
    const labels = (query.get("labels") ?? "")
      .split(",")
      .filter(Boolean)
      .map((l) => l.toLowerCase());
    const milestone = query.get("milestone");
    const since = query.get("since");
    const creator = query.get("creator");
    const sort = query.get("sort") ?? "created";
    const asc = query.get("direction") === "asc";
    const matches = this.all()
      .filter((issue) => state === "all" || issue.state === state)
      .filter((issue) => labels.every((l) => issue.labels.some((x) => x.toLowerCase() === l)))
      .filter((issue) => !milestone || String(issue.milestone) === milestone)
      .filter((issue) => !since || issue.updated >= Date.parse(since))
      .filter((issue) => !creator || issue.creator === creator)
      .sort((a, b) => {
        const key = sort === "updated" ? a.updated - b.updated : a.created - b.created;
        return (asc ? key : -key) || (asc ? a.number - b.number : b.number - a.number);
      });
    const response = this.page(
      url,
      matches.map((issue) => this.toJson(issue)),
    );
    if (query.get("page") === null || query.get("page") === "1") {
      const etag = `W/"${hash(JSON.stringify(matches.map((m) => [m.number, m.updated])))}"`;
      if (headers.get("if-none-match") === etag) {
        return new Response(null, { status: 304, headers: { etag } });
      }
      response.headers.set("etag", etag);
    }
    return response;
  }

  private page(url: URL, items: unknown[]): Response {
    const perPage = Math.min(Number(url.searchParams.get("per_page") ?? 30), this.pageSize);
    const page = Number(url.searchParams.get("page") ?? 1);
    const slice = items.slice((page - 1) * perPage, page * perPage);
    const headers = new Headers({ "content-type": "application/json" });
    if (page * perPage < items.length) {
      const next = new URL(url);
      next.searchParams.set("page", String(page + 1));
      headers.set("link", `<${next.toString()}>; rel="next"`);
    }
    return new Response(JSON.stringify(slice), { status: 200, headers });
  }

  private create(body: Body): Response {
    if (!body?.title)
      return json(422, { message: "Validation Failed", errors: [{ message: "title is missing" }] });
    if (this.createsLeft <= 0) {
      return new Response(
        JSON.stringify({
          message:
            "You have exceeded a secondary rate limit. Please wait a few minutes before you try again.",
        }),
        { status: 403, headers: { "retry-after": String(this.limitRetryAfter) } },
      );
    }
    this.createsLeft -= 1;
    const issue = this.put({
      title: body.title,
      body: body.body ?? "",
      labels: body.labels ?? [],
      milestone: body.milestone,
      creator: BOT,
    });
    return json(201, this.toJson(issue));
  }

  private search(query: URLSearchParams): Response {
    const marker = /"([^"]+)"/.exec(query.get("q") ?? "")?.[1] ?? "";
    const items = this.searchLag
      ? []
      : this.all().filter((issue) => !issue.pullRequest && issue.body.includes(marker));
    return json(200, { total_count: items.length, items: items.map((i) => this.toJson(i)) });
  }

  private graphql(body: Body): Response {
    const query: string = body.query ?? "";
    const vars = body.variables ?? {};
    const project = this.project;
    const name = /(?:query|mutation)\s+(\w+)/.exec(query)?.[1];
    const projectId = project ? `PVT_${project.number}` : "";
    switch (name) {
      case "ProjectByOrg":
      case "ProjectByUser": {
        const type = name === "ProjectByOrg" ? "organization" : "user";
        const found = project && project.owner === vars.owner && project.number === vars.number;
        if (found && project.ownerType === type) {
          return json(200, { data: { owner: { projectV2: { id: projectId } } } });
        }
        return json(200, {
          data: { owner: null },
          errors: [
            {
              type: "NOT_FOUND",
              message: `Could not resolve to a ${type} with the login of '${vars.owner}'.`,
            },
          ],
        });
      }
      case "ProjectFields":
        return json(200, {
          data: {
            node: {
              fields: {
                nodes: [
                  { id: "F_title", name: "Title" },
                  { id: "F_status", name: project?.field, options: project?.options },
                ],
              },
            },
          },
        });
      case "ProjectItems": {
        const all = [...(project?.items.entries() ?? [])];
        const start = Number(vars.after ?? 0);
        const slice = all.slice(start, start + this.pageSize);
        const end = start + slice.length;
        return json(200, {
          data: {
            node: {
              items: {
                pageInfo: { hasNextPage: end < all.length, endCursor: String(end) },
                nodes: slice.map(([issueId, item]) => {
                  const issue = this.byId(issueId) as StoredIssue;
                  const option = project?.options.find((o) => o.id === item.optionId);
                  return {
                    id: item.id,
                    updatedAt: iso(item.updated),
                    content: {
                      id: `I_${issue.id}`,
                      number: issue.number,
                      repository: { nameWithOwner: this.repo },
                    },
                    fieldValueByName: option ? { name: option.name } : null,
                  };
                }),
              },
            },
          },
        });
      }
      case "AddProjectItem": {
        const issue = this.byId(Number(String(vars.content).replace("I_", ""))) as StoredIssue;
        const items = (project as FakeProject).items;
        const item = items.get(issue.id) ?? {
          id: `item-${issue.id}`,
          optionId: undefined,
          updated: this.tick(),
        };
        items.set(issue.id, item);
        return json(200, { data: { addProjectV2ItemById: { item: { id: item.id } } } });
      }
      case "SetProjectStatus": {
        const entry = [...(project as FakeProject).items.values()].find((i) => i.id === vars.item);
        if (!entry || vars.field !== "F_status") {
          return json(200, { errors: [{ type: "NOT_FOUND", message: "item or field not found" }] });
        }
        entry.optionId = vars.option;
        entry.updated = this.tick();
        return json(200, {
          data: {
            updateProjectV2ItemFieldValue: {
              projectV2Item: { id: entry.id, updatedAt: iso(entry.updated) },
            },
          },
        });
      }
      default:
        return json(200, { errors: [{ message: `FakeGitHub has no GraphQL operation ${name}` }] });
    }
  }

  private apply(issue: StoredIssue, patch: Body, actor: string): void {
    if (patch.title !== undefined && patch.title !== issue.title) {
      issue.title = patch.title;
      this.events.push({ event: "renamed", actor, issue: issue.number, created: this.clock });
    }
    if (patch.body !== undefined) issue.body = patch.body;
    if (patch.state !== undefined && patch.state !== issue.state) {
      issue.state = patch.state;
      this.events.push({
        event: patch.state === "closed" ? "closed" : "reopened",
        actor,
        issue: issue.number,
        created: this.clock,
      });
      issue.state_reason =
        patch.state === "closed" ? (patch.state_reason ?? "completed") : "reopened";
    } else if (patch.state_reason !== undefined && issue.state === "closed") {
      issue.state_reason = patch.state_reason;
    }
    if (patch.labels !== undefined) {
      const before = new Set(issue.labels);
      const after = new Set<string>(patch.labels);
      for (const label of after) {
        if (!before.has(label))
          this.events.push({
            event: "labeled",
            actor,
            issue: issue.number,
            label,
            created: this.clock,
          });
        this.labels.add(label);
      }
      for (const label of before) {
        if (!after.has(label))
          this.events.push({
            event: "unlabeled",
            actor,
            issue: issue.number,
            label,
            created: this.clock,
          });
      }
      issue.labels = [...after];
    }
    issue.updated = this.tick();
  }

  private toJson(issue: StoredIssue) {
    const milestone = this.milestones.find((m) => m.number === issue.milestone);
    return {
      id: issue.id,
      node_id: `I_${issue.id}`,
      number: issue.number,
      title: issue.title,
      body: issue.body,
      state: issue.state,
      state_reason: issue.state_reason,
      labels: issue.labels.map((name) => ({ name })),
      html_url: `https://github.com/${this.repo}/issues/${issue.number}`,
      created_at: iso(issue.created),
      updated_at: iso(issue.updated),
      user: { login: issue.creator },
      milestone: milestone ? { number: milestone.number, title: milestone.title } : null,
      ...(issue.pullRequest ? { pull_request: { url: "x" } } : {}),
      ...(this.noDependencies
        ? {}
        : { issue_dependencies_summary: { total_blocked_by: issue.blockedBy.length } }),
    };
  }

  private byId(id: number): StoredIssue | undefined {
    return [...this.issues.values()].find((issue) => issue.id === id);
  }

  private must(number: number): StoredIssue {
    const issue = this.issues.get(number);
    if (!issue) throw new Error(`no issue #${number}`);
    return issue;
  }

  private tick(): number {
    this.clock += 1000;
    return this.clock;
  }
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function notFound(): Response {
  return json(404, { message: "Not Found" });
}

function iso(ms: number): string {
  return new Date(ms).toISOString().replace(".000Z", "Z");
}

function hash(text: string): string {
  let h = 0;
  for (let i = 0; i < text.length; i++) h = (h * 31 + text.charCodeAt(i)) | 0;
  return (h >>> 0).toString(16);
}
