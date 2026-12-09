/**
 * An in-memory Linear GraphQL API for adapter tests. It answers by operation name (the adapter
 * names every query) and ignores selection sets, returning whole objects. Covers teams with
 * workflow states, projects, labels, issues with caller-chosen ids, attachments (unique per URL and
 * issue), "blocks" relations, archive and trash, issue history, and rate limits.
 */

export const VIEWER = "user-impcom";
export const PERSON = "user-person";

export interface FakeLinearOptions {
  teamKey?: string;
  pageSize?: number;
}

interface StoredIssue {
  id: string;
  number: number;
  teamId: string;
  title: string;
  description: string;
  priority: number;
  stateId: string;
  projectId?: string;
  parentId?: string;
  labelIds: string[];
  created: number;
  updated: number;
  archivedAt?: number;
  trashed: boolean;
}

interface History {
  issueId: string;
  actorId: string;
  createdAt: number;
  fromTitle?: string;
  toTitle?: string;
  fromStateId?: string;
  toStateId?: string;
  fromPriority?: number;
  toPriority?: number;
  updatedDescription?: boolean;
  relationChanges?: Array<{ identifier: string; type: string }>;
}

export interface FakeLinearRequest {
  operation: string;
  variables: Record<string, unknown>;
  headers: Headers;
}

// biome-ignore lint/suspicious/noExplicitAny: GraphQL variables are free-form JSON
type Vars = any;

const URL = "https://api.linear.test/graphql";
const T0 = Date.parse("2026-12-09T09:00:00Z");
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export const DEFAULT_STATES = [
  { id: "st-triage", name: "Triage", type: "triage", position: 0 },
  { id: "st-backlog", name: "Backlog", type: "backlog", position: 1 },
  { id: "st-todo", name: "Todo", type: "unstarted", position: 2 },
  { id: "st-doing", name: "In Progress", type: "started", position: 3 },
  { id: "st-review", name: "In Review", type: "started", position: 4 },
  { id: "st-done", name: "Done", type: "completed", position: 5 },
  { id: "st-canceled", name: "Canceled", type: "canceled", position: 6 },
  { id: "st-duplicate", name: "Duplicate", type: "duplicate", position: 7 },
];

export class FakeLinear {
  readonly url = URL;
  readonly teamId = "team-1";
  readonly teamKey: string;
  readonly requests: FakeLinearRequest[] = [];
  states = DEFAULT_STATES.map((s) => ({ ...s }));
  readonly projects: Array<{ id: string; name: string; completedAt?: string }> = [];
  readonly labels: Array<{ id: string; name: string; teamId?: string }> = [];
  private readonly pageSize: number;
  private readonly issues = new Map<string, StoredIssue>();
  private readonly attachments: Array<{ issueId: string; url: string }> = [];
  private readonly relations: Array<{
    id: string;
    issueId: string;
    relatedId: string;
    type: string;
  }> = [];
  private readonly history: History[] = [];
  private clock = T0;
  private nextNumber = 1;
  private nextId = 1;
  private failCreate?: "lost" | "reject";
  private limitAfter = Number.POSITIVE_INFINITY;
  private limitResetMs = 3_600_000;
  private failAttachments = false;

  constructor(options: FakeLinearOptions = {}) {
    this.teamKey = options.teamKey ?? "ENG";
    this.pageSize = options.pageSize ?? 50;
  }

  // ── test controls ──────────────────────────────────────────────────────────

  /** The next create makes the issue but the reply is lost (500), or is refused outright. */
  failNextCreate(mode: "lost" | "reject"): void {
    this.failCreate = mode;
  }

  /** After `requests` more requests, answer RATELIMITED until the limit resets. */
  rateLimitAfter(requests: number, resetMs = 3_600_000): void {
    this.limitAfter = requests;
    this.limitResetMs = resetMs;
  }

  /** Attachment creates fail (e.g. a key without the scope). */
  rejectAttachments(): void {
    this.failAttachments = true;
  }

  addProject(name: string, completed = false): string {
    const id = `proj-${this.projects.length + 1}`;
    this.projects.push({ id, name, ...(completed ? { completedAt: iso(T0) } : {}) });
    return id;
  }

  addLabel(name: string, team = true): string {
    const id = `label-${this.labels.length + 1}`;
    this.labels.push({ id, name, ...(team ? { teamId: this.teamId } : {}) });
    return id;
  }

  /** Someone creates an issue in the Linear UI. */
  seed(fields: {
    title: string;
    labels?: string[];
    stateId?: string;
    priority?: number;
    parentId?: string;
  }): string {
    const issue = this.insert({
      id: `seed-${this.nextId++}`,
      title: fields.title,
      parentId: fields.parentId,
      stateId: fields.stateId ?? "st-todo",
      priority: fields.priority ?? 0,
      labelIds: (fields.labels ?? []).map((name) => this.labelByName(name) ?? this.addLabel(name)),
    });
    return issue.id;
  }

  /** A person edits an issue in the Linear UI. */
  edit(
    id: string,
    patch: { title?: string; description?: string; stateId?: string; priority?: number },
    actor = PERSON,
  ): void {
    this.apply(this.must(id), patch, actor);
  }

  archive(id: string): void {
    const issue = this.must(id);
    issue.archivedAt = this.tick();
    issue.updated = this.clock;
  }

  trash(id: string): void {
    const issue = this.must(id);
    issue.trashed = true;
    issue.archivedAt = this.tick();
    issue.updated = this.clock;
  }

  /** "id blocks relatedId", made by a person. */
  block(id: string, relatedId: string): void {
    this.relations.push({ id: `rel-${this.nextId++}`, issueId: id, relatedId, type: "blocks" });
    this.must(relatedId).updated = this.tick();
  }

  get(id: string): StoredIssue | undefined {
    return this.issues.get(id);
  }

  all(): StoredIssue[] {
    return [...this.issues.values()];
  }

  attachmentsOf(id: string): string[] {
    return this.attachments.filter((a) => a.issueId === id).map((a) => a.url);
  }

  blockersOf(id: string): string[] {
    return this.relations
      .filter((r) => r.relatedId === id && r.type === "blocks")
      .map((r) => r.issueId);
  }

  count(operation: string): number {
    return this.requests.filter((r) => r.operation === operation).length;
  }

  // ── transport ──────────────────────────────────────────────────────────────

  readonly fetch: typeof fetch = async (input, init) => {
    const url =
      typeof input === "string" ? input : input instanceof Request ? input.url : input.href;
    if (url !== URL) return json(404, { errors: [{ message: `no route ${url}` }] });
    const body = JSON.parse(String(init?.body ?? "{}"));
    const query: string = body.query ?? "";
    const operation = /(?:query|mutation)\s+(\w+)/.exec(query)?.[1] ?? "";
    const variables = body.variables ?? {};
    this.requests.push({ operation, variables, headers: new Headers(init?.headers) });
    if (this.limitAfter <= 0) {
      return json(
        400,
        { errors: [{ message: "Rate limit exceeded", extensions: { code: "RATELIMITED" } }] },
        { "x-ratelimit-requests-reset": String(Date.now() + this.limitResetMs) },
      );
    }
    this.limitAfter -= 1;
    return this.handle(operation, variables);
  };

  private handle(operation: string, vars: Vars): Response {
    switch (operation) {
      case "Team":
        return data({ teams: { nodes: vars.key === this.teamKey ? [this.team()] : [] } });
      case "TeamStates":
        return data({ team: vars.id === this.teamId ? this.team() : null });
      case "ProjectByName": {
        const name = String(vars.name).toLowerCase();
        return data({
          team: { projects: { nodes: this.projects.filter((p) => p.name.toLowerCase() === name) } },
        });
      }
      case "Issues":
        return this.list(vars);
      case "Issue": {
        const issue = this.find(String(vars.id));
        if (issue) return data({ issue: this.toJson(issue) });
        if (!UUID.test(String(vars.id)) && !/^[A-Z]+-\d+$/.test(String(vars.id))) {
          return inputError("Argument Validation Error");
        }
        return notFound();
      }
      case "MarkerAttachments":
        return data({
          attachmentsForURL: {
            nodes: this.attachments
              .filter((a) => a.url === vars.url)
              .map((a) => ({ issue: this.toJson(this.must(a.issueId)) })),
          },
        });
      case "CreateIssue":
        return this.create(vars.input);
      case "AttachMarker": {
        if (this.failAttachments) return inputError("You do not have access to this resource");
        const { issueId, url } = vars.input;
        const issue = this.find(issueId);
        if (!issue) return notFound();
        if (!this.attachments.some((a) => a.issueId === issue.id && a.url === url)) {
          this.attachments.push({ issueId: issue.id, url });
          issue.updated = this.tick();
        }
        return data({
          attachmentCreate: { success: true, attachment: { issue: this.toJson(issue) } },
        });
      }
      case "UpdateIssue": {
        const issue = this.find(String(vars.id));
        if (!issue || issue.trashed) return notFound();
        this.apply(issue, vars.input, VIEWER);
        return data({ issueUpdate: { success: true, issue: this.toJson(issue) } });
      }
      case "Label": {
        const name = String(vars.name).toLowerCase();
        return data({
          issueLabels: {
            nodes: this.labels
              .filter((l) => l.name.toLowerCase() === name)
              .map((l) => ({ id: l.id, name: l.name, team: l.teamId ? { id: l.teamId } : null })),
          },
        });
      }
      case "CreateLabel": {
        const id = `label-${this.labels.length + 1}`;
        this.labels.push({ id, name: vars.input.name, teamId: vars.input.teamId });
        return data({ issueLabelCreate: { success: true, issueLabel: { id } } });
      }
      case "CreateRelation": {
        const { issueId, relatedIssueId, type } = vars.input;
        const blocker = this.find(issueId);
        const blocked = this.find(relatedIssueId);
        if (!blocker || !blocked) return notFound();
        this.relations.push({
          id: `rel-${this.nextId++}`,
          issueId,
          relatedId: relatedIssueId,
          type,
        });
        blocked.updated = this.tick();
        this.history.push({
          issueId: blocked.id,
          actorId: VIEWER,
          createdAt: this.clock,
          relationChanges: [{ identifier: this.identifier(blocker), type: "blocked_by" }],
        });
        return data({ issueRelationCreate: { success: true } });
      }
      case "DeleteRelation": {
        const index = this.relations.findIndex((r) => r.id === vars.id);
        if (index < 0) return notFound();
        const [relation] = this.relations.splice(index, 1);
        const blocked = relation ? this.find(relation.relatedId) : undefined;
        if (blocked) blocked.updated = this.tick();
        return data({ issueRelationDelete: { success: true } });
      }
      case "Discover":
        return data({
          viewer: { id: VIEWER, name: "ImpCom Bot" },
          teams: { nodes: [{ id: this.teamId, key: this.teamKey, name: "Engineering" }] },
          team: {
            nodes:
              vars.key === this.teamKey
                ? [
                    {
                      ...this.team(),
                      projects: {
                        nodes: this.projects.map((p) => ({
                          id: p.id,
                          name: p.name,
                          completedAt: p.completedAt ?? null,
                          canceledAt: null,
                        })),
                      },
                      labels: {
                        nodes: this.labels
                          .filter((l) => !l.teamId || l.teamId === this.teamId)
                          .map((l) => ({ name: l.name })),
                      },
                    },
                  ]
                : [],
          },
        });
      case "Activity":
        return data({
          issues: {
            nodes: this.all().map((issue) => ({
              id: issue.id,
              history: {
                nodes: this.history
                  .filter((h) => h.issueId === issue.id)
                  .map((h) => ({ ...h, createdAt: iso(h.createdAt) })),
              },
            })),
          },
        });
      default:
        return json(400, { errors: [{ message: `FakeLinear has no operation ${operation}` }] });
    }
  }

  private create(input: Vars): Response {
    if (this.failCreate === "reject") {
      this.failCreate = undefined;
      return inputError("title must be shorter than 256 characters");
    }
    if (input.teamId !== this.teamId) return notFound();
    if (input.id !== undefined) {
      if (!UUID.test(input.id)) return inputError("Argument Validation Error: id must be a UUID");
      if (this.issues.has(input.id)) return inputError("Entity with this id already exists");
    }
    const issue = this.insert({
      id: input.id ?? `gen-${this.nextId++}`,
      title: input.title ?? "",
      description: input.description ?? "",
      priority: input.priority ?? 0,
      stateId: input.stateId ?? "st-todo",
      projectId: input.projectId,
      parentId: input.parentId,
      labelIds: input.labelIds ?? [],
    });
    if (this.failCreate === "lost") {
      this.failCreate = undefined;
      return json(500, { errors: [{ message: "Internal server error" }] });
    }
    return data({ issueCreate: { success: true, issue: this.toJson(issue) } });
  }

  private list(vars: Vars): Response {
    const filter = vars.filter ?? {};
    const label = filter.labels?.some?.name?.eqIgnoreCase?.toLowerCase();
    const since = filter.updatedAt?.gte ? Date.parse(filter.updatedAt.gte) : undefined;
    const matching = this.all()
      .filter((issue) => {
        if (filter.team?.id?.eq && issue.teamId !== filter.team.id.eq) return false;
        if (filter.project?.id?.eq && issue.projectId !== filter.project.id.eq) return false;
        if (label && !issue.labelIds.some((id) => this.labelName(id)?.toLowerCase() === label)) {
          return false;
        }
        return since === undefined || issue.updated >= since;
      })
      .sort((a, b) => b.updated - a.updated);
    const start = Number(vars.after ?? 0);
    const slice = matching.slice(start, start + this.pageSize);
    const end = start + slice.length;
    return data({
      issues: {
        pageInfo: { hasNextPage: end < matching.length, endCursor: String(end) },
        nodes: slice.map((issue) => this.toJson(issue)),
      },
    });
  }

  private insert(fields: Partial<StoredIssue> & { id: string }): StoredIssue {
    const now = this.tick();
    const issue: StoredIssue = {
      number: this.nextNumber++,
      teamId: this.teamId,
      title: "",
      description: "",
      priority: 0,
      stateId: "st-todo",
      labelIds: [],
      created: now,
      updated: now,
      trashed: false,
      ...fields,
    };
    this.issues.set(issue.id, issue);
    return issue;
  }

  private apply(issue: StoredIssue, patch: Vars, actor: string): void {
    const entry: History = { issueId: issue.id, actorId: actor, createdAt: 0 };
    let changed = false;
    if (patch.title !== undefined && patch.title !== issue.title) {
      entry.fromTitle = issue.title;
      entry.toTitle = patch.title;
      issue.title = patch.title;
      changed = true;
    }
    if (patch.description !== undefined && patch.description !== issue.description) {
      issue.description = patch.description;
      entry.updatedDescription = true;
      changed = true;
    }
    if (patch.stateId !== undefined && patch.stateId !== issue.stateId) {
      entry.fromStateId = issue.stateId;
      entry.toStateId = patch.stateId;
      issue.stateId = patch.stateId;
      changed = true;
    }
    if (patch.priority !== undefined && patch.priority !== issue.priority) {
      entry.fromPriority = issue.priority;
      entry.toPriority = patch.priority;
      issue.priority = patch.priority;
      changed = true;
    }
    for (const id of patch.removedLabelIds ?? []) {
      issue.labelIds = issue.labelIds.filter((label) => label !== id);
    }
    for (const id of patch.addedLabelIds ?? []) {
      if (!issue.labelIds.includes(id)) issue.labelIds.push(id);
    }
    if (patch.projectId !== undefined) issue.projectId = patch.projectId ?? undefined;
    issue.updated = this.tick();
    if (changed) {
      entry.createdAt = this.clock;
      this.history.push(entry);
    }
  }

  private toJson(issue: StoredIssue) {
    const state = this.states.find((s) => s.id === issue.stateId) ?? this.states[0];
    return {
      id: issue.id,
      identifier: this.identifier(issue),
      url: `https://linear.app/acme/issue/${this.identifier(issue)}`,
      title: issue.title,
      description: issue.description === "" ? null : issue.description,
      priority: issue.priority,
      updatedAt: iso(issue.updated),
      archivedAt: issue.archivedAt ? iso(issue.archivedAt) : null,
      trashed: issue.trashed ? true : null,
      state,
      team: { id: issue.teamId },
      parent: issue.parentId
        ? { id: issue.parentId, identifier: this.identifier(this.must(issue.parentId)) }
        : null,
      attachments: { nodes: this.attachmentsOf(issue.id).map((url) => ({ url })) },
      inverseRelations: {
        nodes: this.relations
          .filter((r) => r.relatedId === issue.id)
          .map((r) => ({ id: r.id, type: r.type, issue: { id: r.issueId } })),
      },
    };
  }

  private team() {
    return {
      id: this.teamId,
      key: this.teamKey,
      name: "Engineering",
      states: { nodes: this.states },
    };
  }

  private identifier(issue: StoredIssue): string {
    return `${this.teamKey}-${issue.number}`;
  }

  private find(idOrIdentifier: string): StoredIssue | undefined {
    return (
      this.issues.get(idOrIdentifier) ??
      this.all().find((issue) => this.identifier(issue) === idOrIdentifier)
    );
  }

  private must(id: string): StoredIssue {
    const issue = this.find(id);
    if (!issue) throw new Error(`FakeLinear has no issue ${id}`);
    return issue;
  }

  private labelByName(name: string): string | undefined {
    return this.labels.find((l) => l.name.toLowerCase() === name.toLowerCase())?.id;
  }

  private labelName(id: string): string | undefined {
    return this.labels.find((l) => l.id === id)?.name;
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

function data(value: unknown): Response {
  return json(200, { data: value });
}

function notFound(): Response {
  return json(400, {
    errors: [
      {
        message: "Entity not found: Issue",
        extensions: {
          code: "INPUT_ERROR",
          userPresentableMessage: "Could not find referenced Issue.",
        },
      },
    ],
  });
}

function inputError(message: string): Response {
  return json(400, {
    errors: [{ message, extensions: { code: "INPUT_ERROR", userPresentableMessage: message } }],
  });
}
