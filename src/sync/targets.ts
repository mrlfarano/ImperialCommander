import { z } from "zod";
import { type EnvResolverOptions, resolveNamedSecret } from "../config/env-resolver.js";
import { TaskStatusSchema } from "../schemas/status.js";
import { TaskPrioritySchema } from "../schemas/task.js";
import type { SyncEngineOptions } from "./engine.js";
import { CANONICAL_FIELD_NAMES, type TagSelector } from "./tracker.js";

/**
 * Tracker targets: named connections under `integrations.trackers` in project config
 * (design doc 4.1, 4.8). Each target is validated on its own so a typo in one cannot invalidate
 * the whole config. Credentials are referenced by env var name; values never enter config.
 */

export const TRACKER_PROVIDERS = ["jira", "github", "linear", "gitlab"] as const;
export type TrackerProvider = (typeof TRACKER_PROVIDERS)[number];

/** Key in `tags` that maps every tag without its own entry to a label `ic-<tag>`. */
export const ANY_TAG = "*";

const nonEmpty = z.string().min(1);

const TagSelectorSchema = z
  .object({
    label: nonEmpty.optional(),
    epic: nonEmpty.optional(),
    project: nonEmpty.optional(),
    component: nonEmpty.optional(),
    milestone: nonEmpty.optional(),
    team: nonEmpty.optional(),
    repo: nonEmpty.optional(),
  })
  .strict();

const TrackerTargetSchema = z
  .object({
    provider: z.enum(TRACKER_PROVIDERS),
    enabled: z.boolean().default(true),
    /** Jira site URL, e.g. https://example.atlassian.net */
    site: z.string().url().optional(),
    /** GitHub "owner/repo". */
    repo: nonEmpty.optional(),
    /** Linear team key. */
    team: nonEmpty.optional(),
    /** Default Jira project key, or GitLab project path. */
    project: nonEmpty.optional(),
    auth: z
      .object({
        tokenEnv: nonEmpty.optional(),
        emailEnv: nonEmpty.optional(),
        useGhCli: z.boolean().optional(),
      })
      .strict()
      .default({}),
    /** Provider-specific defaults, e.g. { issueType: "Task" }. */
    defaults: z.record(z.string()).default({}),
    /** Tag name (or "*") to where that tag lives in the tracker. Unmapped tags do not sync. */
    tags: z.record(TagSelectorSchema).default({}),
    statusMap: z.record(TaskStatusSchema, nonEmpty).default({}),
    priorityMap: z.record(TaskPrioritySchema, nonEmpty).default({}),
    fieldOwner: z
      .record(z.enum(CANONICAL_FIELD_NAMES), z.enum(["local", "remote", "newest"]))
      .default({}),
    importRemote: z
      .union([
        z.boolean(),
        z.object({ default: z.boolean(), except: z.array(z.string()) }).strict(),
      ])
      .default({ default: true, except: ["master"] }),
    onRemoteDelete: z.enum(["cancel", "detach"]).default("cancel"),
    closeOnLocalDelete: z.boolean().default(true),
    direction: z.enum(["both", "push", "pull"]).default("both"),
    /** Push local changes automatically after each task write. */
    autoSync: z.boolean().default(false),
    /** Adapter-specific settings the core does not interpret. */
    options: z.record(z.unknown()).default({}),
  })
  .strict()
  .superRefine((target, ctx) => {
    const required: Record<TrackerProvider, keyof typeof target> = {
      jira: "site",
      github: "repo",
      linear: "team",
      gitlab: "project",
    };
    const field = required[target.provider];
    if (!target[field]) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [field],
        message: `${target.provider} targets need "${field}".`,
      });
    }
  });

export type TrackerTargetConfig = z.infer<typeof TrackerTargetSchema>;
export interface TrackerTarget extends TrackerTargetConfig {
  name: string;
}

export interface TargetError {
  name: string;
  message: string;
}

export function parseTrackerTargets(raw: Record<string, unknown> | undefined): {
  targets: TrackerTarget[];
  errors: TargetError[];
} {
  const targets: TrackerTarget[] = [];
  const errors: TargetError[] = [];
  for (const [name, value] of Object.entries(raw ?? {})) {
    const parsed = TrackerTargetSchema.safeParse(value);
    if (parsed.success) {
      targets.push({ name, ...parsed.data });
    } else {
      const issue = parsed.error.issues[0];
      const where = issue?.path.length ? `${issue.path.join(".")}: ` : "";
      errors.push({ name, message: `${where}${issue?.message ?? "invalid target"}` });
    }
  }
  return { targets, errors };
}

/** Where a tag lives in the target, or undefined if the tag is not synced with it. */
export function selectorForTag(target: TrackerTarget, tag: string): TagSelector | undefined {
  const explicit = target.tags[tag];
  if (explicit) return explicit;
  if (target.tags[ANY_TAG]) return { ...target.tags[ANY_TAG], label: tagLabel(tag) };
  return undefined;
}

/** The tags a target syncs, among those that exist: every tag with "*", else the mapped ones. */
export function tagsForTarget(target: TrackerTarget, existingTags: readonly string[]): string[] {
  if (target.tags[ANY_TAG]) return [...existingTags];
  return existingTags.filter((tag) => target.tags[tag] !== undefined);
}

/** Tracker-safe label for a tag: Jira labels cannot contain spaces. */
export function tagLabel(tag: string): string {
  const slug = tag
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return `ic-${slug || "tag"}`;
}

export function importRemoteFor(target: TrackerTarget, tag: string): boolean {
  const setting = target.importRemote;
  return typeof setting === "boolean" ? setting : setting.default && !setting.except.includes(tag);
}

/** The engine options a target implies for one tag (selector, policies). */
export function engineOptionsFor(
  target: TrackerTarget,
  tag: string,
): Pick<
  SyncEngineOptions,
  | "target"
  | "tag"
  | "fieldOwner"
  | "importRemote"
  | "onRemoteDelete"
  | "closeOnLocalDelete"
  | "direction"
  | "selectorForTag"
> & { selector: TagSelector | undefined } {
  return {
    target: target.name,
    tag,
    selector: selectorForTag(target, tag),
    fieldOwner: target.fieldOwner,
    importRemote: importRemoteFor(target, tag),
    onRemoteDelete: target.onRemoteDelete,
    closeOnLocalDelete: target.closeOnLocalDelete,
    direction: target.direction,
    selectorForTag: (other) => selectorForTag(target, other),
  };
}

const DEFAULT_TOKEN_ENV: Record<TrackerProvider, string> = {
  jira: "IMPCOM_JIRA_TOKEN",
  github: "GITHUB_TOKEN",
  linear: "LINEAR_API_KEY",
  gitlab: "GITLAB_TOKEN",
};

export interface TargetCredentials {
  token?: string;
  email?: string;
  /** Env var names that are needed but unset. Names only; never values. */
  missing: string[];
}

export function resolveTargetCredentials(
  target: TrackerTarget,
  env: EnvResolverOptions = {},
): TargetCredentials {
  const missing: string[] = [];
  const tokenEnv = target.auth.tokenEnv ?? DEFAULT_TOKEN_ENV[target.provider];
  const token = resolveNamedSecret(tokenEnv, env)?.value;
  // GitHub can fall back to `gh auth token`; the adapter does that, so a missing env is fine.
  if (!token && !(target.provider === "github" && target.auth.useGhCli)) {
    missing.push(tokenEnv);
  }

  let email: string | undefined;
  if (target.provider === "jira") {
    const emailEnv = target.auth.emailEnv ?? "IMPCOM_JIRA_EMAIL";
    email = resolveNamedSecret(emailEnv, env)?.value;
    if (!email) missing.push(emailEnv);
  }
  return { token, email, missing };
}
