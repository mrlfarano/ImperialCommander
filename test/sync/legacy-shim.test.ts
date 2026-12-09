import type { Task } from "../../src/schemas/index.js";
import { type SyncAdapter, createSyncAdapter } from "../../src/sync/adapters.js";
import { legacyToTracker } from "../../src/sync/legacy-shim.js";
import {
  CANONICAL_FIELD_NAMES,
  type CanonicalFields,
  type RemoteDraft,
  UnsupportedOperationError,
} from "../../src/sync/tracker.js";

describe("legacyToTracker", () => {
  const scopeFor = (adapter: ReturnType<typeof legacyToTracker>) => adapter.resolveScope({});

  it("exposes push-only capabilities and keeps provider and dry-run state", () => {
    const tracker = legacyToTracker(createSyncAdapter("local", { dryRun: false }));

    expect(tracker.provider).toBe("local");
    expect(tracker.dryRun).toBe(false);
    expect(tracker.capabilities).toMatchObject({ pull: false, update: false, dependencies: false });
  });

  it("creates through the legacy push using the draft's source task", async () => {
    const tracker = legacyToTracker(createSyncAdapter("local", { dryRun: false }));
    const issue = await tracker.create(await scopeFor(tracker), draft({ source: task(7) }));

    expect(issue).toMatchObject({
      externalId: "local-7",
      url: "local://local/7",
      syncId: "sync-1",
      title: "Task 7",
      archived: false,
    });
  });

  it("rejects a create without a source task", async () => {
    const tracker = legacyToTracker(createSyncAdapter("local"));

    await expect(tracker.create(await scopeFor(tracker), draft())).rejects.toThrow(/draft\.source/);
  });

  it("tolerates a legacy item without a url", async () => {
    const legacy: SyncAdapter = {
      provider: "hermes-kanban",
      dryRun: true,
      push: async () => ({ externalId: "k-1", title: "t", status: "pending" }),
      pull: async () => [],
    };
    const tracker = legacyToTracker(legacy);
    const issue = await tracker.create(await scopeFor(tracker), draft({ source: task(1) }));

    expect(issue.externalId).toBe("k-1");
    expect(issue.url).toBe("");
  });

  it("lists nothing, finds nothing, and refuses update and close", async () => {
    const tracker = legacyToTracker(createSyncAdapter("local"));
    const scope = await scopeFor(tracker);

    const seen = [];
    for await (const issue of tracker.listChanged(scope, {})) {
      seen.push(issue);
    }
    expect(seen).toEqual([]);
    await expect(tracker.findByMarker(scope, "sync-1")).resolves.toBeUndefined();
    await expect(tracker.update({ externalId: "x" }, { title: "y" })).rejects.toBeInstanceOf(
      UnsupportedOperationError,
    );
    await expect(tracker.close({ externalId: "x" }, "done")).rejects.toBeInstanceOf(
      UnsupportedOperationError,
    );
  });
});

describe("canonical fields", () => {
  it("lists every mergeable field exactly once, without the display-only nativeStatus", () => {
    const sample: CanonicalFields = {
      title: "t",
      description: "d",
      status: "pending",
      nativeStatus: "To Do",
      priority: null,
      blockedBy: [],
    };
    const mergeable = Object.keys(sample).filter((key) => key !== "nativeStatus");

    // `parent` is optional so it is absent from the sample; the list must still include it.
    expect([...CANONICAL_FIELD_NAMES].sort()).toEqual([...mergeable, "parent"].sort());
    expect(new Set(CANONICAL_FIELD_NAMES).size).toBe(CANONICAL_FIELD_NAMES.length);
  });
});

function draft(overrides: Partial<RemoteDraft> = {}): RemoteDraft {
  return {
    syncId: "sync-1",
    title: "Task 7",
    description: "Description",
    status: "pending",
    priority: "medium",
    blockedBy: [],
    ...overrides,
  };
}

function task(id: number): Task {
  return {
    id,
    title: `Task ${id}`,
    description: "Description",
    details: "Details",
    testStrategy: "Test strategy",
    status: "pending",
    priority: "medium",
    dependencies: [],
    subtasks: [],
  };
}
