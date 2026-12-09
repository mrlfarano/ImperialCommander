/** A path-level diff between two JSON config blocks, for showing a setup proposal. */

export interface ConfigChange {
  path: string;
  kind: "add" | "remove" | "change";
  before?: unknown;
  after?: unknown;
}

export function configDiff(before: unknown, after: unknown): ConfigChange[] {
  const left = flatten(before);
  const right = flatten(after);
  const paths = [...new Set([...left.keys(), ...right.keys()])].sort();
  const changes: ConfigChange[] = [];
  for (const path of paths) {
    const a = left.get(path);
    const b = right.get(path);
    if (a === undefined) changes.push({ path, kind: "add", after: JSON.parse(b as string) });
    else if (b === undefined) changes.push({ path, kind: "remove", before: JSON.parse(a) });
    else if (a !== b) {
      changes.push({ path, kind: "change", before: JSON.parse(a), after: JSON.parse(b) });
    }
  }
  return changes;
}

export function formatConfigDiff(changes: ConfigChange[]): string[] {
  return changes.map((change) => {
    const show = (value: unknown) => JSON.stringify(value);
    if (change.kind === "add") return `+ ${change.path} = ${show(change.after)}`;
    if (change.kind === "remove") return `- ${change.path} (was ${show(change.before)})`;
    return `~ ${change.path}: ${show(change.before)} → ${show(change.after)}`;
  });
}

/** Leaves (and arrays, as a whole) by dotted path, serialized for comparison. */
function flatten(
  value: unknown,
  prefix = "",
  out = new Map<string, string>(),
): Map<string, string> {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    const entries = Object.entries(value as Record<string, unknown>);
    if (entries.length === 0 && prefix) out.set(prefix, "{}");
    for (const [key, child] of entries) flatten(child, prefix ? `${prefix}.${key}` : key, out);
  } else if (value !== undefined && prefix) {
    out.set(prefix, JSON.stringify(value));
  }
  return out;
}
