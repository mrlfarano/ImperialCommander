import { spawn } from "node:child_process";
import { basename, extname, resolve } from "node:path";
import type { Task } from "../schemas/index.js";

export type SyncProviderName =
  | "github"
  | "linear"
  | "jira"
  | "gitlab"
  | "local"
  | "hermes-kanban"
  | "t3-code";
export type SyncScope = "all" | "open" | "ready";

export interface SyncCommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export type SyncCommandRunner = (command: string, args: string[]) => Promise<SyncCommandResult>;

export interface SyncAdapterOptions {
  dryRun?: boolean;
  projectRoot?: string;
  tag?: string;
  board?: string;
  scope?: SyncScope;
  assignee?: string;
  goal?: boolean;
  hermesCommand?: string;
  t3Command?: string;
  /** Base branch for `t3 thread start --worktree`; omit to run in the project root. */
  worktreeBase?: string;
  t3Provider?: string;
  t3Model?: string;
  /** Task id -> external id for tasks this provider already synced (used to avoid re-launching). */
  knownMappings?: ReadonlyMap<string, string>;
  commandRunner?: SyncCommandRunner;
}

export interface ExternalSyncItem {
  externalId: string;
  title: string;
  status: string;
  url?: string;
}

export interface SyncAdapter {
  provider: SyncProviderName;
  dryRun: boolean;
  push(task: Task): Promise<ExternalSyncItem>;
  pull(): Promise<ExternalSyncItem[]>;
  linkDependencies?(tasks: Task[], taskIdToExternalId: Map<string, string>): Promise<number>;
}

const doneStatuses = new Set(["done", "completed", "cancelled", "canceled", "archived"]);
const priorityScore: Record<string, number> = {
  critical: 100,
  high: 80,
  medium: 50,
  low: 20,
};

export function createSyncAdapter(
  provider: SyncProviderName,
  options: SyncAdapterOptions = {},
): SyncAdapter {
  if (provider === "hermes-kanban") {
    return new HermesKanbanSyncAdapter(options);
  }
  if (provider === "t3-code") {
    return new T3CodeSyncAdapter(options);
  }
  return new LocalSkeletonSyncAdapter(provider, options.dryRun ?? true);
}

class LocalSkeletonSyncAdapter implements SyncAdapter {
  constructor(
    readonly provider: SyncProviderName,
    readonly dryRun: boolean,
  ) {}

  async push(task: Task): Promise<ExternalSyncItem> {
    return {
      externalId: `${this.provider}-${String(task.id)}`,
      title: task.title,
      status: task.status,
      url: `local://${this.provider}/${String(task.id)}`,
    };
  }

  async pull(): Promise<ExternalSyncItem[]> {
    return [];
  }
}

class HermesKanbanSyncAdapter implements SyncAdapter {
  readonly provider = "hermes-kanban" as const;
  readonly dryRun: boolean;
  private readonly projectRoot: string;
  private readonly tag: string;
  private readonly board: string;
  private readonly assignee?: string;
  private readonly goal: boolean;
  private readonly hermesCommand: string;
  private readonly commandRunner: SyncCommandRunner;
  private boardEnsured = false;
  private existingByKey: Map<string, string> | undefined;

  constructor(options: SyncAdapterOptions = {}) {
    this.dryRun = options.dryRun ?? true;
    this.projectRoot = resolve(options.projectRoot ?? process.cwd());
    this.tag = options.tag ?? "master";
    this.board = options.board ?? slugify(basename(this.projectRoot)) ?? "default";
    this.assignee = options.assignee;
    this.goal = options.goal === true;
    this.hermesCommand = options.hermesCommand ?? process.env.IMPCOM_HERMES_COMMAND ?? "hermes";
    this.commandRunner = options.commandRunner ?? defaultCommandRunner;
  }

  async push(task: Task): Promise<ExternalSyncItem> {
    await this.ensureBoard();
    const existing = await this.existingTasksByKey();
    const key = this.idempotencyKey(task);
    const title = this.taskTitle(task);
    const existingId = existing.get(key);

    if (existingId) {
      return { externalId: existingId, title, status: task.status, url: this.taskUrl(existingId) };
    }

    if (this.dryRun) {
      return {
        externalId: `dryrun-${String(task.id)}`,
        title,
        status: task.status,
        url: this.taskUrl(`dryrun-${String(task.id)}`),
      };
    }

    const args = [
      "kanban",
      "--board",
      this.board,
      "create",
      title,
      "--body",
      this.renderBody(task),
      "--workspace",
      `dir:${this.projectRoot}`,
      "--priority",
      String(priorityScore[String(task.priority).toLowerCase()] ?? 0),
      "--idempotency-key",
      key,
      "--created-by",
      "imperial-commander",
      "--json",
    ];

    if (this.assignee) {
      args.push("--assignee", this.assignee);
    }
    if (this.goal) {
      args.push("--goal");
    }

    const output = await this.run(args);
    const payload = extractJson(output.stdout);
    const taskId = extractKanbanTaskId(payload) ?? (await this.refreshAndFind(key));

    if (!taskId) {
      throw new Error(
        `Could not determine Hermes Kanban task id for Imperial task ${String(task.id)}.`,
      );
    }

    existing.set(key, taskId);
    return { externalId: taskId, title, status: task.status, url: this.taskUrl(taskId) };
  }

  async pull(): Promise<ExternalSyncItem[]> {
    return [];
  }

  async linkDependencies(tasks: Task[], taskIdToExternalId: Map<string, string>): Promise<number> {
    if (tasks.length === 0) {
      return 0;
    }

    await this.ensureBoard();
    let linked = 0;
    const selectedIds = new Set(tasks.map((task) => String(task.id)));

    for (const task of tasks) {
      const child = taskIdToExternalId.get(String(task.id));
      if (!child) {
        continue;
      }

      for (const dependency of task.dependencies) {
        const depId = String(dependency);
        if (!selectedIds.has(depId)) {
          continue;
        }
        const parent = taskIdToExternalId.get(depId);
        if (!parent) {
          continue;
        }

        if (this.dryRun) {
          linked += 1;
          continue;
        }

        const result = await this.commandRunner(this.hermesCommand, [
          "kanban",
          "--board",
          this.board,
          "link",
          parent,
          child,
        ]);
        const combined = `${result.stdout}\n${result.stderr}`.toLowerCase();
        if (result.exitCode === 0) {
          linked += 1;
        } else if (!combined.includes("already") && !combined.includes("unique")) {
          throw new Error(
            `Hermes Kanban link failed for ${parent} -> ${child}: ${result.stderr || result.stdout}`,
          );
        }
      }
    }

    return linked;
  }

  private async ensureBoard(): Promise<void> {
    if (this.boardEnsured) {
      return;
    }

    const output = await this.run(["kanban", "boards", "list", "--json"], { allowFailure: true });
    const boards = extractJson(output.stdout);
    const exists = Array.isArray(boards)
      ? boards.some((board) => isRecord(board) && board.slug === this.board)
      : false;

    if (!exists && !this.dryRun) {
      await this.run([
        "kanban",
        "boards",
        "create",
        this.board,
        "--description",
        "Imperial Commander feeds this board; Hermes Kanban executes/tracks work.",
        "--icon",
        "⚔️",
        "--color",
        "#8b5cf6",
        "--default-workdir",
        this.projectRoot,
      ]);
    }

    this.boardEnsured = true;
  }

  private async existingTasksByKey(): Promise<Map<string, string>> {
    if (this.existingByKey) {
      return this.existingByKey;
    }

    const map = new Map<string, string>();
    const output = await this.run(
      ["kanban", "--board", this.board, "list", "--json", "--archived"],
      { allowFailure: true },
    );
    const tasks = extractJson(output.stdout);

    if (Array.isArray(tasks)) {
      for (const task of tasks) {
        if (!isRecord(task)) {
          continue;
        }
        const key =
          task.idempotency_key ?? task.idempotencyKey ?? extractBodyIdempotencyKey(task.body);
        const id = task.id;
        if (typeof key === "string" && typeof id === "string") {
          map.set(key, id);
        }
      }
    }

    this.existingByKey = map;
    return map;
  }

  private async refreshAndFind(key: string): Promise<string | undefined> {
    this.existingByKey = undefined;
    return (await this.existingTasksByKey()).get(key);
  }

  private idempotencyKey(task: Task): string {
    return `imperial:${this.projectRoot}:${this.tag}:${String(task.id)}`;
  }

  private taskTitle(task: Task): string {
    return `IC#${String(task.id)} — ${task.title}`.slice(0, 240);
  }

  private renderBody(task: Task): string {
    const subtasks = task.subtasks ?? [];
    const lines = [
      "Imported from Imperial Commander. Imperial remains the planning/source graph; Hermes Kanban is the execution/tracking queue.",
      "",
      "## Imperial metadata",
      `- Project root: \`${this.projectRoot}\``,
      `- Tag: \`${this.tag}\``,
      `- Imperial task id: \`${String(task.id)}\``,
      `- Imperial status at import: \`${task.status}\``,
      `- Imperial priority: \`${task.priority}\``,
      `- Imperial dependencies: \`${JSON.stringify(task.dependencies)}\``,
      `- Idempotency key: \`${this.idempotencyKey(task)}\``,
      "",
      "## Description",
      task.description?.trim() || "(none)",
      "",
      "## Implementation details",
      task.details?.trim() || "(none)",
      "",
      "## Test strategy",
      task.testStrategy?.trim() || "(none)",
    ];

    if (subtasks.length > 0) {
      lines.push("", "## Imperial subtasks");
      for (const subtask of subtasks) {
        lines.push(`- \`${String(subtask.id)}\` [${subtask.status}] ${subtask.title}`);
      }
    }

    lines.push(
      "",
      "## Sync policy",
      "- One-way import: do not treat this card as the canonical Imperial task store.",
      "- Kanban comments/results are the execution audit trail.",
      "- Later writeback can call Imperial Commander MCP `set-status` after Kanban completion.",
    );

    return lines.join("\n");
  }

  private taskUrl(taskId: string): string {
    return `hermes-kanban://${this.board}/${taskId}`;
  }

  private async run(
    args: string[],
    options: { allowFailure?: boolean } = {},
  ): Promise<SyncCommandResult> {
    const result = await this.commandRunner(this.hermesCommand, args);
    if (result.exitCode !== 0 && !options.allowFailure) {
      throw new Error(
        `Hermes command failed: ${this.hermesCommand} ${args.join(" ")}\n${result.stderr}`,
      );
    }
    return result;
  }
}

class T3CodeSyncAdapter implements SyncAdapter {
  readonly provider = "t3-code" as const;
  readonly dryRun: boolean;
  private readonly projectRoot: string;
  private readonly tag: string;
  private readonly t3Command: string;
  private readonly worktreeBase?: string;
  private readonly t3Provider?: string;
  private readonly t3Model?: string;
  private known: ReadonlyMap<string, string>;
  private readonly commandRunner: SyncCommandRunner;

  constructor(options: SyncAdapterOptions = {}) {
    this.dryRun = options.dryRun ?? true;
    this.projectRoot = resolve(options.projectRoot ?? process.cwd());
    this.tag = options.tag ?? "master";
    this.t3Command = options.t3Command ?? process.env.IMPCOM_T3_COMMAND ?? "t3";
    this.worktreeBase = options.worktreeBase;
    this.t3Provider = options.t3Provider;
    this.t3Model = options.t3Model;
    for (const [name, value] of [
      ["--worktree", this.worktreeBase],
      ["--t3-provider", this.t3Provider],
      ["--t3-model", this.t3Model],
    ] as const) {
      if (value?.startsWith("-")) {
        throw new Error(`${name} must not start with "-": ${value}`);
      }
    }
    this.known = options.knownMappings ?? new Map();
    this.commandRunner = options.commandRunner ?? defaultCommandRunner;
  }

  async push(task: Task): Promise<ExternalSyncItem> {
    const title = taskThreadTitle(task);
    const existing = this.known.get(String(task.id));
    if (existing) {
      // A thread already exists for this task; never launch a second agent.
      return { externalId: existing, title, status: task.status, url: this.threadUrl(existing) };
    }

    if (this.dryRun) {
      const id = `dryrun-${String(task.id)}`;
      return { externalId: id, title, status: task.status, url: this.threadUrl(id) };
    }

    const args = ["thread", "start", this.projectRoot, this.renderPrompt(task), "--title", title];
    if (this.worktreeBase) {
      args.push("--worktree", this.worktreeBase);
    }
    if (this.t3Provider) {
      args.push("--provider", this.t3Provider);
    }
    if (this.t3Model) {
      args.push("--model", this.t3Model);
    }
    args.push("--json");

    const result = await this.commandRunner(this.t3Command, args);
    if (result.exitCode !== 0) {
      throw new Error(
        `T3 Code command failed: ${this.t3Command} thread start (task ${String(task.id)})\n${result.stderr}`,
      );
    }

    const threadId = extractThreadId(result.stdout);
    if (!threadId) {
      throw new Error(
        `Could not determine T3 Code thread id for Imperial task ${String(task.id)}.`,
      );
    }
    this.known = new Map(this.known).set(String(task.id), threadId);
    return { externalId: threadId, title, status: task.status, url: this.threadUrl(threadId) };
  }

  async pull(): Promise<ExternalSyncItem[]> {
    return [];
  }

  private renderPrompt(task: Task): string {
    const lines = [
      `You are working on Imperial Commander task ${String(task.id)} (tag \`${this.tag}\`): ${task.title}`,
      "",
      `Priority: ${task.priority}`,
      `Dependencies: ${JSON.stringify(task.dependencies)}`,
      "",
      "## Description",
      task.description?.trim() || "(none)",
      "",
      "## Implementation details",
      task.details?.trim() || "(none)",
      "",
      "## Test strategy",
      task.testStrategy?.trim() || "(none)",
    ];
    const subtasks = task.subtasks ?? [];
    if (subtasks.length > 0) {
      lines.push("", "## Subtasks");
      for (const subtask of subtasks) {
        lines.push(`- ${String(subtask.id)} [${subtask.status}] ${subtask.title}`);
      }
    }
    lines.push(
      "",
      "## Workflow",
      `When finished, run \`impcom --tag ${shellQuote(this.tag)} set-status ${String(task.id)} done\` (or use the Imperial Commander MCP \`set-status\` tool).`,
    );
    return lines.join("\n");
  }

  private threadUrl(threadId: string): string {
    return `t3-code://thread/${threadId}`;
  }
}

function shellQuote(value: string): string {
  return /^[\w.-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;
}

function taskThreadTitle(task: Task): string {
  return `IC#${String(task.id)} — ${task.title}`.slice(0, 240);
}

function extractThreadId(stdout: string): string | undefined {
  const candidates = [extractJson(stdout)];
  // Tolerate log lines before the payload: also try each line that starts a JSON object.
  for (const line of stdout.split("\n")) {
    if (line.trimStart().startsWith("{")) {
      candidates.push(extractJson(line));
    }
  }
  for (const payload of candidates) {
    if (!isRecord(payload) || Array.isArray(payload)) {
      continue;
    }
    const direct = payload.threadId ?? payload.thread_id ?? payload.id;
    if (typeof direct === "string" && direct) {
      return direct;
    }
    if (isRecord(payload.thread) && typeof payload.thread.id === "string") {
      return payload.thread.id;
    }
  }
  // `t3 thread start` without structured output prints the bare thread id.
  const bare = stdout.trim();
  return /^[\w-]+$/.test(bare) && !["null", "true", "false", "ok"].includes(bare)
    ? bare
    : undefined;
}

export function filterTasksForSync(tasks: Task[], scope: SyncScope): Task[] {
  if (scope === "all") {
    return tasks;
  }

  const openTasks = tasks.filter((task) => !doneStatuses.has(task.status));
  if (scope === "open") {
    return openTasks;
  }

  const byId = new Map(tasks.map((task) => [String(task.id), task]));
  return openTasks.filter((task) =>
    task.dependencies.every((dependency) =>
      doneStatuses.has(byId.get(String(dependency))?.status ?? ""),
    ),
  );
}

async function defaultCommandRunner(command: string, args: string[]): Promise<SyncCommandResult> {
  const invocation = resolveCommandInvocation(command, args);

  return new Promise((resolvePromise, reject) => {
    const child = spawn(invocation.command, invocation.args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (code) => {
      resolvePromise({ exitCode: code ?? 0, stdout, stderr });
    });
  });
}

function resolveCommandInvocation(
  command: string,
  args: string[],
): { command: string; args: string[] } {
  if (process.platform === "win32" && [".js", ".mjs", ".cjs"].includes(extname(command))) {
    return { command: process.execPath, args: [command, ...args] };
  }

  return { command, args };
}

function extractJson(text: string): unknown {
  const trimmed = text.trim();
  if (!trimmed) {
    return undefined;
  }
  try {
    return JSON.parse(trimmed);
  } catch {
    // Some CLIs print banners around JSON; fall through to best-effort extraction.
  }

  const starts = [trimmed.indexOf("{"), trimmed.indexOf("[")].filter((index) => index >= 0);
  if (starts.length === 0) {
    return undefined;
  }
  const start = Math.min(...starts);
  for (let end = trimmed.length; end > start; end -= 1) {
    try {
      return JSON.parse(trimmed.slice(start, end));
    } catch {
      // Keep shrinking until a valid JSON payload is found.
    }
  }
  return undefined;
}

function extractKanbanTaskId(payload: unknown): string | undefined {
  if (!isRecord(payload)) {
    return undefined;
  }
  const direct = payload.id ?? payload.task_id ?? payload.taskId;
  if (typeof direct === "string") {
    return direct;
  }
  if (isRecord(payload.task) && typeof payload.task.id === "string") {
    return payload.task.id;
  }
  return undefined;
}

function extractBodyIdempotencyKey(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  return value.match(/Idempotency key: `([^`]+)`/)?.[1];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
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
