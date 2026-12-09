# Imperial Commander

> Turn a product idea or spec into a living implementation plan, then work that plan from the terminal or an agent.

[![CI](https://github.com/mrlfarano/ImperialCommander/actions/workflows/ci.yml/badge.svg)](https://github.com/mrlfarano/ImperialCommander/actions/workflows/ci.yml)

**Site:** [mrlfarano.github.io/ImperialCommander](https://mrlfarano.github.io/ImperialCommander/) has a key-free quickstart, a worked release example, and help and contribution routes.

Imperial Commander is an AI-assisted task orchestration system for software projects. It helps you draft PRDs, check whether a spec is ready, parse it into implementation tasks, manage dependencies and status, and expose the same workflow through both a CLI and an MCP-compatible server.

It is designed around a local-first workflow: task data lives in readable JSON, commands are scriptable, and agent integrations call the same core logic as the CLI.

## What You Get

| Area | Commands |
| --- | --- |
| Project setup | `init`, `models`, `lang` |
| Spec workflow | `prd`, `check-spec`, `parse-spec` |
| Task loop | `list`, `show`, `next`, `set-status` |
| Planning tools | `add-task`, `expand`, `expand-all`, `analyze-complexity`, `research` |
| Organization | `add-tag`, `use-tag`, `move`, `add-dependency`, `validate-dependencies` |
| Reporting | `search`, `roadmap`, `export`, `generate`, `sync-readme`, `sync`, `table` |
| Automation | `autopilot`, `loop`, `watch`, `history`, `undo` |
| Agent surface | `impcom-mcp` |

`autopilot` and `loop` only plan for now. `autopilot` writes the TDD steps for the next task, and `loop` lists the tasks it would take, in dependency order. Neither runs work or changes a task's status. `impcom run` will replace them as the executor; see `docs/research/2026-12-09-autonomous-delivery.md`.

## Install

```bash
npm install -g imperial-commander
```

Then run:

```bash
impcom --help
```

You can also try it without a global install:

```bash
npx --package=imperial-commander impcom --help
```

## Quick Start

In your project folder, create a plan and record the first task. This workflow runs locally without an API key.

```bash
impcom init --minimal
impcom add-task --no-ai --title "Plan release" --description "Write the release checklist"
impcom next
```

The folder name becomes the project name. Minimal setup creates the configuration, runtime state, task directory and ignore entries. Use plain `impcom init` to include spec templates, project documentation and an example environment file. You can run it later to add those files.

### Bring an existing Task Master plan

```bash
impcom init --minimal --from-task-master --dry-run
impcom init --minimal --from-task-master
impcom list-tags
impcom --tag master next
```

The importer reads `.taskmaster/tasks/tasks.json`. Pass a path after `--from-task-master` for a legacy export. It accepts tagged stores, a top-level task array, or an object with a `tasks` array. It copies task and subtask IDs, dependencies, status and priority into a new Imperial Commander store. Extra task fields are retained under `metadata.taskMaster`. Valid numeric complexity scores with a subtask recommendation also populate native complexity.

Import validates every selected tag before scaffolding. Use `--import-tag feature` to bring over a single workstream and `impcom --tag feature next` to work on it. Duplicate IDs, broken dependencies, unsupported statuses and cycles produce errors so you can correct a copy of the input. The source is preserved, and an existing destination store blocks import. MCP clients can pass `minimal: true` and `fromTaskMaster: true` to `bootstrap` for the standard source path.

To feed the project into Hermes Kanban automatically, enable the integration at
init time:

```bash
impcom init \
  --name "My Project" \
  --description "What this project does" \
  --hermes-kanban \
  --hermes-kanban-board my-project
```

That writes `.imperial-commander/config.json` with `integrations.hermesKanban`
enabled. Subsequent task-store writes (`parse-spec`, `add-task`, status changes,
dependency edits, etc.) debounce into a one-way Imperial Commander → Hermes
Kanban sync. Imperial Commander remains the planning/source graph; Hermes Kanban
is the execution/tracking board.

Draft or validate a spec:

```bash
impcom prd --idea "Build a task orchestration CLI" --chain
impcom check-spec .imperial-commander/docs/<spec-file>.md
```

Parse the spec into tasks:

```bash
impcom parse-spec .imperial-commander/docs/<spec-file>.md --force
```

Work the plan:

```bash
impcom list
impcom next
impcom show 1
impcom set-status 1 in-progress
impcom set-status 1 done
```

## Everyday Commands

```bash
# Add and expand work
impcom add-task --title "Wire auth" --description "Add local auth flow"
impcom expand --id 1 --num 5

# Find and inspect tasks
impcom search auth
impcom roadmap
impcom board --view board

# Export or generate project artifacts
impcom export --format markdown --output tasks-report.md
impcom generate
impcom sync-readme
```

## Hermes Kanban sync

Imperial Commander can feed Hermes Kanban as a read model without replacing the
Imperial task store:

```bash
# One-shot sync of open tasks to an existing or new Kanban board
impcom sync \
  --provider hermes-kanban \
  --board my-project \
  --project-root "$PWD" \
  --write
```

The sync uses stable idempotency keys of the form
`imperial:<project-root>:<tag>:<task-id>`, so re-running it updates the mapping
without creating duplicate Kanban cards. Dependency edges are linked after cards
are ensured. Imported cards default to **unassigned**; pass `--assignee <profile>`
when you intentionally want Hermes workers to pick them up.

Scopes:

- `--scope open` (default for Hermes Kanban): pending/in-progress/review/deferred
  tasks only.
- `--scope ready`: open tasks whose dependencies are complete.
- `--scope all`: every task in the tag.

## T3 Code integration

[T3 Code](https://github.com/pingdotgg/t3code) can run Imperial Commander tasks as agent threads. There are two ways to connect them, and neither needs an API key.

**1. Let T3 agents use the plan (MCP).** Register `impcom-mcp` as a stdio MCP server in T3 Code (for example command `npx`, args `--package=imperial-commander impcom-mcp`). Agents in any thread can then call `next`, `show` and `set-status`. Tell them in your `AGENTS.md`: "call `next`, set it `in-progress`, do the work, set it `done`."

**2. Dispatch tasks to T3 threads.** This uses the documented `t3` CLI (`t3 thread start`), so run it on the machine that hosts T3 Code:

```bash
# Preview (default): shows what would launch, starts nothing
impcom sync --provider t3-code --project-root "$PWD"

# Launch one thread per ready task, each in its own worktree off main
impcom sync --provider t3-code --project-root "$PWD" --worktree main --write
```

`t3 thread start` launches a live agent, so the provider is deliberately conservative:

- It is a dry run unless you pass `--write`.
- Only never-started work is launched: `pending` tasks whose dependencies are all `done` (a cancelled dependency does not unblock). Tasks that are `in-progress`, `review` or `deferred` are never launched, whatever `--scope` says. An explicit `--dry-run` wins over `--write`.
- Each task gets one thread. The thread id (per tag) is stored in `.imperial-commander/sync-mappings.json`, and re-running never launches a second agent for the same task.
- The thread prompt carries the task description, details, test strategy and a `set-status` instruction, so the agent reports completion back through the CLI or MCP.
- Optional: `--t3-provider <id>` and `--t3-model <slug>` choose the agent, and `--t3-command <path>` (or `IMPCOM_T3_COMMAND`) points at the `t3` executable.

Sync is one-way: Imperial Commander stays the source of truth and does not poll T3 for status.

## Two-way tracker sync (in progress)

Tracker targets live under `integrations.trackers` in `.imperial-commander/config.json`. Each target names a provider (`jira`, `github`, `linear`, `gitlab`), maps ImpCom tags to a part of the tracker (a label, epic, project and so on), and gives env var *names* for credentials. Values never go in the config. **Jira, GitHub, Linear and GitLab all work**: title, description, status, priority and dependencies sync both ways. Design: `docs/research/2026-12-09-bidirectional-tracker-sync.md`.

```bash
impcom sync-setup jira --site https://acme.atlassian.net # inspect Jira read-only, propose a target
impcom sync-setup jira --site https://acme.atlassian.net --write  # save the proposal
impcom sync-setup jira --refresh                        # later: new statuses, new tags

impcom --tag auth-v2 sync --target jira-main            # show the plan, change nothing
impcom --tag auth-v2 sync --target jira-main --write    # apply it
impcom sync --target jira-main --all-tags --write       # every tag the target maps
impcom sync --target jira-main --direction push --write # push only (also: pull, both)
impcom sync --target jira-main --all-tags --write --watch --interval 5m   # keep syncing until Ctrl-C

impcom sync-status                                       # targets, links, conflicts, missing env
impcom --tag auth-v2 sync-resolve 12 --target jira-main --field title --take remote
impcom --tag auth-v2 sync-link 12 10042 --target jira-main --key ICM-7   # adopt an existing issue
impcom --tag auth-v2 sync-unlink 12 --target jira-main   # stop syncing; neither side changes
```

- `sync-setup` reads the tracker (projects, workflow statuses, priorities, link types, open epics, labels, and 30 days of edit history) and proposes the `integrations.trackers.<name>` block. It binds each tag to an epic or project whose name matches it, or else to a label; maps custom statuses such as "Ready for QA" → `review` with a confidence score; maps a non-standard priority scheme by rank; and makes `description` ImpCom-owned when nobody edits descriptions in the tracker. It prints the reason for each choice (⚠ marks the ones worth a look), a config diff and the first sync's dry-run plan. Nothing is saved without `--write`, and selectors you already set are never changed.
- `--watch` repeats the sync every `--interval` (default 5m, at least 30s) until Ctrl-C. A round that fails, for example on a rate limit, is reported, and the next round picks up where it stopped.
- Moving a task to another tag (`impcom move --to-tag`) takes its issue along on the next sync. ImpCom swaps the tag's label, and the epic, milestone, component or Linear project, to match the new tag's mapping, so no second issue is created. Moves the tracker cannot make, such as to another Jira project, GitHub repo, GitLab project or Linear team, leave the issue where it is, still linked to the task. A move to a tag the target does not sync detaches the issue and leaves it unchanged.
- Subtasks become child issues where the tracker has them: Jira sub-tasks (`options.subtaskIssueType` picks the type, otherwise the project's own sub-task type), GitHub sub-issues, and Linear sub-issues. Title, description and status sync both ways. A child that someone adds under a synced issue in Jira or Linear is imported as a new subtask. GitLab has no subtasks. In Jira, a tag mapped to an epic does not see sub-tasks in its searches, so edits made to them in Jira are not pulled.
- `sync-link` lets the issue's values win on the first sync by default; pass `--prefer local` to push the task's values instead.
- `sync-resolve --take local` keeps ImpCom's value, and the next sync pushes it. `--take remote` writes the tracker's value to the task right away.
- Jira specifics: set `site`, `project`, and `IMPCOM_JIRA_EMAIL` / `IMPCOM_JIRA_TOKEN` (or `auth.emailEnv` / `auth.tokenEnv`). Scoped API tokens go through Atlassian's API gateway automatically; `options.gateway: "site"` forces the site URL. `defaults.issueType` picks the issue type for new issues (default `Task`). Status changes follow your workflow's transitions: a status of the exact name if one exists (`statusMap` overrides the names), otherwise the closest status of the same category. Dependencies use the "Blocks" link type (`options.blocksLinkType` names another). Links people add in Jira show up as suggestions, because ImpCom owns dependencies by default (`fieldOwner: { "blockedBy": "newest" }` pulls them instead), and sync never removes a link to an issue it does not manage.
- Jira's search can lag a few seconds behind writes. Sync ignores a search result older than what it last saw, and after a crash it waits for a just-created issue to show up before creating another. `npm run test:live` runs the end-to-end checks against a sandbox project: set `IMPCOM_JIRA_LIVE_SITE`, `IMPCOM_JIRA_LIVE_PROJECT`, `IMPCOM_JIRA_EMAIL` and `IMPCOM_JIRA_TOKEN`. The issues it creates are deleted afterwards.
- GitHub specifics: set `repo` (`owner/name`) and `GITHUB_TOKEN` (or `auth.tokenEnv`), or `auth.useGhCli: true` to use `gh auth token`. A fine-grained token needs Issues read and write. Tags map to a label (`{ "label": "ic:master" }`), a milestone by title (`{ "milestone": "v1.0" }`), or another repo (`repo`). Status uses open/closed plus labels: `status:in-progress`, `status:review` and `status:deferred` on open issues, and closed as completed (done) or not planned (cancelled). Priority uses `priority:high|medium|low`. `statusMap` and `priorityMap` rename those labels, and ImpCom creates any that are missing. Labels people add are left alone. Dependencies use GitHub's "blocked by" relations. The task's marker is a hidden `<!-- impcom:sync-id=… -->` comment at the end of the body. To keep status on a Projects v2 board instead of in labels, set `options.status` to `{ "via": "project", "project": 12 }`. `owner` defaults to the repo's owner and `field` defaults to `Status`. Statuses map to the field's options by name (Todo, In Progress, In Review, Backlog, Done, Won't Do…), and `statusMap` names others. Done and cancelled also close the issue. A classic token needs the `project` scope. When GitHub's limit on creates (500 an hour) stops a sync, the rest waits for the next run and nothing is duplicated. Enterprise Server: set `options.apiUrl`.
- Linear specifics: set `team` (the team key, e.g. `ENG`) and `LINEAR_API_KEY` (or `auth.tokenEnv`). A personal API key or an OAuth token both work. Tags map to a label (`{ "label": "ic:master" }`), a project by name (`{ "project": "Checkout v2" }`), or another team (`team`). ImpCom creates a missing label on the team. Status follows the workflow state's type, so custom state names work without a `statusMap`. A started state named like review or QA counts as review, and `statusMap` overrides any of it. Priority is native: Urgent and High read as high, Medium as medium, Low as low, and ImpCom writes High, Medium and Low (`priorityMap` can pick Urgent). Dependencies use Linear's "blocks" relations. Each issue gets an attachment linking `https://impcom.local/task/<sync id>`, which is its marker. ImpCom also picks the issue's id, so a retried create never duplicates. Archived issues are pulled too. A closed issue Linear auto-archives stays done locally, while a trashed issue is treated as deleted. When the hourly limit (2,500 requests) stops a sync, the rest waits for the next run.
- GitLab specifics: set `project` (the path, e.g. `group/subgroup/app`) and `GITLAB_TOKEN` (or `auth.tokenEnv`), a token with the `api` scope. Self-managed: set `options.apiUrl` to `https://HOST/api/v4`. Tags map to a label (`{ "label": "ic::master" }`), a milestone by title (`{ "milestone": "v1.0" }`), or another project (`project`). Status uses opened/closed plus scoped labels: `status::in-progress`, `status::review` and `status::deferred` on open issues. Done is closed, and cancelled is closed with `status::cancelled`, because GitLab has no close reason. Priority uses `priority::high|medium|low`. `statusMap` and `priorityMap` rename those labels. ImpCom adds and removes its own labels explicitly, so this also works on Free, where scoped labels are plain labels, and labels people add are left alone. The task's marker is a hidden `<!-- impcom:sync-id=… -->` comment at the end of the description. Dependencies use "is blocked by" links, which need Premium. On Free, ImpCom adds a "relates to" link so people can see the relation, and keeps the blockers in a hidden `<!-- impcom:blocked-by=… -->` comment so they still sync. Set `options.blockingLinks: false` to use that mode on any tier. A moved issue counts as deleted. Pulls use keyset pagination. A rate limit that resets within a minute is waited out; a longer one stops the sync, and the next run resumes. `options.issueType` picks the type for new issues (default `issue`).
- The same commands are MCP tools: `sync` (with `target`, `allTags`, `direction`), `sync-setup`, `sync-status`, `sync-resolve`, `sync-link` and `sync-unlink`.

## Autonomous delivery (in progress)

The `autonomy` block in project config is the standing authorization: what agents may do on their own, so they don't stop to ask. It is off until you turn it on:

```json
"autonomy": {
  "enabled": true,
  "tags": ["tracker-sync"],
  "maxParallel": 2,
  "executor": { "kind": "t3-code", "provider": "claude", "model": "opus" },
  "allow": { "merge": "on-green", "release": "ask" },
  "gates": { "ci": "required", "review": "agent" },
  "retry": { "maxAttempts": 3 },
  "escalate": { "paths": [".github/workflows/**", "package.json#version"], "maxChangedLines": 1500 },
  "branch": "ic/{tag}/{id}-{slug}"
}
```

```bash
impcom autonomy show              # the effective policy, with defaults filled in
impcom autonomy install --dry-run # preview the section for AGENTS.md and CLAUDE.md
impcom autonomy install           # write it
```

- Defaults: `merge` is `after-review` (`on-green` or `never` are the alternatives), `release` is `ask`, CI is required, one task runs at a time, and red CI is retried 3 times. Agents escalate when a secret is missing, a conflict survives a rebase, CI stays red after the retries, or a design decision has no sensible default. They also escalate when a change touches a protected path or is too large.
- An invalid policy disables autonomy instead of resetting the rest of the config. `autonomy show` lists each problem.
- `autonomy install` writes a generated section between `<!-- impcom:autonomy:start -->` and `<!-- impcom:autonomy:end -->`. Codex and T3 read AGENTS.md and Claude Code reads CLAUDE.md, so every executor sees the permission. Re-running it replaces the section in place. A CLAUDE.md that imports `@AGENTS.md` is left alone.

## Task analysis (priority + complexity)

- Manual entry with `add-task --no-ai` uses your priority (medium by default) and leaves complexity unset.
- With an assessor, task creation records the assessed priority and complexity. An explicit priority overrides the assessment. The MCP host can supply sampling for prompt-based task generation.
- `analyze-complexity` re-assesses active tasks and writes `complexity` back onto
  them (useful for backfilling older stores). The separate `complexity-report`
  command and `complexity-report*.json` file have been removed; use `impcom table`
  for the roll-up view.
- `generate` now writes a single `tasks.generated.yaml` instead of per-task files.

## `impcom table`

Render a color-coded task table with a tracking dashboard:

```bash
impcom table                        # pretty table + footer
impcom table --status pending --sort complexity
impcom table --group-by priority
impcom table --min-complexity 7
impcom table --format markdown      # paste into a PR
impcom table --json                 # structured data
impcom table --watch                # live re-render on store change
```

Filters mirror `impcom search` (`--status`, `--priority`, `--ready`/`--blocked`,
`--has-subtasks`/`--no-subtasks`, `--query`, `--tag`/`--all-tags`, `--limit`),
plus `--min-complexity`, `--sort complexity`, `--group-by`, `--format`,
`--no-color`, and `--wide`.

## Live monitor (`impcom board`)

Run `impcom board` to start a local, read-only web monitor that shows the system
working through the task store in real time:

```bash
impcom board                        # start the monitor, prints the URL
impcom board --port 4399            # bind a fixed port
impcom board --read-only            # disable server-side writes (recommended)
impcom board --view board           # text summary instead of the server
impcom board --view graph           # dependency-graph summary
impcom board --json                 # structured board/graph data
```

The web view is built for glanceability — leave it open and watch progress:

- **Active now** hero surfaces in-progress tasks with a working indicator, and
  flips to a **stalled** state when nothing has moved for a few minutes.
- **Momentum strip** shows overall progress, active count, completions in the
  last 10 minutes, and a throughput sparkline.
- **Live updates** stream over Server-Sent Events and patch only the cards that
  changed, animating column transitions (honors `prefers-reduced-motion`).
- **Connection heartbeat** indicates whether the event stream is live, so a
  silently dropped connection is obvious.
- **Dark theme by default** with a persisted light toggle; terminal columns
  (done/deferred/cancelled) are dimmed to keep focus on the active frontier.

Raw `board`, `graph`, and `roadmap` JSON remain available at `/api/board`,
`/api/graph`, and `/api/roadmap`.

## Data Model

Imperial Commander stores tasks in a tag-keyed JSON task store. Each task can include:

- status: `pending`, `in-progress`, `review`, `done`, `deferred`, or `cancelled`
- priority: `high`, `medium`, or `low`
- dependencies and subtasks
- implementation details and test strategy
- metadata used by roadmap, history, sync, and reporting features

The file backend preserves non-target tags on write and validates task IDs, dependency references, statuses, and subtask structure.

## MCP Server

Build output includes an MCP-compatible server:

```bash
impcom-mcp
```

When installed as a package, the intended binaries are:

```bash
impcom
impcom-mcp
```

The MCP server exposes task commands as in-process tool wrappers with structured success/error envelopes. Tool loading supports lean, standard, all, and custom tool selections.

Set `IMPERIAL_PROJECT_ROOT` to an existing absolute project directory when the MCP client launches the server from another folder. Otherwise the server uses `CLAUDE_PROJECT_DIR` or its launch directory. The server rejects a tool call that supplies a different `projectRoot`. This setting selects the workspace. The client still needs filesystem permissions appropriate for explicit input and output paths.

`IMPERIAL_MCP_TOOLS=standard` includes `bootstrap` and `add-task`. A comma-separated list exposes only recognized tools and reports unknown names on stderr. `IMPERIAL_MCP_TIMEOUT` sets the timeout in seconds for each host sampling request (default 60, range 1–3600). Your client may also impose its own tool-call deadline.

New project configs set `global.telemetryEnabled` to false. AI operations can still return local token and cost estimates. See the [upstream configuration review](docs/task-master-configuration-review.md) for the scope of the checks and remaining gaps.

When the MCP host supports session sampling, AI-backed tools can use the host model instead of requiring separate provider credentials. That means Claude Code, Codex, or another capable MCP client can call `impcom-mcp` as a tool server and let commands such as `add-task --prompt`, `research`, `prd`, and `check-spec` use the active host session for inference.

Example Claude Code setup:

```bash
claude mcp add --transport stdio imperial-commander -- impcom-mcp
```

For regular terminal use outside an MCP host, configure models with:

```bash
impcom models --set-main gpt-4.1
```

API keys are read from environment variables such as `OPENAI_API_KEY`; secrets are never stored in project config.

## Development

Requirements:

- Node.js 22 or newer
- npm

Useful scripts:

```bash
npm install
npm run build
node dist/impcom.js --help
npm run dev -- --help
npm run lint
npm run typecheck
npm test
npm run build
```

Build output is written to `dist/` and intentionally ignored by git.

## Status

This repository currently contains a local-first implementation with offline-safe skeletons for cloud/team storage, notifications, and autonomous workflows. Hermes Kanban sync is a real local integration: Imperial Commander can create/update Kanban cards and dependency edges through the `hermes` CLI while preserving Imperial as the source task graph. Other third-party tracker providers still need production credentials and provider-specific adapters.
