import { TASK_STATUSES, type TaskStatus } from "../../src/schemas/status.js";
import { normalizeText } from "../../src/sync/fields.js";
import {
  type RemoteDraft,
  type RemoteIssue,
  RemoteNotFoundError,
  type RemoteRef,
  type ResolvedScope,
  type TagSelector,
  type TrackerAdapter,
} from "../../src/sync/tracker.js";

/**
 * Behaviour every TrackerAdapter must have, whatever the tracker. Run it against the FakeTracker in
 * unit tests, against recorded HTTP fixtures per provider, and against a live sandbox (opt-in).
 * Design doc section 4.12.
 */
export interface ContractHarness {
  adapter: TrackerAdapter;
  /** A scope the adapter accepts. Each test creates its own issues inside it. */
  selector: TagSelector;
  /** A selector the adapter must reject, if it validates selectors. */
  invalidSelector?: TagSelector;
  /**
   * Archive or delete the issue outside the adapter, the way a person would in the tracker UI.
   * Omit it for trackers whose listings never show archived issues (Jira search drops them; a
   * deleted issue surfaces as RemoteNotFoundError on the next update instead).
   */
  archive?(ref: RemoteRef): Promise<void>;
  /**
   * Statuses that survive a write-then-read unchanged. Open-closed trackers may collapse some
   * (e.g. review into in-progress). Defaults to every ImpCom status.
   */
  roundTripStatuses?: readonly TaskStatus[];
  cleanup?(): Promise<void>;
}

let counter = 0;
const uniqueSyncId = () => `contract-${Date.now().toString(36)}-${(counter++).toString(36)}`;

export function draft(overrides: Partial<RemoteDraft> = {}): RemoteDraft {
  return {
    syncId: uniqueSyncId(),
    title: "Contract issue",
    description: "Created by the adapter contract suite.\n\n- item one\n- item two",
    status: "pending",
    priority: "medium",
    blockedBy: [],
    ...overrides,
  };
}

async function collect(iterable: AsyncIterable<RemoteIssue>): Promise<RemoteIssue[]> {
  const out: RemoteIssue[] = [];
  for await (const item of iterable) {
    out.push(item);
  }
  return out;
}

export function runTrackerContract(
  name: string,
  makeHarness: () => Promise<ContractHarness>,
): void {
  describe(`tracker adapter contract: ${name}`, () => {
    let h: ContractHarness;
    let scope: ResolvedScope;

    beforeEach(async () => {
      h = await makeHarness();
      scope = await h.adapter.resolveScope(h.selector);
    });

    afterEach(async () => {
      await h.cleanup?.();
    });

    it("resolves a valid scope and rejects an invalid one", async () => {
      expect(scope.provider).toBe(h.adapter.provider);
      if (h.invalidSelector) {
        await expect(h.adapter.resolveScope(h.invalidSelector)).rejects.toThrow();
      }
    });

    it("creates an issue that round-trips its fields and carries its marker", async () => {
      const input = draft({ title: "Round trip", priority: "high" });
      const created = await h.adapter.create(scope, input);

      expect(created.externalId).toBeTruthy();
      expect(created.url).toBeTruthy();
      expect(created.version).toBeTruthy();
      expect(Number.isNaN(Date.parse(created.updatedAt))).toBe(false);
      expect(created.archived).toBe(false);
      expect(created.syncId).toBe(input.syncId);
      expect(created.title).toBe("Round trip");
      expect(normalizeText(created.description)).toBe(normalizeText(input.description));
      expect(created.status).toBe("pending");
      if (h.adapter.capabilities.priority !== "none") {
        expect(created.priority).toBe("high");
      }
    });

    it("finds an issue by its marker, and nothing for an unknown marker", async () => {
      const input = draft();
      const created = await h.adapter.create(scope, input);

      await expect(h.adapter.findByMarker(scope, input.syncId)).resolves.toMatchObject({
        externalId: created.externalId,
        syncId: input.syncId,
      });
      await expect(h.adapter.findByMarker(scope, uniqueSyncId())).resolves.toBeUndefined();
    });

    it("updates only the patched fields and moves the version forward", async () => {
      const created = await h.adapter.create(scope, draft({ title: "Before", priority: "low" }));
      const updated = await h.adapter.update(created, { title: "After" });

      expect(updated.title).toBe("After");
      expect(normalizeText(updated.description)).toBe(normalizeText(created.description));
      expect(updated.status).toBe(created.status);
      expect(updated.priority).toBe(created.priority);
      expect(updated.version).not.toBe(created.version);
      expect(Date.parse(updated.updatedAt)).toBeGreaterThanOrEqual(Date.parse(created.updatedAt));
    });

    it("round-trips every supported status", async () => {
      const created = await h.adapter.create(scope, draft());
      let ref: RemoteRef = created;
      for (const status of h.roundTripStatuses ?? TASK_STATUSES) {
        const updated = await h.adapter.update(ref, { status });
        expect(updated.status, `status ${status}`).toBe(status);
        ref = updated;
      }
    });

    it("closes as done or cancelled without deleting", async () => {
      const done = await h.adapter.close(await h.adapter.create(scope, draft()), "done");
      const cancelled = await h.adapter.close(await h.adapter.create(scope, draft()), "cancelled");

      expect(done.status).toBe("done");
      expect(cancelled.status).toBe("cancelled");
      expect(done.archived).toBe(false);
    });

    it("lists every issue in scope exactly once, across pages", async () => {
      const ids = new Set<string>();
      for (let i = 0; i < 5; i += 1) {
        ids.add((await h.adapter.create(scope, draft({ title: `Page ${i}` }))).externalId);
      }

      const listed = (await collect(h.adapter.listChanged(scope, {}))).map((i) => i.externalId);

      for (const id of ids) {
        expect(
          listed.filter((x) => x === id),
          `issue ${id}`,
        ).toHaveLength(1);
      }
    });

    it("lists issues changed after the cursor", async () => {
      const first = await h.adapter.create(scope, draft({ title: "Old" }));
      const second = await h.adapter.create(scope, draft({ title: "New" }));
      const edited = await h.adapter.update(first, { title: "Old, edited" });

      const changed = await collect(h.adapter.listChanged(scope, { since: second.updatedAt }));
      const ids = changed.map((i) => i.externalId);

      // Adapters may return extra, older issues (e.g. Jira's minute-precision lookback), never fewer.
      expect(ids).toContain(edited.externalId);
      expect(changed.find((i) => i.externalId === first.externalId)?.title).toBe("Old, edited");
    });

    it("surfaces archived issues so the engine can tombstone them", async () => {
      if (!h.archive) return;
      const created = await h.adapter.create(scope, draft());
      await h.archive(created);

      const listed = await collect(h.adapter.listChanged(scope, {}));
      const found = listed.find((i) => i.externalId === created.externalId);

      expect(found?.archived).toBe(true);
    });

    it("rejects update and close on an issue that does not exist", async () => {
      const ghost: RemoteRef = { externalId: "999999999", externalKey: "GHOST-1" };

      await expect(h.adapter.update(ghost, { title: "x" })).rejects.toBeInstanceOf(
        RemoteNotFoundError,
      );
      await expect(h.adapter.close(ghost, "done")).rejects.toBeInstanceOf(RemoteNotFoundError);
    });

    it("sets blockers and parent when the tracker supports relations", async () => {
      if (!h.adapter.capabilities.dependencies || !h.adapter.setRelations) {
        return;
      }
      const blockerDraft = draft({ title: "Blocker" });
      const parentDraft = draft({ title: "Parent" });
      const blocker = await h.adapter.create(scope, blockerDraft);
      const parent = await h.adapter.create(scope, parentDraft);
      const child = await h.adapter.create(scope, draft({ title: "Child" }));

      await h.adapter.setRelations(child, { blockedBy: [blocker], parent });
      const reread = await h.adapter.findByMarker(scope, child.syncId as string);

      // Trackers report blockers by sync id, or by their own ids for the engine to map (Jira).
      if (reread?.blockedByExternalIds) {
        expect(reread.blockedByExternalIds).toEqual([blocker.externalId]);
      } else {
        expect(reread?.blockedBy).toEqual([blockerDraft.syncId]);
      }

      await h.adapter.setRelations(child, { blockedBy: [], parent: null });
      const cleared = await h.adapter.findByMarker(scope, child.syncId as string);
      expect(cleared?.blockedByExternalIds ?? cleared?.blockedBy).toEqual([]);
      expect(cleared?.parent).toBeUndefined();
    });

    it("creates a native child under its parent when the tracker supports subtasks", async () => {
      if (!h.adapter.capabilities.subtasks) return;
      const parent = await h.adapter.create(scope, draft({ title: "Parent" }));
      const childDraft = draft({ title: "Child" });
      const child = await h.adapter.create(scope, {
        ...childDraft,
        parentRef: { externalId: parent.externalId, externalKey: parent.externalKey },
      });

      expect(child.title).toBe("Child");
      const reread = await h.adapter.findByMarker(scope, childDraft.syncId as string);
      expect(reread?.externalId).toBe(child.externalId);
      // Trackers that read parents back (Jira, Linear) report the parent's issue, never an epic.
      if (reread?.parentRef) expect(reread.parentRef.externalId).toBe(parent.externalId);
      const parentRead = await h.adapter.findByMarker(scope, parent.syncId as string);
      expect(parentRead?.parentRef).toBeUndefined();
    });

    it("appends and lists comments when the tracker supports them", async () => {
      if (!h.adapter.capabilities.comments || !h.adapter.addComment || !h.adapter.listComments) {
        return;
      }
      const created = await h.adapter.create(scope, draft());
      await h.adapter.addComment(created, "First **comment**");

      const comments = await h.adapter.listComments(created);

      expect(comments.map((c) => normalizeText(c.body))).toContain("First **comment**");
    });
  });
}
