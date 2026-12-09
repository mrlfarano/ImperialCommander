import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clearConfigCache, defaultConfig, getConfig } from "../../src/config/config-manager.js";
import type { Task } from "../../src/schemas/index.js";
import { FileTaskRepository } from "../../src/storage/index.js";
import { flushAutoSyncs } from "../../src/sync/auto-sync.js";
import {
  AdapterUnavailableError,
  hasTrackerAdapter,
  registerTrackerAdapter,
} from "../../src/sync/registry.js";
import { TargetConfigError, syncTarget } from "../../src/sync/run-target.js";
import {
  type TrackerTarget,
  engineOptionsFor,
  importRemoteFor,
  parseTrackerTargets,
  resolveTargetCredentials,
  selectorForTag,
  tagLabel,
} from "../../src/sync/targets.js";
import { FakeTracker } from "../support/fake-tracker.js";

const jira = {
  provider: "jira",
  site: "https://example.atlassian.net",
  project: "ICM",
  tags: { master: { label: "ic-master" }, "auth-v2": { epic: "ICM-120" } },
};

describe("tracker targets", () => {
  it("parses each provider and fills in the agreed defaults", () => {
    const { targets, errors } = parseTrackerTargets({
      "jira-main": jira,
      gh: { provider: "github", repo: "org/repo" },
      lin: { provider: "linear", team: "ENG" },
      gl: { provider: "gitlab", project: "group/app" },
    });

    expect(errors).toEqual([]);
    expect(targets.map((t) => t.name)).toEqual(["jira-main", "gh", "lin", "gl"]);
    expect(targets[0]).toMatchObject({
      enabled: true,
      direction: "both",
      autoSync: false,
      onRemoteDelete: "cancel",
      closeOnLocalDelete: true,
      importRemote: { default: true, except: ["master"] },
    });
  });

  it("reports a bad target by name and path, and keeps the good ones", () => {
    const { targets, errors } = parseTrackerTargets({
      good: jira,
      "no-site": { provider: "jira", project: "X" },
      typo: { ...jira, tagz: {} },
      "bad-status": { ...jira, statusMap: { finished: "Done" } },
      "bad-provider": { provider: "trello" },
    });

    expect(targets.map((t) => t.name)).toEqual(["good"]);
    expect(errors.map((e) => e.name)).toEqual(["no-site", "typo", "bad-status", "bad-provider"]);
    expect(errors[0]?.message).toMatch(/site/);
  });

  it("a broken tracker block does not reset the rest of the project config", async () => {
    const projectRoot = await mkdtemp(join(tmpdir(), "imperial-targets-config-"));
    await mkdir(join(projectRoot, ".imperial-commander"), { recursive: true });
    await writeFile(
      join(projectRoot, ".imperial-commander", "config.json"),
      JSON.stringify({
        ...defaultConfig,
        project: { ...defaultConfig.project, name: "Keep Me" },
        integrations: { ...defaultConfig.integrations, trackers: { broken: { provider: "jira" } } },
      }),
    );
    clearConfigCache();

    const config = await getConfig({ projectRoot, forceReload: true, suppressWarnings: true });

    expect(config.project.name).toBe("Keep Me");
    expect(parseTrackerTargets(config.integrations.trackers).errors).toHaveLength(1);
  });

  describe("tag mapping", () => {
    const target = (tags: Record<string, unknown>) =>
      parseTrackerTargets({ t: { ...jira, tags } }).targets[0] as TrackerTarget;

    it("uses an explicit selector, else the * fallback label, else does not sync", () => {
      const explicit = target({ master: { label: "ic-master" } });
      expect(selectorForTag(explicit, "master")).toEqual({ label: "ic-master" });
      expect(selectorForTag(explicit, "other")).toBeUndefined();

      const wildcard = target({ "*": { project: "ICM" } });
      expect(selectorForTag(wildcard, "Auth V2!")).toEqual({ project: "ICM", label: "ic-auth-v2" });
    });

    it("makes tracker-safe labels", () => {
      expect(tagLabel("Auth V2!")).toBe("ic-auth-v2");
      expect(tagLabel("release/1.0")).toBe("ic-release-1.0");
      expect(tagLabel("!!!")).toBe("ic-tag");
    });

    it("imports remote-only issues except for master by default", () => {
      const t = target({});
      expect(importRemoteFor(t, "auth-v2")).toBe(true);
      expect(importRemoteFor(t, "master")).toBe(false);
      expect(importRemoteFor({ ...t, importRemote: false }, "auth-v2")).toBe(false);
    });

    it("turns a target into engine options for one tag", () => {
      const t = parseTrackerTargets({
        t: { ...jira, fieldOwner: { status: "remote" }, direction: "push" },
      }).targets[0] as TrackerTarget;

      expect(engineOptionsFor(t, "auth-v2")).toEqual({
        target: "t",
        tag: "auth-v2",
        selector: { epic: "ICM-120" },
        fieldOwner: { status: "remote" },
        importRemote: true,
        onRemoteDelete: "cancel",
        closeOnLocalDelete: true,
        direction: "push",
      });
    });
  });

  describe("credentials", () => {
    const target = (overrides: Record<string, unknown> = {}) =>
      parseTrackerTargets({ t: { ...jira, ...overrides } }).targets[0] as TrackerTarget;

    it("resolves by env var name and lists what is missing, by name only", () => {
      const env = { processEnv: { IMPCOM_JIRA_TOKEN: "s3cret" } };
      const result = resolveTargetCredentials(target(), env);

      expect(result).toEqual({ token: "s3cret", email: undefined, missing: ["IMPCOM_JIRA_EMAIL"] });
      expect(JSON.stringify(result.missing)).not.toContain("s3cret");
    });

    it("honours custom env names and treats placeholders as missing", () => {
      const t = target({ auth: { tokenEnv: "MY_TOKEN", emailEnv: "MY_EMAIL" } });
      const result = resolveTargetCredentials(t, {
        processEnv: { MY_TOKEN: "changeme", MY_EMAIL: "me@example.com" },
      });

      expect(result.missing).toEqual(["MY_TOKEN"]);
      expect(result.email).toBe("me@example.com");
    });

    it("lets GitHub fall back to the gh CLI token", () => {
      const gh = parseTrackerTargets({
        g: { provider: "github", repo: "o/r", auth: { useGhCli: true } },
      }).targets[0] as TrackerTarget;

      expect(resolveTargetCredentials(gh, { processEnv: {} }).missing).toEqual([]);
    });
  });
});

describe("syncTarget and auto-sync", () => {
  let projectRoot: string;
  let fake: FakeTracker;
  let unregister: () => void;
  const env = { processEnv: { IMPCOM_JIRA_TOKEN: "t", IMPCOM_JIRA_EMAIL: "e@example.com" } };

  beforeEach(async () => {
    projectRoot = await mkdtemp(join(tmpdir(), "imperial-sync-target-"));
    fake = new FakeTracker({ provider: "jira" });
    unregister = registerTrackerAdapter("jira", () => fake);
    await writeConfig({ "jira-main": jira });
  });

  afterEach(() => {
    unregister();
  });

  async function writeConfig(trackers: Record<string, unknown>): Promise<void> {
    await mkdir(join(projectRoot, ".imperial-commander"), { recursive: true });
    await writeFile(
      join(projectRoot, ".imperial-commander", "config.json"),
      JSON.stringify({
        ...defaultConfig,
        integrations: { ...defaultConfig.integrations, trackers },
      }),
    );
    clearConfigCache();
  }

  const repository = () => new FileTaskRepository({ projectRoot });
  const run = (overrides: Partial<Parameters<typeof syncTarget>[0]> = {}) =>
    syncTarget({
      projectRoot,
      repository: repository(),
      targetName: "jira-main",
      tag: "master",
      env,
      ...overrides,
    });

  it("runs a configured target end to end and saves sync-state.json", async () => {
    await repository().create(task(1), { source: "sync" });

    const result = await run();

    expect(result.errors).toBe(0);
    expect(fake.all()).toHaveLength(1);
    const saved = JSON.parse(
      await readFile(join(projectRoot, ".imperial-commander", "sync-state.json"), "utf8"),
    );
    expect(saved.bindings[0]).toMatchObject({
      target: "jira-main",
      tag: "master",
      state: "active",
    });
    expect((await run()).plan).toEqual([]);
  });

  it("dry run saves nothing", async () => {
    await repository().create(task(1), { source: "sync" });

    const result = await run({ dryRun: true });

    expect(result.plan.map((p) => p.action)).toEqual(["create"]);
    expect(fake.count("create")).toBe(0);
    await expect(
      readFile(join(projectRoot, ".imperial-commander", "sync-state.json"), "utf8"),
    ).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("explains config problems instead of syncing", async () => {
    await expect(run({ targetName: "nope" })).rejects.toThrow(/No tracker target named "nope"/);
    await expect(run({ tag: "unmapped" })).rejects.toThrow(/not mapped/);
    await expect(run({ env: { processEnv: {} } })).rejects.toThrow(
      /IMPCOM_JIRA_TOKEN, IMPCOM_JIRA_EMAIL/,
    );
    await expect(run({ env: { processEnv: {} } })).rejects.toBeInstanceOf(TargetConfigError);

    await writeConfig({ "jira-main": { provider: "jira" } });
    await expect(run()).rejects.toThrow(/is invalid: site/);

    await writeConfig({ "jira-main": { ...jira, enabled: false } });
    await expect(run()).rejects.toThrow(/disabled/);
  });

  it("says plainly when a provider has no adapter yet", async () => {
    await writeConfig({
      gl: { provider: "gitlab", project: "acme/app", tags: { master: { label: "x" } } },
    });

    expect(hasTrackerAdapter("linear")).toBe(true);
    expect(hasTrackerAdapter("gitlab")).toBe(false);
    await expect(
      run({ targetName: "gl", env: { processEnv: { GITLAB_TOKEN: "k" } } }),
    ).rejects.toBeInstanceOf(AdapterUnavailableError);
  });

  it("auto-syncs a user write to every autoSync target that maps the tag, but not sync writes", async () => {
    await writeConfig({ "jira-main": { ...jira, autoSync: true } });
    const saved = { ...process.env };
    process.env.IMPCOM_JIRA_TOKEN = "t";
    process.env.IMPCOM_JIRA_EMAIL = "e@example.com";
    try {
      await repository().create(task(1));
      await flushAutoSyncs();
      expect(fake.all()).toHaveLength(1);

      await repository().create(task(2), { source: "sync" });
      await flushAutoSyncs();
      expect(fake.all()).toHaveLength(1);
    } finally {
      process.env = saved;
    }
  });

  it("does not auto-sync targets without autoSync or tags they do not map", async () => {
    const saved = { ...process.env };
    process.env.IMPCOM_JIRA_TOKEN = "t";
    process.env.IMPCOM_JIRA_EMAIL = "e@example.com";
    try {
      await repository().create(task(1));
      await flushAutoSyncs();
      expect(fake.all()).toHaveLength(0);

      await writeConfig({ "jira-main": { ...jira, autoSync: true } });
      await repository().create(task(1), { tag: "unmapped" });
      await flushAutoSyncs();
      expect(fake.all()).toHaveLength(0);
    } finally {
      process.env = saved;
    }
  });
});

function task(id: number): Task {
  return {
    id,
    title: `Task ${id}`,
    description: "Description",
    details: "Details",
    testStrategy: "Tests",
    status: "pending",
    priority: "medium",
    dependencies: [],
    subtasks: [],
  };
}
