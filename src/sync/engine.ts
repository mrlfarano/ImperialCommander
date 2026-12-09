import { randomUUID } from "node:crypto";
import type { Subtask, Task, TaskPriority } from "../schemas/index.js";
import type { TaskRepository } from "../storage/repository.js";
import { hashFields, taskToCanonical } from "./fields.js";
import { RateLimitError } from "./http/scheduler.js";
import { getSyncId } from "./identity.js";
import { DEFAULT_FIELD_OWNERS, type FieldOwner, fieldEquals, mergeFields } from "./merge.js";
import { type Binding, type SyncState, cursorKey, setCursor, upsertBinding } from "./state.js";
import {
  CANONICAL_FIELD_NAMES,
  type CanonicalFieldName,
  type CanonicalFields,
  type RemoteIssue,
  RemoteNotFoundError,
  RemoteRejectedError,
  type ResolvedScope,
  type TagSelector,
  type TrackerAdapter,
  UnsupportedOperationError,
} from "./tracker.js";

/**
 * Provider-neutral two-way sync of one ImpCom tag with one tracker target (design doc 4.5).
 *
 * Order of a run:
 * 1. Load the tag's tasks and give each a syncId.
 * 2. Pull issues changed since the cursor.
 * 3. Per task: create (with a recorded intent, so a crash cannot duplicate), or three-way merge.
 * 4. Local deletions: close the remote issue and tombstone the binding. A task that moved to
 *    another tag keeps its issue: that tag's run re-scopes it (or this one detaches it).
 * 5. Remote-only issues: import them as tasks.
 * 3b. Subtasks, when the tracker has native children: each is its own issue under its task's.
 * 6. Relations (blockers) once every task has a remote ref.
 * 7. Advance the cursor only if nothing failed, so no remote change is skipped.
 */

export type SyncDirection = "both" | "push" | "pull";

export interface SyncEngineOptions {
  /** Configured target name, e.g. "jira-main". */
  target: string;
  tag: string;
  selector: TagSelector;
  adapter: TrackerAdapter;
  repository: TaskRepository;
  state: SyncState;
  fieldOwner?: Partial<Record<CanonicalFieldName, FieldOwner>>;
  /** Import issues that exist only in the tracker. Default true. */
  importRemote?: boolean;
  /** What happens to the task when its issue is deleted or archived. Default "cancel". */
  onRemoteDelete?: "cancel" | "detach";
  /** Close the issue when its task is deleted locally. Default true. */
  closeOnLocalDelete?: boolean;
  /**
   * Where another tag lives in this target, or undefined when the target does not sync it. Lets a
   * task that moved between tags take its issue along instead of getting a second one.
   */
  selectorForTag?: (tag: string) => TagSelector | undefined;
  direction?: SyncDirection;
  /** Plan only: no tracker writes, no task writes, no state writes. */
  dryRun?: boolean;
  /** Saves state. Called after every create so a crash never forgets an issue. */
  persist?: (state: SyncState) => Promise<void>;
  now?: () => string;
  generateSyncId?: () => string;
}

export type SyncAction =
  | "create"
  | "adopt"
  | "push"
  | "pull"
  | "import"
  | "close"
  | "tombstone"
  | "conflict"
  | "suggestion"
  | "relations"
  | "moved"
  | "error";

export interface SyncPlanItem {
  action: SyncAction;
  taskId?: string;
  externalKey?: string;
  fields?: string[];
  detail?: string;
}

export interface SyncEngineResult {
  state: SyncState;
  plan: SyncPlanItem[];
  dryRun: boolean;
  errors: number;
}

export async function runSyncEngine(options: SyncEngineOptions): Promise<SyncEngineResult> {
  return new EngineRun(options).run();
}

const RELATION_FIELDS = new Set<CanonicalFieldName>(["blockedBy", "parent"]);
const CLOSED = new Set(["done", "cancelled"]);

class EngineRun {
  private state: SyncState;
  private readonly plan: SyncPlanItem[] = [];
  private readonly owners: Record<CanonicalFieldName, FieldOwner>;
  private readonly direction: SyncDirection;
  private readonly dryRun: boolean;
  private readonly now: () => string;
  private readonly newSyncId: () => string;
  private tasks: Task[] = [];
  private readonly syncIdByTaskId = new Map<string, string>();
  private readonly taskBySyncId = new Map<string, Task>();
  private readonly remoteById = new Map<string, RemoteIssue>();
  /** ImpCom subtasks synced as native child issues, as task-shaped items keyed "taskId.subId". */
  private subtaskItems: Task[] = [];
  private readonly subtaskOf = new Map<string, { parent: Task; subtaskId: Subtask["id"] }>();
  /** Blockers each issue should have, as syncIds. Written in the relations pass. */
  private readonly relationPushes = new Map<string, string[]>();
  private scope!: ResolvedScope;
  private pulledUntil: string | undefined;
  private pulled = false;
  private errors = 0;
  /** Set when the tracker's rate limit stops the run. Remaining work waits for the next run. */
  private halted?: RateLimitError;

  constructor(private readonly o: SyncEngineOptions) {
    this.state = o.state;
    this.owners = { ...DEFAULT_FIELD_OWNERS, ...o.fieldOwner };
    this.direction = o.direction ?? "both";
    this.dryRun = o.dryRun ?? o.adapter.dryRun;
    this.now = o.now ?? (() => new Date().toISOString());
    this.newSyncId = o.generateSyncId ?? randomUUID;
  }

  async run(): Promise<SyncEngineResult> {
    this.scope = await this.o.adapter.resolveScope(this.o.selector);
    await this.loadLocal();

    if (this.o.adapter.capabilities.pull && this.direction !== "push") {
      await this.pull();
    }
    for (const task of this.tasks) {
      if (this.halted) break;
      await this.guard(String(task.id), () => this.syncTask(task));
    }
    // After every task, so each subtask's parent issue exists.
    for (const item of this.subtaskItems) {
      if (this.halted) break;
      await this.guard(String(item.id), () => this.syncTask(item));
    }
    await this.guard(undefined, () => this.handleLocalDeletions());
    if (this.direction !== "push") {
      await this.guard(undefined, () => this.importRemoteOnly());
    }
    if (this.direction !== "pull") {
      await this.guard(undefined, () => this.syncRelations());
    }

    if (this.pulled && this.errors === 0) {
      const key = cursorKey(this.o.target, this.o.tag);
      this.state = setCursor(this.state, this.o.target, this.o.tag, {
        ...this.state.cursors[key],
        ...this.o.adapter.pullCursor?.(),
        since: this.pulledUntil ?? this.state.cursors[key]?.since,
      });
    }
    await this.persist();
    return { state: this.state, plan: this.plan, dryRun: this.dryRun, errors: this.errors };
  }

  // ── 1. local ───────────────────────────────────────────────────────────────

  private async loadLocal(): Promise<void> {
    const { repository, tag } = this.o;
    const tasks = await repository.findAll({ tag });
    this.tasks = [];
    for (const task of tasks) {
      let syncId = getSyncId(task);
      if (!syncId) {
        // A binding migrated from v1 may already know this task by id; reuse its syncId if any.
        syncId = this.bindingByTaskId(String(task.id))?.syncId ?? this.newSyncId();
        if (!this.dryRun) {
          await repository.update(
            task.id,
            { metadata: { ...task.metadata, syncId } },
            { tag, touch: false, source: "sync" },
          );
        }
      }
      const withId: Task = { ...task, metadata: { ...task.metadata, syncId } };
      this.tasks.push(withId);
      this.syncIdByTaskId.set(String(task.id), syncId);
      this.taskBySyncId.set(syncId, withId);
    }
    if (this.o.adapter.capabilities.subtasks) await this.loadSubtasks();
  }

  /** Gives each subtask a sync id (in its metadata) and an item the per-task code can sync. */
  private async loadSubtasks(): Promise<void> {
    for (const task of this.tasks) {
      if (task.subtasks.length === 0) continue;
      let assigned = false;
      const subtasks = task.subtasks.map((subtask) => {
        const key = subtaskKey(task.id, subtask.id);
        const existing = subtask.metadata?.syncId;
        if (typeof existing === "string" && existing) return subtask;
        assigned = true;
        const syncId = this.bindingByTaskId(key)?.syncId ?? this.newSyncId();
        return { ...subtask, metadata: { ...subtask.metadata, syncId } };
      });
      if (assigned && !this.dryRun) {
        await this.o.repository.update(
          task.id,
          { subtasks },
          { tag: this.o.tag, touch: false, source: "sync" },
        );
      }
      for (const subtask of subtasks) {
        const key = subtaskKey(task.id, subtask.id);
        const syncId = subtask.metadata?.syncId as string;
        const item: Task = {
          id: key,
          title: subtask.title,
          description: subtask.description,
          details: subtask.details,
          testStrategy: "",
          status: subtask.status,
          priority: task.priority,
          dependencies: [],
          subtasks: [],
          updatedAt: task.updatedAt,
          metadata: subtask.metadata,
        };
        this.subtaskItems.push(item);
        this.subtaskOf.set(key, { parent: task, subtaskId: subtask.id });
        this.syncIdByTaskId.set(key, syncId);
        this.taskBySyncId.set(syncId, item);
      }
    }
  }

  private isSubtask(task: Task): boolean {
    return this.subtaskOf.has(String(task.id));
  }

  /**
   * Writes pulled values to a task, or to the subtask inside its parent. Subtask writes leave the
   * parent's updatedAt alone: they are not edits of the parent.
   */
  private async writeLocal(task: Task, patch: Partial<Task>, updatedAt?: string): Promise<void> {
    const item = this.subtaskOf.get(String(task.id));
    if (!item) {
      await this.o.repository.update(
        task.id,
        { ...patch, ...(updatedAt ? { updatedAt } : {}) },
        { tag: this.o.tag, source: "sync" },
      );
      return;
    }
    const parent = await this.o.repository.findById(item.parent.id, { tag: this.o.tag });
    if (!parent) return;
    const subtasks = parent.subtasks.map((subtask) =>
      String(subtask.id) === String(item.subtaskId)
        ? {
            ...subtask,
            ...(patch.title !== undefined ? { title: patch.title } : {}),
            ...(patch.description !== undefined ? { description: patch.description } : {}),
            ...(patch.status !== undefined ? { status: patch.status } : {}),
          }
        : subtask,
    );
    await this.o.repository.update(
      parent.id,
      { subtasks },
      { tag: this.o.tag, touch: false, source: "sync" },
    );
  }

  private localFields(task: Task): CanonicalFields {
    if (this.isSubtask(task)) {
      // Subtasks have no priority, and their dependencies are on siblings: neither syncs.
      return { ...taskToCanonical(task, this.syncIdByTaskId), priority: null, blockedBy: [] };
    }
    return taskToCanonical(task, this.syncIdByTaskId);
  }

  private remoteFields(issue: RemoteIssue, fallback: CanonicalFields): CanonicalFields {
    return {
      title: issue.title,
      description: issue.description,
      status: issue.status,
      nativeStatus: issue.nativeStatus,
      // A tracker without a priority on this issue does not mean "clear it locally".
      priority: issue.priority ?? fallback.priority,
      parent: undefined,
      blockedBy: (issue.blockedByExternalIds
        ? issue.blockedByExternalIds
            .map((externalId) => this.activeByExternalId(externalId)?.syncId)
            .filter((syncId): syncId is string => syncId !== undefined)
        : issue.blockedBy
      ).filter((syncId) => !this.isSubtaskSyncId(syncId)),
    };
  }

  /**
   * Trackers that store values in their own format read them back slightly differently (Jira:
   * Markdown through ADF; a status with no exact match lands on one of the same category). When
   * the remote value is just what the base or the local value became on the way through, it is
   * not an edit: use the original.
   */
  private absorbRoundTrip(
    remote: CanonicalFields,
    base: CanonicalFields | null | undefined,
    local: CanonicalFields,
  ): CanonicalFields {
    const out = { ...remote };
    const roundTrip = this.o.adapter.roundTrip?.bind(this.o.adapter);
    if (roundTrip) {
      for (const field of ["title", "description"] as const) {
        for (const candidate of [base, local]) {
          if (!candidate) continue;
          // An exact match needs no help, and must not be re-read as the other candidate.
          if (fieldEquals(field, out[field], candidate[field])) break;
          if (fieldEquals(field, out[field], roundTrip(field, candidate[field]))) {
            out[field] = candidate[field];
            break;
          }
        }
      }
    }
    // Same tracker status as when the base was agreed: the status did not change remotely, even
    // if it maps back to a different local status (e.g. "review" stored as "In Progress").
    if (base && remote.nativeStatus !== undefined && remote.nativeStatus === base.nativeStatus) {
      out.status = base.status;
    }
    return out;
  }

  private isSubtaskSyncId(syncId: string): boolean {
    const item = this.taskBySyncId.get(syncId);
    return item !== undefined && this.isSubtask(item);
  }

  /**
   * Fields this adapter can carry. Parent is set when a subtask's issue is created and is not
   * merged afterwards; subtasks also have no priority or blockers.
   */
  private mergeableFields(task?: Task): CanonicalFieldName[] {
    if (task && this.isSubtask(task)) return ["title", "description", "status"];
    const caps = this.o.adapter.capabilities;
    const relations = caps.dependencies && this.o.adapter.setRelations !== undefined;
    return CANONICAL_FIELD_NAMES.filter((field) => {
      if (field === "parent") return false;
      if (field === "priority") return caps.priority !== "none";
      if (field === "blockedBy") return relations;
      return true;
    });
  }

  // ── 2. pull ────────────────────────────────────────────────────────────────

  private async pull(): Promise<void> {
    const cursor = this.state.cursors[cursorKey(this.o.target, this.o.tag)] ?? {};
    let latest = cursor.since;
    for await (const issue of this.o.adapter.listChanged(this.scope, cursor)) {
      this.remoteById.set(issue.externalId, issue);
      if (!latest || Date.parse(issue.updatedAt) > Date.parse(latest)) {
        latest = issue.updatedAt;
      }
    }
    this.pulledUntil = latest;
    this.pulled = true;
  }

  // ── 3. per task ────────────────────────────────────────────────────────────

  private async syncTask(task: Task): Promise<void> {
    const syncId = this.syncIdByTaskId.get(String(task.id)) as string;
    const binding = this.bindingFor(syncId, String(task.id));
    const local = this.localFields(task);

    if (!binding || binding.state === "pending-create") {
      await this.createOrAdopt(task, syncId, local, binding);
      return;
    }
    if (binding.state === "tombstoned") return;

    const remote = this.remoteById.get(binding.externalId);
    if (remote?.archived) {
      await this.remoteGone(task, binding);
      return;
    }

    const remoteChanged =
      remote !== undefined &&
      remote.version !== binding.remoteVersion &&
      !this.isStale(remote.version, binding.remoteVersion);
    const fields = this.mergeableFields(task);
    const merged = mergeFields({
      local,
      remote: remoteChanged
        ? this.absorbRoundTrip(
            this.remoteFields(remote, binding.base ?? local),
            binding.base,
            local,
          )
        : null,
      base: binding.base,
      owners: this.owners,
      times: { local: task.updatedAt, remote: remote?.updatedAt },
      fields,
      now: this.now(),
    });

    const key = binding.externalKey ?? binding.externalId;
    const scalarPush = withoutRelations(merged.push);
    let remoteVersion = remoteChanged ? remote.version : binding.remoteVersion;

    let updated: RemoteIssue | undefined;
    if (Object.keys(scalarPush).length > 0 && this.o.adapter.capabilities.update) {
      if (!this.dryRun) {
        updated = await this.o.adapter.update(binding, scalarPush);
        remoteVersion = updated.version;
      }
      this.record("push", task, key, Object.keys(scalarPush));
    }

    if (Object.keys(merged.pull).length > 0) {
      const patch = this.taskPatch(merged.pull);
      if (Object.keys(patch).length > 0 && !this.dryRun) {
        await this.writeLocal(task, patch, remote?.updatedAt);
      }
      this.record("pull", task, key, Object.keys(merged.pull));
    }

    for (const conflict of merged.conflicts) {
      this.record("conflict", task, key, [conflict.field], "both sides changed; left as is");
    }
    for (const field of merged.suggestions) {
      this.record("suggestion", task, key, [field], "remote edit to a field ImpCom owns");
    }

    // Blockers are written in the relations pass; until then the base keeps the old value.
    const base = { ...merged.base };
    // Remember the tracker's own status name, so a lossy status mapping can be recognised later.
    base.nativeStatus = updated
      ? updated.nativeStatus
      : remoteChanged
        ? remote.nativeStatus
        : binding.base?.nativeStatus;
    if (!this.o.adapter.capabilities.update && binding.base) {
      // Nothing was sent, so nothing was agreed: keep the old base so the edit is not forgotten.
      for (const field of Object.keys(scalarPush) as CanonicalFieldName[]) {
        (base as Record<string, unknown>)[field] = binding.base[field];
      }
    }
    if ("blockedBy" in merged.push) {
      this.relationPushes.set(syncId, local.blockedBy);
      base.blockedBy = binding.base?.blockedBy ?? [];
    }

    this.save({
      ...binding,
      syncId,
      taskId: String(task.id),
      remoteVersion,
      base,
      baseHash: hashFields(base),
      conflicts: merged.conflicts.length > 0 ? merged.conflicts : undefined,
      lastSyncedAt: this.now(),
    });
  }

  private async createOrAdopt(
    task: Task,
    syncId: string,
    local: CanonicalFields,
    binding: Binding | undefined,
  ): Promise<void> {
    if (this.direction === "pull") return;
    const moved = binding ? undefined : this.bindingInOtherTag(syncId);
    if (moved && this.dryRun) {
      this.record(
        "moved",
        task,
        moved.externalKey ?? moved.externalId,
        undefined,
        `from tag ${moved.tag}`,
      );
      return;
    }
    if (this.dryRun) {
      this.record(
        "create",
        task,
        undefined,
        undefined,
        binding ? "retry of an unfinished create" : undefined,
      );
      return;
    }

    // Moved here from another tag: take its issue along, even if this tag's pull listed it too.
    if (moved) {
      await this.adoptMoved(task, syncId, moved);
      return;
    }

    // Look before creating. The pulled issues are checked first (free): if the state file was lost,
    // the cursor is gone too, so the pull listed every issue and their markers re-bind the tasks.
    // An unfinished create from an earlier run may also have succeeded remotely: ask the tracker.
    let existing = [...this.remoteById.values()].find(
      (issue) => issue.syncId === syncId && !issue.archived,
    );
    if (!existing && binding?.state === "pending-create") {
      existing = await this.o.adapter.findByMarker(this.scope, syncId, {
        createdAfter: binding.lastSyncedAt,
      });
    }
    let created: RemoteIssue | undefined;

    // A subtask's issue is created under its task's issue.
    const parentItem = this.subtaskOf.get(String(task.id));
    const parentRef = parentItem
      ? this.activeBySyncId(this.syncIdByTaskId.get(String(parentItem.parent.id)) ?? "")
      : undefined;
    if (!existing && parentItem && !parentRef) {
      throw new Error(`task ${parentItem.parent.id} has no issue yet, so its subtask waits`);
    }

    if (!existing) {
      this.save({
        target: this.o.target,
        provider: this.o.adapter.provider,
        tag: this.o.tag,
        taskId: String(task.id),
        syncId,
        externalId: "",
        base: null,
        baseHash: null,
        state: "pending-create",
        lastSyncedAt: this.now(),
      });
      await this.persist();
      const startedAt = this.now();
      try {
        created = await this.o.adapter.create(this.scope, {
          ...local,
          syncId,
          blockedBy: [],
          parent: undefined,
          ...(parentRef ? { parentRef } : {}),
          source: task,
        });
      } catch (error) {
        if (error instanceof RemoteRejectedError) throw error;
        // A timeout can hide a successful create. The marker tells.
        existing = await this.o.adapter
          .findByMarker(this.scope, syncId, { createdAfter: startedAt })
          .catch(() => undefined);
        if (!existing) throw error;
      }
    }

    const issue = (created ?? existing) as RemoteIssue;
    const base: CanonicalFields = created
      ? { ...local, blockedBy: [], parent: undefined, nativeStatus: created.nativeStatus }
      : this.remoteFields(issue, local);
    this.save({
      target: this.o.target,
      provider: this.o.adapter.provider,
      tag: this.o.tag,
      taskId: String(task.id),
      syncId,
      externalId: issue.externalId,
      externalKey: issue.externalKey,
      url: issue.url,
      remoteVersion: issue.version,
      base,
      baseHash: hashFields(base),
      state: "active",
      lastSyncedAt: this.now(),
    });
    await this.persist();
    this.record(created ? "create" : "adopt", task, issue.externalKey ?? issue.externalId);

    if (local.blockedBy.length > 0) {
      this.relationPushes.set(syncId, local.blockedBy);
    }
    if (!created) {
      // Adopted an issue made by a crashed run: local edits since then still need to go out.
      this.remoteById.set(issue.externalId, issue);
      const adopted = this.bindingFor(syncId, String(task.id)) as Binding;
      this.save({ ...adopted, remoteVersion: issue.version });
      await this.syncTask(task);
    }
  }

  /**
   * The task moved here from another tag this target syncs: move its issue into this tag's scope
   * and carry the binding over, so no second issue is created.
   */
  private async adoptMoved(task: Task, syncId: string, moved: Binding): Promise<void> {
    const key = moved.externalKey ?? moved.externalId;
    const fromSelector = this.o.selectorForTag?.(moved.tag);
    let issue: RemoteIssue | undefined;
    let detail = `from tag ${moved.tag}`;
    if (this.o.adapter.moveScope && fromSelector) {
      try {
        const from = await this.o.adapter.resolveScope(fromSelector);
        issue = await this.o.adapter.moveScope(moved, from, this.scope);
      } catch (error) {
        if (!(error instanceof UnsupportedOperationError)) throw error;
        detail += `; ${error.message.replace(/\.$/, "")}, so the issue keeps its old scope`;
      }
    } else {
      detail += "; the issue keeps its old scope";
    }
    this.state = {
      ...this.state,
      bindings: this.state.bindings.filter((candidate) => candidate !== moved),
    };
    this.save({
      ...moved,
      tag: this.o.tag,
      taskId: String(task.id),
      syncId,
      remoteVersion: issue?.version ?? moved.remoteVersion,
      lastSyncedAt: this.now(),
    });
    await this.persist();
    this.record("moved", task, key, undefined, detail);
    await this.syncTask(task);
  }

  /** An active binding of this target for the same task, under another tag. */
  private bindingInOtherTag(syncId: string): Binding | undefined {
    return this.state.bindings.find(
      (candidate) =>
        candidate.target === this.o.target &&
        candidate.tag !== this.o.tag &&
        candidate.syncId === syncId &&
        candidate.state === "active",
    );
  }

  private async remoteGone(task: Task | undefined, binding: Binding): Promise<void> {
    if (
      task &&
      this.o.onRemoteDelete !== "detach" &&
      !CLOSED.has(task.status) &&
      this.direction !== "push"
    ) {
      if (!this.dryRun) await this.writeLocal(task, { status: "cancelled" });
    }
    this.save({
      ...binding,
      state: "tombstoned",
      tombstonedAt: this.now(),
      lastSyncedAt: this.now(),
    });
    this.record(
      "tombstone",
      task,
      binding.externalKey ?? binding.externalId,
      undefined,
      "issue deleted or archived in the tracker",
    );
  }

  // ── 4. local deletions ─────────────────────────────────────────────────────

  private async handleLocalDeletions(): Promise<void> {
    const orphans = this.state.bindings.filter(
      (binding) =>
        binding.target === this.o.target &&
        binding.tag === this.o.tag &&
        binding.state !== "tombstoned" &&
        !(binding.syncId && this.taskBySyncId.has(binding.syncId)) &&
        !(!binding.syncId && this.syncIdByTaskId.has(binding.taskId)),
    );
    if (orphans.length === 0) return;

    const movedTo = await this.tagsOfOtherTasks();
    for (const binding of orphans) {
      const key = binding.externalKey ?? binding.externalId;
      const newTag = binding.syncId ? movedTo.get(binding.syncId) : undefined;
      if (newTag !== undefined) {
        if (!this.o.selectorForTag || this.o.selectorForTag(newTag)) {
          // The new tag's run takes the issue along (adoptMoved). Nothing to do here.
          this.record(
            "moved",
            undefined,
            key,
            undefined,
            `task ${binding.taskId} moved to tag ${newTag}; it is re-scoped when that tag syncs`,
          );
          continue;
        }
        // This target does not sync the new tag: let go of the issue, leave it as it is.
        this.save({ ...binding, state: "tombstoned", tombstonedAt: this.now() });
        this.record(
          "tombstone",
          undefined,
          key,
          undefined,
          `task ${binding.taskId} moved to tag ${newTag}, which ${this.o.target} does not sync`,
        );
        continue;
      }
      if (
        binding.state === "active" &&
        this.o.closeOnLocalDelete !== false &&
        this.o.adapter.capabilities.update &&
        this.direction !== "pull"
      ) {
        if (!this.dryRun) {
          await this.o.adapter.close(binding, "cancelled").catch((error) => {
            if (!(error instanceof RemoteNotFoundError)) throw error;
          });
        }
        this.record("close", undefined, key, undefined, `task ${binding.taskId} deleted locally`);
      }
      this.save({ ...binding, state: "tombstoned", tombstonedAt: this.now() });
      this.record("tombstone", undefined, key, undefined, `task ${binding.taskId} deleted locally`);
    }
  }

  /** Sync ids of tasks in other tags, with the tag each is in now. */
  private async tagsOfOtherTasks(): Promise<Map<string, string>> {
    const found = new Map<string, string>();
    for (const tag of await this.o.repository.listTags()) {
      if (tag === this.o.tag) continue;
      for (const task of await this.o.repository.findAll({ tag })) {
        const syncId = getSyncId(task);
        if (syncId) found.set(syncId, tag);
        for (const subtask of task.subtasks) {
          const subId = subtask.metadata?.syncId;
          if (typeof subId === "string" && subId) found.set(subId, tag);
        }
      }
    }
    return found;
  }

  // ── 5. remote-only issues ──────────────────────────────────────────────────

  private async importRemoteOnly(): Promise<void> {
    if (this.o.importRemote === false) return;
    const boundIds = new Set(
      this.state.bindings
        .filter((binding) => binding.target === this.o.target)
        .map((binding) => binding.externalId),
    );

    for (const issue of this.remoteById.values()) {
      if (issue.archived || boundIds.has(issue.externalId)) continue;

      // Marker points at a task we have (state was lost): re-bind instead of importing a copy.
      const known = issue.syncId ? this.taskBySyncId.get(issue.syncId) : undefined;
      if (known) {
        this.save({
          target: this.o.target,
          provider: this.o.adapter.provider,
          tag: this.o.tag,
          taskId: String(known.id),
          syncId: issue.syncId,
          externalId: issue.externalId,
          externalKey: issue.externalKey,
          url: issue.url,
          base: null,
          baseHash: null,
          state: "active",
          lastSyncedAt: this.now(),
        });
        this.record(
          "adopt",
          known,
          issue.externalKey ?? issue.externalId,
          undefined,
          "re-bound by marker",
        );
        await this.syncTask(known);
        continue;
      }

      // A child of a synced task's issue becomes a subtask of that task.
      const parent = issue.parentRef ? this.topLevelTaskFor(issue.parentRef) : undefined;
      if (parent && this.o.adapter.capabilities.subtasks) {
        await this.importSubtask(issue, parent);
        continue;
      }
      await this.importIssue(issue);
    }
  }

  private topLevelTaskFor(ref: { externalId: string; externalKey?: string }): Task | undefined {
    const binding = this.state.bindings.find(
      (candidate) =>
        candidate.target === this.o.target &&
        candidate.tag === this.o.tag &&
        candidate.state === "active" &&
        (candidate.externalId === ref.externalId ||
          (ref.externalKey !== undefined && candidate.externalKey === ref.externalKey)),
    );
    const task = binding?.syncId ? this.taskBySyncId.get(binding.syncId) : undefined;
    return task && !this.isSubtask(task) ? task : undefined;
  }

  private async importSubtask(issue: RemoteIssue, parentTask: Task): Promise<void> {
    const syncId = issue.syncId ?? this.newSyncId();
    const fresh = this.dryRun
      ? parentTask
      : ((await this.o.repository.findById(parentTask.id, { tag: this.o.tag })) ?? parentTask);
    const numeric = fresh.subtasks
      .map((subtask) => Number(subtask.id))
      .filter((id) => Number.isFinite(id));
    const subtaskId = numeric.length === 0 ? 1 : Math.max(...numeric) + 1;
    const subtask: Subtask = {
      id: subtaskId,
      title: issue.title,
      description: issue.description,
      details: "",
      status: issue.status,
      dependencies: [],
      metadata: { syncId, importedFrom: issue.url },
    };
    if (!this.dryRun) {
      await this.o.repository.update(
        fresh.id,
        { subtasks: [...fresh.subtasks, subtask] },
        { tag: this.o.tag, touch: false, source: "sync" },
      );
    }
    const key = subtaskKey(parentTask.id, subtaskId);
    const item: Task = {
      id: key,
      title: subtask.title,
      description: subtask.description,
      details: "",
      testStrategy: "",
      status: subtask.status,
      priority: parentTask.priority,
      dependencies: [],
      subtasks: [],
      metadata: subtask.metadata,
    };
    this.subtaskOf.set(key, { parent: parentTask, subtaskId });
    this.syncIdByTaskId.set(key, syncId);
    this.taskBySyncId.set(syncId, item);
    const base = this.localFields(item);
    this.save({
      target: this.o.target,
      provider: this.o.adapter.provider,
      tag: this.o.tag,
      taskId: key,
      syncId,
      externalId: issue.externalId,
      externalKey: issue.externalKey,
      url: issue.url,
      remoteVersion: issue.version,
      base: { ...base, nativeStatus: issue.nativeStatus },
      baseHash: hashFields(base),
      state: "active",
      lastSyncedAt: this.now(),
    });
    this.record(
      "import",
      item,
      issue.externalKey ?? issue.externalId,
      undefined,
      `subtask of task ${parentTask.id}`,
    );
  }

  private async importIssue(issue: RemoteIssue): Promise<void> {
    const syncId = issue.syncId ?? this.newSyncId();
    const id = this.nextTaskId();
    const fields = this.remoteFields(issue, {
      title: issue.title,
      description: issue.description,
      status: issue.status,
      priority: "medium",
      blockedBy: [],
    });
    const task: Task = {
      id,
      title: issue.title,
      description: issue.description,
      details: "",
      testStrategy: "",
      status: issue.status,
      priority: (fields.priority ?? "medium") as TaskPriority,
      dependencies: this.dependenciesFor(issue.blockedBy),
      subtasks: [],
      updatedAt: issue.updatedAt,
      metadata: { syncId, importedFrom: issue.url },
    };

    if (!this.dryRun) {
      await this.o.repository.create(task, { tag: this.o.tag, source: "sync" });
    }
    this.tasks.push(task);
    this.syncIdByTaskId.set(String(id), syncId);
    this.taskBySyncId.set(syncId, task);

    const base = this.localFields(task);
    this.save({
      target: this.o.target,
      provider: this.o.adapter.provider,
      tag: this.o.tag,
      taskId: String(id),
      syncId,
      externalId: issue.externalId,
      externalKey: issue.externalKey,
      url: issue.url,
      remoteVersion: issue.version,
      base: { ...base, nativeStatus: issue.nativeStatus },
      baseHash: hashFields(base),
      state: "active",
      lastSyncedAt: this.now(),
    });
    this.record("import", task, issue.externalKey ?? issue.externalId);
  }

  private nextTaskId(): number {
    const numeric = this.tasks
      .map((task) => task.id)
      .filter((id): id is number => typeof id === "number");
    return numeric.length === 0 ? 1 : Math.max(...numeric) + 1;
  }

  // ── 6. relations ───────────────────────────────────────────────────────────

  private async syncRelations(): Promise<void> {
    const setRelations = this.o.adapter.setRelations?.bind(this.o.adapter);
    if (!setRelations || !this.o.adapter.capabilities.dependencies) return;

    for (const [syncId, desired] of this.relationPushes) {
      const binding = this.activeBySyncId(syncId);
      if (!binding) continue;
      const resolved = desired.filter((blocker) => this.activeBySyncId(blocker) !== undefined);
      const refs = resolved.map((blocker) => this.activeBySyncId(blocker) as Binding);

      if (!this.dryRun) {
        await setRelations(binding, {
          blockedBy: refs,
          isManaged: (ref) => this.activeByExternalId(ref.externalId) !== undefined,
        });
      }
      const base = { ...(binding.base as CanonicalFields), blockedBy: resolved };
      this.save({ ...binding, base, baseHash: hashFields(base) });
      this.record(
        "relations",
        this.taskBySyncId.get(syncId),
        binding.externalKey ?? binding.externalId,
        ["blockedBy"],
        resolved.length < desired.length ? "some blockers are not synced yet" : undefined,
      );
    }
  }

  // ── helpers ────────────────────────────────────────────────────────────────

  /** A search result older than what the last sync saw is a lagging index, not a remote edit. */
  private isStale(seen: string, known: string | undefined): boolean {
    if (!known || !this.o.adapter.isStaleVersion) return false;
    return this.o.adapter.isStaleVersion(seen, known);
  }

  private taskPatch(pull: Partial<CanonicalFields>): Partial<Task> {
    const patch: Partial<Task> = {};
    if (pull.title !== undefined) patch.title = pull.title;
    if (pull.description !== undefined) patch.description = pull.description;
    if (pull.status !== undefined) patch.status = pull.status;
    if (pull.priority !== undefined && pull.priority !== null) patch.priority = pull.priority;
    if (pull.blockedBy !== undefined) patch.dependencies = this.dependenciesFor(pull.blockedBy);
    return patch;
  }

  private dependenciesFor(blockedBy: string[]): Task["dependencies"] {
    return blockedBy
      .map((syncId) => this.taskBySyncId.get(syncId))
      .filter((task): task is Task => task !== undefined && !this.isSubtask(task))
      .map((task) => task.id);
  }

  private bindingFor(syncId: string, taskId: string): Binding | undefined {
    return this.state.bindings.find(
      (binding) =>
        binding.target === this.o.target &&
        binding.tag === this.o.tag &&
        (binding.syncId === syncId || (!binding.syncId && binding.taskId === taskId)),
    );
  }

  private bindingByTaskId(taskId: string): Binding | undefined {
    return this.state.bindings.find(
      (binding) =>
        binding.target === this.o.target && binding.tag === this.o.tag && binding.taskId === taskId,
    );
  }

  private activeByExternalId(externalId: string): Binding | undefined {
    return this.state.bindings.find(
      (binding) =>
        binding.target === this.o.target &&
        binding.tag === this.o.tag &&
        binding.externalId === externalId &&
        binding.state === "active",
    );
  }

  private activeBySyncId(syncId: string): Binding | undefined {
    return this.state.bindings.find(
      (binding) =>
        binding.target === this.o.target &&
        binding.tag === this.o.tag &&
        binding.syncId === syncId &&
        binding.state === "active",
    );
  }

  /** Replace the binding for (target, tag, syncId or taskId). */
  private save(binding: Binding): void {
    const index = this.state.bindings.findIndex(
      (existing) =>
        existing.target === binding.target &&
        existing.tag === binding.tag &&
        ((binding.syncId !== undefined && existing.syncId === binding.syncId) ||
          (!existing.syncId && existing.taskId === binding.taskId)),
    );
    if (index === -1) {
      this.state = upsertBinding(this.state, binding);
      return;
    }
    const bindings = [...this.state.bindings];
    bindings[index] = binding;
    this.state = { ...this.state, bindings };
  }

  private async persist(): Promise<void> {
    if (!this.dryRun && this.o.persist) {
      await this.o.persist(this.state);
    }
  }

  private record(
    action: SyncAction,
    task: Task | undefined,
    externalKey?: string,
    fields?: string[],
    detail?: string,
  ): void {
    this.plan.push({
      action,
      ...(task ? { taskId: String(task.id) } : {}),
      ...(externalKey ? { externalKey } : {}),
      ...(fields ? { fields } : {}),
      ...(detail ? { detail } : {}),
    });
  }

  private async guard(taskId: string | undefined, step: () => Promise<void>): Promise<void> {
    if (this.halted) return;
    try {
      await step();
    } catch (error) {
      if (error instanceof RateLimitError) {
        // Stop here: every further request would hit the same limit. Unfinished creates stay
        // pending-create and the cursor stays put, so the next run picks up where this one ended.
        this.halted = error;
        this.errors += 1;
        this.plan.push({
          action: "error",
          ...(taskId ? { taskId } : {}),
          detail: `${error.message} Stopped; the next sync resumes from here.`,
        });
        return;
      }
      if (error instanceof RemoteNotFoundError && taskId !== undefined) {
        const task = [...this.tasks, ...this.subtaskItems].find(
          (candidate) => String(candidate.id) === taskId,
        );
        const syncId = this.syncIdByTaskId.get(taskId);
        const binding = syncId ? this.bindingFor(syncId, taskId) : undefined;
        if (binding && binding.state === "active") {
          await this.remoteGone(task, binding);
          return;
        }
      }
      this.errors += 1;
      this.plan.push({
        action: "error",
        ...(taskId ? { taskId } : {}),
        detail: error instanceof Error ? error.message : String(error),
      });
    }
  }
}

/** The binding key of a subtask: "taskId.subtaskId", as ImpCom writes subtask ids. */
function subtaskKey(taskId: Task["id"], subtaskId: Subtask["id"]): string {
  return `${taskId}.${subtaskId}`;
}

function withoutRelations(push: Partial<CanonicalFields>): Partial<CanonicalFields> {
  const scalar: Partial<CanonicalFields> = {};
  for (const [key, value] of Object.entries(push)) {
    if (!RELATION_FIELDS.has(key as CanonicalFieldName)) {
      (scalar as Record<string, unknown>)[key] = value;
    }
  }
  return scalar;
}
