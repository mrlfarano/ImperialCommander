import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileTaskRepository } from "../../src/storage/index.js";
import { runSyncEngine } from "../../src/sync/engine.js";
import { RequestScheduler } from "../../src/sync/http/scheduler.js";
import { JIRA_PULL_LOOKBACK_MS, JiraAdapter } from "../../src/sync/jira/adapter.js";
import { adfToMarkdown } from "../../src/sync/jira/adf.js";
import { JiraClient } from "../../src/sync/jira/client.js";
import {
  jiraMarkerLabel,
  jiraTimestamp,
  jqlSince,
  priorityFromJira,
  selectorJql,
  statusFromJira,
} from "../../src/sync/jira/mapping.js";
import { type SyncState, cursorKey, emptySyncState } from "../../src/sync/state.js";
import { type TrackerTarget, parseTrackerTargets } from "../../src/sync/targets.js";
import { type RemoteIssue, UnsupportedOperationError } from "../../src/sync/tracker.js";
import { FakeJira, type FakeJiraOptions } from "../support/fake-jira.js";

const SYNC_ID = "3f2a9c1e-7b4d-4e8a-9c0f-1234567890ab";

function makeTarget(overrides: Record<string, unknown> = {}): TrackerTarget {
  const { targets, errors } = parseTrackerTargets({
    "jira-main": {
      provider: "jira",
      site: "https://example.atlassian.net",
      project: "ICM",
      tags: { master: { label: "ic-master" } },
      ...overrides,
    },
  });
  const target = targets[0];
  if (!target) throw new Error(errors.map((e) => e.message).join("; "));
  return target;
}

function setup(options: FakeJiraOptions = {}, targetOverrides: Record<string, unknown> = {}) {
  const jira = new FakeJira(options);
  const client = new JiraClient({
    site: jira.site,
    email: "bot@example.com",
    token: "t",
    gateway: "site",
    fetch: jira.fetch,
    scheduler: new RequestScheduler({ clock: { now: () => 0, sleep: async () => undefined } }),
  });
  const adapter = new JiraAdapter({ client, target: makeTarget(targetOverrides) });
  return { jira, adapter };
}

async function collect(iterable: AsyncIterable<RemoteIssue>): Promise<RemoteIssue[]> {
  const out: RemoteIssue[] = [];
  for await (const item of iterable) out.push(item);
  return out;
}

const paragraph = (text: string) => ({ type: "paragraph", content: [{ type: "text", text }] });
const doc = (...content: unknown[]) => ({ type: "doc", version: 1, content });

describe("Jira mapping", () => {
  it("makes the short marker label from a syncId", () => {
    expect(jiraMarkerLabel(SYNC_ID)).toBe("ic-3f2a9c1e");
  });

  it("maps statuses: statusMap first, then well-known names, then the category", () => {
    const map = { pending: "To Do", deferred: "To Do", review: "QA" };
    expect(statusFromJira({ name: "to do" }, map)).toBe("pending");
    expect(statusFromJira({ name: "QA", statusCategory: { key: "indeterminate" } }, map)).toBe(
      "review",
    );
    expect(statusFromJira({ name: "Backlog", statusCategory: { key: "new" } })).toBe("deferred");
    expect(statusFromJira({ name: "In Review", statusCategory: { key: "indeterminate" } })).toBe(
      "review",
    );
    expect(statusFromJira({ name: "Won't Do", statusCategory: { key: "done" } })).toBe("cancelled");
    expect(statusFromJira({ name: "Doing", statusCategory: { key: "indeterminate" } })).toBe(
      "in-progress",
    );
    expect(statusFromJira({ name: "Shipped", statusCategory: { key: "done" } })).toBe("done");
    expect(statusFromJira({ name: "Mystery" })).toBe("pending");
    expect(statusFromJira(undefined)).toBe("pending");
  });

  it("maps priorities, honouring priorityMap", () => {
    expect(priorityFromJira({ name: "Highest" })).toBe("high");
    expect(priorityFromJira({ name: "Medium" })).toBe("medium");
    expect(priorityFromJira({ name: "Lowest" })).toBe("low");
    expect(priorityFromJira({ name: "P1" }, { high: "P1" })).toBe("high");
    expect(priorityFromJira({ name: "P9" })).toBeNull();
    expect(priorityFromJira(null)).toBeNull();
  });

  it("builds JQL from a selector, quoting values and rejecting what Jira cannot select by", () => {
    expect(selectorJql({ label: "ic-master" }, "ICM")).toBe(
      'project = "ICM" AND labels = "ic-master"',
    );
    expect(selectorJql({ epic: "ICM-120", project: "OPS" }, "ICM")).toBe(
      'project = "OPS" AND parent = "ICM-120"',
    );
    expect(selectorJql({ component: 'say "hi"' })).toBe('component = "say \\"hi\\""');
    expect(selectorJql({ project: "OPS" })).toBe('project = "OPS"');
    expect(() => selectorJql({ milestone: "v1" }, "ICM")).toThrow(
      /cannot select issues by milestone/,
    );
    expect(() => selectorJql({}, "ICM")).toThrow(/needs a label, epic, project or component/);
  });

  it("writes the cursor as a JQL date: minus the lookback, floored, in the account's zone", () => {
    expect(jqlSince("2026-12-09T15:03:30.500Z", JIRA_PULL_LOOKBACK_MS)).toBe("2026-12-09 15:01");
    expect(jqlSince("2026-12-09T15:03:30.500Z", JIRA_PULL_LOOKBACK_MS, "America/New_York")).toBe(
      "2026-12-09 10:01",
    );
    expect(jqlSince("2026-12-09T00:01:00.000Z", JIRA_PULL_LOOKBACK_MS, "Not/AZone")).toBe(
      "2026-12-08 23:59",
    );
  });

  it("normalizes Jira timestamps to ISO UTC", () => {
    expect(jiraTimestamp("2026-12-09T10:00:00.123+0000")).toBe("2026-12-09T10:00:00.123Z");
    expect(jiraTimestamp("2026-12-09T05:00:00.000-0500")).toBe("2026-12-09T10:00:00.000Z");
  });
});

describe("ADF to Markdown", () => {
  it("renders the common description nodes", () => {
    const adf = doc(
      { type: "heading", attrs: { level: 2 }, content: [{ type: "text", text: "Goal" }] },
      {
        type: "paragraph",
        content: [
          { type: "text", text: "Ship ", marks: [{ type: "strong" }] },
          { type: "text", text: "it", marks: [{ type: "em" }] },
          { type: "text", text: " via " },
          { type: "text", text: "run()", marks: [{ type: "code" }] },
          { type: "hardBreak" },
          {
            type: "text",
            text: "docs",
            marks: [{ type: "link", attrs: { href: "https://example.com" } }],
          },
          { type: "text", text: " cc " },
          { type: "mention", attrs: { id: "abc", text: "@Ada" } },
          { type: "text", text: " " },
          { type: "emoji", attrs: { shortName: ":tada:", text: "🎉" } },
        ],
      },
      {
        type: "bulletList",
        content: [
          { type: "listItem", content: [paragraph("one")] },
          {
            type: "listItem",
            content: [
              paragraph("two"),
              {
                type: "bulletList",
                content: [{ type: "listItem", content: [paragraph("nested")] }],
              },
            ],
          },
        ],
      },
      {
        type: "orderedList",
        attrs: { order: 3 },
        content: [{ type: "listItem", content: [paragraph("third")] }],
      },
      {
        type: "taskList",
        content: [
          { type: "taskItem", attrs: { state: "DONE" }, content: [{ type: "text", text: "done" }] },
          { type: "taskItem", attrs: { state: "TODO" }, content: [{ type: "text", text: "todo" }] },
        ],
      },
      {
        type: "codeBlock",
        attrs: { language: "ts" },
        content: [{ type: "text", text: "const a = 1;" }],
      },
      { type: "blockquote", content: [paragraph("quoted")] },
      { type: "panel", attrs: { panelType: "info" }, content: [paragraph("note")] },
      { type: "rule" },
      {
        type: "table",
        content: [
          {
            type: "tableRow",
            content: [
              { type: "tableHeader", content: [paragraph("A")] },
              { type: "tableHeader", content: [paragraph("B")] },
            ],
          },
          {
            type: "tableRow",
            content: [
              { type: "tableCell", content: [paragraph("1")] },
              { type: "tableCell", content: [paragraph("x|y")] },
            ],
          },
        ],
      },
      { type: "mediaSingle", content: [{ type: "media", attrs: { id: "m" } }] },
    );

    expect(adfToMarkdown(adf)).toBe(
      [
        "## Goal",
        "",
        "**Ship **_it_ via `run()`",
        "[docs](https://example.com) cc @Ada 🎉",
        "",
        "- one",
        "- two",
        "  - nested",
        "",
        "3. third",
        "",
        "- [x] done",
        "- [ ] todo",
        "",
        "```ts",
        "const a = 1;",
        "```",
        "",
        "> quoted",
        "",
        "> note",
        "",
        "---",
        "",
        "| A | B |",
        "| --- | --- |",
        "| 1 | x\\|y |",
      ].join("\n"),
    );
  });

  it("handles empty and legacy values", () => {
    expect(adfToMarkdown(null)).toBe("");
    expect(adfToMarkdown(undefined)).toBe("");
    expect(adfToMarkdown("plain wiki text")).toBe("plain wiki text");
    expect(adfToMarkdown(doc())).toBe("");
  });
});

describe("JiraAdapter scope", () => {
  it("checks the project and epic exist", async () => {
    const { jira, adapter } = setup();
    jira.put({ key: "ICM-120", summary: "Auth epic" });

    const scope = await adapter.resolveScope({ epic: "ICM-120" });
    expect(scope.data).toMatchObject({ jql: 'project = "ICM" AND parent = "ICM-120"' });

    await expect(adapter.resolveScope({ label: "x", project: "NOPE" })).rejects.toThrow(
      /Jira project NOPE was not found/,
    );
    await expect(adapter.resolveScope({ epic: "ICM-999" })).rejects.toThrow(
      /Jira epic ICM-999 was not found/,
    );
    await expect(adapter.resolveScope({ repo: "a/b" })).rejects.toThrow(
      /cannot select issues by repo/,
    );
  });
});

describe("JiraAdapter.listChanged", () => {
  it("lists every issue in scope across pages, in update order, as canonical issues", async () => {
    const { jira, adapter } = setup({ pageSize: 2 });
    for (let i = 1; i <= 5; i++) jira.put({ key: `ICM-${i}`, labels: ["ic-master"] });
    jira.put({ key: "ICM-6", labels: ["other"] });
    jira.put({ key: "OPS-1", project: "OPS", labels: ["ic-master"] });
    jira.edit("ICM-2", {
      summary: "Log in",
      description: doc(paragraph("With **SSO**")),
      status: { name: "In Progress", category: "indeterminate" },
      priority: "Highest",
      properties: { "impcom.sync": { syncId: SYNC_ID, tag: "master" } },
    });

    const scope = await adapter.resolveScope({ label: "ic-master" });
    const issues = await collect(adapter.listChanged(scope, {}));

    expect(issues.map((i) => i.externalKey)).toEqual(["ICM-1", "ICM-3", "ICM-4", "ICM-5", "ICM-2"]);
    expect(issues.at(-1)).toEqual({
      externalId: "10001",
      externalKey: "ICM-2",
      url: "https://example.atlassian.net/browse/ICM-2",
      title: "Log in",
      description: "With **SSO**",
      status: "in-progress",
      nativeStatus: "In Progress",
      priority: "high",
      blockedBy: [],
      updatedAt: "2026-12-09T09:00:08.000Z",
      version: "2026-12-09T09:00:08.000+0000",
      archived: false,
      syncId: SYNC_ID,
    });
    expect(jira.searches()[0]).toBe(
      'project = "ICM" AND labels = "ic-master" ORDER BY updated ASC, key ASC',
    );
    // Three pages of two, each asking for the impcom.sync property.
    const searches = jira.requests.filter((r) => r.path === "/rest/api/3/search/jql");
    expect(searches).toHaveLength(3);
    expect(searches[0]?.query.get("properties")).toBe("impcom.sync");
    expect(searches[1]?.query.get("nextPageToken")).toBe("2");
  });

  it("searches from the cursor minus two minutes, so a late-indexed edit is not missed", async () => {
    const { jira, adapter } = setup();
    jira.put({ key: "ICM-1", labels: ["ic-master"], updated: "2026-12-09T09:58:00.000Z" });
    jira.put({ key: "ICM-2", labels: ["ic-master"], updated: "2026-12-09T09:59:30.000Z" });
    jira.put({ key: "ICM-3", labels: ["ic-master"], updated: "2026-12-09T10:00:10.000Z" });

    const scope = await adapter.resolveScope({ label: "ic-master" });
    const issues = await collect(adapter.listChanged(scope, { since: "2026-12-09T10:00:45.000Z" }));

    expect(jira.searches()[0]).toBe(
      'project = "ICM" AND labels = "ic-master" AND updated >= "2026-12-09 09:58" ORDER BY updated ASC, key ASC',
    );
    expect(issues.map((i) => i.externalKey)).toEqual(["ICM-1", "ICM-2", "ICM-3"]);
  });

  it("uses the account's time zone for the JQL date", async () => {
    const { jira, adapter } = setup({ timeZone: "Asia/Tokyo" });
    const scope = await adapter.resolveScope({ label: "ic-master" });
    await collect(adapter.listChanged(scope, { since: "2026-12-09T10:00:45.000Z" }));
    expect(jira.searches()[0]).toContain('updated >= "2026-12-09 18:58"');
  });

  it("yields an issue once when pages overlap", async () => {
    const { jira, adapter } = setup({ pageSize: 2, overlap: true });
    for (let i = 1; i <= 4; i++) jira.put({ key: `ICM-${i}`, labels: ["ic-master"] });

    const scope = await adapter.resolveScope({ label: "ic-master" });
    const issues = await collect(adapter.listChanged(scope, {}));

    expect(issues.map((i) => i.externalKey)).toEqual(["ICM-1", "ICM-2", "ICM-3", "ICM-4"]);
  });

  it("uses the target's status and priority maps", async () => {
    const { jira, adapter } = setup(
      {},
      { statusMap: { review: "QA" }, priorityMap: { low: "Someday" } },
    );
    jira.put({
      key: "ICM-1",
      labels: ["ic-master"],
      status: { name: "QA", category: "indeterminate" },
      priority: "Someday",
    });
    const scope = await adapter.resolveScope({ label: "ic-master" });
    const [issue] = await collect(adapter.listChanged(scope, {}));
    expect(issue).toMatchObject({ status: "review", priority: "low" });
  });
});

describe("JiraAdapter.findByMarker", () => {
  it("finds an issue by its label anywhere, preferring a full syncId match", async () => {
    const { jira, adapter } = setup();
    const label = jiraMarkerLabel(SYNC_ID);
    jira.put({ key: "ICM-1", labels: [label] });
    jira.put({
      key: "OPS-7",
      project: "OPS",
      labels: [label],
      properties: { "impcom.sync": { syncId: SYNC_ID } },
    });
    const scope = await adapter.resolveScope({ label: "ic-master" });

    expect((await adapter.findByMarker(scope, SYNC_ID))?.externalKey).toBe("OPS-7");
    expect(jira.searches().at(-1)).toBe(`labels = "${label}" ORDER BY created ASC`);
  });

  it("falls back to a label-only match, ignores another syncId's issue, and returns nothing when absent", async () => {
    const { jira, adapter } = setup();
    const scope = await adapter.resolveScope({ label: "ic-master" });
    expect(await adapter.findByMarker(scope, SYNC_ID)).toBeUndefined();

    const label = jiraMarkerLabel(SYNC_ID);
    jira.put({
      key: "ICM-1",
      labels: [label],
      properties: { "impcom.sync": { syncId: "3f2a9c1e-0000-0000-0000-000000000000" } },
    });
    expect(await adapter.findByMarker(scope, SYNC_ID)).toBeUndefined();

    jira.put({ key: "ICM-2", labels: [label] });
    expect((await adapter.findByMarker(scope, SYNC_ID))?.externalKey).toBe("ICM-2");
  });
});

describe("JiraAdapter push side", () => {
  it("does not write yet", async () => {
    const { adapter } = setup();
    const scope = await adapter.resolveScope({ label: "ic-master" });
    const ref = { externalId: "1" };
    await expect(
      adapter.create(scope, {
        syncId: SYNC_ID,
        title: "x",
        description: "",
        status: "pending",
        priority: null,
        blockedBy: [],
      }),
    ).rejects.toBeInstanceOf(UnsupportedOperationError);
    await expect(adapter.update(ref, { title: "y" })).rejects.toBeInstanceOf(
      UnsupportedOperationError,
    );
    await expect(adapter.close(ref, "done")).rejects.toBeInstanceOf(UnsupportedOperationError);
    expect(adapter.capabilities).toMatchObject({ pull: true, update: false });
  });
});

describe("pulling Jira through the sync engine", () => {
  it("imports issues as tasks, pulls later edits, and leaves unchanged re-reads alone", async () => {
    const { jira, adapter } = setup({ pageSize: 2 });
    jira.put({
      key: "ICM-1",
      labels: ["ic-master"],
      summary: "Set up SSO",
      description: doc(paragraph("Okta first")),
      status: { name: "In Progress", category: "indeterminate" },
      priority: "High",
    });
    jira.put({ key: "ICM-2", labels: ["ic-master"], summary: "Write docs", priority: null });

    const dir = await mkdtemp(join(tmpdir(), "imperial-jira-pull-"));
    const repository = new FileTaskRepository({ storePath: join(dir, "tasks.json") });
    let state: SyncState = emptySyncState();
    const run = async () => {
      const result = await runSyncEngine({
        target: "jira-main",
        tag: "master",
        selector: { label: "ic-master" },
        adapter,
        repository,
        state,
        importRemote: true,
        direction: "pull",
        persist: async (next) => {
          state = next;
        },
      });
      state = result.state;
      return result;
    };

    const first = await run();
    expect(first.errors).toBe(0);
    expect(first.plan.map((p) => p.action)).toEqual(["import", "import"]);
    const imported = await repository.findAll({ tag: "master" });
    expect(imported.map((t) => [t.title, t.description, t.status, t.priority])).toEqual([
      ["Set up SSO", "Okta first", "in-progress", "high"],
      ["Write docs", "", "pending", "medium"],
    ]);
    expect(state.cursors[cursorKey("jira-main", "master")]?.since).toBe("2026-12-09T09:00:02.000Z");

    // The lookback lists both issues again; neither changed, so nothing happens.
    expect((await run()).plan).toEqual([]);

    jira.edit("ICM-1", {
      status: { name: "Done", category: "done" },
      summary: "Set up SSO (Okta)",
    });
    const third = await run();
    expect(third.plan.map((p) => p.action)).toEqual(["pull"]);
    const [sso] = await repository.findAll({ tag: "master" });
    expect(sso).toMatchObject({ title: "Set up SSO (Okta)", status: "done" });
  });
});
