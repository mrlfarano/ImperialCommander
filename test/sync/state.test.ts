import { mkdtemp, readFile, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fieldsEqual, hashFields, normalizeText } from "../../src/sync/fields.js";
import {
  type Binding,
  SyncStateError,
  cursorKey,
  emptySyncState,
  findBinding,
  migrateLegacyMappings,
  readSyncState,
  resolveSyncStatePath,
  setCursor,
  upsertBinding,
  writeSyncState,
} from "../../src/sync/state.js";
import type { CanonicalFields } from "../../src/sync/tracker.js";

const fields = (overrides: Partial<CanonicalFields> = {}): CanonicalFields => ({
  title: "Task",
  description: "Body",
  status: "pending",
  priority: "medium",
  blockedBy: [],
  ...overrides,
});

describe("field hashing", () => {
  it("ignores line endings, trailing spaces, surrounding blank lines and blocker order", () => {
    const a = fields({ description: "line one  \r\nline two\r\n\r\n", blockedBy: ["b", "a", "a"] });
    const b = fields({ description: "\nline one\nline two", blockedBy: ["a", "b"] });

    expect(hashFields(a)).toBe(hashFields(b));
    expect(fieldsEqual(a, b)).toBe(true);
  });

  it("ignores nativeStatus but not real edits", () => {
    expect(
      fieldsEqual(fields({ nativeStatus: "To Do" }), fields({ nativeStatus: "Backlog" })),
    ).toBe(true);
    for (const changed of [
      fields({ title: "Other" }),
      fields({ description: "Other" }),
      fields({ status: "done" }),
      fields({ priority: "high" }),
      fields({ priority: null }),
      fields({ parent: "p" }),
      fields({ blockedBy: ["x"] }),
    ]) {
      expect(fieldsEqual(fields(), changed)).toBe(false);
    }
  });

  it("keeps interior whitespace, which can be meaningful in Markdown", () => {
    expect(normalizeText("a\n\n  indented")).toBe("a\n\n  indented");
  });
});

describe("sync state", () => {
  let dir: string;
  let opts: { statePath: string; legacyMappingPath: string };

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "imperial-sync-state-"));
    opts = { statePath: join(dir, "sync-state.json"), legacyMappingPath: join(dir, "legacy.json") };
  });

  const binding = (overrides: Partial<Binding> = {}): Binding => ({
    target: "jira-main",
    provider: "jira",
    tag: "master",
    taskId: "1",
    syncId: "sync-1",
    externalId: "10001",
    externalKey: "ICM-1",
    url: "https://example.atlassian.net/browse/ICM-1",
    remoteVersion: "2026-12-09T10:00:00.000+0000",
    base: fields(),
    baseHash: hashFields(fields()),
    state: "active",
    lastSyncedAt: "2026-12-09T10:00:00.000Z",
    ...overrides,
  });

  it("defaults the path under the project config dir", () => {
    expect(resolveSyncStatePath({ projectRoot: "/p" })).toMatch(/sync-state\.json$/);
  });

  it("reads an empty state when nothing exists", async () => {
    await expect(readSyncState(opts)).resolves.toEqual({
      state: emptySyncState(),
      migrated: false,
    });
  });

  it("round-trips bindings and cursors", async () => {
    let state = upsertBinding(emptySyncState(), binding());
    state = setCursor(state, "jira-main", "master", { since: "2026-12-09T10:00:00.000Z" });

    await writeSyncState(state, opts);
    const loaded = await readSyncState(opts);

    expect(loaded.migrated).toBe(false);
    expect(loaded.state).toEqual(state);
    expect(loaded.state.cursors[cursorKey("jira-main", "master")]).toEqual({
      since: "2026-12-09T10:00:00.000Z",
    });
  });

  it("leaves no temp files behind after a write", async () => {
    await writeSyncState(upsertBinding(emptySyncState(), binding()), opts);

    expect(await readdir(dir)).toEqual(["sync-state.json"]);
  });

  it("allows a pending create without an externalId, but only with a syncId", async () => {
    const pending = binding({
      externalId: "",
      state: "pending-create",
      base: null,
      baseHash: null,
    });
    await writeSyncState(upsertBinding(emptySyncState(), pending), opts);
    await expect(readSyncState(opts)).resolves.toMatchObject({
      state: { bindings: [{ state: "pending-create", externalId: "" }] },
    });

    await expect(
      writeSyncState(upsertBinding(emptySyncState(), { ...pending, syncId: undefined }), opts),
    ).rejects.toThrow(/syncId/);
    await expect(
      writeSyncState(
        upsertBinding(emptySyncState(), binding({ externalId: "", state: "tombstoned" })),
        opts,
      ),
    ).rejects.toThrow(/externalId/);
  });

  it("refuses to write an invalid state and keeps the old file intact", async () => {
    await writeSyncState(upsertBinding(emptySyncState(), binding()), opts);
    const before = await readFile(opts.statePath, "utf8");

    await expect(
      writeSyncState(upsertBinding(emptySyncState(), binding({ externalId: "" })), opts),
    ).rejects.toThrow();

    expect(await readFile(opts.statePath, "utf8")).toBe(before);
    expect(await readdir(dir)).toEqual(["sync-state.json"]);
  });

  it("fails loudly on a corrupt or wrong-shape file instead of treating it as empty", async () => {
    await writeFile(opts.statePath, "{ not json", "utf8");
    await expect(readSyncState(opts)).rejects.toBeInstanceOf(SyncStateError);

    await writeFile(opts.statePath, JSON.stringify({ version: 3, cursors: {}, bindings: [] }));
    await expect(readSyncState(opts)).rejects.toBeInstanceOf(SyncStateError);

    await writeFile(opts.statePath, JSON.stringify([]));
    await expect(readSyncState(opts)).rejects.toBeInstanceOf(SyncStateError);
  });

  it("upsertBinding replaces by (target, tag, task) without mutating the input", () => {
    const original = upsertBinding(emptySyncState(), binding());
    const next = upsertBinding(original, binding({ remoteVersion: "v2" }));
    const other = upsertBinding(next, binding({ tag: "feature" }));

    expect(original.bindings[0]?.remoteVersion).toBe("2026-12-09T10:00:00.000+0000");
    expect(next.bindings).toHaveLength(1);
    expect(next.bindings[0]?.remoteVersion).toBe("v2");
    expect(other.bindings).toHaveLength(2);
    expect(findBinding(other, "jira-main", "feature", "1")?.tag).toBe("feature");
    expect(findBinding(other, "jira-main", "master", "2")).toBeUndefined();
  });

  describe("v1 migration", () => {
    const v1 = [
      {
        provider: "jira",
        taskId: "1",
        externalId: "jira-1",
        url: "local://jira/1",
        lastSyncedAt: "2026-01-01T00:00:00.000Z",
      },
      {
        provider: "github",
        taskId: "2",
        tag: "feature",
        externalId: "gh-2",
        lastSyncedAt: "2026-01-02T00:00:00.000Z",
      },
      {
        provider: "hermes-kanban",
        taskId: "3",
        externalId: "dryrun-3",
        lastSyncedAt: "2026-01-03T00:00:00.000Z",
      },
      { provider: "t3-code", taskId: "4", externalId: "thread-4" },
    ];

    it("seeds active bindings with unknown base, default tag, and no dry-run placeholders", () => {
      const state = migrateLegacyMappings(v1 as never);

      expect(state.bindings.map((b) => [b.target, b.tag, b.taskId, b.externalId])).toEqual([
        ["jira", "master", "1", "jira-1"],
        ["github", "feature", "2", "gh-2"],
        ["t3-code", "master", "4", "thread-4"],
      ]);
      for (const b of state.bindings) {
        expect(b).toMatchObject({ base: null, baseHash: null, state: "active" });
        expect(b.syncId).toBeUndefined();
      }
    });

    it("keeps a row that v1 accepted even without lastSyncedAt", () => {
      const row = migrateLegacyMappings(v1 as never).bindings.find((b) => b.taskId === "4");

      expect(row?.lastSyncedAt).toBe("1970-01-01T00:00:00.000Z");
    });

    it("is used when only the legacy file exists, and not written back", async () => {
      await writeFile(opts.legacyMappingPath, JSON.stringify(v1), "utf8");

      const loaded = await readSyncState(opts);

      expect(loaded.migrated).toBe(true);
      expect(loaded.state.bindings).toHaveLength(3);
      expect(await readdir(dir)).toEqual(["legacy.json"]);
    });

    it("skips malformed rows when reading the legacy file", async () => {
      await writeFile(
        opts.legacyMappingPath,
        JSON.stringify([...v1, { nonsense: true }, null, "x"]),
        "utf8",
      );

      const loaded = await readSyncState(opts);

      expect(loaded.state.bindings.map((b) => b.taskId)).toEqual(["1", "2", "4"]);
    });

    it("prefers an existing v2 file over the legacy one", async () => {
      await writeFile(opts.legacyMappingPath, JSON.stringify(v1), "utf8");
      await writeSyncState(upsertBinding(emptySyncState(), binding()), opts);

      const loaded = await readSyncState(opts);

      expect(loaded.migrated).toBe(false);
      expect(loaded.state.bindings).toHaveLength(1);
    });

    it("treats an unreadable legacy file as empty, like the v1 reader did", async () => {
      await writeFile(opts.legacyMappingPath, "garbage", "utf8");

      await expect(readSyncState(opts)).resolves.toMatchObject({
        state: { bindings: [] },
        migrated: true,
      });
    });
  });
});
