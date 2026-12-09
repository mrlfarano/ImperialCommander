import { FakeTracker } from "../support/fake-tracker.js";
import { draft, runTrackerContract } from "../support/tracker-contract.js";

// The fake is the reference implementation: it must pass the same contract real adapters do.
runTrackerContract("FakeTracker", async () => {
  const adapter = new FakeTracker();
  return {
    adapter,
    selector: { label: "ic-master" },
    invalidSelector: {},
    archive: async (ref) => adapter.archive(ref.externalId),
  };
});

runTrackerContract("FakeTracker (project scope, page size 1, no relations)", async () => {
  const adapter = new FakeTracker({
    pageSize: 1,
    capabilities: { dependencies: false, subtasks: false, comments: false },
  });
  return {
    adapter,
    selector: { project: "ICM" },
    archive: async (ref) => adapter.archive(ref.externalId),
  };
});

describe("FakeTracker test hooks", () => {
  const selector = { label: "ic-master" };

  it("keeps scopes apart", async () => {
    const fake = new FakeTracker();
    const a = await fake.resolveScope({ label: "ic-a" });
    const b = await fake.resolveScope({ label: "ic-b" });
    const issue = await fake.create(a, draft());

    await expect(fake.findByMarker(b, issue.syncId as string)).resolves.toBeUndefined();
    const inB = [];
    for await (const i of fake.listChanged(b, {})) inB.push(i);
    expect(inB).toEqual([]);
  });

  it("remoteEdit acts like a person in the tracker UI", async () => {
    const fake = new FakeTracker();
    const scope = await fake.resolveScope(selector);
    const created = await fake.create(scope, draft({ title: "Mine" }));

    const edited = fake.remoteEdit(created.externalId, { status: "in-progress" });

    expect(edited.status).toBe("in-progress");
    expect(edited.version).not.toBe(created.version);
    expect(edited.updatedAt > created.updatedAt).toBe(true);
    expect(fake.count("update")).toBe(0);
  });

  it("injects a failure before a create, leaving nothing behind", async () => {
    const fake = new FakeTracker();
    const scope = await fake.resolveScope(selector);
    fake.failNext("create", "before");

    await expect(fake.create(scope, draft())).rejects.toThrow(/Injected create failure/);
    expect(fake.all()).toEqual([]);
    await expect(fake.create(scope, draft())).resolves.toBeTruthy();
  });

  it("injects a failure after a create commits, like a timeout on success", async () => {
    const fake = new FakeTracker();
    const scope = await fake.resolveScope(selector);
    const input = draft();
    fake.failNext("create", "after");

    await expect(fake.create(scope, input)).rejects.toThrow(/after commit/);
    // The issue exists anyway: only a marker lookup can stop a retry from duplicating it.
    await expect(fake.findByMarker(scope, input.syncId)).resolves.toMatchObject({
      syncId: input.syncId,
    });
    expect(fake.all()).toHaveLength(1);
  });

  it("seeds remote-only issues without a marker, and purges hard-deleted ones", async () => {
    const fake = new FakeTracker();
    const scope = await fake.resolveScope(selector);
    const seeded = fake.seedRemote(selector, {
      title: "Filed in the tracker",
      description: "",
      status: "pending",
      priority: null,
      blockedBy: [],
    });

    expect(seeded.syncId).toBeUndefined();
    const listed = [];
    for await (const i of fake.listChanged(scope, {})) listed.push(i);
    expect(listed.map((i) => i.externalId)).toEqual([seeded.externalId]);

    fake.purge(seeded.externalId);
    expect(fake.get(seeded.externalId)).toBeUndefined();
  });

  it("refuses edits to archived issues", async () => {
    const fake = new FakeTracker();
    const scope = await fake.resolveScope(selector);
    const created = await fake.create(scope, draft());
    fake.archive(created.externalId);

    await expect(fake.update(created, { title: "x" })).rejects.toThrow(/not found/);
  });

  it("uses a deterministic clock", async () => {
    const fake = new FakeTracker({ startAt: "2026-01-01T00:00:00.000Z" });
    const scope = await fake.resolveScope(selector);

    const created = await fake.create(scope, draft());

    expect(created.updatedAt).toBe("2026-01-01T00:00:01.000Z");
    expect(fake.now()).toBe("2026-01-01T00:00:01.000Z");
  });
});
