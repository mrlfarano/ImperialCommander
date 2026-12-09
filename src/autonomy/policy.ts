import { z } from "zod";
import type { Task } from "../schemas/index.js";

/**
 * The autonomy policy: the standing authorization `impcom run` and every executor read, so agents
 * know what they may do without asking (design: docs/research/2026-12-09-autonomous-delivery.md §3).
 *
 * It lives in project config under `autonomy`. The config schema keeps that key loose and this
 * module validates it, so a bad policy cannot reset the rest of the config to defaults. An invalid
 * policy is reported and treated as disabled: autonomy fails closed.
 */

export const EXECUTOR_KINDS = ["t3-code", "claude-code", "codex"] as const;
export const MERGE_RULES = ["on-green", "after-review", "never"] as const;
export const RELEASE_RULES = ["ask", "never"] as const;
export const ESCALATION_TRIGGERS = [
  "missing-secret",
  "merge-conflict-after-rebase",
  "ci-red-after-retries",
  "design-decision",
] as const;

export const DEFAULT_BRANCH_TEMPLATE = "ic/{tag}/{id}-{slug}";
const BRANCH_TOKENS = new Set(["tag", "id", "slug"]);

const executorSchema = z
  .object({
    kind: z.enum(EXECUTOR_KINDS).default("t3-code"),
    provider: z.string().min(1).optional(),
    model: z.string().min(1).optional(),
  })
  .strict();

const allowSchema = z
  .object({
    branch: z.boolean().default(true),
    commit: z.boolean().default(true),
    push: z.boolean().default(true),
    pullRequest: z.boolean().default(true),
    merge: z.enum(MERGE_RULES).default("after-review"),
    /** Publishing a release stays a person's decision. */
    release: z.enum(RELEASE_RULES).default("ask"),
  })
  .strict();

const gatesSchema = z
  .object({
    ci: z.enum(["required", "optional"]).default("required"),
    review: z.enum(["agent", "human", "none"]).default("agent"),
  })
  .strict();

const retrySchema = z
  .object({
    maxAttempts: z.number().int().min(1).max(10).default(3),
  })
  .strict();

const escalateSchema = z
  .object({
    /** Globs (and `file#field` for a single JSON field) whose change always needs a person. */
    paths: z
      .array(z.string().min(1))
      .default([".github/workflows/**", "package.json#version", ".launch/**"]),
    maxChangedLines: z.number().int().positive().default(1500),
    on: z.array(z.enum(ESCALATION_TRIGGERS)).default([...ESCALATION_TRIGGERS]),
  })
  .strict();

export const autonomyPolicySchema = z
  .object({
    enabled: z.boolean().default(false),
    /** Tags that run unattended. Empty means none. */
    tags: z.array(z.string().min(1)).default([]),
    maxParallel: z.number().int().min(1).max(16).default(1),
    executor: executorSchema.default({}),
    allow: allowSchema.default({}),
    gates: gatesSchema.default({}),
    retry: retrySchema.default({}),
    escalate: escalateSchema.default({}),
    branch: z
      .string()
      .min(1)
      .default(DEFAULT_BRANCH_TEMPLATE)
      .superRefine((template, ctx) => {
        for (const [, token] of template.matchAll(/\{([^}]*)\}/g)) {
          if (!BRANCH_TOKENS.has(token ?? "")) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              message: `unknown token {${token}}; use {tag}, {id} and {slug}`,
            });
          }
        }
        if (!template.includes("{id}")) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: "must contain {id}, so two tasks never share a branch",
          });
        }
      }),
  })
  .strict();

export type AutonomyPolicy = z.infer<typeof autonomyPolicySchema>;

export const DEFAULT_AUTONOMY_POLICY: AutonomyPolicy = autonomyPolicySchema.parse({});

export interface ParsedAutonomyPolicy {
  policy: AutonomyPolicy;
  /** One line per problem, as `path: message`. Non-empty means the policy is disabled. */
  errors: string[];
}

/** Validates the config's `autonomy` value. An invalid policy comes back disabled. */
export function parseAutonomyPolicy(raw: unknown): ParsedAutonomyPolicy {
  const parsed = autonomyPolicySchema.safeParse(raw ?? {});
  if (parsed.success) return { policy: parsed.data, errors: [] };
  return {
    policy: { ...DEFAULT_AUTONOMY_POLICY, enabled: false },
    errors: parsed.error.issues.map(
      (issue) =>
        `autonomy${issue.path.map((part) => `.${String(part)}`).join("")}: ${issue.message}`,
    ),
  };
}

/** Whether `impcom run` may pick up tasks of this tag. */
export function isTagEnabled(policy: AutonomyPolicy, tag: string): boolean {
  return policy.enabled && policy.tags.includes(tag);
}

/** The branch a task is delivered on, from the policy's template. */
export function branchFor(policy: AutonomyPolicy, tag: string, task: Pick<Task, "id" | "title">) {
  const values: Record<string, string> = {
    tag: refSafe(tag),
    id: refSafe(String(task.id)),
    slug: slugify(task.title),
  };
  return policy.branch.replaceAll(/\{(tag|id|slug)\}/g, (_, token: string) => values[token] ?? "");
}

const MAX_SLUG = 40;

/** Lowercase words joined by dashes, at most 40 characters, cut at a whole word. */
export function slugify(title: string): string {
  const full = title
    .toLowerCase()
    .normalize("NFKD")
    .replaceAll(/\p{Diacritic}/gu, "")
    .replaceAll(/[^a-z0-9]+/g, "-")
    .replaceAll(/^-+|-+$/g, "");
  if (full.length <= MAX_SLUG) return full || "task";
  const cut = full.slice(0, MAX_SLUG + 1);
  const lastDash = cut.lastIndexOf("-");
  // One long word: keep its first 40 characters rather than nothing.
  return lastDash > 0 ? cut.slice(0, lastDash) : full.slice(0, MAX_SLUG);
}

/** Characters git refuses in a ref component, replaced by dashes. */
function refSafe(value: string): string {
  return value.replaceAll(/[\s~^:?*[\\]+|\.\.|@\{/g, "-");
}
