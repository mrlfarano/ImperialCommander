# Bidirectional tracker sync (Jira, GitHub, Linear, GitLab)

Research and design notes. Date: 2026-12-09. Status: proposal, nothing built yet.

**Summary.** ImpCom can get real two-way sync by adding a provider-neutral sync engine. The engine does a field-level three-way merge against a stored base snapshot. Thin provider adapters only translate a common issue model to and from each tracker's API. Each ImpCom tag maps to a "scope selector" in the tracker (by default a label such as `ic:<tag>`, optionally an epic, project, milestone or team). The same selector tells the engine where to create issues and what to query on pull. Sync runs on demand with polling and no webhooks, because all four trackers need a public HTTPS endpoint to deliver webhooks.

---

## 1. Current state in this repo

| Area | What exists | Gap for bidirectional sync |
|---|---|---|
| `src/sync/adapters.ts` | `SyncAdapter { push(task), pull(), linkDependencies? }`. Real adapters exist only for `hermes-kanban` and `t3-code`. `jira`, `github`, `linear`, `gitlab` and `local` all fall back to `LocalSkeletonSyncAdapter`, which makes no API calls. | No common remote model, no update path, no status writeback. |
| `src/sync/sync.ts` | `runExternalSync` pushes every task in scope, then calls `pull()`. It only counts the items `pull()` returns. | Pulled data is never applied to tasks. |
| `sync-mappings.json` | `{provider, tag, taskId, externalId, url, lastSyncedAt}` | No base snapshot, no remote version or ETag, no tombstones, no pull cursor. |
| `src/schemas/task.ts` | `Task` has `metadata?: Record<string, unknown>`. Statuses are `pending, in-progress, review, done, deferred, cancelled`. Priorities are `high, medium, low`. | No per-task `updatedAt` and no stable id that survives a tag move. Only the tag records `metadata.updated`. |
| `src/storage/change-events.ts`, `src/history/audit-log.ts` | `onStorageChange` events with before/after stores. `history.json` is capped at 500 entries. | No `"sync"` event source, so writes made by sync would trigger auto-sync again (echo). |
| `src/sync/auto-sync.ts` | Debounced auto-sync for Hermes only | Not generic. |
| `src/config/config-manager.ts` | `integrations.hermesKanban` only | No tracker targets, tag maps, status maps or credentials. |

## 2. Prior art (what to copy)

| Tool | Direction | ID mapping | Change detection | Conflict policy | Scoping |
|---|---|---|---|---|---|
| git-bug bridges | Two-way | Remote id and URL kept as metadata on each operation | Op log. Ops that already carry a remote id are skipped. | No real merge | One bridge per target |
| Bugwarrior | Pull only | Per-service UDAs | Re-pull and diff | Remote wins, except `static_fields` (priority by default) | One config section per target, listed in `targets` |
| Task Master AI | Push only (to its own cloud) | Metadata *can* hold external ids, but nothing syncs them | n/a | n/a | Tags are separate task lists |
| TaskChampion | Multi-replica | UUID | Log of unsynced ops plus a base version | Rebase (OT), with timestamps as tiebreak | Whole replica |
| Exalate | Two-way, set per field | "Replica" message | Server events | Each side has an *incoming* script that decides what it accepts | Per connection |

Sources:
- git-bug: [export.go](https://raw.githubusercontent.com/git-bug/git-bug/master/bridge/github/export.go)
  - Echo skip: "ignore operations already existing in github (due to import or export)".
  - Durable id save: "saving its ID locally must not be interrupted, or the next export would make the same change again".
- Bugwarrior: [common configuration](https://bugwarrior.readthedocs.io/en/latest/common_configuration.html)
- Task Master AI: [CHANGELOG 0.43](https://app.unpkg.com/task-master-ai@0.43.1/files/CHANGELOG.md)
- TaskChampion: [sync model](https://gothenburgbitfactory.org/taskchampion/sync-model.html)
- Exalate: [incoming vs outgoing](https://docs.exalate.com/docs/exalate-outgoing-vs-incoming-sync)

**What to copy:**
- From git-bug:
  - Save the remote id as soon as a create succeeds.
  - Skip changes we wrote ourselves (echo suppression).
  - Leave unsupported changes "unexported" so a later run retries them.
- From Bugwarrior: one config section per target, and fields that each side owns ("static" fields).
- From Exalate: each side decides which fields it accepts.
- From TaskChampion: a stored base version. A full op log or OT is too much here, because the remote side is a SaaS tracker we don't control.

## 3. Provider capability matrix

| | Jira Cloud | GitHub Issues (+ Projects v2) | Linear | GitLab |
|---|---|---|---|---|
| Auth for a CLI | Email + API token via Basic auth ([doc](https://developer.atlassian.com/cloud/jira/platform/basic-auth-for-rest-apis/)). Scoped tokens go through `api.atlassian.com/ex/jira/{cloudId}` and expire after ≤1 year ([doc](https://support.atlassian.com/atlassian-account/docs/manage-api-tokens-for-your-atlassian-account/)). | PAT or the `gh` token. Projects v2 needs the `project` scope ([doc](https://docs.github.com/en/issues/planning-and-tracking-with-projects/automating-your-project/using-the-api-to-manage-projects)). | Personal API key, sent as `Authorization: <key>` ([doc](https://linear.app/developers/graphql)) | PAT ([doc](https://docs.gitlab.com/api/issues/)) |
| Status model | Per-project workflow. Status changes only through **transitions**. `statusCategory` (`new` / `indeterminate` / `done`) is the portable key. | `open`/`closed` + `state_reason` (`completed`, `not_planned`, …) ([doc](https://docs.github.com/en/rest/issues/issues)). Finer status needs a Projects v2 single-select field or labels. | Per-team workflow states, each with a `type` ([doc](https://linear.app/developers/filtering)) | `opened`/`closed` via `state_event`. Finer status via scoped labels. |
| Priority | Native, but names are set per site | Labels or a project field | Native int: 0 = none, 1–2 = urgent/high | Labels (`weight` is a paid feature) |
| Subtasks | Sub-task issue type, or the `parent` field | Sub-issues API (takes the internal **id**, not the number) ([doc](https://docs.github.com/en/rest/issues/sub-issues)) | parent/children | `issue_type=task` / work items |
| Dependencies | `issueLink` of type "Blocks" (admins can rename it, so resolve it at run time) | `dependencies/blocked_by` API ([doc](https://docs.github.com/en/rest/issues/issue-dependencies)) | Relation `blocks` | Issue links `blocks`/`is_blocked_by` ([doc](https://docs.gitlab.com/api/issue_links/)). Tier is unclear, so fall back to `relates_to`. |
| Tag → scope options | Project, epic, label, component | Repo, label, milestone, Project v2 | Team, project, label, cycle | Project, label, milestone, epic (paid) |
| Incremental pull | `/rest/api/3/search/jql` with `nextPageToken` (the old `/search` endpoint is removed) and `updated >= …` (minute precision, so query with a lookback) | `since` + `sort=updated`. ETag with `If-None-Match`: a 304 does not count against the primary rate limit ([doc](https://docs.github.com/en/rest/using-the-rest-api/best-practices-for-using-the-rest-api)). PRs show up as issues, so filter them out. | `updatedAt` filter, `includeArchived: true` | `updated_after` + keyset pagination |
| Webhooks from a local CLI | Need public HTTPS with a CA-signed cert. Dynamic hooks need OAuth/Connect and expire after 30 days ([doc](https://developer.atlassian.com/cloud/jira/platform/webhooks/)). | Possible through a relay (`gh webhook forward`, smee) | Need a "publicly accessible HTTPS, non-localhost URL", and only admins can create them ([doc](https://linear.app/developers/webhooks)) | Need a public URL |
| Rate limits | Token traffic: burst limits of 100 GET/POST and 50 PUT/DELETE per second, plus **per-issue writes of 20 per 2 s and 100 per 30 s**. Honor `Retry-After` ([doc](https://developer.atlassian.com/cloud/jira/platform/rate-limiting/)). | 5,000/h. Content creation is capped at about 80/min and **500/h** ([doc](https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api)). | API key: 2,500 req/h and 3M complexity points/h. Linear discourages polling ([doc](https://linear.app/developers/rate-limiting)). | Issue updates: 1,200/min |
| Body format | **ADF** in v3 (lossy round trip with Markdown) | Markdown | Markdown | Markdown |
| Remote idempotency marker | Deterministic label + entity property. Plain REST cannot query properties with JQL, so look up by label. ([doc](https://developer.atlassian.com/cloud/jira/platform/jira-entity-properties/)) | Hidden HTML comment in the body (+ label) | **Attachment URL**: idempotent per issue, and `attachmentsForURL` can look it up ([doc](https://linear.app/developers/attachments)) | Hidden HTML comment in the description |

## 4. Recommended architecture

```
                ┌──────────────── impcom sync ────────────────┐
 tasks.json ──► │  SyncEngine (provider-neutral)              │
 (per tag)      │   1 load tag tasks + bindings + cursor      │
                │   2 pull changed remote issues (selector)   │
                │   3 three-way merge per field               │
                │   4 create / import / close / tombstone     │
                │   5 reconcile deps + subtasks               │
                │   6 write base snapshot, cursor (atomic)    │
                └──────────────┬──────────────────────────────┘
                               │ RemoteIssue (common model)
          ┌──────────┬─────────┼──────────┬────────────┬───────────┐
       JiraAdapter GitHub   LinearAdapter GitLab   HermesKanban  T3Code
                   Adapter             Adapter    (push-only)  (push-only)
```

### 4.1 Tags → scope selectors

A **target** is one connection: provider, credentials and a default location. Its `tags` map sends each ImpCom tag to a **scope selector**. The same selector serves both directions:
- **Push:** where to create the issue, and which label, epic or milestone to apply.
- **Pull:** the query that defines which remote issues belong to this tag.

The default selector is a label `ic:<tag>`, because it works the same way in all four trackers and needs no admin rights. Use stronger selectors when the team already has structure:

```jsonc
// .imperial-commander/config.json  (proposed)
"integrations": {
  "trackers": {
    "jira-main": {
      "provider": "jira",
      "site": "https://example.atlassian.net",
      "auth": { "emailEnv": "IMPCOM_JIRA_EMAIL", "tokenEnv": "IMPCOM_JIRA_TOKEN" },
      "defaults": { "project": "ICM", "issueType": "Task" },
      "tags": {
        "master":   { "label": "ic-master" },
        "auth-v2":  { "epic": "ICM-120" },            // children of an epic
        "mobile":   { "project": "MOB", "component": "ios" }
      },
      "statusMap":   { "review": "In Review", "deferred": "Backlog" },
      "fieldOwner":  {               // defaults from §6; setup agent may tune per target
        "title": "newest", "description": "newest", "status": "newest",
        "priority": "remote", "assignee": "remote",
        "details": "local", "testStrategy": "local", "subtasks": "local", "dependencies": "local"
      },
      "importRemote": { "default": true, "except": ["master"] },   // new remote issues in scope become tasks
      "closeOnLocalDelete": true
    },
    "gh": {
      "provider": "github",
      "repo": "org/repo",
      "auth": { "tokenEnv": "GITHUB_TOKEN", "useGhCli": true },
      "tags": { "master": { "label": "ic:master" }, "release-1": { "milestone": "v1.0" } },
      "status": { "via": "project", "project": 12, "field": "Status" }   // or "labels"
    },
    "linear": { "provider": "linear", "team": "ENG", "tags": { "master": { "project": "Imperial" } } }
  }
}
```

**Choosing the selector automatically.** The label is the fallback, not a blind default. When a tag has no explicit selector, setup (§4.11) looks at the tracker and picks the strongest match, in this order:

1. **The tracker already has a matching container.** An epic, milestone, Linear project or cycle, GitLab epic, or Projects v2 board whose name fuzzy-matches the tag name or the tag description: `auth-v2` matches the epic "Auth v2", and `release-1` matches the milestone "v1.0 release". Bind to that container.
2. **The tag is about one large deliverable** (judged from its tasks and description, e.g. a feature spec imported via `parse-spec`) and the user can create issues in that project. Propose **creating** an epic, Linear project or milestone for it.
3. **The tag is long-lived or a catch-all** (`master`, `backlog`, `bugs`). Use a label (`ic-<tag>`) in the default project.
4. **The tag looks like a separate product area** that already has its own project or repo (e.g. `mobile` and a Jira project `MOB`). Bind to that project.

Every inferred selector appears in the dry-run plan with the reason it was chosen ("matched epic ICM-120 'Auth v2' (score 0.91)"). Nothing is created remotely until the plan is applied. If no candidate scores above a threshold, the engine falls back to a label and says so. Inference runs once per tag. After that the selector is saved in config, so a later rename on either side can't silently re-route issues.

Rules:
- A tag may be bound to **several** targets (for example Jira for the PM and Hermes for execution). Each binding is independent.
- Moving a task to another tag (`task.moved`) moves its remote issue to the new tag's selector: relabel, re-parent to a different epic, or move it to another project or repo if the provider allows.
- A remote issue that gains a tag's label or epic is imported into that tag. A remote issue that leaves every mapped scope is detached (tombstoned), not deleted.
- `impcom tags` can show each tag's bound targets.

*Implementation note (tracker-sync 18, part 1):* tag moves are handled in the engine, plus a new optional adapter hook `moveScope(ref, from, to)`.
- **Where it happens.** The new tag's run, when it finds the task with no binding of its own but an active binding of the same target under another tag. It resolves the old tag's selector (new engine option `selectorForTag`, which `engineOptionsFor` fills from the target), calls `moveScope`, and moves the binding to the new tag. The base is kept, so edits keep merging. This happens before the marker lookup, so a tracker that lists the issue under both tags still ends up with one binding.
- **Before that.** The old tag's run records `moved` and leaves the issue alone. If the target does not sync the new tag, the old tag's run detaches the binding (tombstone) and leaves the issue as it is.
- **Adapters.**
  - Jira: swap the label, set or clear `parent` (epic), swap the component.
  - GitHub and GitLab: swap the label, set or clear the milestone.
  - Linear: swap the label, set or clear the project.
  - A move across Jira projects, GitHub repos, GitLab projects or Linear teams throws `UnsupportedOperationError`. The engine then moves only the binding and says the issue keeps its old scope.
- **Not done.** A remote issue that a person moves out of every mapped scope (e.g. removes the label) is not detected: an incremental pull filtered by scope cannot see it leave. It stays bound, and edits to it are still pushed.

### 4.2 Stable identity

- Add `metadata.syncId` (a UUID) to each task. It is created the first time the task is bound and survives renumbering and tag moves. Task ids are only unique within a tag.
- **Remote marker** built from `syncId` (short form `ic-<8 hex>`):

| Provider | Marker |
|---|---|
| Jira | Label `ic-<id>` + entity property `impcom.sync` = `{syncId, tag, baseHash}` |
| GitHub, GitLab | `<!-- impcom:sync-id=<uuid> -->` at the end of the body |
| Linear | Attachment with URL `https://impcom.local/task/<uuid>` (http scheme to be safe) |

- If a create times out or returns a 5xx, look up the marker **before** retrying. This closes the duplicate-on-crash gap that git-bug has.

### 4.3 Sync state v2 (supersedes `sync-mappings.json`)

> **Implementation note (src/sync/state.ts):** v2 lives in a new file, `sync-state.json`. The v1 `sync-mappings.json` is read once to seed bindings (target = provider name, `base: null`, no `syncId`) and is never written by v2 code. A separate file means the old writer cannot overwrite v2 data during the transition. A corrupt v2 file raises `SyncStateError` instead of being treated as empty, because forgetting the bindings would create duplicate issues. Field comparison uses `hashFields` in `src/sync/fields.ts`, which ignores line endings, trailing spaces, blocker order and `nativeStatus`.

```ts
interface SyncStateV2 {
  version: 2;
  cursors: Record<string /* target:tag */, { since?: string; etag?: string; nextPageToken?: string }>;
  bindings: Binding[];
}
interface Binding {
  target: string; provider: SyncProviderName; tag: string;
  taskId: string; syncId: string;
  externalId: string; externalKey?: string; url?: string;   // GitHub: id + number; Jira: id + key
  remoteVersion?: string;          // remote updated timestamp or ETag seen at last sync
  base: CanonicalFields;           // snapshot of the merged values at last sync
  baseHash: string;                // hash of normalized base, absorbs Markdown<->ADF noise
  state: "active" | "pending-create" | "tombstoned";
  conflicts?: FieldConflict[];
  lastSyncedAt: string;
}
type CanonicalFields = {
  title: string; description: string; status: TaskStatus; nativeStatus?: string;
  priority: TaskPriority | null; parent?: string; blockedBy: string[];  // syncIds
};
```

- Migrate v1 rows into `bindings` with an empty `base`. The first run then treats each mapped task as "remote unknown, local wins once".
- Write the state file atomically (temp file + rename) after **every** remote create. Write it again at the end of the run.

### 4.4 Adapter interface v2

Adapters stay simple. All merge and conflict logic lives in the engine.

```ts
interface TrackerAdapter {
  provider: SyncProviderName;
  capabilities: {
    pull: boolean; update: boolean;               // false for hermes/t3 shims
    statuses: "workflow" | "open-closed";
    priority: "native" | "label" | "none";
    subtasks: boolean; dependencies: boolean; comments: boolean;
  };
  resolveScope(selector: TagSelector): Promise<ResolvedScope>;   // validate, cache workflow/link types
  listChanged(scope: ResolvedScope, cursor: Cursor): AsyncIterable<RemoteIssue>;
  findByMarker(scope: ResolvedScope, syncId: string): Promise<RemoteIssue | undefined>;
  create(scope: ResolvedScope, draft: RemoteDraft): Promise<RemoteIssue>;
  update(ref: RemoteRef, patch: Partial<CanonicalFields>): Promise<RemoteIssue>;   // incl. status via transitions
  setRelations?(ref: RemoteRef, rel: { parent?: RemoteRef | null; blockedBy: RemoteRef[] }): Promise<void>;
  close(ref: RemoteRef, reason: "done" | "cancelled"): Promise<RemoteIssue>;
  listComments?(ref: RemoteRef, since?: string): Promise<RemoteComment[]>;
  addComment?(ref: RemoteRef, markdown: string): Promise<void>;
}
interface RemoteIssue extends CanonicalFields {
  externalId: string; externalKey?: string; url: string;
  updatedAt: string; version: string; archived: boolean; syncId?: string;
}
```

The current `SyncAdapter` (`push` / `pull`) stays as a thin shim, so Hermes Kanban and T3 Code keep working as push-only targets (`capabilities.pull = false`).

### 4.5 Merge algorithm (per binding, per field)

Notation: `L` = local value, `R` = remote value, `B` = base value. Values are normalized before comparing: trimmed Markdown, ADF converted to Markdown, sorted lists.

| L vs B | R vs B | Action |
|---|---|---|
| same | same | nothing |
| changed | same | push L |
| same | changed | apply R locally |
| changed | changed, L == R | accept, update base |
| changed | changed, L ≠ R | **conflict**: (1) field owner from `fieldOwner` wins; else (2) last writer wins by `task.updatedAt` vs remote `updatedAt`, if `conflictPolicy: "lww"`; else (3) record the conflict, skip the field and report it |

Other cases:
- **Unbound local task in scope:** write a `pending-create` binding → `findByMarker` → `create` → bind and flush state.
- **Unbound remote issue in scope:** if `importRemote` is on, create a task in the tag with the next id, then write the marker back to the remote issue.
- **Local task deleted:** close the remote issue (`not_planned` / cancelled transition) and tombstone the binding. Never hard-delete remote issues.
- **Remote issue deleted, archived or out of scope:** set the local task to `cancelled` (configurable: `onRemoteDelete: cancel | detach`) and tombstone the binding.
- **Echo suppression:**
  - After each write, set `base` = the written value and `remoteVersion` = the response's `updatedAt`. The next pull then sees R == B.
  - Local writes made by sync use a new `StorageChangeEvent.source = "sync"`, and auto-sync ignores events from that source.
- **Dependencies and subtasks:** run them in a second pass, after every task has an external ref. Compare the sets of syncIds and only add or remove links that differ.

This needs a per-task `updatedAt`. Add it as an optional field that the repository sets on create and update. It is only needed for the last-writer-wins fallback; the base snapshot does the main change detection.

### 4.6 Field mapping defaults

**Status.** Local statuses are `pending, in-progress, review, done, deferred, cancelled`.

| Local | Jira (fallback by `statusCategory`) | GitHub | Linear state `type` | GitLab |
|---|---|---|---|---|
| pending | `new` | open (+ `status:todo`) | unstarted | opened + `workflow::todo` |
| deferred | `new` (map to "Backlog" if it exists) | open + `status:deferred` | backlog | opened + `workflow::deferred` |
| in-progress | `indeterminate` | open + Project "In Progress" | started | opened + `workflow::doing` |
| review | `indeterminate` ("In Review" if it exists) | open + "In Review" | started (state named *Review*) | opened + `workflow::review` |
| done | `done` | closed / `completed` | completed | closed |
| cancelled | `done` ("Won't Do" if it exists) | closed / `not_planned` | canceled | closed + `workflow::cancelled` |

- On pull, store `nativeStatus` and map back through the reverse `statusMap`. If two local statuses share the same remote value, keep the current local status when the remote value is unchanged.
- **Jira:** the adapter reads `GET /issue/{key}/transitions`, picks a transition whose `to` status matches the target status (or its category), and walks several hops if needed. If no path exists, it records a conflict instead of failing the whole run.

**Priority:**

| Local | Jira | Linear | GitHub / GitLab |
|---|---|---|---|
| high | Highest / High | 1 / 2 | label `priority:high` |
| medium | Medium | 3 | label `priority:medium` |
| low | Low / Lowest | 4 | label `priority:low` |
| (none) | — | 0 → keep local | — |

**Body.**
- `description` syncs in both directions.
- `details` and `testStrategy` are pushed into a fenced, generated section (`## Implementation details` / `## Test strategy` between `<!-- impcom:begin -->` / `<!-- impcom:end -->` markers).
- By default those two sections are locally owned, so remote edits inside the generated block are ignored. Remote edits outside it update `description`.
- Jira needs a Markdown↔ADF step. Use `marklassian` (MD→ADF, built on `@atlaskit/adf-schema`) and `adf-to-md` (ADF→MD, which drops mentions and panels). Compare hashes of the *normalized* text so a lossy round trip is not seen as a change.

**Subtasks.**
- Phase 1: render them as a checklist in the body (push only).
- Phase 3: map them to native children (Jira sub-task / `parent`, GitHub sub-issues, Linear children, GitLab tasks) when `capabilities.subtasks` is true.

*Implementation note (tracker-sync 18, part 2):* when the adapter reports `capabilities.subtasks`, the engine syncs each subtask as its own binding keyed `"<taskId>.<subtaskId>"`. The subtask's sync id lives in its `metadata.syncId`. Subtask issues are created after every task, with `RemoteDraft.parentRef` naming the task's issue. A subtask whose task has no issue yet waits for a later run. Only title, description and status merge, because subtasks have no priority and their dependencies point at siblings. Pulled values are written into the parent's `subtasks` without touching its `updatedAt`. A remote child (`RemoteIssue.parentRef`) of a synced task's issue is imported as a new subtask of that task. Blockers that point at subtask issues are dropped on both sides. Adapters:
- Jira creates a sub-task issue type, `options.subtaskIssueType` or the project's first `subtask: true` type, with `parent`. It reads `parent` back on sub-task issue types only, so epic membership is never taken for a parent.
- Linear sets `parentId` and reads `parent`.
- GitHub creates the issue, then calls `POST …/issues/{parent}/sub_issues`. A refusal leaves the issue standing on its own. A 404 or 410 switches the call off for the rest of the run. GitHub does not read parents back, so a sub-issue a person adds imports as a task.
- GitLab stays at `subtasks: false`: its child "tasks" are a separate work item type that REST does not create.

Known limits:
- A Jira tag scoped to an epic (`parent = EPIC`) does not list sub-tasks, so remote edits to them are not pulled there. Pushes still work.
- Moving a subtask to another parent after create is not synced.

**Dependencies.** `blockedBy` maps to Jira "Blocks" links, GitHub `blocked_by`, Linear `blocks` relations, and GitLab `is_blocked_by` (falling back to `relates_to` + a body note).

### 4.7 Change detection and cadence

- **On demand:** `impcom sync --target jira-main [--tag auth-v2 | --all-tags] [--direction both|push|pull]`. Dry-run is the default and prints the plan (creates, updates, imports, conflicts). `--write` applies it.
- **Pull queries:**

| Provider | Query |
|---|---|
| Jira | `project = X AND labels = "ic-master" AND updated >= "<cursor − 2 min>" ORDER BY updated ASC, key ASC`, run on `/search/jql`. Dedupe on (key, updated) because JQL only has minute precision. |
| GitHub | `GET /repos/:r/issues?labels=ic:master&state=all&since=<cursor>&sort=updated` with `If-None-Match`. Skip items that have `pull_request`. |
| Linear | `issues(filter: { project: {...}, updatedAt: { gt: cursor } }, includeArchived: true)` |
| GitLab | `GET /projects/:id/issues?labels=ic:master&updated_after=<cursor>&order_by=updated_at` with keyset pagination |

*Implementation note (tracker-sync 10):* `src/sync/jira/adapter.ts` implements the pull side.
- **Search.** It uses `GET /rest/api/3/search/jql` with `nextPageToken` paging, 100 issues per page, and asks for the `impcom.sync` property on each issue. The cursor goes back 2 minutes, is floored to the minute, and is written in the account's profile time zone, because JQL reads dates in that zone.
- **Duplicates.** Within one listing, an issue is yielded once per (key, updated). Issues the lookback lists again across runs are left to the three-way merge, which treats them as unchanged. Filtering them out by timestamp would drop edits that reached Jira's index late.
- **Selectors.** `label`, `epic` (as `parent =`), `project` (or the target's default project) and `component` are supported. `resolveScope` checks that the project and epic exist.
- **Markers.** `findByMarker` searches the label `ic-<8 hex>` across the whole site, so it still finds an issue moved to another project. A full syncId in the property is preferred over a match on the label alone.
- **Values.** Status maps through `statusMap`, then well-known names (Backlog, In Review, Won't Do…), then the status category. Priority maps through `priorityMap`, then well-known names. Descriptions go from ADF to Markdown with a small built-in converter (`src/sync/jira/adf.ts`) instead of a dependency.
- **Not yet.** Push and dependencies are unsupported until tasks 11 and 12, so the adapter is not registered yet.

*Implementation note (tracker-sync 14):* Jira's `/search/jql` is eventually consistent: a search can miss a new issue, or return an issue as it was before a write, for a few seconds. Reads by key are current. Three changes follow:
- **Stale pulls are ignored.** `TrackerAdapter.isStaleVersion(seen, known)` lets the engine skip a listed issue whose version (Jira's `updated`) is older than the one the last sync recorded. Without it, a pull right after a push would see the old title, treat it as a remote edit, and undo the push. Remote edits that reach the index late are still caught, because the cursor looks back 2 minutes.
- **Crash recovery waits for the index.** `findByMarker` takes `createdAfter`. When the unfinished create is less than 2 minutes old, the Jira adapter searches again after 1, 2, 4 and 8 s before saying the issue does not exist. Otherwise, a restart right after a crash would miss the issue and create a duplicate.
- **Refused creates are not searched for.** A 4xx from the create (except 408, 409 and 429) becomes `RemoteRejectedError`, and the engine skips the marker search and its waits, because nothing was created.

`reconcileIssues` would not help here: it needs the issue ids, which a crashed run never recorded, and it is capped at 50. The live suite (`test/live/jira.live.test.ts`, run with `npm run test:live` and the `IMPCOM_JIRA_LIVE_*` variables) checks the round trip, the settled no-op run, a pull of a Jira edit and transition, a local close through the workflow, and crash recovery against a real project.

*Implementation note (tracker-sync 11):* the Jira adapter now pushes, and is a built-in in the registry (loaded lazily; a test override no longer erases it).
- **Create.** One `POST /issue` carries the marker label, the tag's label, the epic as `parent`, the component, the ADF description (`marklassian`, pinned) and the mapped priority. So even a create that times out is findable by label. The `impcom.sync` property holds `{syncId}`; the tag and baseHash from the original sketch are left out, because the local state already has them.
- **Status.** It moves by transitions toward the status name (`statusMap`, else Backlog / In Review / Won't Do…), else any status of the category. It can step through an intermediate category, up to 4 hops, and fills a required resolution. A workflow that offers no path raises `JiraTransitionError` for that task only.
- **Priority.** If Jira rejects priority because it is not on the project's screens, the adapter stops sending it.
- **Lossy round trips.** The engine gained an optional `roundTrip` hook. If a pulled description equals the base or the local value after Markdown → ADF → Markdown, it is not an edit. The base also keeps the tracker's `nativeStatus`. If the issue still sits on that same Jira status, a lossy status mapping (review stored as "In Progress") is not read as a remote change.
- **Contract suite.** `runTrackerContract` runs against the Jira adapter over the fake REST API. The archived-issue case is skipped because Jira search never returns archived issues; a deleted issue surfaces as `RemoteNotFoundError` on update instead.

*Implementation note (tracker-sync 12):* Jira dependencies are "Blocks" issue links. The link type is found at run time from `/issueLinkType`: `options.blocksLinkType` if set, else the type named Blocks, else one whose labels mention "blocked by". Without one, `capabilities.dependencies` turns off for the run, so missing links are not read as "every blocker was removed in Jira".
- **Reading.** Follows the type's labels. On issue X, a blocker sits on the side labelled "is blocked by" (usually `inwardIssue`).
- **Creating.** Atlassian's docs disagree about which POST field is the link's source, so the adapter checks: after the first link of each run it reads the blocked issue back. If the link landed reversed, it deletes it, posts it the other way and remembers that. Tests run against both behaviours, and the read-back is also how task 14's sandbox run will confirm it on real Jira.
- **Engine.** Adapters may report blockers as `blockedByExternalIds` (the tracker's own ids); the engine maps them to sync ids through its bindings. `setRelations` gets `isManaged`, so an adapter never deletes a link to an issue ImpCom does not sync, which a local task could not express.

- **Background:** generalize `auto-sync.ts` from Hermes-only to "push on local change" for every target with `autoSync: true`. It already debounces per (project, tag). Add an optional `impcom sync --watch --interval 5m` for polling pulls.

*Implementation note (tracker-sync 18, part 1):* `impcom sync --target X --watch [--interval 5m]` runs the target, waits, and repeats until Ctrl-C (`watchTargetSync` in `src/commands/tracker-sync.ts`). The interval is at least 30 s. A failed round is reported and the next one retries, so a rate-limit stop does not end the watch; the engine resumes where it stopped. The MCP `sync` tool does not take `watch`, because a tool call must return.
- **Webhooks:** out of scope for a local CLI. Revisit only with a hosted relay.

### 4.8 Auth and secrets

- Reuse `src/config/env-resolver.ts`. The config stores **env var names**, never token values.
- Jira: email + API token. Prefer a scoped token through the `api.atlassian.com/ex/jira/{cloudId}` gateway, and fall back to the site URL.
- GitHub: `GITHUB_TOKEN`, or `gh auth token` when `useGhCli` is set. Check for the `project` scope only when status is stored via a Project.
- Linear: an API key. GitLab: a PAT.
- An optional `impcom auth tracker <target>` can store tokens in the existing 0600 credentials file (`src/cloud/credentials.ts`).

### 4.9 Rate limiting

Each adapter gets a request scheduler:
- serial writes (GitHub advises it);
- a token bucket per provider limit;
- `Retry-After` honored on 429, with exponential backoff and jitter (Atlassian: start around 2 s, factor 0.7–1.3, about 4 tries);
- a Jira per-issue write limiter (20 per 2 s).

A first push of a large tag to GitHub can hit the 500 creates/hour cap. The run must stop cleanly, keep its `pending-create` bindings, and resume on the next invocation.

*Implementation note (tracker-sync 15):* `src/sync/github/` adds the GitHub adapter (REST, API version 2026-03-10, `options.apiVersion` overrides it).
- **Limits.** Writes share one bucket: 1 per second and 80 per minute, serial. A 403 that says "secondary rate limit", a 403 with `x-ratelimit-remaining: 0`, or a 429 becomes a retryable 429 carrying the wait: Retry-After, else `x-ratelimit-reset`, else GitHub's 60 s. With the scheduler's new `giveUpOverMaxDelay`, a wait longer than 60 s (the hourly create cap) is not waited out. It becomes `RateLimitError`, and the **engine now stops the run** on it. Unfinished creates stay `pending-create`, the cursor stays put, and the next run resumes. Each create carries its marker, so a resumed create cannot duplicate.
- **Pull.** `GET /repos/:r/issues?state=all&sort=updated&direction=asc&since=` with the label and milestone filters, paged by Link header. Pull requests are skipped. `since` is inclusive and read from the database, so there is no lookback. The first page's ETag is saved in the cursor with the `since` it belongs to (new optional adapter hook `pullCursor()`), so an unchanged listing costs a free 304. Blockers are fetched only for issues whose `issue_dependencies_summary` reports any.
- **Markers.** `findByMarker` scans this account's 100 newest issues first. That listing is consistent, so a create from a crashed run is found at once. It then falls back to the search API, which is indexed and can lag, for older or adopted issues.
- **Labels.** Status and priority labels are replaced, never appended: other labels on the issue are kept, and missing ones are created first. `discover()` reports milestones as containers, and the proposer now binds tags to milestones as it does to epics. Issue events cannot see body edits, so the snapshot says which fields it tracks (`activity.tracked`), and setup leaves description ownership alone.
- **Projects v2 status.** This is set under `options.status` (`{ via: "project", project, owner?, field? }`) rather than a top-level `status` key, so the core target schema stays provider-neutral. It uses GraphQL:
  - the project and field are looked up once, organization first, then user;
  - writes use `addProjectV2ItemById`, which is idempotent, then `updateProjectV2ItemFieldValue`;
  - statuses map to options through `statusMap`, else well-known names, and done/cancelled also close the issue;
  - on pull, every project item is read. Items cannot be ordered by time, and a card move is not guaranteed to touch the issue's `updated_at`. Items updated since the cursor that the issue listing missed are fetched and yielded. The version is the later of the issue's time and the item's time, so a card move registers as a change even when the issue listing answers 304;
  - a status the board has no option for is put on the board without an option. The base's `nativeStatus` keeps it from flipping back.

*Implementation note (tracker-sync 16):* `src/sync/linear/` adds the Linear adapter (GraphQL at `https://api.linear.app/graphql`). A personal key goes in `Authorization` as is, and an OAuth token (`lin_oauth_…`) as Bearer.
- **Identity.** ImpCom picks each issue's id itself. `issueCreate` accepts a caller's UUID v4, and ImpCom derives it from `sha256(target, syncId)`. A create first reads `issue(id)`, so a retry after a crash or a lost reply returns the existing issue and never makes a second one. Reads by id are consistent, so there is no search lag to wait out. The marker attachment (`https://impcom.local/task/<syncId>`, unique per URL and issue) comes second, for people and for issues ImpCom adopts. `findByMarker` tries the id, then `attachmentsForURL`. If the attachment is refused, the issue still syncs. An id whose issue is in the trash cannot be reused, so a task re-created after a delete gets a random id and is found by its attachment.
- **Status.** Status comes from the state's `type`: triage and unstarted are pending, backlog is deferred, started is in-progress (or review when the name says review/QA/verify), completed is done, and canceled and duplicate are cancelled. `statusMap` names win. Writes move to the first state of the right type by position. A state that already means the wanted status is kept ("In QA" stays when the status is review). `discover()` reports what each state maps to (new optional `statuses[].maps`), and the proposer only suggests `statusMap` entries where that differs. Linear teams need none.
- **Pull.** `issues(filter: { team, labels.some.name, project, updatedAt.gte }, includeArchived: true, orderBy: updatedAt)`, 50 per page. Trashed issues, and open issues someone archived, are reported as archived. Linear auto-archives *closed* issues after a while; those keep their done or cancelled status and are not tombstoned.
- **Selectors.** `team` (defaults to the target's), `label` (a team label, else a workspace label, else created on the team at first create) and `project` by name. `discover()` reports open projects as containers marked `deliverable` (new optional flag), so setup binds a tag to a matching project the way it binds to an epic or milestone.
- **Dependencies.** `blocks` relations: "A blocks B" is `issueRelationCreate { issueId: A, relatedIssueId: B, type: blocks }`, and B's blockers are its `inverseRelations` of type `blocks`. Relations to issues ImpCom does not sync are kept.
- **Limits.** 2,500 requests an hour per key. A rate-limited reply (HTTP 429 or 400 with `RATELIMITED`) is retried after Retry-After, else `X-RateLimit-Requests-Reset` (epoch ms), else 60 s. A wait over 60 s becomes `RateLimitError`, and the engine stops and resumes next run. Mutations are not repeated after a dropped connection; the id check covers a create whose reply was lost.
- **Activity.** `discover()` reads the history of up to 50 issues updated in the last 30 days. Entries by the key's own user count as ImpCom's. History records description edits, so ownership tuning sees all five fields.

*Implementation note (tracker-sync 17):* `src/sync/gitlab/` adds the GitLab adapter (REST v4, `PRIVATE-TOKEN`; `options.apiUrl` for self-managed).
- **Pull.** `GET /projects/:path/issues?pagination=keyset&order_by=updated_at&sort=asc&updated_after=` with the label and milestone filters. The adapter always follows the `Link` header, so instances older than 18.3, which have no keyset pagination for issues and page by offset, work too. `updated_after` is inclusive. Blockers come from each issue's links, one request per issue.
- **Status.** Opened/closed plus `status::*` labels. GitLab has no close reason, so cancelled is closed with `status::cancelled`, and a reopened issue that kept that label reads as pending. Labels change through `add_labels`/`remove_labels`, never by replacing the list, so labels people add meanwhile survive. The adapter removes the old label itself and does not rely on scoped-label exclusivity, which is Premium-only.
- **Markers.** The hidden comment `<!-- impcom:sync-id=… -->` in the description. `findByMarker` checks the account's 100 newest issues (`scope=created_by_me`), then `search` over titles and descriptions. Reads come from the database, so there is no index lag. GitLab has no caller-chosen id (only `iid`, which needs owner rights), so the scan is the duplicate guard, as on GitHub.
- **Dependencies.** `is_blocked_by` links (`POST …/links` with `target_project_id` as the path, plus `target_issue_iid`). Blocking links are Premium. The docs do not say what Free does with `link_type: blocks`, so the adapter handles both possible answers:
  - the link is stored as `relates_to`, so the reply's `link_type` differs from the one asked for;
  - the request is refused (400, 403 or 422).
  Either way the run switches to the fallback. It adds a `relates_to` link so people can see the relation, and keeps blocker ids in `<!-- impcom:blocked-by=… -->` in the description. On read, blockers are the union of `is_blocked_by` links and the marker, so a tier change in either direction loses nothing. GitLab allows one link per pair of issues, so a blocker already joined by a `relates_to` link (from the fallback, or made by a person) stays in the marker instead of failing the call. `options.blockingLinks: false` forces the fallback. `relates_to` links are never removed: the adapter cannot tell ImpCom's from people's.
- **Moved issues.** A moved issue is closed with `moved_to_id` set, and is reported as archived. GitLab deletes issues outright, so a deleted issue is a 404 and becomes `RemoteNotFoundError`.
- **Limits.** Writes are serial, at most 5 per second and 150 per minute, below GitLab.com's 200 issue creations a minute. A 429 waits for Retry-After, else `RateLimit-Reset` (epoch seconds), else 60 s. Application limits such as issue creation answer 429 with no headers and reset after a minute. A longer wait becomes `RateLimitError`, and the engine stops the run and resumes on the next one.
- **Activity.** `discover()` reads the state and label events of up to 20 issues updated in the last 30 days. Those events cover status and priority only, so `activity.tracked` says so.

*Implementation note (tracker-sync 9):* `src/sync/http/scheduler.ts` holds the shared `RequestScheduler` (serial writes, global and per-key sliding windows, 429/503 retries with Retry-After or 2 s × 2ⁿ × 0.7–1.3 backoff, 4 retries, at most 60 s per wait) and `RateLimitError`. `src/sync/jira/client.ts` adds the Jira client. It uses Basic auth. Its `gateway` option is `auto` by default: look up the cloudId from `/_edge/tenant_info` (or take `options.cloudId`), probe `/rest/api/3/myself` through the gateway, and fall back to the site URL on 401/403/404. Writes per issue are limited to 20 per 2 s and 100 per 30 s. A 429 that is still failing after the retries becomes `RateLimitError`. Only GETs are repeated after a dropped connection.

### 4.10 CLI and MCP surface

- `impcom sync` (extended): `--target`, `--tag`, `--all-tags`, `--direction`, `--dry-run` / `--write`, `--json`.
- `impcom sync status [--target]`: bindings per tag, last sync time, pending creates, conflicts.
- `impcom sync resolve <taskId> --field status --take local|remote`.
- `impcom sync link <taskId> <externalKey>` adopts an existing issue. `impcom sync unlink <taskId>` removes a binding.
- MCP tools: `sync` (plan / apply) and `sync-status`, so agents can pull status before choosing `next`.

### 4.11 Agent-driven setup

Setup is a guided process that an agent can run from start to finish. It works as `impcom sync setup <provider>` in the CLI and as an MCP tool `sync-setup`. It runs in two steps:

**Step 1 — discover (read-only).** The adapter's `discover()` returns a snapshot of the tracker:
- projects, teams or repos the token can see;
- per project, the workflow statuses with their categories, available transitions, priority names, issue types, issue link types, and existing labels, epics and milestones;
- a sample of recent issue activity: who changed which fields, and how often.

**Step 2 — propose (AI plus rules), then confirm.** The agent turns the snapshot into a proposed `integrations.trackers.<name>` block:
- **Tag selectors:** using the inference order in §4.1.
- **`statusMap`:** rules first (`statusCategory`, Linear state `type`), then the existing AI service maps custom names, e.g. "Ready for QA" → `review` and "Won't Fix" → `cancelled`. Each mapping includes a confidence score, and anything below the threshold is flagged for a human.
- **`priorityMap`:** from the site's priority scheme.
- **`fieldOwner`:** starts from the defaults in §6, then adjusts using the activity sample:
  - If remote edits to priority are frequent, priority stays remote.
  - If nobody edits descriptions remotely, description becomes local-owned, which avoids ADF round-trip noise in Jira.
  - If status changes come almost entirely from ImpCom agents, status ownership can stay "newest" without risk.

The proposal is shown as a config diff plus a dry-run sync plan. It is saved only after the user (or the calling agent, when the user has allowed it) confirms. Setup never creates remote projects; it only creates epics, labels or milestones that the user approved in the plan.

Setup is idempotent. Re-running it later (`impcom sync setup --refresh`) finds new workflow statuses or renamed epics and proposes a diff without touching existing bindings.

*Implementation note (tracker-sync 13):* the command is `impcom sync-setup <provider>` (hyphenated like `sync-status`), and the MCP tool is `sync-setup`. `TrackerAdapter.discover()` is optional; the Jira adapter reads `/project/search`, `/project/{key}/statuses`, `/priority/search`, `/issueLinkType`, `/label`, open epics by JQL, and the changelog of up to 50 issues updated in the last 30 days. A changelog entry counts as ImpCom's when its author is the sync account, otherwise as a person's. The proposer (`src/sync/setup/propose.ts`) is rules only and deterministic: name similarity (bigram Dice, or 0.85 when every tag word is in the name) against a 0.75 threshold, status-name rules checked against the Jira category, and rank order for priorities. Choices below the confidence bar are marked for review instead of being sent to the AI service. When setup runs through MCP, the calling agent is the one that reviews those items with the user, so the CLI needs no AI key. Existing tag selectors and `statusMap` entries are never replaced, so `--refresh` only adds. Setup never writes to the tracker; labels appear when the first `sync --write` creates issues.

### 4.12 Testing

- **In-memory `FakeTrackerAdapter`**, plus one shared **contract test suite** that every adapter must pass. The suite covers create, update, the status round trip, marker lookup, pagination, and archived issues.
- **Engine tests** for the merge table: none, local-only, remote-only, both-same, both-different, deleted on each side, tag move, crash after create (duplicate prevention).
- **Recorded HTTP fixtures** with `msw` (fits Vitest) for each adapter's request and response mapping. Add an opt-in live smoke test per provider that runs against a sandbox project.

## 5. Phased plan

| Phase | Scope | Exit criteria |
|---|---|---|
| **0. Foundation** | `metadata.syncId`, optional `updatedAt`, sync state v2 + migration, `SyncEngine` with `FakeTrackerAdapter`, `source: "sync"` echo suppression, `integrations.trackers` config with tag selectors, dry-run plan output, Hermes/T3 behind the shim | Existing Hermes/T3 tests pass. Merge-table tests pass. |
| **1. Jira core** | Auth, `discover()` + `sync setup` (selector inference, AI status mapping, owner defaults), label/epic/project selectors, create + update title/description/status/priority, transitions, ADF conversion, markers, pull via `/search/jql`, conflicts + `sync status` / `resolve` | Two-way round trip against a sandbox Jira project with no duplicates after a forced crash |
| **2. GitHub + Linear, then GitLab** | Adapters against the same contract suite. GitHub status via labels first, Projects v2 optional. | All adapters pass the contract suite. Status maps are documented. |
| **3. Structure** | Dependencies, native subtasks/parent, import of new remote issues, tag moves, deletions/tombstones, generic auto-sync + `--watch` | Moving a task between tags changes the remote label/epic. Deleted items are tombstoned and never re-created. |
| **4. Extras** | Comments (one-way first), assignee mapping, OAuth 3LO for Jira, an optional webhook relay | As needed |

## 6. Decisions (2026-12-09)

1. **Tag selector: smart, with a label as fallback.** Setup picks an existing epic, milestone or project when one matches, proposes creating one for a deliverable-sized tag, and uses a label for catch-all tags (§4.1). Every choice is explained in the dry run and saved once chosen.
2. **Field owners: an agent configures them, starting from these defaults.** The rule of thumb: the side where a field's "real" decision is made owns it.

   | Field | Owner | Why |
   |---|---|---|
   | `title`, `description` | newest edit wins | Both humans (in the tracker) and agents (in ImpCom) edit them |
   | `status` | newest edit wins | PMs move cards and agents mark work done. Both are legitimate, and every change is in `history.json`, so `impcom undo` can revert it |
   | `priority` | remote | Prioritization is a PM and tracker activity |
   | `assignee` | remote | People are managed in the tracker. ImpCom has no assignee field yet |
   | `details`, `testStrategy`, `subtasks` | local | Generated implementation detail. Pushed into a read-only section of the issue body |
   | `dependencies` | local | The task graph is ImpCom's job. Links that people add remotely are reported in `sync status` as suggestions, not applied |
   | comments | both directions, append-only | Appends can't conflict |

   The setup agent (§4.11) tunes these per target from observed activity and records why. Users can override any field.
3. **Import remote-only issues: yes.** On by default for each target; off for the catch-all `master` tag, so an unfiltered project doesn't flood it. New tasks land in the tag whose selector matched.
4. **No `blocked` status.** "Blocked" is derived from unfinished dependencies. On push, adapters can show it as a `blocked` label or flag where the tracker supports one. On pull, a remote "Blocked" status maps to the nearest local status (usually `in-progress` or `pending`) and the native name is kept in `nativeStatus`.

## 7. Unresolved / to verify before building

- **Jira** (checked 2026-12-09 against Atlassian's docs; `npm run test:live` confirms each point on a real site and writes a report):
  - ~~Removal date of `/rest/api/3/search`.~~ **Settled:** it is gone and answers 410 with "migrate to /rest/api/3/search/jql" (CHANGE-2046). ImpCom only uses `/search/jql`.
  - ~~JQL `updated` precision and time zone.~~ **Settled by the JQL docs:** dates are `yyyy-MM-dd HH:mm` (minutes) in the searching user's profile time zone, which the pull cursor already follows. The live suite checks that the minute floor matches and the next minute does not.
  - ~~Entity properties in JQL.~~ **Settled:** only properties indexed by a Connect `jiraEntityProperties` or Forge `jira:entityProperty` module can be searched. A property set over plain REST cannot, so the marker label stays the lookup key and the property is a tie-breaker.
  - ~~Scoped tokens on the site URL.~~ **Settled:** Atlassian's KB says scoped tokens must use `https://api.atlassian.com/ex/jira/{cloudId}`, and the site URL gives 401. Basic auth (email:token) works through the gateway. This matches the client's `auto` mode: gateway first, then the site URL for classic tokens.
  - **New: search is eventually consistent.** `/search/jql` gives no read-after-write consistency ([search and reconcile](https://developer.atlassian.com/cloud/jira/platform/search-and-reconcile/)). See the tracker-sync 14 note in §4.7 for how ImpCom copes.
  - Changelog bulkfetch (`POST /rest/api/3/changelog/bulkfetch`) is marked experimental. Setup uses `expand=changelog` on `/search/jql` instead. The live suite records whether bulkfetch answers.
  - Transitions and Blocks-link direction are checked at run time (a direction read-back, workflow walking), and the live suite exercises both.
- **GitHub:** ~~general-availability status of the dependencies API~~ **settled:** documented without a preview label under API version 2026-03-10 (`GET/POST /issues/{n}/dependencies/blocked_by`, `DELETE …/blocked_by/{issue_id}`, by issue id rather than number). Still open: sub-issue limits, and fine-grained PAT support for user-owned Projects v2. **New:** the create/update issue body now accepts a native `status` (Backlog, Todo, In progress, In review), which may replace status labels once its semantics are documented.
- **Linear:** ~~state `type` values, priority labels, relation types~~ **settled from the published schema (2026-12-09):** state types are triage, backlog, unstarted, started, completed, canceled and duplicate. Priority is 0 none, 1 Urgent, 2 High, 3 Medium (Normal in some UIs) and 4 Low. Relation types are blocks, duplicate, related and similar. `IssueCreateInput.id` takes a caller's UUID v4. Still open: whether non-http attachment URLs are accepted. ImpCom uses https, so it does not depend on the answer.
- **GitLab:** ~~the tier needed for `blocks` links and scoped labels~~ **settled from GitLab's docs (2026-12-09):** both are Premium. Still undocumented: what Free does with `link_type: blocks`. The adapter handles both a silent `relates_to` and a refusal (tracker-sync 17 note).
- **Not researched:** the official Linear↔GitHub/Jira sync behavior (the docs pages returned stubs) and Unito's conflict rules.
