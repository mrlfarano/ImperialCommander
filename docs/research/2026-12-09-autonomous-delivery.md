# Autonomous delivery: ImpCom picks up, ships and lands its own tasks

Design notes. Date: 2026-12-09. Status: proposal. Work plan: ImpCom tag `autonomy`.

**Summary.** ImpCom becomes a dispatcher. It picks the next ready task, gives it to a coding agent on its own branch, and lets git and CI act as the gate: PR, checks, automated review, merge. A merge marks the task done and unblocks the next one. People are involved only by exception. Agents stop asking "should I continue?" because the permission is written down once, in a committed policy, and every executor reads it.

## 1. Where ImpCom is today

| Piece | State |
|---|---|
| `impcom next` | Picks the first pending task by priority whose dependencies are all done. This is the right primitive. |
| `impcom autopilot`, `impcom loop` | **Stubs.** They write a plan to a log and then call `setTaskStatus(..., "done")` without doing any work. Running them on a real tag marks the whole tag done falsely. |
| `sync --provider t3-code` | A real executor launch: `t3 thread start --worktree <base>` with one thread per ready task. The prompt ends with `impcom set-status <id> done`. No branch, PR or merge handling, and nothing picks up the next task when a thread finishes. |
| Statuses | `pending`, `in-progress`, `review`, `done`, `deferred` and `cancelled` already cover a PR lifecycle. |
| CI | `.github/workflows/ci.yml` runs lint, typecheck, test and build on every PR. npm publishing only happens on a GitHub release, so merging to `main` is low risk. |

## 2. Model

```
            ┌─────────────── impcom run (reconcile loop) ───────────────┐
 tasks.json │ 1 reconcile in-flight tasks against their PRs             │
 + policy   │ 2 dispatch ready tasks (deps merged) up to maxParallel    │
            │ 3 escalate what policy says a human must decide           │
            └──────┬───────────────────────┬───────────────────┬────────┘
                   │ executor contract      │ gh (PR gateway)   │ escalation
             ┌─────▼─────┐           ┌──────▼──────┐     ┌──────▼───────┐
             │ T3 Code / │  push PR  │ GitHub PR   │     │ PR comment / │
             │ Claude    ├──────────►│ CI + review │     │ issue / Jira │
             │ Code / …  │           │ auto-merge  │     │ (via sync)   │
             └───────────┘           └─────────────┘     └──────────────┘
```

Each task moves through this lifecycle. It is stored in the existing statuses plus `metadata.delivery`:

| Status | Meaning | `metadata.delivery` |
|---|---|---|
| `pending` | Ready once dependencies are **merged** | — |
| `in-progress` | Claimed. A branch and worktree exist and an executor is running. | `branch`, `worktree`, `executor`, `threadId`, `attempt` |
| `review` | PR open, CI and review running | `prNumber`, `prUrl`, `headSha` |
| `done` | PR merged | `mergedSha`, `mergedAt` |
| any + `escalation` | Waiting on a person. Skipped by dispatch until cleared. | `escalation: { reason, askedAt, channel }` |

A dependency counts as satisfied only when it is merged. That keeps PRs from stacking: each PR is cut from a `main` that already contains its prerequisites. It costs some parallelism, which is fine for a first version.

## 3. Standing authorization (why agents stop asking)

Agents ask because nothing tells them the action is pre-approved. The fix is a policy that is written once and read by every executor:

```jsonc
// project config: "autonomy"
"autonomy": {
  "enabled": true,
  "tags": ["tracker-sync"],                 // which tags run unattended
  "maxParallel": 2,
  "executor": { "kind": "t3-code", "provider": "claude", "model": "opus" },
  "allow": { "branch": true, "commit": true, "push": true, "pullRequest": true,
             "merge": "on-green",          // "on-green" | "after-review" | "never"
             "release": "ask" },           // publishing stays a human decision
  "gates": { "ci": "required", "review": "agent" },
  "retry": { "maxAttempts": 3 },
  "escalate": {                              // stop and ask only for these
    "paths": [".github/workflows/**", "package.json#version", ".launch/**"],
    "maxChangedLines": 1500,
    "on": ["missing-secret", "merge-conflict-after-rebase", "ci-red-after-retries", "design-decision"]
  },
  "branch": "ic/{tag}/{id}-{slug}"
}
```

`impcom autonomy install` writes a short generated section into `AGENTS.md` and `CLAUDE.md` ("Standing authorization: for tasks dispatched by `impcom run`, branch, commit, push, open a PR, and do not ask to continue…"). Claude Code, Codex and T3 threads load those files on their own, so the permission reaches every executor without anyone repeating it.

*Implementation note (autonomy 2):*
- `src/autonomy/policy.ts` validates the policy with zod. Every field has a default, and unknown keys are rejected.
- The defaults are conservative:
  - `enabled: false`, with no tags and `maxParallel: 1`;
  - `merge: "after-review"`;
  - `release: "ask"`, where the only other value is `"never"`, so publishing can never be automatic.
- The config schema keeps `autonomy` as `unknown`, as it does `integrations.trackers`. An invalid policy is reported, as `path: message`, and treated as disabled. It never resets the rest of the config.
- The branch template accepts only `{tag}`, `{id}` and `{slug}`, and must contain `{id}`. `slugify` cuts at a whole word within 40 characters.
- `impcom autonomy install` writes the section between `<!-- impcom:autonomy:start/end -->` markers in AGENTS.md and CLAUDE.md. It creates missing files and replaces an existing section in place. It skips a CLAUDE.md that imports `@AGENTS.md`, and refuses to write from an invalid policy.
- `impcom autonomy show` prints the effective policy.
- Both commands are also MCP tools: `autonomy-show` and `autonomy-install`.

## 4. Executor contract

The dispatch prompt is generated from the task (title, details, test strategy, design doc references) plus these fixed rules:

1. Work only in the given worktree and branch.
2. Write tests first.
3. Run `lint`, `typecheck`, `test` and `build` until they are green.
4. Commit with a conventional message and the trailer `ImpCom-Task: <tag>/<id>`.
5. Push, then open a PR whose body contains the marker `<!-- impcom:task=<tag>/<id> -->` and the design reference.
6. Run `impcom set-status <id> review`.
7. **Never ask the user to continue.** If truly blocked (a missing secret, a decision with no sensible default), run `impcom escalate <id> --reason "…"` and stop.

Executors to support:
- **T3 Code** (exists): `t3 thread start --worktree`.
- **Claude Code headless:** `claude -p` in a worktree.
- **Codex:** `codex exec`.
- **Later, a GitHub Actions executor** for fully unattended runs.

## 5. `impcom run` (replaces the autopilot and loop stubs)

Each pass is idempotent and safe to run from cron, from a daemon (`--watch`) or once (`--once`). It has three steps.

**Step 1 — reconcile.** For every `in-progress` or `review` task, look up its PR by marker through `gh`:

| PR state | Action |
|---|---|
| merged | Set the task `done`, delete the branch and worktree, unblock dependents |
| closed, not merged | Set the task `pending` and raise an escalation |
| checks red | Re-dispatch to the same executor with the failing log, and increment `attempt`. Escalate when `attempt > maxAttempts`. |
| checks green + gates passed | `gh pr merge --squash --auto` when `allow.merge` permits |
| executor gone with no PR | Re-dispatch once, then escalate |

**Step 2 — dispatch.**
- Select ready tasks: `pending`, no escalation, dependencies merged, tag enabled.
- Fill up to `maxParallel`, preferring tasks that unblock the most dependents (critical path).
- For each task: create the worktree and branch off the latest `main`, launch the executor, and record the delivery metadata.

**Step 3 — escalate.** Post open questions to one channel: a PR comment for a task with a PR, a GitHub issue for one without, and later a Jira comment through tracker sync. `impcom escalations` lists them. Answering one clears it, and the next pass picks the task up again.

**Review gate.**
- Before merge, run an automated review agent (code review at medium effort) on the PR diff.
- Findings go back to the executor as a fix round.
- A clean review counts as the "agent" gate.
- Branch protection on `main` requires CI.

**Rollout.**
- When every task in a tag is `done`, ImpCom opens a release PR (changelog plus version bump).
- Publishing follows `allow.release`: by default a person clicks release.

**Safety.**
- Kill switches: `autonomy.enabled: false` and `impcom run --stop`.
- Daily caps on tasks and cost (from telemetry).
- Never force-push `main`.
- Protected paths always escalate.
- An audit trail through `history.json`, PRs and commit trailers.

## 6. How it ties into tracker sync

- Tracker sync brings work **in**: a Jira, GitHub, Linear or GitLab issue becomes an ImpCom task in the right tag.
- Autonomy ships it **out**.
- Statuses flow back through sync (`in-progress` → `review` → `done`), so a PM watching the Jira board sees the PR land without anyone updating the ticket.
- Escalations can be posted as tracker comments.

## 7. Until `impcom run` exists

The coding session follows the same contract by hand:
1. `impcom next`.
2. Branch `ic/<tag>/<id>-<slug>`.
3. Build with TDD, then PR, CI, merge on green.
4. `set-status done`, then `next` again.
5. Escalate only real blockers.

The project memory records this as standing feedback.

*Implementation note (autonomy 1):* `autopilot` and `loop` are now plan-only. `autopilot` records a `planned` run in `.imperial/autopilot-state.json`. `loop` simulates its picks on an in-memory copy with `selectNextTask`, so a dependent task appears after its blocker, and it logs `planned iteration=…` lines. Neither command changes a task's status. `--dry-run` is still accepted, but it has no effect. Both commands print a note pointing at `impcom run`.
