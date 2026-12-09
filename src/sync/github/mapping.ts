import type { TaskPriority, TaskStatus } from "../../schemas/index.js";

/**
 * GitHub issues are open or closed, plus labels. ImpCom keeps the finer status in a `status:*`
 * label on open issues and priority in a `priority:*` label (design 4.6). `statusMap` and
 * `priorityMap` rename those labels.
 */

const MARKER = /<!--\s*impcom:sync-id=([A-Za-z0-9_-]+)\s*-->/;

/** The issue body: the description, then the hidden marker that ties it to a task. */
export function composeBody(description: string, syncId: string | undefined): string {
  const text = description.trimEnd();
  if (!syncId) return text;
  const marker = `<!-- impcom:sync-id=${syncId} -->`;
  return text ? `${text}\n\n${marker}` : marker;
}

export function parseBody(body: string | null | undefined): {
  description: string;
  syncId?: string;
} {
  const text = (body ?? "").replace(/\r\n/g, "\n");
  const match = MARKER.exec(text);
  if (!match) return { description: text.trimEnd() };
  const description = (text.slice(0, match.index) + text.slice(match.index + match[0].length))
    .replace(/\n{3,}/g, "\n\n")
    .trimEnd();
  return { description, syncId: match[1] };
}

/** Open statuses that carry a label. `pending` is an open issue with no status label. */
export const DEFAULT_STATUS_LABELS: Partial<Record<TaskStatus, string>> = {
  "in-progress": "status:in-progress",
  review: "status:review",
  deferred: "status:deferred",
};

export const DEFAULT_PRIORITY_LABELS: Record<TaskPriority, string> = {
  high: "priority:high",
  medium: "priority:medium",
  low: "priority:low",
};

export interface LabelScheme {
  status: Partial<Record<TaskStatus, string>>;
  priority: Record<TaskPriority, string>;
}

/** Label names after `statusMap` / `priorityMap`. Closed statuses never use a label. */
export function labelScheme(
  statusMap: Partial<Record<TaskStatus, string>> = {},
  priorityMap: Partial<Record<TaskPriority, string>> = {},
): LabelScheme {
  const status: Partial<Record<TaskStatus, string>> = { ...DEFAULT_STATUS_LABELS };
  for (const [local, label] of Object.entries(statusMap) as [TaskStatus, string][]) {
    if (local !== "done" && local !== "cancelled") status[local] = label;
  }
  return { status, priority: { ...DEFAULT_PRIORITY_LABELS, ...priorityMap } };
}

export interface GitHubState {
  state: "open" | "closed";
  state_reason?: string | null;
  labels: string[];
}

/** The tracker's own status, kept in the base: "open", "open:status:review", "closed:not_planned". */
export function nativeStatus(issue: GitHubState, scheme: LabelScheme): string {
  if (issue.state === "closed") return `closed:${issue.state_reason ?? "completed"}`;
  const label = statusLabelOf(issue.labels, scheme);
  return label ? `open:${label}` : "open";
}

export function statusFromGitHub(issue: GitHubState, scheme: LabelScheme): TaskStatus {
  if (issue.state === "closed") {
    return issue.state_reason === "not_planned" || issue.state_reason === "duplicate"
      ? "cancelled"
      : "done";
  }
  const label = statusLabelOf(issue.labels, scheme);
  const entry = (Object.entries(scheme.status) as [TaskStatus, string][]).find(
    ([, name]) => name.toLowerCase() === label?.toLowerCase(),
  );
  return entry?.[0] ?? "pending";
}

export function priorityFromGitHub(labels: string[], scheme: LabelScheme): TaskPriority | null {
  const lower = new Set(labels.map((l) => l.toLowerCase()));
  for (const priority of ["high", "medium", "low"] as const) {
    if (lower.has(scheme.priority[priority].toLowerCase())) return priority;
  }
  return null;
}

/** What to send for a status: the state, its reason, and the status label (if any). */
export function statusToGitHub(
  status: TaskStatus,
  scheme: LabelScheme,
): { state: "open" | "closed"; stateReason?: "completed" | "not_planned"; label?: string } {
  if (status === "done") return { state: "closed", stateReason: "completed" };
  if (status === "cancelled") return { state: "closed", stateReason: "not_planned" };
  return { state: "open", label: scheme.status[status] };
}

/** Replace the managed labels of one kind, keeping every label people added. */
export function withLabel(
  labels: string[],
  managed: Iterable<string>,
  label: string | undefined,
): string[] {
  const drop = new Set([...managed].map((l) => l.toLowerCase()));
  const kept = labels.filter((l) => !drop.has(l.toLowerCase()));
  return label ? [...kept, label] : kept;
}

function statusLabelOf(labels: string[], scheme: LabelScheme): string | undefined {
  const names = new Set(Object.values(scheme.status).map((l) => l.toLowerCase()));
  return labels.find((label) => names.has(label.toLowerCase()));
}

/** "owner/repo#12" ↔ parts. The key is how ImpCom addresses an issue; GitHub ids are not routable. */
export function issueKey(repo: string, number: number): string {
  return `${repo}#${number}`;
}

export function parseIssueKey(
  key: string | undefined,
): { repo: string; number: number } | undefined {
  const match = /^([\w.-]+\/[\w.-]+)#(\d+)$/.exec(key ?? "");
  return match ? { repo: match[1] as string, number: Number(match[2]) } : undefined;
}

export const REPO_PATTERN = /^[\w.-]+\/[\w.-]+$/;
