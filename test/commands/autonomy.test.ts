import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_AUTONOMY_POLICY,
  branchFor,
  isTagEnabled,
  parseAutonomyPolicy,
  slugify,
} from "../../src/autonomy/policy.js";
import {
  AUTONOMY_SECTION_END,
  AUTONOMY_SECTION_START,
  autonomyInstallCommand,
  autonomyShowCommand,
  renderAuthorizationSection,
  withSection,
} from "../../src/commands/autonomy.js";
import { getConfig } from "../../src/config/config-manager.js";
import { toolRegistry } from "../../src/mcp-server/tool-registry.js";

const POLICY = {
  enabled: true,
  tags: ["tracker-sync"],
  maxParallel: 2,
  executor: { kind: "t3-code", provider: "claude", model: "opus" },
  allow: { merge: "on-green" },
};

async function project(autonomy?: unknown): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "imperial-autonomy-"));
  await mkdir(join(root, ".imperial-commander"), { recursive: true });
  if (autonomy !== undefined) {
    await writeFile(
      join(root, ".imperial-commander", "config.json"),
      JSON.stringify({ autonomy }),
      "utf8",
    );
  }
  return root;
}

describe("autonomy policy", () => {
  it("is off by default, with conservative defaults", () => {
    expect(parseAutonomyPolicy(undefined)).toEqual({ policy: DEFAULT_AUTONOMY_POLICY, errors: [] });
    expect(DEFAULT_AUTONOMY_POLICY).toMatchObject({
      enabled: false,
      tags: [],
      maxParallel: 1,
      executor: { kind: "t3-code" },
      allow: { branch: true, push: true, merge: "after-review", release: "ask" },
      gates: { ci: "required", review: "agent" },
      retry: { maxAttempts: 3 },
      branch: "ic/{tag}/{id}-{slug}",
    });
    expect(DEFAULT_AUTONOMY_POLICY.escalate.on).toContain("missing-secret");
    expect(DEFAULT_AUTONOMY_POLICY.escalate.paths).toContain(".github/workflows/**");
  });

  it("fills defaults under a partial policy", () => {
    const { policy, errors } = parseAutonomyPolicy(POLICY);
    expect(errors).toEqual([]);
    expect(policy.allow).toEqual({
      branch: true,
      commit: true,
      push: true,
      pullRequest: true,
      merge: "on-green",
      release: "ask",
    });
    expect(policy.executor).toEqual({ kind: "t3-code", provider: "claude", model: "opus" });
    expect(isTagEnabled(policy, "tracker-sync")).toBe(true);
    expect(isTagEnabled(policy, "master")).toBe(false);
    expect(isTagEnabled({ ...policy, enabled: false }, "tracker-sync")).toBe(false);
  });

  it("fails closed and names every problem", () => {
    const { policy, errors } = parseAutonomyPolicy({
      enabled: true,
      tags: ["x"],
      maxParallel: 0,
      allow: { merge: "whenever", release: "auto" },
      branch: "work/{slug}-{who}",
      typo: 1,
    });
    expect(policy.enabled).toBe(false);
    expect(errors).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^autonomy\.maxParallel: /),
        expect.stringMatching(/^autonomy\.allow\.merge: /),
        expect.stringMatching(/^autonomy\.allow\.release: /),
        "autonomy.branch: unknown token {who}; use {tag}, {id} and {slug}",
        "autonomy.branch: must contain {id}, so two tasks never share a branch",
        expect.stringMatching(/^autonomy: Unrecognized key\(s\) in object: 'typo'/),
      ]),
    );
  });

  it("renders branches from the template", () => {
    const policy = DEFAULT_AUTONOMY_POLICY;
    expect(branchFor(policy, "tracker-sync", { id: 18, title: "Add native subtasks!" })).toBe(
      "ic/tracker-sync/18-add-native-subtasks",
    );
    expect(branchFor(policy, "my tag", { id: "4.2", title: "" })).toBe("ic/my-tag/4.2-task");
    expect(slugify("Make the autopilot and loop stubs safe: stop them marking")).toBe(
      "make-the-autopilot-and-loop-stubs-safe",
    );
    expect(slugify("Café — déjà vu")).toBe("cafe-deja-vu");
    expect(slugify("a".repeat(50))).toBe("a".repeat(40));
    expect(slugify(`${"word ".repeat(8)}exactly`)).toHaveLength(39);
  });

  it("keeps the rest of the config when the policy is invalid", async () => {
    const root = await project({ maxParallel: "lots" });
    const config = await getConfig({
      projectRoot: root,
      forceReload: true,
      suppressWarnings: true,
    });
    expect(config.autonomy).toEqual({ maxParallel: "lots" });
    expect(config.models.main.provider).toBe("openai");
  });
});

describe("impcom autonomy", () => {
  it("shows the effective policy and its problems", async () => {
    await expect(autonomyShowCommand({ projectRoot: await project(POLICY) })).resolves.toMatch(
      /Autonomy: on\nTags: tracker-sync\nExecutor: t3-code \(claude\/opus\), up to 2 at a time/,
    );
    const broken = await autonomyShowCommand({ projectRoot: await project({ tags: "all" }) });
    expect(broken).toMatch(/Autonomy: disabled \(invalid policy\)\n {2}✗ autonomy\.tags: /);
    const json = JSON.parse(
      await autonomyShowCommand({ projectRoot: await project(), json: true }),
    );
    expect(json).toEqual({ policy: DEFAULT_AUTONOMY_POLICY, errors: [] });
  });

  it("writes the section into AGENTS.md and CLAUDE.md, once", async () => {
    const root = await project(POLICY);
    await writeFile(join(root, "AGENTS.md"), "# Agents\n\nUse pnpm.\n", "utf8");

    await expect(autonomyInstallCommand({ projectRoot: root })).resolves.toBe(
      "AGENTS.md: updated\nCLAUDE.md: created",
    );
    const agents = await readFile(join(root, "AGENTS.md"), "utf8");
    expect(agents.startsWith("# Agents\n\nUse pnpm.\n\n<!-- impcom:autonomy:start -->\n")).toBe(
      true,
    );
    expect(agents).toContain("for tasks of the tags `tracker-sync`");
    expect(agents).toContain("Do not ask whether to continue");
    expect(agents).toContain("once required checks pass.");
    expect(agents).toContain("Never publish a release or bump the version without asking.");
    expect(agents).toContain("`.github/workflows/**`");
    expect(await readFile(join(root, "CLAUDE.md"), "utf8")).toBe(
      renderAuthorizationSection(parseAutonomyPolicy(POLICY).policy),
    );

    await expect(autonomyInstallCommand({ projectRoot: root })).resolves.toBe(
      "AGENTS.md: already up to date\nCLAUDE.md: already up to date",
    );
  });

  it("replaces an old section in place and leaves the text around it", async () => {
    const root = await project({ ...POLICY, allow: { merge: "never" } });
    const old = `${AUTONOMY_SECTION_START}\nold rules\n${AUTONOMY_SECTION_END}\n`;
    await writeFile(join(root, "AGENTS.md"), `# Top\n\n${old}\n## Bottom\n`, "utf8");

    await autonomyInstallCommand({ projectRoot: root });

    const agents = await readFile(join(root, "AGENTS.md"), "utf8");
    expect(agents).not.toContain("old rules");
    expect(agents).toContain("Do not merge. A person merges.");
    expect(agents.startsWith("# Top\n\n<!-- impcom:autonomy:start -->")).toBe(true);
    expect(agents.endsWith(`${AUTONOMY_SECTION_END}\n\n## Bottom\n`)).toBe(true);
    expect(agents.match(/impcom:autonomy:start/g)).toHaveLength(1);
  });

  it("leaves a CLAUDE.md that imports AGENTS.md alone", async () => {
    const root = await project(POLICY);
    await writeFile(join(root, "CLAUDE.md"), "@AGENTS.md\n", "utf8");

    await expect(autonomyInstallCommand({ projectRoot: root })).resolves.toBe(
      "AGENTS.md: created\nCLAUDE.md: imports AGENTS.md, left unchanged",
    );
    expect(await readFile(join(root, "CLAUDE.md"), "utf8")).toBe("@AGENTS.md\n");
  });

  it("previews without writing in a dry run, and says when autonomy is off", async () => {
    const root = await project();

    const output = await autonomyInstallCommand({ projectRoot: root, dryRun: true });

    expect(output).toMatch(/^AGENTS\.md: would create\nCLAUDE\.md: would create\n/);
    expect(output).toContain("autonomy.enabled is false");
    expect(output).toContain("no tags yet (autonomy is off");
    await expect(readFile(join(root, "AGENTS.md"), "utf8")).rejects.toThrow(/ENOENT/);
  });

  it("refuses to write from an invalid policy", async () => {
    const root = await project({ retry: { maxAttempts: 99 } });
    await expect(autonomyInstallCommand({ projectRoot: root })).rejects.toThrow(
      /invalid, so nothing was written:\n {2}- autonomy\.retry\.maxAttempts: /,
    );
    await expect(readFile(join(root, "AGENTS.md"), "utf8")).rejects.toThrow(/ENOENT/);
  });

  it("appends to a file without a trailing newline, and is exposed over MCP", () => {
    expect(withSection("text", "S\n")).toBe("text\n\nS\n");
    expect(withSection("", "S\n")).toBe("S\n");
    expect(toolRegistry["autonomy-show"]?.destructive).toBe(false);
    expect(toolRegistry["autonomy-install"]?.destructive).toBe(true);
  });
});
