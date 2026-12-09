import { createHash } from "node:crypto";
import type { TaskPriority, TaskStatus } from "../../schemas/index.js";

/** A team's workflow state. `type` is one of WORKFLOW_TYPES. */
export interface LinearState {
  id: string;
  name: string;
  type: string;
  position: number;
}

export const WORKFLOW_TYPES = [
  "triage",
  "backlog",
  "unstarted",
  "started",
  "completed",
  "canceled",
  "duplicate",
] as const;

const REVIEW = /review|qa|verif/i;

/** Status from a state: statusMap by name first, then the state's type (design 4.6). */
export function statusFromLinear(
  state: Pick<LinearState, "name" | "type">,
  statusMap: Partial<Record<TaskStatus, string>> = {},
): TaskStatus {
  const mapped = (Object.entries(statusMap) as [TaskStatus, string][]).find(
    ([, name]) => name.toLowerCase() === state.name.toLowerCase(),
  );
  if (mapped) return mapped[0];
  switch (state.type) {
    case "backlog":
      return "deferred";
    case "started":
      return REVIEW.test(state.name) ? "review" : "in-progress";
    case "completed":
      return "done";
    case "canceled":
    case "duplicate":
      return "cancelled";
    default:
      return "pending"; // triage, unstarted
  }
}

/** The state to move to: statusMap by name, else the first state of the right type. */
export function stateFor(
  status: TaskStatus,
  states: LinearState[],
  statusMap: Partial<Record<TaskStatus, string>> = {},
): LinearState {
  const mapped = statusMap[status];
  if (mapped) {
    const state = states.find((s) => s.name.toLowerCase() === mapped.toLowerCase());
    if (!state) {
      throw new Error(
        `Linear has no workflow state "${mapped}" (statusMap.${status}). States: ${states.map((s) => s.name).join(", ")}.`,
      );
    }
    return state;
  }
  const ordered = [...states].sort((a, b) => a.position - b.position);
  const ofType = (...types: string[]) =>
    types.flatMap((type) => ordered.filter((s) => s.type === type));
  const candidates: Record<TaskStatus, LinearState[]> = {
    pending: ofType("unstarted", "triage", "backlog"),
    deferred: ofType("backlog", "unstarted"),
    "in-progress": [...ofType("started").filter((s) => !REVIEW.test(s.name)), ...ofType("started")],
    review: [...ofType("started").filter((s) => REVIEW.test(s.name)), ...ofType("started")],
    done: ofType("completed"),
    cancelled: ofType("canceled", "duplicate"),
  };
  const state = candidates[status][0];
  if (!state) throw new Error(`Linear team has no workflow state for "${status}".`);
  return state;
}

const PRIORITY_NAMES: Record<string, number> = {
  "no priority": 0,
  none: 0,
  urgent: 1,
  high: 2,
  medium: 3,
  normal: 3,
  low: 4,
};

/** 1 Urgent and 2 High are high, 3 Medium, 4 Low; 0 is no priority. */
export function priorityFromLinear(priority: number | null | undefined): TaskPriority | null {
  if (priority === 1 || priority === 2) return "high";
  if (priority === 3) return "medium";
  if (priority === 4) return "low";
  return null;
}

/** `priorityMap` may name Linear priorities ("Urgent") or numbers ("1"). */
export function priorityToLinear(
  priority: TaskPriority,
  priorityMap: Partial<Record<TaskPriority, string>> = {},
): number {
  const mapped = priorityMap[priority];
  if (mapped !== undefined) {
    const value = /^\d$/.test(mapped) ? Number(mapped) : PRIORITY_NAMES[mapped.toLowerCase()];
    if (value !== undefined && value >= 0 && value <= 4) return value;
  }
  return priority === "high" ? 2 : priority === "medium" ? 3 : 4;
}

/** The marker attachment's URL. http(s), because Linear renders attachments as links. */
export const MARKER_BASE = "https://impcom.local/task/";

export function markerUrl(syncId: string, base = MARKER_BASE): string {
  return `${base}${encodeURIComponent(syncId)}`;
}

export function syncIdFromUrl(url: string, base = MARKER_BASE): string | undefined {
  return url.startsWith(base) ? decodeURIComponent(url.slice(base.length)) || undefined : undefined;
}

/**
 * The Linear issue id ImpCom asks for when it creates a task's issue. Linear accepts a caller's
 * UUID v4, and a second create with the same id cannot make another issue, so a create retried
 * after a crash is idempotent even before the marker attachment exists. Derived from the target
 * too, so two targets in one workspace never claim the same id.
 */
export function issueIdFor(target: string, syncId: string): string {
  const bytes = createHash("sha256").update(`impcom:${target}:${syncId}`).digest().subarray(0, 16);
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40; // version 4
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80; // RFC 4122 variant
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
