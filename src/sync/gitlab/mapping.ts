import type { TaskPriority, TaskStatus } from "../../schemas/index.js";

/**
 * GitLab issues are opened or closed, plus labels. ImpCom keeps the finer status in scoped labels
 * (`status::in-progress`) and priority in `priority::high` (design 4.6). GitLab has no close
 * reason, so a cancelled issue is closed with `status::cancelled`. ImpCom always removes the old
 * label itself, so this works on Free, where scoped labels are plain labels.
 */

const SYNC_MARKER = /<!--\s*impcom:sync-id=([A-Za-z0-9_-]+)\s*-->/;
const BLOCKED_MARKER = /<!--\s*impcom:blocked-by=([0-9,]*)\s*-->/;

/**
 * The issue description: the text, then hidden markers. `blockedBy` (GitLab issue ids) is only
 * written where the tier has no blocking links, so dependencies still round-trip.
 */
export function composeBody(
  description: string,
  syncId: string | undefined,
  blockedBy?: string[],
): string {
  const markers = [
    syncId ? `<!-- impcom:sync-id=${syncId} -->` : undefined,
    blockedBy && blockedBy.length > 0
      ? `<!-- impcom:blocked-by=${[...blockedBy].sort().join(",")} -->`
      : undefined,
  ].filter(Boolean);
  const text = description.trimEnd();
  if (markers.length === 0) return text;
  return text ? `${text}\n\n${markers.join("\n")}` : markers.join("\n");
}

export function parseBody(body: string | null | undefined): {
  description: string;
  syncId?: string;
  blockedBy?: string[];
} {
  let text = (body ?? "").replace(/\r\n/g, "\n");
  const sync = SYNC_MARKER.exec(text);
  if (sync) text = text.replace(sync[0], "");
  const blocked = BLOCKED_MARKER.exec(text);
  if (blocked) text = text.replace(blocked[0], "");
  const description = text.replace(/\n{3,}/g, "\n\n").trimEnd();
  return {
    description,
    ...(sync ? { syncId: sync[1] } : {}),
    ...(blocked ? { blockedBy: (blocked[1] ?? "").split(",").filter(Boolean) } : {}),
  };
}

/** `pending` is an opened issue with no status label; `done` is closed with none. */
export const DEFAULT_STATUS_LABELS: Partial<Record<TaskStatus, string>> = {
  "in-progress": "status::in-progress",
  review: "status::review",
  deferred: "status::deferred",
  cancelled: "status::cancelled",
};

export const DEFAULT_PRIORITY_LABELS: Record<TaskPriority, string> = {
  high: "priority::high",
  medium: "priority::medium",
  low: "priority::low",
};

export interface LabelScheme {
  status: Partial<Record<TaskStatus, string>>;
  priority: Record<TaskPriority, string>;
}

/** Label names after `statusMap` / `priorityMap`. `done` and `pending` never use a label. */
export function labelScheme(
  statusMap: Partial<Record<TaskStatus, string>> = {},
  priorityMap: Partial<Record<TaskPriority, string>> = {},
): LabelScheme {
  const status: Partial<Record<TaskStatus, string>> = { ...DEFAULT_STATUS_LABELS };
  for (const [local, label] of Object.entries(statusMap) as [TaskStatus, string][]) {
    if (local !== "done" && local !== "pending") status[local] = label;
  }
  return { status, priority: { ...DEFAULT_PRIORITY_LABELS, ...priorityMap } };
}

export interface GitLabState {
  state: "opened" | "closed";
  labels: string[];
}

/** The tracker's own status, kept in the base: "opened", "opened:status::review", "closed". */
export function nativeStatus(issue: GitLabState, scheme: LabelScheme): string {
  const label = statusLabelOf(issue.labels, scheme);
  return label ? `${issue.state}:${label}` : issue.state;
}

export function statusFromGitLab(issue: GitLabState, scheme: LabelScheme): TaskStatus {
  const label = statusLabelOf(issue.labels, scheme)?.toLowerCase();
  const labelled = (Object.entries(scheme.status) as [TaskStatus, string][]).find(
    ([, name]) => name.toLowerCase() === label,
  )?.[0];
  if (issue.state === "closed") return labelled === "cancelled" ? "cancelled" : "done";
  // A reopened issue that kept its cancelled label is open work again.
  return labelled && labelled !== "cancelled" ? labelled : "pending";
}

export function priorityFromGitLab(labels: string[], scheme: LabelScheme): TaskPriority | null {
  const lower = new Set(labels.map((l) => l.toLowerCase()));
  for (const priority of ["high", "medium", "low"] as const) {
    if (lower.has(scheme.priority[priority].toLowerCase())) return priority;
  }
  return null;
}

/** What to send for a status: the state and the status label (if any). */
export function statusToGitLab(
  status: TaskStatus,
  scheme: LabelScheme,
): { state: "opened" | "closed"; label?: string } {
  if (status === "done") return { state: "closed" };
  if (status === "cancelled") return { state: "closed", label: scheme.status.cancelled };
  return { state: "opened", label: scheme.status[status] };
}

function statusLabelOf(labels: string[], scheme: LabelScheme): string | undefined {
  const names = new Set(Object.values(scheme.status).map((l) => l.toLowerCase()));
  return labels.find((label) => names.has(label.toLowerCase()));
}

/** "group/sub/project#12" ↔ parts. Global ids are not routable; the path and iid are. */
export function issueKey(project: string, iid: number): string {
  return `${project}#${iid}`;
}

export function parseIssueKey(
  key: string | undefined,
): { project: string; iid: number } | undefined {
  const match = /^([\w.-]+(?:\/[\w.-]+)+)#(\d+)$/.exec(key ?? "");
  return match ? { project: match[1] as string, iid: Number(match[2]) } : undefined;
}

export const PROJECT_PATTERN = /^[\w.-]+(?:\/[\w.-]+)+$/;
