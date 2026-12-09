import { TASK_STATUSES, type TaskStatus } from "../../schemas/status.js";
import type { DEFAULT_FIELD_OWNERS } from "../merge.js";
import { ANY_TAG, tagLabel } from "../targets.js";
import type { TagSelector, TrackerSnapshot } from "../tracker.js";

/**
 * Turns a tracker snapshot into a proposed `integrations.trackers.<name>` block (design 4.1,
 * 4.11). Pure rules, so the same snapshot always gives the same proposal; every choice carries a
 * reason and a confidence, and anything uncertain is flagged for review. An agent calling the
 * `sync-setup` MCP tool sees the same notes and can adjust the config before saving it.
 */

export interface SetupTag {
  name: string;
  description?: string;
  taskCount: number;
}

export interface SetupNote {
  /** Config path the note is about, e.g. "tags.auth-v2" or "statusMap.review". */
  path: string;
  reason: string;
  confidence?: number;
  /** Uncertain: a person (or the calling agent) should look before saving. */
  review: boolean;
}

export interface SetupProposal {
  config: Record<string, unknown>;
  notes: SetupNote[];
}

export interface ProposeOptions {
  /** The target's current raw config block, or a starting point like { provider, site }. */
  base: Record<string, unknown>;
  snapshot: TrackerSnapshot;
  tags: SetupTag[];
  /** Below this, a match is not trusted. Default 0.75. */
  threshold?: number;
}

/** Tags that are long-lived catch-alls: a label suits them better than any container. */
const CATCH_ALL_TAGS = new Set([
  "master",
  "main",
  "default",
  "backlog",
  "bugs",
  "bug",
  "misc",
  "general",
  "inbox",
  "triage",
]);

/** Jira's names that already map without a statusMap entry (see jira/mapping.ts). */
const DEFAULT_STATUS_NAMES: Record<TaskStatus, string[]> = {
  pending: ["to do", "open"],
  deferred: ["backlog"],
  "in-progress": ["in progress"],
  review: ["in review", "review", "code review"],
  done: ["done"],
  cancelled: ["won't do", "cancelled", "canceled", "declined"],
};

export function proposeTarget(options: ProposeOptions): SetupProposal {
  const threshold = options.threshold ?? 0.75;
  const { snapshot } = options;
  const notes: SetupNote[] = [];
  const config: Record<string, unknown> = structuredClone(options.base);
  config.provider ??= snapshot.provider;
  if (!config.project && snapshot.project) {
    config.project = snapshot.project;
    notes.push({
      path: "project",
      reason: `default project ${snapshot.project}, the first this account can see`,
      review: snapshot.projects.length > 1,
    });
  }

  config.tags = proposeTags(config, options.tags, snapshot, threshold, notes);

  const statusMap = proposeStatusMap(snapshot, notes);
  if (Object.keys(statusMap).length > 0) {
    config.statusMap = { ...statusMap, ...(config.statusMap as object | undefined) };
  }
  const priorityMap = proposePriorityMap(snapshot.priorities, notes);
  if (Object.keys(priorityMap).length > 0) {
    config.priorityMap = { ...priorityMap, ...(config.priorityMap as object | undefined) };
  }
  const fieldOwner = proposeFieldOwner(snapshot, notes);
  if (Object.keys(fieldOwner).length > 0) {
    config.fieldOwner = { ...fieldOwner, ...(config.fieldOwner as object | undefined) };
  }
  proposeDefaults(config, snapshot, notes);
  return { config, notes };
}

// ── tags ─────────────────────────────────────────────────────────────────────

function proposeTags(
  config: Record<string, unknown>,
  tags: SetupTag[],
  snapshot: TrackerSnapshot,
  threshold: number,
  notes: SetupNote[],
): Record<string, TagSelector> {
  const existing = { ...((config.tags as Record<string, TagSelector> | undefined) ?? {}) };
  const defaultProject = config.project as string | undefined;
  for (const tag of tags) {
    // Inference runs once: a saved selector is never re-routed by a later rename.
    if (existing[tag.name] || existing[ANY_TAG]) continue;
    const { selector, note } = inferSelector(tag, snapshot, defaultProject, threshold);
    existing[tag.name] = selector;
    notes.push({ ...note, path: `tags.${tag.name}` });
  }
  return existing;
}

function inferSelector(
  tag: SetupTag,
  snapshot: TrackerSnapshot,
  defaultProject: string | undefined,
  threshold: number,
): { selector: TagSelector; note: Omit<SetupNote, "path"> } {
  const label: TagSelector = { label: tagLabel(tag.name) };
  if (CATCH_ALL_TAGS.has(tag.name.toLowerCase())) {
    return {
      selector: label,
      note: { reason: `"${tag.name}" is a catch-all tag, so a label fits`, review: false },
    };
  }

  // Epics (Jira), milestones (GitHub, GitLab) and Linear projects hold one deliverable each.
  const epics = rank(
    tag,
    snapshot.containers.filter((c) => c.kind === "epic" || c.kind === "milestone" || c.deliverable),
  );
  const best = epics[0];
  if (best && best.score >= threshold) {
    const kind = best.container.kind;
    return {
      selector: { [kind]: best.container.key },
      note: {
        reason: `matched ${kind} ${best.container.key} "${best.container.name}" (score ${best.score.toFixed(2)})`,
        confidence: best.score,
        review: best.score < 0.9,
      },
    };
  }

  const projects = rank(
    tag,
    snapshot.containers.filter(
      (c) => c.kind === "project" && !c.deliverable && c.key !== defaultProject,
    ),
  );
  const project = projects[0];
  if (project && project.score >= threshold) {
    return {
      selector: { project: project.container.key, label: tagLabel(tag.name) },
      note: {
        reason: `looks like its own product area: project ${project.container.key} "${project.container.name}" (score ${project.score.toFixed(2)})`,
        confidence: project.score,
        review: true,
      },
    };
  }

  const near = [best, project]
    .filter((m): m is Ranked => m !== undefined && m.score >= threshold - 0.2)
    .sort((a, b) => b.score - a.score)[0];
  return {
    selector: label,
    note: near
      ? {
          reason: `no match above ${threshold}; closest was ${near.container.kind} ${near.container.key} "${near.container.name}" (score ${near.score.toFixed(2)}), so using a label. Bind to it if that is right.`,
          confidence: near.score,
          review: true,
        }
      : { reason: "no matching epic, milestone or project, so using a label", review: false },
  };
}

interface Ranked {
  container: TrackerSnapshot["containers"][number];
  score: number;
}

function rank(tag: SetupTag, containers: TrackerSnapshot["containers"]): Ranked[] {
  return containers
    .map((container) => ({
      container,
      score: Math.max(
        similarity(tag.name, container.name),
        similarity(tag.name, container.key),
        tag.description ? 0.9 * similarity(tag.description, container.name) : 0,
      ),
    }))
    .sort((a, b) => b.score - a.score);
}

/** 0–1. Dice over character bigrams, with full credit when every tag word is in the name. */
export function similarity(a: string, b: string): number {
  const words = (text: string) =>
    text
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter(Boolean);
  const left = words(a);
  const right = words(b);
  if (left.length === 0 || right.length === 0) return 0;
  const joinedLeft = left.join("");
  const joinedRight = right.join("");
  if (joinedLeft === joinedRight) return 1;
  const contained = left.every((word) => right.includes(word));
  return Math.max(contained ? 0.85 : 0, dice(joinedLeft, joinedRight));
}

function dice(a: string, b: string): number {
  if (a.length < 2 || b.length < 2) return a === b ? 1 : 0;
  const grams = (text: string) => {
    const counts = new Map<string, number>();
    for (let i = 0; i < text.length - 1; i++) {
      const gram = text.slice(i, i + 2);
      counts.set(gram, (counts.get(gram) ?? 0) + 1);
    }
    return counts;
  };
  const left = grams(a);
  const right = grams(b);
  let overlap = 0;
  for (const [gram, count] of left) overlap += Math.min(count, right.get(gram) ?? 0);
  return (2 * overlap) / (a.length - 1 + (b.length - 1));
}

// ── statuses ─────────────────────────────────────────────────────────────────

export interface StatusGuess {
  status: TaskStatus;
  confidence: number;
  reason: string;
}

const STATUS_RULES: Array<{ pattern: RegExp; status: TaskStatus; categories: string[] }> = [
  {
    pattern: /won'?t|cancel|reject|declin|abandon|invalid|duplicate|obsolete/,
    status: "cancelled",
    categories: ["done"],
  },
  {
    pattern: /backlog|icebox|later|someday|parked|deferred/,
    status: "deferred",
    categories: ["new"],
  },
  {
    pattern: /review|qa\b|test|verif|approv|accept|staging|uat/,
    status: "review",
    categories: ["indeterminate"],
  },
  {
    pattern: /progress|doing|develop|implement|active|started|working/,
    status: "in-progress",
    categories: ["indeterminate"],
  },
  { pattern: /to ?do|open|new|ready|selected|todo/, status: "pending", categories: ["new"] },
  {
    pattern: /done|closed|resolved|complete|shipped|released|fixed/,
    status: "done",
    categories: ["done"],
  },
];

const CATEGORY_STATUS: Record<string, TaskStatus> = {
  new: "pending",
  indeterminate: "in-progress",
  done: "done",
};

/** A tracker status as an ImpCom status, by name rules first, then by category. */
export function classifyStatus(name: string, category: string): StatusGuess {
  const lower = name.trim().toLowerCase();
  for (const local of TASK_STATUSES) {
    if (DEFAULT_STATUS_NAMES[local].includes(lower)) {
      return { status: local, confidence: 1, reason: "standard name" };
    }
  }
  for (const rule of STATUS_RULES) {
    if (!rule.pattern.test(lower)) continue;
    const fits = rule.categories.includes(category);
    return {
      status: rule.status,
      confidence: fits ? 0.85 : 0.55,
      reason: fits
        ? "name and category agree"
        : `name suggests ${rule.status}, category says ${category}`,
    };
  }
  return {
    status: CATEGORY_STATUS[category] ?? "pending",
    confidence: 0.6,
    reason: `only the "${category}" category to go on`,
  };
}

function proposeStatusMap(snapshot: TrackerSnapshot, notes: SetupNote[]) {
  const best = new Map<TaskStatus, { name: string; guess: StatusGuess; maps?: TaskStatus }>();
  for (const status of snapshot.statuses) {
    const guess = classifyStatus(status.name, status.category);
    const current = best.get(guess.status);
    if (!current || guess.confidence > current.guess.confidence) {
      best.set(guess.status, { name: status.name, guess, maps: status.maps });
    }
    if (guess.confidence < 0.7) {
      notes.push({
        path: `statuses.${status.name}`,
        reason: `"${status.name}" reads as ${guess.status} (${guess.reason})`,
        confidence: guess.confidence,
        review: true,
      });
    }
  }
  const statusMap: Partial<Record<TaskStatus, string>> = {};
  for (const local of TASK_STATUSES) {
    const pick = best.get(local);
    if (!pick) continue;
    // Skip what the adapter already reads correctly without a statusMap entry.
    const mapsAlready =
      pick.maps !== undefined
        ? pick.maps === local
        : DEFAULT_STATUS_NAMES[local].includes(pick.name.toLowerCase());
    if (mapsAlready) continue;
    statusMap[local] = pick.name;
    notes.push({
      path: `statusMap.${local}`,
      reason: `"${pick.name}" (${pick.guess.reason})`,
      confidence: pick.guess.confidence,
      review: pick.guess.confidence < 0.7,
    });
  }
  return statusMap;
}

// ── priorities ───────────────────────────────────────────────────────────────

function proposePriorityMap(priorities: string[], notes: SetupNote[]) {
  const has = (name: string) => priorities.some((p) => p.toLowerCase() === name);
  if (priorities.length === 0 || (has("high") && has("medium") && has("low"))) return {};
  // Highest first. With four or more, skip the extremes (Highest/Blocker, Lowest/Trivial).
  const n = priorities.length;
  const edge = n >= 4 ? 1 : 0;
  const map = {
    high: priorities[edge] as string,
    medium: priorities[Math.floor((n - 1) / 2)] as string,
    low: priorities[n - 1 - edge] as string,
  };
  notes.push({
    path: "priorityMap",
    reason: `the site's priorities are ${priorities.join(", ")}; mapped high → ${map.high}, medium → ${map.medium}, low → ${map.low} by rank`,
    confidence: 0.6,
    review: true,
  });
  return map;
}

// ── field ownership ──────────────────────────────────────────────────────────

const TRACKER_NAMES: Record<string, string> = {
  jira: "Jira",
  github: "GitHub",
  linear: "Linear",
  gitlab: "GitLab",
};

function proposeFieldOwner(snapshot: TrackerSnapshot, notes: SetupNote[]) {
  const { activity } = snapshot;
  const owners: Record<string, string> = {};
  if (activity.issues < 10) {
    notes.push({
      path: "fieldOwner",
      reason: `only ${activity.issues} issue(s) changed in the last ${activity.days} days, too few to tune ownership; defaults kept`,
      review: false,
    });
    return owners;
  }
  const people = (field: keyof typeof DEFAULT_FIELD_OWNERS) => activity.edits[field]?.people ?? 0;
  const seen = (field: keyof typeof DEFAULT_FIELD_OWNERS) =>
    activity.tracked === undefined || activity.tracked.includes(field);
  const tracker = TRACKER_NAMES[snapshot.provider] ?? snapshot.provider;
  if (seen("description") && people("description") === 0) {
    owners.description = "local";
    notes.push({
      path: "fieldOwner.description",
      reason: `nobody edited a description in ${tracker} across ${activity.issues} recently changed issues; ImpCom owns descriptions, which also avoids rich-text round-trip noise`,
      review: false,
    });
  }
  if (people("priority") > 0) {
    notes.push({
      path: "fieldOwner.priority",
      reason: `people set priority in ${tracker} (${people("priority")} edits), so it stays tracker-owned`,
      review: false,
    });
  }
  if (people("blockedBy") > 0) {
    notes.push({
      path: "fieldOwner.blockedBy",
      reason: `people link issues in ${tracker} (${people("blockedBy")} edits); ImpCom keeps dependencies and shows those as suggestions. Set blockedBy to "newest" to pull them instead`,
      review: true,
    });
  }
  return owners;
}

// ── defaults ─────────────────────────────────────────────────────────────────

function proposeDefaults(
  config: Record<string, unknown>,
  snapshot: TrackerSnapshot,
  notes: SetupNote[],
): void {
  const defaults = { ...((config.defaults as Record<string, string> | undefined) ?? {}) };
  const types = snapshot.issueTypes;
  if (!defaults.issueType && types.length > 0 && !types.some((t) => t.toLowerCase() === "task")) {
    const pick = types.find((t) => !/epic|sub-?task/i.test(t)) ?? types[0];
    if (pick) {
      defaults.issueType = pick;
      config.defaults = defaults;
      notes.push({
        path: "defaults.issueType",
        reason: `the project has no "Task" type; new issues will be "${pick}"`,
        review: true,
      });
    }
  }
  const hasBlocks = snapshot.linkTypes.some(
    (t) => t.name.toLowerCase() === "blocks" || /blocked by/i.test(`${t.inward} ${t.outward}`),
  );
  if (snapshot.linkTypes.length > 0 && !hasBlocks) {
    notes.push({
      path: "options.blocksLinkType",
      reason: `no "Blocks" link type (have: ${snapshot.linkTypes.map((t) => t.name).join(", ")}); dependencies will not sync unless you name one`,
      review: true,
    });
  }
}
