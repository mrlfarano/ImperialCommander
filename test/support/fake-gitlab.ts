/**
 * An in-memory GitLab REST v4 API for adapter tests: one project with issues (labels, milestones,
 * keyset paging by Link header), issue links with tier rules, state and label events, user, and
 * rate limits. Only the behaviour the GitLab adapter relies on.
 */

export const BOT = "impcom-bot";
export const PERSON = "alice";

export type FakeGitLabTier = "premium" | "free" | "free-strict";

export interface FakeGitLabOptions {
  project?: string;
  pageSize?: number;
  /**
   * premium: blocking links work. free: a blocking link is stored as relates_to (link_type is
   * ignored). free-strict: a blocking link is refused with 403.
   */
  tier?: FakeGitLabTier;
}

interface StoredIssue {
  id: number;
  iid: number;
  title: string;
  description: string;
  state: "opened" | "closed";
  labels: string[];
  milestone?: number;
  created: number;
  updated: number;
  author: string;
  deleted: boolean;
  movedTo?: number;
}

interface StoredLink {
  id: number;
  source: number;
  target: number;
  type: "relates_to" | "blocks" | "is_blocked_by";
}

interface FakeEvent {
  kind: "state" | "label";
  iid: number;
  user: string;
  label?: string;
  created: number;
}

export interface FakeGitLabRequest {
  method: string;
  path: string;
  query: URLSearchParams;
  body: unknown;
  headers: Headers;
}

// biome-ignore lint/suspicious/noExplicitAny: request bodies are free-form JSON
type Body = any;

const API = "https://gitlab.test/api/v4";
const T0 = Date.parse("2026-12-09T09:00:00Z");
const INVERSE = { relates_to: "relates_to", blocks: "is_blocked_by", is_blocked_by: "blocks" };

export class FakeGitLab {
  readonly apiUrl = API;
  readonly project: string;
  readonly projectId = 77;
  readonly requests: FakeGitLabRequest[] = [];
  tier: FakeGitLabTier;
  private readonly pageSize: number;
  private readonly issues = new Map<number, StoredIssue>();
  private readonly links: StoredLink[] = [];
  private readonly labels = new Set<string>();
  private readonly milestones: Array<{ id: number; title: string; state: string }> = [];
  private readonly events: FakeEvent[] = [];
  private clock = T0;
  private nextId = 9000;
  private nextIid = 1;
  private nextLinkId = 1;
  private failCreate?: "reject" | "limit";
  private limitAfter = Number.POSITIVE_INFINITY;
  private limitHeaders: Record<string, string> = {};

  constructor(options: FakeGitLabOptions = {}) {
    this.project = options.project ?? "acme/platform/app";
    this.pageSize = options.pageSize ?? 100;
    this.tier = options.tier ?? "premium";
  }

  // ── test controls ──────────────────────────────────────────────────────────

  failNextCreate(mode: "reject" | "limit"): void {
    this.failCreate = mode;
  }

  /** After `requests` more requests, answer 429 with these headers until lifted. */
  rateLimitAfter(requests: number, headers: Record<string, string> = {}): void {
    this.limitAfter = requests;
    this.limitHeaders = headers;
  }

  addMilestone(title: string, state = "active"): number {
    const id = 300 + this.milestones.length;
    this.milestones.push({ id, title, state });
    return id;
  }

  /** Someone creates an issue in the GitLab UI. */
  put(
    fields: Partial<Pick<StoredIssue, "title" | "description" | "labels" | "state">>,
  ): StoredIssue {
    const now = this.tick();
    const issue: StoredIssue = {
      id: this.nextId++,
      iid: this.nextIid++,
      title: "",
      description: "",
      state: "opened",
      labels: [],
      created: now,
      updated: now,
      author: PERSON,
      deleted: false,
      ...fields,
    };
    for (const label of issue.labels) this.labels.add(label);
    this.issues.set(issue.iid, issue);
    return issue;
  }

  /** A person edits an issue. */
  edit(iid: number, patch: Body, user = PERSON): void {
    this.apply(this.must(iid), patch, user);
  }

  remove(iid: number): void {
    this.must(iid).deleted = true;
  }

  move(iid: number): void {
    const issue = this.must(iid);
    issue.movedTo = 123456;
    issue.state = "closed";
    issue.updated = this.tick();
  }

  /** A link made by a person, from `source`'s side. */
  addLink(source: number, target: number, type: StoredLink["type"]): void {
    this.links.push({
      id: this.nextLinkId++,
      source: this.must(source).id,
      target: this.must(target).id,
      type,
    });
  }

  get(iid: number): StoredIssue | undefined {
    const issue = this.issues.get(iid);
    return issue && !issue.deleted ? issue : undefined;
  }

  all(): StoredIssue[] {
    return [...this.issues.values()].filter((issue) => !issue.deleted);
  }

  /** Links as seen from one issue: [other issue's iid, type]. */
  linksOf(iid: number): Array<[number, string]> {
    const id = this.must(iid).id;
    return this.linkedFrom(id).map(({ other, type }) => [other.iid, type]);
  }

  count(method: string, pattern: RegExp): number {
    return this.requests.filter((r) => r.method === method && pattern.test(r.path)).length;
  }

  // ── transport ──────────────────────────────────────────────────────────────

  readonly fetch: typeof fetch = async (input, init) => {
    const url = new URL(
      typeof input === "string" ? input : input instanceof Request ? input.url : input.href,
    );
    const method = init?.method ?? "GET";
    const path = decodeURIComponent(url.pathname.replace("/api/v4", ""));
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    this.requests.push({
      method,
      path,
      query: url.searchParams,
      body,
      headers: new Headers(init?.headers),
    });
    if (this.limitAfter <= 0) {
      return json(429, { message: "Retry later" }, this.limitHeaders);
    }
    this.limitAfter -= 1;
    return this.route(method, path, url.searchParams, body);
  };

  private route(method: string, path: string, query: URLSearchParams, body: Body): Response {
    if (path === "/user") return json(200, { id: 1, username: BOT });
    const prefix = `/projects/${this.project}`;
    if (!path.startsWith(prefix)) return json(404, { message: "404 Project Not Found" });
    const rest = path.slice(prefix.length);
    if (rest === "" && method === "GET") {
      return json(200, { id: this.projectId, path_with_namespace: this.project });
    }
    if (rest === "/issues" && method === "GET") return this.list(query);
    if (rest === "/issues" && method === "POST") return this.create(body);
    if (rest === "/milestones") {
      const title = query.get("title");
      const state = query.get("state");
      return json(
        200,
        this.milestones.filter(
          (m) => (!title || m.title === title) && (!state || m.state === state),
        ),
      );
    }
    if (rest === "/labels")
      return json(
        200,
        [...this.labels].map((name) => ({ name })),
      );

    const match = /^\/issues\/(\d+)(\/.*)?$/.exec(rest);
    const issue = match ? this.get(Number(match[1])) : undefined;
    if (!match || !issue) return json(404, { message: "404 Not found" });
    const sub = match[2] ?? "";
    if (sub === "" && method === "GET") return json(200, this.toJson(issue));
    if (sub === "" && method === "PUT") {
      this.apply(issue, body, BOT);
      return json(200, this.toJson(issue));
    }
    if (sub === "/links" && method === "GET") {
      return json(
        200,
        this.linkedFrom(issue.id).map(({ link, other, type }) => ({
          ...this.toJson(other),
          issue_link_id: link.id,
          link_type: type,
        })),
      );
    }
    if (sub === "/links" && method === "POST") return this.link(issue, body);
    const linkMatch = /^\/links\/(\d+)$/.exec(sub);
    if (linkMatch && method === "DELETE") {
      const index = this.links.findIndex((l) => l.id === Number(linkMatch[1]));
      if (index < 0) return json(404, { message: "404 Not found" });
      this.links.splice(index, 1);
      return json(200, {});
    }
    if (sub === "/resource_state_events") {
      return json(
        200,
        this.events
          .filter((e) => e.kind === "state" && e.iid === issue.iid)
          .map((e) => ({ user: { username: e.user }, created_at: iso(e.created) })),
      );
    }
    if (sub === "/resource_label_events") {
      return json(
        200,
        this.events
          .filter((e) => e.kind === "label" && e.iid === issue.iid)
          .map((e) => ({ user: { username: e.user }, label: { name: e.label } })),
      );
    }
    return json(404, { message: `FakeGitLab has no route ${method} ${path}` });
  }

  private list(query: URLSearchParams): Response {
    const labels = (query.get("labels") ?? "").split(",").filter(Boolean);
    const milestone = query.get("milestone");
    const since = query.get("updated_after");
    const search = query.get("search");
    const orderBy = query.get("order_by") ?? "created_at";
    const desc = (query.get("sort") ?? "desc") === "desc";
    const perPage = Math.min(Number(query.get("per_page") ?? 20), this.pageSize);
    const key = (i: StoredIssue) =>
      (orderBy === "updated_at" ? i.updated : i.created) * 1e4 + i.iid;
    let matching = this.all()
      .filter((issue) => {
        if (labels.some((l) => !issue.labels.some((x) => x.toLowerCase() === l.toLowerCase()))) {
          return false;
        }
        if (
          milestone &&
          this.milestones.find((m) => m.id === issue.milestone)?.title !== milestone
        ) {
          return false;
        }
        if (since && issue.updated < Date.parse(since)) return false;
        if (query.get("scope") === "created_by_me" && issue.author !== BOT) return false;
        if (search && !`${issue.title} ${issue.description}`.includes(search)) return false;
        return true;
      })
      .sort((a, b) => (desc ? key(b) - key(a) : key(a) - key(b)));
    const cursor = query.get("cursor");
    if (cursor) {
      const after = Number(cursor);
      matching = matching.filter((issue) => (desc ? key(issue) < after : key(issue) > after));
    }
    const page = matching.slice(0, perPage);
    const headers: Record<string, string> = {};
    const last = page.at(-1);
    if (query.get("pagination") === "keyset" && last && matching.length > perPage) {
      const next = new URL(`${API}/projects/${encodeURIComponent(this.project)}/issues`);
      for (const [k, v] of query) if (k !== "cursor") next.searchParams.set(k, v);
      next.searchParams.set("cursor", String(key(last)));
      headers.link = `<${next}>; rel="next"`;
    }
    return json(
      200,
      page.map((issue) => this.toJson(issue)),
      headers,
    );
  }

  private create(body: Body): Response {
    if (this.failCreate === "reject") {
      this.failCreate = undefined;
      return json(400, { message: { title: ["is too long (maximum is 255 characters)"] } });
    }
    if (this.failCreate === "limit") {
      // Application limits answer 429 without rate-limit headers.
      this.failCreate = undefined;
      return json(429, { message: "This endpoint has been requested too many times." });
    }
    const labels = String(body.labels ?? "")
      .split(",")
      .filter(Boolean);
    for (const label of labels) this.labels.add(label);
    const now = this.tick();
    const issue: StoredIssue = {
      id: this.nextId++,
      iid: this.nextIid++,
      title: body.title,
      description: body.description ?? "",
      state: "opened",
      labels,
      milestone: body.milestone_id,
      created: now,
      updated: now,
      author: BOT,
      deleted: false,
    };
    this.issues.set(issue.iid, issue);
    return json(201, this.toJson(issue));
  }

  private link(issue: StoredIssue, body: Body): Response {
    if (body.target_project_id !== this.project && body.target_project_id !== this.projectId) {
      return json(404, { message: "404 Project Not Found" });
    }
    const target = this.get(Number(body.target_issue_iid));
    if (!target) return json(404, { message: "404 Not found" });
    let type: StoredLink["type"] = body.link_type ?? "relates_to";
    if (type !== "relates_to" && this.tier === "free-strict") {
      return json(403, { message: "Blocked issues not available for current license" });
    }
    if (this.tier === "free") type = "relates_to";
    if (this.linkedFrom(issue.id).some(({ other }) => other.id === target.id)) {
      return json(409, { message: "Issue(s) already assigned" });
    }
    const link: StoredLink = { id: this.nextLinkId++, source: issue.id, target: target.id, type };
    this.links.push(link);
    issue.updated = this.tick();
    return json(201, {
      id: link.id,
      source_issue: this.toJson(issue),
      target_issue: this.toJson(target),
      link_type: type,
    });
  }

  private linkedFrom(id: number): Array<{ link: StoredLink; other: StoredIssue; type: string }> {
    const out: Array<{ link: StoredLink; other: StoredIssue; type: string }> = [];
    for (const link of this.links) {
      const otherId = link.source === id ? link.target : link.target === id ? link.source : 0;
      const other = this.all().find((i) => i.id === otherId);
      if (!other) continue;
      out.push({ link, other, type: link.source === id ? link.type : INVERSE[link.type] });
    }
    return out;
  }

  private apply(issue: StoredIssue, patch: Body, user: string): void {
    if (patch.title !== undefined) issue.title = patch.title;
    if (patch.description !== undefined) issue.description = patch.description;
    if (patch.milestone_id !== undefined) issue.milestone = patch.milestone_id || undefined;
    const split = (value: unknown) =>
      String(value ?? "")
        .split(",")
        .filter(Boolean);
    let labels = patch.labels !== undefined ? split(patch.labels) : [...issue.labels];
    for (const label of split(patch.remove_labels)) {
      labels = labels.filter((l) => l.toLowerCase() !== label.toLowerCase());
      this.events.push({ kind: "label", iid: issue.iid, user, label, created: this.clock });
    }
    for (const label of split(patch.add_labels)) {
      if (this.tier === "premium" && label.includes("::")) {
        // Scoped labels are exclusive per scope on Premium.
        const scope = label.slice(0, label.lastIndexOf("::"));
        labels = labels.filter((l) => !l.startsWith(`${scope}::`));
      }
      if (!labels.includes(label)) labels.push(label);
      this.labels.add(label);
      this.events.push({ kind: "label", iid: issue.iid, user, label, created: this.clock });
    }
    issue.labels = labels;
    if (patch.state_event === "close" && issue.state !== "closed") {
      issue.state = "closed";
      this.events.push({ kind: "state", iid: issue.iid, user, created: this.clock });
    }
    if (patch.state_event === "reopen" && issue.state !== "opened") {
      issue.state = "opened";
      this.events.push({ kind: "state", iid: issue.iid, user, created: this.clock });
    }
    issue.updated = this.tick();
  }

  private toJson(issue: StoredIssue) {
    const milestone = this.milestones.find((m) => m.id === issue.milestone);
    return {
      id: issue.id,
      iid: issue.iid,
      project_id: this.projectId,
      title: issue.title,
      description: issue.description || null,
      state: issue.state,
      labels: issue.labels,
      web_url: `https://gitlab.test/${this.project}/-/issues/${issue.iid}`,
      updated_at: iso(issue.updated),
      created_at: iso(issue.created),
      milestone: milestone ? { id: milestone.id, title: milestone.title } : null,
      moved_to_id: issue.movedTo ?? null,
      author: { username: issue.author },
    };
  }

  private must(iid: number): StoredIssue {
    const issue = this.get(iid);
    if (!issue) throw new Error(`FakeGitLab has no issue ${iid}`);
    return issue;
  }

  private tick(): number {
    this.clock += 1000;
    return this.clock;
  }
}

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}
