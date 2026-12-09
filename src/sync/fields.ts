import { createHash } from "node:crypto";
import type { Task } from "../schemas/index.js";
import type { CanonicalFields } from "./tracker.js";

/**
 * A task as the common field model. Dependencies become syncIds; ones that point at tasks without
 * a syncId (not synced) are left out so they never show up as a perpetual difference.
 */
export function taskToCanonical(
  task: Task,
  syncIdByTaskId: ReadonlyMap<string, string>,
): CanonicalFields {
  return {
    title: task.title,
    description: task.description,
    status: task.status,
    priority: task.priority,
    // Native subtasks/parents are a later task (tracker-sync 18). Top-level tasks have none.
    parent: undefined,
    blockedBy: task.dependencies
      .map((dependency) => syncIdByTaskId.get(String(dependency)))
      .filter((id): id is string => id !== undefined),
  };
}

/** CanonicalFields reduced to what is compared: same logical value, same shape, same bytes. */
export interface NormalizedFields {
  title: string;
  description: string;
  status: CanonicalFields["status"];
  priority: CanonicalFields["priority"];
  parent: string | null;
  blockedBy: string[];
}

/**
 * Line endings, trailing spaces and surrounding blank lines change when text round-trips through a
 * tracker (Markdown to Jira's ADF and back, CRLF from a web form). None of that is a user edit.
 */
export function normalizeText(text: string): string {
  return text
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.trimEnd())
    .join("\n")
    .trim();
}

/** `nativeStatus` is display-only detail and is deliberately left out of the comparison. */
export function normalizeFields(fields: CanonicalFields): NormalizedFields {
  return {
    title: normalizeText(fields.title),
    description: normalizeText(fields.description),
    status: fields.status,
    priority: fields.priority,
    parent: fields.parent ?? null,
    blockedBy: [...new Set(fields.blockedBy)].sort(),
  };
}

/** Stable digest of the normalized fields. Equal hashes mean "no change to merge". */
export function hashFields(fields: CanonicalFields): string {
  const n = normalizeFields(fields);
  // Fixed key order so the digest never depends on object construction order.
  const canonical = JSON.stringify([
    n.title,
    n.description,
    n.status,
    n.priority,
    n.parent,
    n.blockedBy,
  ]);
  return createHash("sha256").update(canonical).digest("hex");
}

export function fieldsEqual(left: CanonicalFields, right: CanonicalFields): boolean {
  return hashFields(left) === hashFields(right);
}
