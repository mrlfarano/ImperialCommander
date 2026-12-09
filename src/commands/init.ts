import { mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { defaultConfig } from "../config/config-manager.js";
import {
  DEFAULT_CONFIG_DIR_NAME,
  resolveProjectConfigDir,
  resolveProjectConfigPath,
  resolveRuntimeStatePath,
} from "../config/paths.js";
import { createDefaultRuntimeState } from "../state/runtime-state.js";

import { readTaskMasterStore } from "../storage/task-master-import.js";
import {
  type TaskStore,
  createTaskStoreFile,
  resolveTaskStorePath,
} from "../storage/task-store.js";

export interface InitCommandOptions {
  projectRoot?: string;
  name?: string;
  description?: string;
  dryRun?: boolean;
  fromTaskMaster?: boolean | string;
  minimal?: boolean;
  importTag?: string;
  storeTasksInVcs?: boolean;
  forceInitGit?: boolean;
  skipGit?: boolean;
  hermesKanban?: boolean;
  hermesKanbanBoard?: string;
  hermesKanbanAutoSync?: boolean;
  now?: Date;
  log?: (message: string) => void;
}

export interface InitResult {
  projectRoot: string;
  actions: string[];
  created: string[];
  skipped: string[];
  dryRun: boolean;
}

const gitignoreHeader = "# Imperial Commander";

const taskTrackedIgnoreEntries = [".env", "dist/", "coverage/"];
const taskUntrackedIgnoreEntries = [
  ...taskTrackedIgnoreEntries,
  `${DEFAULT_CONFIG_DIR_NAME}/tasks/`,
  `${DEFAULT_CONFIG_DIR_NAME}/reports/`,
];

const simpleSpecTemplate = `# Project Specification

## Summary
Describe the feature or product you want to build.

## Goals
- Goal 1
- Goal 2

## Requirements
- Requirement 1
- Requirement 2
`;

const complexSpecTemplate = `# Product Requirements Document

## Problem

## Users

## Functional Requirements

## Non-Functional Requirements

## Milestones
`;

export async function runInitCommand(options: InitCommandOptions = {}): Promise<InitResult> {
  const projectRoot = options.projectRoot ?? process.cwd();
  const actions: string[] = [];
  const created: string[] = [];
  const skipped: string[] = [];
  const dryRun = options.dryRun === true;
  const log = options.log ?? (() => {});
  const configDir = resolveProjectConfigDir({ projectRoot });
  const projectName =
    options.name ?? (basename(resolve(projectRoot)) || "Imperial Commander Project");
  const projectDescription =
    options.description ?? "AI-driven development task orchestration project";

  async function createDirectory(path: string): Promise<void> {
    actions.push(`create directory ${path}`);
    if (!dryRun) {
      await mkdir(path, { recursive: true });
    }
    created.push(path);
  }

  async function writeFileIfMissing(path: string, contents: string): Promise<void> {
    if (await fileExists(path)) {
      skipped.push(path);
      actions.push(`skip existing file ${path}`);
      return;
    }

    actions.push(`write file ${path}`);
    if (!dryRun) {
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, contents, "utf8");
    }
    created.push(path);
  }

  let importedStore: TaskStore | undefined;
  const dest = resolveTaskStorePath({ projectRoot });
  if (options.importTag !== undefined && !options.fromTaskMaster)
    throw new Error("--import-tag requires --from-task-master.");
  if (options.fromTaskMaster) {
    const source = resolve(
      projectRoot,
      typeof options.fromTaskMaster === "string"
        ? options.fromTaskMaster
        : ".taskmaster/tasks/tasks.json",
    );
    if (await fileExists(dest))
      throw new Error(`Task store already exists at ${dest}. Import requires a new store.`);
    importedStore = await readTaskMasterStore(source, options.now, options.importTag);
    const tags = Object.values(importedStore);
    actions.push(
      `import ${tags.reduce((count, entry) => count + entry.tasks.length, 0)} tasks across ${tags.length} tags from ${source}`,
    );
  }

  for (const directory of [
    configDir,
    join(configDir, "tasks"),
    ...(options.minimal
      ? []
      : ["docs", "reports", "templates"].map((name) => join(configDir, name))),
  ]) {
    await createDirectory(directory);
  }

  await writeFileIfMissing(
    resolveProjectConfigPath({ projectRoot }),
    `${JSON.stringify(buildInitialConfig(projectName, projectDescription, options), null, 2)}\n`,
  );

  await writeFileIfMissing(
    resolveRuntimeStatePath({ projectRoot }),
    `${JSON.stringify(createDefaultRuntimeState(options.now), null, 2)}\n`,
  );

  if (!options.minimal) {
    await writeFileIfMissing(join(configDir, "templates", "spec-simple.md"), simpleSpecTemplate);
    await writeFileIfMissing(
      join(configDir, "templates", "spec-structured.md"),
      complexSpecTemplate,
    );
    await writeFileIfMissing(join(projectRoot, ".env.example"), defaultEnvExample());
    await writeReadme(projectRoot, dryRun, actions, created, skipped);
  }
  await mergeGitignore(projectRoot, options.storeTasksInVcs !== false, dryRun, actions, created);

  if (importedStore) {
    if (!dryRun) await createTaskStoreFile(dest, importedStore);
    created.push(dest);
  }

  if (options.skipGit) {
    actions.push("skip git init");
  } else if (options.forceInitGit) {
    actions.push("git init requested");
  }

  for (const action of actions) {
    log(action);
  }

  return { projectRoot, actions, created, skipped, dryRun };
}

function defaultEnvExample(): string {
  return `# AI provider credentials are read from the environment, never project config.
# OPENAI_API_KEY=
# ANTHROPIC_API_KEY=
`;
}

function buildInitialConfig(
  projectName: string,
  projectDescription: string,
  options: InitCommandOptions,
): typeof defaultConfig {
  const config = {
    ...defaultConfig,
    project: {
      ...defaultConfig.project,
      name: projectName,
      description: projectDescription,
    },
  };

  if (options.hermesKanban) {
    config.integrations = {
      ...defaultConfig.integrations,
      hermesKanban: {
        ...defaultConfig.integrations.hermesKanban,
        enabled: true,
        board: options.hermesKanbanBoard ?? slugify(projectName),
        scope: "open",
        autoSync: options.hermesKanbanAutoSync ?? true,
        assignee: null,
        goal: false,
      },
    };
  }

  return config;
}

function slugify(value: string): string {
  return (
    value
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "") || "project"
  );
}

const projectReadme = `# Imperial Commander

This project is configured for AI-driven task orchestration.
`;

async function writeReadme(
  projectRoot: string,
  dryRun: boolean,
  actions: string[],
  created: string[],
  skipped: string[],
): Promise<void> {
  const readmePath = join(projectRoot, "README.md");
  const systemReadmePath = join(projectRoot, "IMPERIAL_COMMANDER.md");
  const existingReadme = await readOptionalFile(readmePath);
  const target =
    existingReadme !== undefined && existingReadme !== projectReadme
      ? systemReadmePath
      : readmePath;

  if (await fileExists(target)) {
    skipped.push(target);
    actions.push(`skip existing file ${target}`);
    return;
  }

  actions.push(`write file ${target}`);
  if (!dryRun) {
    await writeFile(target, projectReadme, "utf8");
  }
  created.push(target);
}

async function mergeGitignore(
  projectRoot: string,
  storeTasksInVcs: boolean,
  dryRun: boolean,
  actions: string[],
  created: string[],
): Promise<void> {
  const path = join(projectRoot, ".gitignore");
  const entries = storeTasksInVcs ? taskTrackedIgnoreEntries : taskUntrackedIgnoreEntries;
  const existing = (await readOptionalFile(path)) ?? "";
  const lines = new Set(existing.split(/\r?\n/));
  const missing = entries.filter((entry) => !lines.has(entry));

  if (missing.length === 0) {
    actions.push(`skip existing ignore entries ${path}`);
    return;
  }

  const block = `\n${gitignoreHeader}\n${missing.join("\n")}\n`;
  actions.push(`merge ignore entries ${path}`);

  if (!dryRun) {
    await writeFile(path, existing ? `${existing.trimEnd()}\n${block}` : block.trimStart(), "utf8");
  }
  created.push(path);
}

async function readOptionalFile(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if (isNodeFileError(error, "ENOENT")) {
      return undefined;
    }
    throw error;
  }
}

async function fileExists(path: string): Promise<boolean> {
  return (await readOptionalFile(path)) !== undefined;
}

function isNodeFileError(error: unknown, code: string): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error && error.code === code;
}
