import type { TaskStatus } from "../../schemas/index.js";
import { GitHubApiError, type GitHubClient } from "./client.js";

/**
 * Status through a Projects v2 single-select field (design 4.1, `status.via: "project"`).
 * Configured under the target's `options.status`:
 *
 *   "options": { "status": { "via": "project", "project": 12, "owner": "acme", "field": "Status" } }
 *
 * The project and field are looked up once. Open statuses map to an option by `statusMap`, else
 * by well-known names; done and cancelled also close the issue, as in label mode. Field changes
 * are read from the project's items: a project edit is not guaranteed to touch the issue's own
 * updated_at, so polling issues alone could miss it.
 */

export interface ProjectStatusConfig {
  project: number;
  /** User or organization login. Default: the repo owner. */
  owner: string;
  /** Single-select field name. Default "Status". */
  field: string;
}

/** Reads options.status. Undefined means label mode. Throws on a malformed project setting. */
export function projectStatusConfig(
  options: Record<string, unknown>,
  repo: string,
): ProjectStatusConfig | undefined {
  const raw = options.status;
  if (raw === undefined) return undefined;
  if (typeof raw !== "object" || raw === null) {
    throw new Error('options.status must be an object, e.g. { "via": "project", "project": 12 }.');
  }
  const status = raw as Record<string, unknown>;
  if (status.via === undefined || status.via === "labels") return undefined;
  if (status.via !== "project") {
    throw new Error(
      `options.status.via must be "labels" or "project", not ${JSON.stringify(status.via)}.`,
    );
  }
  const project = Number(status.project);
  if (!Number.isInteger(project) || project <= 0) {
    throw new Error("options.status.project must be the project number from its URL.");
  }
  return {
    project,
    owner:
      typeof status.owner === "string" && status.owner
        ? status.owner
        : (repo.split("/")[0] as string),
    field: typeof status.field === "string" && status.field ? status.field : "Status",
  };
}

/** Option names tried for each status when statusMap has no entry, in order. */
const OPTION_NAMES: Record<TaskStatus, string[]> = {
  pending: ["todo", "to do", "ready", "new"],
  deferred: ["backlog", "icebox", "later"],
  "in-progress": ["in progress", "doing", "started"],
  review: ["in review", "review", "code review"],
  done: ["done", "completed", "closed"],
  cancelled: ["won't do", "wont do", "cancelled", "canceled"],
};

export interface ProjectItem {
  itemId: string;
  /** The issue's node id. */
  issueId: string;
  issueNumber: number;
  repo: string;
  /** Selected option name, if any. */
  option?: string;
  updatedAt: string;
}

interface Field {
  id: string;
  name: string;
  options: Array<{ id: string; name: string }>;
}

export class ProjectStatus {
  private resolved?: Promise<{ projectId: string; field: Field }>;

  constructor(
    private readonly client: GitHubClient,
    readonly config: ProjectStatusConfig,
    private readonly statusMap: Partial<Record<TaskStatus, string>>,
  ) {}

  /** Looks the project and field up now, so a bad setting fails before any write. */
  async check(): Promise<void> {
    await this.resolve();
  }

  /** The field's options with the status each stands for, for `sync setup`. */
  async statuses(): Promise<
    Array<{ name: string; category: "new" | "indeterminate" | "done"; maps?: TaskStatus }>
  > {
    const { field } = await this.resolve();
    return field.options.map(({ name }) => {
      const status = this.statusFor(name);
      const maps = this.recognised(name);
      const category =
        status === "done" || status === "cancelled"
          ? "done"
          : status === "pending" || status === "deferred"
            ? "new"
            : "indeterminate";
      return maps ? { name, category, maps } : { name, category };
    });
  }

  /** The option a status is stored as, or undefined when the field has none for it. */
  async optionFor(status: TaskStatus): Promise<{ id: string; name: string } | undefined> {
    const { field } = await this.resolve();
    const byName = (name: string) =>
      field.options.find((option) => option.name.toLowerCase() === name.toLowerCase());
    const mapped = this.statusMap[status];
    if (mapped) {
      const option = byName(mapped);
      if (!option) {
        throw new Error(
          `Project field "${field.name}" has no option "${mapped}" (statusMap.${status}). Options: ${field.options.map((o) => o.name).join(", ")}.`,
        );
      }
      return option;
    }
    for (const name of OPTION_NAMES[status]) {
      const option = byName(name);
      if (option) return option;
    }
    return undefined;
  }

  /** The local status an option stands for; pending for an unknown option or none. */
  statusFor(option: string | undefined): TaskStatus {
    return (option && this.recognised(option)) || "pending";
  }

  /** The status an option name stands for, or undefined when neither the map nor a known name matches. */
  private recognised(option: string): TaskStatus | undefined {
    const lower = option.toLowerCase();
    const mapped = (Object.entries(this.statusMap) as [TaskStatus, string][]).find(
      ([, name]) => name.toLowerCase() === lower,
    );
    if (mapped) return mapped[0];
    const named = (Object.entries(OPTION_NAMES) as [TaskStatus, string[]][]).find(([, names]) =>
      names.includes(lower),
    );
    return named?.[0];
  }

  /** Every item in the project, with the field's value. Items cannot be ordered by time. */
  async items(): Promise<Map<string, ProjectItem>> {
    const { projectId, field } = await this.resolve();
    const items = new Map<string, ProjectItem>();
    let after: string | null = null;
    for (;;) {
      const data: ItemsPage = await this.client.graphql<ItemsPage>(ITEMS_QUERY, {
        project: projectId,
        field: field.name,
        after,
      });
      const page = data.node?.items;
      for (const node of page?.nodes ?? []) {
        const content = node?.content;
        // Draft issues and items the token cannot see have no issue content.
        if (!node || !content?.id || content.number === undefined) continue;
        items.set(content.id, {
          itemId: node.id,
          issueId: content.id,
          issueNumber: content.number,
          repo: content.repository?.nameWithOwner ?? "",
          option: node.fieldValueByName?.name ?? undefined,
          updatedAt: node.updatedAt,
        });
      }
      if (!page?.pageInfo.hasNextPage) return items;
      after = page.pageInfo.endCursor;
    }
  }

  /** Puts the issue on the project (idempotent) and selects the status's option. */
  async set(issueNodeId: string, status: TaskStatus): Promise<ProjectItem | undefined> {
    const option = await this.optionFor(status);
    const { projectId, field } = await this.resolve();
    const added = await this.client.graphql<{
      addProjectV2ItemById: { item: { id: string } };
    }>(ADD_ITEM, { project: projectId, content: issueNodeId });
    const itemId = added.addProjectV2ItemById.item.id;
    if (!option) return undefined;
    const updated = await this.client.graphql<{
      updateProjectV2ItemFieldValue: { projectV2Item: { id: string; updatedAt: string } };
    }>(SET_OPTION, { project: projectId, item: itemId, field: field.id, option: option.id });
    return {
      itemId,
      issueId: issueNodeId,
      issueNumber: 0,
      repo: "",
      option: option.name,
      updatedAt: updated.updateProjectV2ItemFieldValue.projectV2Item.updatedAt,
    };
  }

  private resolve(): Promise<{ projectId: string; field: Field }> {
    this.resolved ??= this.lookup().catch((error) => {
      this.resolved = undefined;
      throw error;
    });
    return this.resolved;
  }

  private async lookup(): Promise<{ projectId: string; field: Field }> {
    const { owner, project, field: fieldName } = this.config;
    // Organization first, then user: the API has no "any owner" lookup.
    let projectId: string | undefined;
    for (const query of [ORG_PROJECT, USER_PROJECT]) {
      try {
        const data = await this.client.graphql<{
          owner?: { projectV2?: { id: string } | null } | null;
        }>(query, { owner, number: project });
        projectId = data.owner?.projectV2?.id;
      } catch (error) {
        if (!(error instanceof GitHubApiError && error.status === 404)) throw error;
      }
      if (projectId) break;
    }
    if (!projectId) {
      throw new Error(
        `GitHub project ${owner}/${project} was not found, or the token cannot see it (a classic token needs the "project" scope).`,
      );
    }
    const data = await this.client.graphql<FieldsData>(FIELDS_QUERY, { project: projectId });
    const fields = (data.node?.fields.nodes ?? []).filter((node): node is Field =>
      Boolean(node && "options" in node && node.options),
    );
    const field = fields.find(
      (candidate) => candidate.name.toLowerCase() === fieldName.toLowerCase(),
    );
    if (!field) {
      throw new Error(
        `GitHub project ${owner}/${project} has no single-select field "${fieldName}"${
          fields.length ? ` (have: ${fields.map((f) => f.name).join(", ")})` : ""
        }.`,
      );
    }
    return { projectId, field };
  }
}

interface ItemsPage {
  node?: {
    items: {
      pageInfo: { hasNextPage: boolean; endCursor: string | null };
      nodes: Array<{
        id: string;
        updatedAt: string;
        content?: {
          id?: string;
          number?: number;
          repository?: { nameWithOwner: string };
        } | null;
        fieldValueByName?: { name?: string | null } | null;
      } | null>;
    };
  } | null;
}

interface FieldsData {
  node?: { fields: { nodes: Array<Partial<Field> | null> } } | null;
}

const ORG_PROJECT = `query ProjectByOrg($owner: String!, $number: Int!) {
  owner: organization(login: $owner) { projectV2(number: $number) { id } }
}`;

const USER_PROJECT = `query ProjectByUser($owner: String!, $number: Int!) {
  owner: user(login: $owner) { projectV2(number: $number) { id } }
}`;

const FIELDS_QUERY = `query ProjectFields($project: ID!) {
  node(id: $project) { ... on ProjectV2 {
    fields(first: 50) { nodes { ... on ProjectV2SingleSelectField { id name options { id name } } } }
  } }
}`;

const ITEMS_QUERY = `query ProjectItems($project: ID!, $field: String!, $after: String) {
  node(id: $project) { ... on ProjectV2 {
    items(first: 100, after: $after) {
      pageInfo { hasNextPage endCursor }
      nodes {
        id updatedAt
        content { ... on Issue { id number repository { nameWithOwner } } }
        fieldValueByName(name: $field) { ... on ProjectV2ItemFieldSingleSelectValue { name } }
      }
    }
  } }
}`;

const ADD_ITEM = `mutation AddProjectItem($project: ID!, $content: ID!) {
  addProjectV2ItemById(input: { projectId: $project, contentId: $content }) { item { id } }
}`;

const SET_OPTION = `mutation SetProjectStatus($project: ID!, $item: ID!, $field: ID!, $option: String!) {
  updateProjectV2ItemFieldValue(input: {
    projectId: $project, itemId: $item, fieldId: $field, value: { singleSelectOptionId: $option }
  }) { projectV2Item { id updatedAt } }
}`;
