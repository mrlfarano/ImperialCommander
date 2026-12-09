import { normalizeText } from "./fields.js";
import type { FieldConflict } from "./state.js";
import type { CanonicalFieldName, CanonicalFields } from "./tracker.js";

/**
 * Per-field three-way merge (design doc section 4.5). Pure: no I/O, so the whole decision table is
 * unit-testable.
 *
 * Who wins when both sides changed a field:
 * - "newest": the side edited most recently (task.updatedAt vs the issue's updatedAt).
 * - "remote": the tracker. One-sided local edits are still pushed.
 * - "local":  ImpCom. In addition, a remote-only edit is NOT applied; it is reported as a
 *   suggestion. This is for fields ImpCom is authoritative for (the dependency graph).
 */
export type FieldOwner = "local" | "remote" | "newest";

/** Defaults agreed on 2026-12-09 (design doc section 6, decision 2). */
export const DEFAULT_FIELD_OWNERS: Readonly<Record<CanonicalFieldName, FieldOwner>> = {
  title: "newest",
  description: "newest",
  status: "newest",
  priority: "remote",
  parent: "local",
  blockedBy: "local",
};

export type FieldDecision =
  | { kind: "unchanged" }
  /** Local value should be written to the tracker. */
  | { kind: "push" }
  /** Remote value should be written to the task. */
  | { kind: "pull" }
  /** Both sides changed to the same value. Nothing to write; the base moves. */
  | { kind: "converged" }
  /** Both changed, owner could not decide. Nothing is written; the base stays. */
  | { kind: "conflict"; reason: string }
  /** Remote-only edit to a local-owned field. Not applied, reported. */
  | { kind: "suggestion" };

export interface MergeInput {
  local: CanonicalFields;
  /** null = remote value unknown (e.g. a migrated binding whose issue did not change). */
  remote: CanonicalFields | null;
  /** null = no agreed base yet: local wins once. */
  base: CanonicalFields | null;
  owners: Readonly<Record<CanonicalFieldName, FieldOwner>>;
  times: { local?: string; remote?: string };
  /** Fields to merge. Others keep their local value in the new base. */
  fields: readonly CanonicalFieldName[];
  now: string;
}

export interface MergeResult {
  decisions: Partial<Record<CanonicalFieldName, FieldDecision>>;
  push: Partial<CanonicalFields>;
  pull: Partial<CanonicalFields>;
  /** The values both sides hold after the writes are applied. */
  base: CanonicalFields;
  conflicts: FieldConflict[];
  suggestions: CanonicalFieldName[];
}

export function fieldEquals(field: CanonicalFieldName, left: unknown, right: unknown): boolean {
  return (
    JSON.stringify(normalizeField(field, left)) === JSON.stringify(normalizeField(field, right))
  );
}

function normalizeField(field: CanonicalFieldName, value: unknown): unknown {
  switch (field) {
    case "title":
    case "description":
      return typeof value === "string" ? normalizeText(value) : value;
    case "blockedBy":
      return Array.isArray(value) ? [...new Set(value)].sort() : [];
    case "parent":
      return value ?? null;
    default:
      return value ?? null;
  }
}

export function decideField(
  field: CanonicalFieldName,
  local: unknown,
  remote: unknown,
  base: unknown,
  baseKnown: boolean,
  owner: FieldOwner,
  times: { local?: string; remote?: string },
): FieldDecision {
  const same = (a: unknown, b: unknown) => fieldEquals(field, a, b);

  if (!baseKnown) {
    // No agreed history: ImpCom's value wins once (design 4.3, migrated or adopted bindings).
    return same(local, remote) ? { kind: "converged" } : { kind: "push" };
  }

  const localChanged = !same(local, base);
  const remoteChanged = !same(remote, base);

  if (!localChanged && !remoteChanged) return { kind: "unchanged" };
  if (localChanged && !remoteChanged) return { kind: "push" };
  if (!localChanged && remoteChanged) {
    return owner === "local" ? { kind: "suggestion" } : { kind: "pull" };
  }
  if (same(local, remote)) return { kind: "converged" };

  if (owner === "local") return { kind: "push" };
  if (owner === "remote") return { kind: "pull" };

  const localTime = times.local ? Date.parse(times.local) : Number.NaN;
  const remoteTime = times.remote ? Date.parse(times.remote) : Number.NaN;
  if (Number.isNaN(localTime) || Number.isNaN(remoteTime)) {
    return { kind: "conflict", reason: "edit time unknown on one side" };
  }
  if (localTime > remoteTime) return { kind: "push" };
  if (remoteTime > localTime) return { kind: "pull" };
  return { kind: "conflict", reason: "both sides edited at the same time" };
}

export function mergeFields(input: MergeInput): MergeResult {
  const { local, base, owners, times, fields, now } = input;
  // An unknown remote is treated as "unchanged since base"; with no base either, local is pushed.
  const remote = input.remote ?? base;
  const result: MergeResult = {
    decisions: {},
    push: {},
    pull: {},
    base: { ...local, blockedBy: [...local.blockedBy] },
    conflicts: [],
    suggestions: [],
  };
  if (input.remote?.nativeStatus !== undefined) {
    result.base.nativeStatus = input.remote.nativeStatus;
  } else if (base?.nativeStatus !== undefined) {
    result.base.nativeStatus = base.nativeStatus;
  }

  for (const field of fields) {
    const l = local[field];
    const r = remote ? remote[field] : undefined;
    const b = base ? base[field] : undefined;
    const decision =
      input.remote === null && base === null
        ? ({ kind: "push" } as const)
        : decideField(field, l, r, b, base !== null, owners[field], times);
    result.decisions[field] = decision;

    switch (decision.kind) {
      case "unchanged":
        assign(result.base, field, b);
        break;
      case "push":
        assign(result.push, field, l);
        assign(result.base, field, l);
        break;
      case "pull":
        assign(result.pull, field, r);
        assign(result.base, field, r);
        break;
      case "converged":
      case "suggestion":
        assign(result.base, field, l);
        break;
      case "conflict":
        assign(result.base, field, b);
        result.conflicts.push({ field, local: l, remote: r, detectedAt: now });
        break;
    }
    if (decision.kind === "suggestion") result.suggestions.push(field);
  }

  return result;
}

function assign(target: Partial<CanonicalFields>, field: CanonicalFieldName, value: unknown): void {
  if (value === undefined) {
    delete target[field];
    return;
  }
  (target as Record<string, unknown>)[field] = Array.isArray(value) ? [...value] : value;
}
