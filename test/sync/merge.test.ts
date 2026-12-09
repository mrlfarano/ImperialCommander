import {
  DEFAULT_FIELD_OWNERS,
  type FieldOwner,
  decideField,
  mergeFields,
} from "../../src/sync/merge.js";
import type { CanonicalFields } from "../../src/sync/tracker.js";

const EARLY = "2026-12-09T09:00:00.000Z";
const LATE = "2026-12-09T10:00:00.000Z";

describe("decideField: the merge table", () => {
  const decide = (
    l: unknown,
    r: unknown,
    b: unknown,
    owner: FieldOwner = "newest",
    times: { local?: string; remote?: string } = { local: EARLY, remote: LATE },
  ) => decideField("title", l, r, b, true, owner, times).kind;

  it.each([
    ["nothing changed", "A", "A", "A", "unchanged"],
    ["local only", "L", "A", "A", "push"],
    ["remote only", "A", "R", "A", "pull"],
    ["both, same value", "X", "X", "A", "converged"],
  ])("%s → %s", (_name, l, r, b, expected) => {
    expect(decide(l, r, b)).toBe(expected);
  });

  it("both changed: the owner decides", () => {
    expect(decide("L", "R", "A", "local")).toBe("push");
    expect(decide("L", "R", "A", "remote")).toBe("pull");
  });

  it("both changed, newest: the later edit wins", () => {
    expect(decide("L", "R", "A", "newest", { local: LATE, remote: EARLY })).toBe("push");
    expect(decide("L", "R", "A", "newest", { local: EARLY, remote: LATE })).toBe("pull");
  });

  it("both changed, newest: a tie or a missing time is a conflict, never a guess", () => {
    expect(decide("L", "R", "A", "newest", { local: LATE, remote: LATE })).toBe("conflict");
    expect(decide("L", "R", "A", "newest", { remote: LATE })).toBe("conflict");
    expect(decide("L", "R", "A", "newest", { local: "garbage", remote: LATE })).toBe("conflict");
  });

  it("a remote-only edit to a local-owned field is a suggestion, not applied", () => {
    expect(decide("A", "R", "A", "local")).toBe("suggestion");
  });

  it("a local-only edit to a remote-owned field is still pushed", () => {
    expect(decide("L", "A", "A", "remote")).toBe("push");
  });

  it("with no agreed base, local wins once unless both already agree", () => {
    expect(decideField("title", "L", "R", undefined, false, "remote", {}).kind).toBe("push");
    expect(decideField("title", "X", "X", undefined, false, "remote", {}).kind).toBe("converged");
  });

  it("compares normalized values: line endings, trailing spaces and blocker order are not edits", () => {
    expect(decideField("description", "a\r\nb  ", "a\nb", "a\nb", true, "newest", {}).kind).toBe(
      "unchanged",
    );
    expect(
      decideField("blockedBy", ["b", "a"], ["a", "b"], ["a", "b"], true, "local", {}).kind,
    ).toBe("unchanged");
    expect(decideField("blockedBy", ["a"], ["a", "c"], ["a"], true, "local", {}).kind).toBe(
      "suggestion",
    );
  });
});

describe("mergeFields", () => {
  const f = (overrides: Partial<CanonicalFields> = {}): CanonicalFields => ({
    title: "T",
    description: "D",
    status: "pending",
    priority: "medium",
    blockedBy: [],
    ...overrides,
  });
  const run = (
    local: CanonicalFields,
    remote: CanonicalFields | null,
    base: CanonicalFields | null,
    times = { local: EARLY, remote: LATE },
  ) =>
    mergeFields({
      local,
      remote,
      base,
      owners: DEFAULT_FIELD_OWNERS,
      times,
      fields: ["title", "description", "status", "priority", "blockedBy"],
      now: LATE,
    });

  it("splits a mixed change into push, pull and a new base", () => {
    const base = f();
    const result = run(f({ title: "Local title" }), f({ status: "in-progress" }), base);

    expect(result.push).toEqual({ title: "Local title" });
    expect(result.pull).toEqual({ status: "in-progress" });
    expect(result.base).toMatchObject({ title: "Local title", status: "in-progress" });
    expect(result.conflicts).toEqual([]);
  });

  it("keeps the old base value for a conflicted field and records it", () => {
    const base = f();
    const result = run(f({ title: "Mine" }), f({ title: "Theirs" }), base, {
      local: LATE,
      remote: LATE,
    });

    expect(result.push).toEqual({});
    expect(result.pull).toEqual({});
    expect(result.base.title).toBe("T");
    expect(result.conflicts).toEqual([
      { field: "title", local: "Mine", remote: "Theirs", detectedAt: LATE },
    ]);
  });

  it("uses the remote-wins default for priority", () => {
    const result = run(f({ priority: "high" }), f({ priority: "low" }), f(), {
      local: LATE,
      remote: EARLY,
    });

    expect(result.pull).toEqual({ priority: "low" });
  });

  it("treats an unknown remote as unchanged", () => {
    const result = run(f({ description: "edited" }), null, f());

    expect(result.push).toEqual({ description: "edited" });
    expect(result.pull).toEqual({});
  });

  it("pushes every field when neither remote nor base is known", () => {
    const local = f({ title: "X", blockedBy: ["s1"] });
    const result = run(local, null, null);

    expect(result.push).toEqual({
      title: "X",
      description: "D",
      status: "pending",
      priority: "medium",
      blockedBy: ["s1"],
    });
  });

  it("carries the remote's native status into the base", () => {
    const result = run(f(), f({ nativeStatus: "Backlog" }), f());

    expect(result.base.nativeStatus).toBe("Backlog");
  });
});
