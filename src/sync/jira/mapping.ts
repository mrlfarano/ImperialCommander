import { TASK_STATUSES, type TaskStatus } from "../../schemas/status.js";
import type { TaskPriority } from "../../schemas/task.js";
import type { TagSelector } from "../tracker.js";

/**
 * Jira ⇄ ImpCom value mapping and JQL building (design doc 4.2, 4.6, 4.7).
 */

/** The Jira label that marks an issue as ImpCom's: `ic-` plus the first 8 hex digits of the syncId. */
export function jiraMarkerLabel(syncId: string): string {
  return `ic-${syncId.replace(/-/g, "").slice(0, 8).toLowerCase()}`;
}

/** Entity property holding the full marker, {syncId, tag, baseHash}. */
export const JIRA_SYNC_PROPERTY = "impcom.sync";

export interface JiraStatus {
  name: string;
  statusCategory?: { key?: string };
}

/** Well-known Jira status names, matched case-insensitively before falling back to the category. */
const NAMED_STATUSES: Record<string, TaskStatus> = {
  backlog: "deferred",
  "in review": "review",
  review: "review",
  "code review": "review",
  "won't do": "cancelled",
  "wont do": "cancelled",
  cancelled: "cancelled",
  canceled: "cancelled",
  declined: "cancelled",
  rejected: "cancelled",
};

const CATEGORY_STATUS: Record<string, TaskStatus> = {
  new: "pending",
  indeterminate: "in-progress",
  done: "done",
};

/**
 * A Jira status as an ImpCom status: the target's statusMap first (if several local statuses map
 * to one Jira status, the first in ImpCom's status order wins), then well-known names, then the
 * status category.
 */
export function statusFromJira(
  status: JiraStatus | null | undefined,
  statusMap: Partial<Record<TaskStatus, string>> = {},
): TaskStatus {
  const name = status?.name?.trim().toLowerCase() ?? "";
  for (const local of TASK_STATUSES) {
    if (statusMap[local]?.trim().toLowerCase() === name && name) return local;
  }
  const named = NAMED_STATUSES[name];
  if (named) return named;
  return CATEGORY_STATUS[status?.statusCategory?.key ?? ""] ?? "pending";
}

const NAMED_PRIORITIES: Record<string, TaskPriority> = {
  highest: "high",
  blocker: "high",
  critical: "high",
  high: "high",
  major: "high",
  medium: "medium",
  normal: "medium",
  low: "low",
  minor: "low",
  lowest: "low",
  trivial: "low",
};

export function priorityFromJira(
  priority: { name?: string } | null | undefined,
  priorityMap: Partial<Record<TaskPriority, string>> = {},
): TaskPriority | null {
  const name = priority?.name?.trim().toLowerCase();
  if (!name) return null;
  for (const local of ["high", "medium", "low"] as const) {
    if (priorityMap[local]?.trim().toLowerCase() === name) return local;
  }
  return NAMED_PRIORITIES[name] ?? null;
}

/** A JQL string literal. */
export function jqlString(value: string): string {
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

export const SUPPORTED_SELECTOR_KEYS = ["label", "epic", "project", "component"] as const;

/** The JQL clauses that pick out a tag's issues, without ordering. */
export function selectorJql(selector: TagSelector, defaultProject?: string): string {
  const unsupported = Object.keys(selector).filter(
    (key) => !(SUPPORTED_SELECTOR_KEYS as readonly string[]).includes(key),
  );
  if (unsupported.length > 0) {
    throw new Error(
      `Jira cannot select issues by ${unsupported.join(", ")}; use label, epic, project or component.`,
    );
  }
  const project = selector.project ?? defaultProject;
  const clauses: string[] = [];
  if (project) clauses.push(`project = ${jqlString(project)}`);
  if (selector.epic) clauses.push(`parent = ${jqlString(selector.epic)}`);
  if (selector.component) clauses.push(`component = ${jqlString(selector.component)}`);
  if (selector.label) clauses.push(`labels = ${jqlString(selector.label)}`);
  if (!selector.label && !selector.epic && !selector.component && !selector.project) {
    throw new Error("A Jira tag mapping needs a label, epic, project or component.");
  }
  return clauses.join(" AND ");
}

/**
 * A cursor as a JQL date, minus a lookback, floored to the minute and written in the account's
 * time zone (JQL reads dates in the user's profile zone and has minute precision).
 */
export function jqlSince(since: string, lookbackMs: number, timeZone = "UTC"): string {
  const at = new Date(Date.parse(since) - lookbackMs);
  let parts: Intl.DateTimeFormatPart[];
  try {
    parts = jqlDateFormat(timeZone).formatToParts(at);
  } catch {
    parts = jqlDateFormat("UTC").formatToParts(at);
  }
  const get = (type: string) => parts.find((part) => part.type === type)?.value ?? "00";
  return `${get("year")}-${get("month")}-${get("day")} ${get("hour")}:${get("minute")}`;
}

function jqlDateFormat(timeZone: string): Intl.DateTimeFormat {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
}

/** Jira timestamps look like 2026-12-09T10:00:00.123+0000; make them ISO 8601 in UTC. */
export function jiraTimestamp(value: string): string {
  const fixed = value.replace(/([+-]\d{2})(\d{2})$/, "$1:$2");
  const parsed = Date.parse(fixed);
  return Number.isNaN(parsed) ? value : new Date(parsed).toISOString();
}

export type JiraStatusCategory = "new" | "indeterminate" | "done";

/** Where a local status should land in Jira: preferred status names, then a category. */
export interface JiraStatusGoal {
  local: TaskStatus;
  names: string[];
  category: JiraStatusCategory;
}

const DEFAULT_STATUS_NAMES: Record<TaskStatus, string[]> = {
  pending: ["To Do", "Open"],
  deferred: ["Backlog"],
  "in-progress": ["In Progress"],
  review: ["In Review", "Review", "Code Review"],
  done: ["Done"],
  cancelled: ["Won't Do", "Cancelled", "Canceled", "Declined"],
};

const STATUS_CATEGORY: Record<TaskStatus, JiraStatusCategory> = {
  pending: "new",
  deferred: "new",
  "in-progress": "indeterminate",
  review: "indeterminate",
  done: "done",
  cancelled: "done",
};

export function statusGoal(
  local: TaskStatus,
  statusMap: Partial<Record<TaskStatus, string>> = {},
): JiraStatusGoal {
  const mapped = statusMap[local];
  return {
    local,
    names: mapped ? [mapped] : DEFAULT_STATUS_NAMES[local],
    category: STATUS_CATEGORY[local],
  };
}

/** Resolution names to try when a transition insists on one, best first. */
export function resolutionPreferences(local: TaskStatus): string[] {
  return local === "cancelled"
    ? ["Won't Do", "Won't Fix", "Declined", "Cancelled", "Canceled"]
    : ["Done", "Fixed", "Resolved"];
}

const DEFAULT_PRIORITY_NAMES: Record<TaskPriority, string> = {
  high: "High",
  medium: "Medium",
  low: "Low",
};

export function priorityToJira(
  priority: TaskPriority,
  priorityMap: Partial<Record<TaskPriority, string>> = {},
): string {
  return priorityMap[priority] ?? DEFAULT_PRIORITY_NAMES[priority];
}

/** "ICM-120" → "ICM". */
export function projectFromKey(key: string | undefined): string | undefined {
  const match = key ? /^([A-Z][A-Z0-9_]*)-\d+$/i.exec(key) : null;
  return match?.[1];
}
