import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Task } from "../../src/schemas/index.js";
import { FileTaskRepository } from "../../src/storage/index.js";
import { runSyncEngine } from "../../src/sync/engine.js";
import { type SyncState, emptySyncState } from "../../src/sync/state.js";
import { FakeTracker } from "../support/fake-tracker.js";

/** A tracker that stores descriptions lower-cased, so they read back differently. */
class LossyTracker extends FakeTracker {
  roundTrip(field: "title" | "description", value: string): string {
    return field === "description" ? value.toLowerCase() : value;
  }
}

const OLD = new Date("2026-12-09T08:00:00.000Z");
const NEW = new Date("2026-12-09T12:00:00.000Z");

async function harness() {
  const fake = new LossyTracker({ startAt: "2026-12-09T09:00:00.000Z" });
  const storePath = join(await mkdtemp(join(tmpdir(), "imperial-round-trip-")), "tasks.json");
  const repo = (now = OLD) => new FileTaskRepository({ storePath, now });
  let state: SyncState = emptySyncState();
  const run = async () => {
    const result = await runSyncEngine({
      target: "fake",
      tag: "master",
      selector: { label: "ic-master" },
      adapter: fake,
      repository: repo(),
      state,
      persist: async (next) => {
        state = next;
      },
    });
    state = result.state;
    return result;
  };
  return { fake, repo, run };
}

const task = (description: string): Task => ({
  id: 1,
  title: "Task",
  description,
  details: "",
  testStrategy: "",
  status: "pending",
  priority: "medium",
  dependencies: [],
  subtasks: [],
});

describe("round-trip absorption", () => {
  it("treats a remote value that is just the base after a round trip as unchanged", async () => {
    const h = await harness();
    await h.repo().create(task("Hello World"));
    await h.run();
    const [issue] = h.fake.all();
    // The tracker "stored" it lower-cased, and someone renamed the issue.
    h.fake.remoteEdit(issue?.externalId ?? "", { description: "hello world", title: "Renamed" });

    const result = await h.run();

    expect(result.plan).toMatchObject([{ action: "pull", fields: ["title"] }]);
    expect((await h.repo().findAll({ tag: "master" }))[0]?.description).toBe("Hello World");
  });

  it("still pushes a local edit when the remote matches the base exactly", async () => {
    const h = await harness();
    await h.repo().create(task("hello"));
    await h.run();
    const [issue] = h.fake.all();

    // Local "HELLO" round-trips to "hello", which is also the untouched remote value. That must
    // not be read as the remote having converged on the local edit.
    await h.repo(NEW).update(1, { description: "HELLO" });
    h.fake.remoteEdit(issue?.externalId ?? "", { title: "Renamed" });

    const result = await h.run();

    expect(result.plan).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ action: "push", fields: ["description"] }),
      ]),
    );
    expect(h.fake.get(issue?.externalId ?? "")?.description).toBe("HELLO");
  });
});
