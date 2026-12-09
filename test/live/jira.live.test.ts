/**
 * End-to-end checks against a real Jira Cloud sandbox project. Skipped unless these are set:
 *
 *   IMPCOM_JIRA_LIVE_SITE      https://your-sandbox.atlassian.net
 *   IMPCOM_JIRA_LIVE_PROJECT   key of a throwaway project, e.g. ICSYNC
 *   IMPCOM_JIRA_EMAIL          account email
 *   IMPCOM_JIRA_TOKEN          API token (classic or scoped)
 *
 * Run with `npm run test:live`. Every issue it creates carries a run-specific label and is
 * deleted at the end (set IMPCOM_JIRA_LIVE_KEEP=1 to keep them). What it learns about the site
 * (gateway mode, JQL date precision, entity-property search, endpoints) is written to a JSON
 * report, printed at the end, to settle the open Jira questions in the design doc (section 7).
 */
import { randomUUID } from "node:crypto";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Task } from "../../src/schemas/index.js";
import { FileTaskRepository } from "../../src/storage/index.js";
import { type SyncEngineOptions, runSyncEngine } from "../../src/sync/engine.js";
import { SYNC_ID_KEY } from "../../src/sync/identity.js";
import { JiraAdapter } from "../../src/sync/jira/adapter.js";
import { JiraApiError, JiraClient, type JiraConnection } from "../../src/sync/jira/client.js";
import {
  JIRA_SYNC_PROPERTY,
  jiraMarkerLabel,
  jqlSince,
  jqlString,
} from "../../src/sync/jira/mapping.js";
import { type SyncState, emptySyncState } from "../../src/sync/state.js";
import { parseTrackerTargets } from "../../src/sync/targets.js";

const env = process.env;
const LIVE = Boolean(
  env.IMPCOM_JIRA_LIVE_SITE &&
    env.IMPCOM_JIRA_LIVE_PROJECT &&
    env.IMPCOM_JIRA_EMAIL &&
    env.IMPCOM_JIRA_TOKEN,
);
const RUN = randomUUID().slice(0, 8);
const TAG_LABEL = `ic-live-${RUN}`;
const STEP_TIMEOUT = 180_000;

interface JiraIssueJson {
  id: string;
  key: string;
  fields: {
    summary?: string;
    labels?: string[];
    updated?: string;
    status?: { name: string; statusCategory?: { key?: string } };
    issuelinks?: Array<{
      type: { name: string; inward: string; outward: string };
      inwardIssue?: { key: string };
      outwardIssue?: { key: string };
    }>;
  };
}

describe.skipIf(!LIVE).sequential("Jira sandbox (live)", () => {
  const site = env.IMPCOM_JIRA_LIVE_SITE as string;
  const project = env.IMPCOM_JIRA_LIVE_PROJECT as string;
  const findings: Record<string, unknown> = { run: RUN, site, project };

  let client: JiraClient;
  let connection: JiraConnection;
  let adapter: JiraAdapter;
  let repo: () => FileTaskRepository;
  let state: SyncState = emptySyncState();

  const run = async (overrides: Partial<SyncEngineOptions> = {}) => {
    const result = await runSyncEngine({
      target: "jira-live",
      tag: "master",
      selector: { label: TAG_LABEL },
      adapter,
      repository: repo(),
      state,
      importRemote: false,
      persist: async (next) => {
        state = next;
      },
      ...overrides,
    });
    state = result.state;
    return result;
  };
  const issue = (key: string) =>
    client.get<JiraIssueJson>(`/rest/api/3/issue/${key}`, {
      query: { fields: "summary,labels,updated,status,issuelinks" },
    });
  const keyOf = (taskId: number) =>
    state.bindings.find((b) => b.taskId === String(taskId))?.externalKey as string;
  const task = async (id: number) =>
    (await repo().findAll({ tag: "master" })).find((t) => t.id === id) as Task;
  const searchKeys = async (jql: string) => {
    const page = await client.get<{ issues: Array<{ key: string }> }>("/rest/api/3/search/jql", {
      query: { jql, fields: "summary", maxResults: 50 },
    });
    return page.issues.map((i) => i.key);
  };
  /** Search is eventually consistent; retry until `check` passes or a minute goes by. */
  const eventually = async <T>(attempt: () => Promise<T>, check: (value: T) => boolean) => {
    const deadline = Date.now() + 60_000;
    for (;;) {
      const value = await attempt();
      if (check(value) || Date.now() > deadline) return value;
      await new Promise((resolve) => setTimeout(resolve, 3_000));
    }
  };
  const status = async (
    method: "GET" | "POST",
    path: string,
    options: { body?: unknown; query?: Record<string, string> } = {},
  ) => {
    try {
      await client.request(method, path, options);
      return 200;
    } catch (error) {
      if (error instanceof JiraApiError) return error.status;
      throw error;
    }
  };

  beforeAll(async () => {
    client = new JiraClient({
      site,
      email: env.IMPCOM_JIRA_EMAIL as string,
      token: env.IMPCOM_JIRA_TOKEN as string,
    });
    connection = await client.connect();
    const { targets, errors } = parseTrackerTargets({
      "jira-live": { provider: "jira", site, project, tags: { master: { label: TAG_LABEL } } },
    });
    if (!targets[0]) throw new Error(errors.map((e) => e.message).join("; "));
    adapter = new JiraAdapter({ client, target: targets[0] });
    const storePath = join(await mkdtemp(join(tmpdir(), "impcom-jira-live-")), "tasks.json");
    repo = () => new FileTaskRepository({ storePath });
    findings.connection = {
      mode: connection.mode,
      timeZone: connection.timeZone,
      cloudId: connection.cloudId,
    };
  }, STEP_TIMEOUT);

  afterAll(async () => {
    if (client && env.IMPCOM_JIRA_LIVE_KEEP !== "1") {
      const keys = new Set([
        ...state.bindings.flatMap((b) => (b.externalKey ? [b.externalKey] : [])),
        ...(await searchKeys(`labels = ${jqlString(TAG_LABEL)}`).catch(() => [])),
      ]);
      for (const key of keys) await client.delete(`/rest/api/3/issue/${key}`).catch(() => {});
      findings.deleted = [...keys];
    }
    const path = env.IMPCOM_JIRA_LIVE_REPORT ?? join(tmpdir(), `impcom-jira-live-${RUN}.json`);
    await writeFile(path, `${JSON.stringify(findings, null, 2)}\n`);
    console.log(`Jira live report: ${path}\n${JSON.stringify(findings, null, 2)}`);
  }, STEP_TIMEOUT);

  it(
    "pushes tasks with markers, labels and a Blocks link the right way round",
    async () => {
      await repo().create(localTask(1, "Live parent"));
      await repo().create({
        ...localTask(2, "Live child"),
        dependencies: [1],
        description: "## Plan\n\n- **bold** item\n- `code` item\n\n[docs](https://example.com)",
      });

      const first = await run();
      expect(first.errors).toBe(0);
      expect(first.plan.filter((p) => p.action === "create")).toHaveLength(2);

      const parent = await issue(keyOf(1));
      const child = await issue(keyOf(2));
      expect(parent.fields.labels).toEqual(expect.arrayContaining([TAG_LABEL]));
      expect(parent.fields.labels?.some((l) => /^ic-[0-9a-f]{8}$/.test(l))).toBe(true);
      const block = child.fields.issuelinks?.find((l) => l.inwardIssue?.key === parent.key);
      findings.blocksLink = block?.type ?? child.fields.issuelinks ?? null;
      expect(block, "child should be 'blocked by' the parent").toBeDefined();
    },
    STEP_TIMEOUT,
  );

  it(
    "settles: the next runs change nothing (no echo, no ADF churn)",
    async () => {
      const second = await eventually(run, (result) => result.plan.length === 0);
      findings.settledPlan = second.plan;
      expect(second.plan).toEqual([]);
    },
    STEP_TIMEOUT,
  );

  it(
    "pulls a summary edit and a transition made in Jira",
    async () => {
      const key = keyOf(1);
      await client.put(`/rest/api/3/issue/${key}`, { fields: { summary: "Edited in Jira" } });
      const { transitions } = await client.get<{
        transitions: Array<{ id: string; to: { name: string; statusCategory: { key: string } } }>;
      }>(`/rest/api/3/issue/${key}/transitions`);
      const start = transitions.find((t) => t.to.statusCategory.key === "indeterminate");
      if (start)
        await client.post(`/rest/api/3/issue/${key}/transitions`, { transition: { id: start.id } });

      const pulled = await eventually(
        async () => {
          await run();
          return task(1);
        },
        (t) => t.title === "Edited in Jira",
      );
      expect(pulled.title).toBe("Edited in Jira");
      if (start) expect(pulled.status).toBe("in-progress");
    },
    STEP_TIMEOUT * 2,
  );

  it(
    "pushes a local edit and closes through the workflow",
    async () => {
      await repo().update(2, { title: "Child renamed locally", status: "done" });
      const result = await run();
      expect(result.errors).toBe(0);

      const child = await issue(keyOf(2));
      expect(child.fields.summary).toBe("Child renamed locally");
      expect(child.fields.status?.statusCategory?.key).toBe("done");
      findings.doneStatus = child.fields.status?.name;
    },
    STEP_TIMEOUT,
  );

  it(
    "recovers from a crash right after a create without making a duplicate",
    async () => {
      const syncId = randomUUID();
      await repo().create({ ...localTask(3, "Crash test"), metadata: { [SYNC_ID_KEY]: syncId } });
      let snapshot: SyncState | undefined;
      let calls = 0;
      await run({
        persist: async (next) => {
          calls += 1;
          if (calls === 1) {
            snapshot = next;
            return;
          }
          throw new Error("process killed");
        },
      }).catch(() => undefined);
      expect(snapshot).toBeDefined();

      state = snapshot as SyncState; // restart at once, before the index has caught up
      const startedAt = Date.now();
      const recovery = await run();
      findings.crashRecovery = {
        actions: recovery.plan.map((p) => p.action),
        seconds: (Date.now() - startedAt) / 1000,
      };

      const marked = await eventually(
        () => searchKeys(`labels = ${jqlString(jiraMarkerLabel(syncId))}`),
        (keys) => keys.length > 0,
      );
      expect(marked).toHaveLength(1);
      expect(recovery.plan.map((p) => p.action)).toContain("adopt");
    },
    STEP_TIMEOUT,
  );

  it(
    "answers the open Jira questions",
    async () => {
      const key = keyOf(1);
      const current = await issue(key);
      const updated = current.fields.updated as string;
      const timeZone = connection.timeZone ?? "UTC";
      const floor = jqlSince(updated, 0, timeZone);
      const nextMinute = jqlSince(updated, -60_000, timeZone);
      const [atFloor, afterMinute] = await Promise.all([
        eventually(
          () => searchKeys(`key = ${key} AND updated >= ${jqlString(floor)}`),
          (k) => k.length > 0,
        ),
        searchKeys(`key = ${key} AND updated >= ${jqlString(nextMinute)}`),
      ]);
      findings.jqlUpdated = {
        updated,
        timeZone,
        matchesMinuteFloor: atFloor.includes(key),
        matchesNextMinute: afterMinute.includes(key),
      };

      const syncId = state.bindings.find((b) => b.taskId === "1")?.syncId as string;
      let propertySearch: unknown;
      try {
        propertySearch = await searchKeys(
          `issue.property[${jqlString(JIRA_SYNC_PROPERTY)}].syncId = ${jqlString(syncId)}`,
        );
      } catch (error) {
        propertySearch = error instanceof JiraApiError ? `HTTP ${error.status}` : String(error);
      }
      findings.entityPropertyJql = propertySearch;

      findings.endpoints = {
        legacySearch: await status("GET", "/rest/api/3/search", { query: { jql: `key = ${key}` } }),
        changelogBulkfetch: await status("POST", "/rest/api/3/changelog/bulkfetch", {
          body: { issueIdsOrKeys: [key], maxResults: 10 },
        }),
      };

      const snapshot = await adapter.discover();
      findings.discover = {
        statuses: snapshot.statuses,
        linkTypes: snapshot.linkTypes.map((t) => t.name),
        activity: snapshot.activity,
      };

      expect(findings.jqlUpdated).toMatchObject({ matchesMinuteFloor: true });
      expect(snapshot.activity.issues).toBeGreaterThan(0);
    },
    STEP_TIMEOUT,
  );
});

function localTask(id: number, title: string): Task {
  return {
    id,
    title,
    description: "",
    details: "",
    testStrategy: "",
    status: "pending",
    priority: "medium",
    dependencies: [],
    subtasks: [],
  };
}
