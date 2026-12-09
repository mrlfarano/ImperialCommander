import { appendAutopilotState, resolveAutopilotStatePath } from "../autonomy/persistence.js";
import { createAutopilotPlan } from "../autonomy/state-machine.js";
import type { Task } from "../schemas/index.js";
import { FileTaskRepository } from "../storage/index.js";
import { findNextTask } from "../tasks/lifecycle.js";

export interface AutopilotCommandOptions {
  file?: string;
  tag?: string;
  id?: string;
  prompt?: string;
  /** Accepted for compatibility. Autopilot only plans, so every run is a dry run. */
  dryRun?: boolean;
  project?: string;
  stateFile?: string;
}

/** Shown with every plan until `impcom run` executes tasks for real. */
export const PLAN_ONLY_NOTE =
  "Plan only: nothing was run and no task status changed. `impcom run` will execute tasks once it lands.";

/**
 * Plans the TDD workflow for one task and records the plan. It never changes the task: an earlier
 * version marked the task done without doing any work.
 */
export async function autopilotCommand(options: AutopilotCommandOptions = {}): Promise<string> {
  const repository = new FileTaskRepository({ storePath: options.file, currentTag: options.tag });
  const task = options.id
    ? await repository.findById(parseCommandId(options.id), { tag: options.tag })
    : (await findNextTask(repository, { tag: options.tag }))?.task;

  if (!task) {
    return "Autopilot: no actionable task found.";
  }

  const plan = createAutopilotPlan(task, options.prompt);
  const stateFile = options.stateFile ?? resolveAutopilotStatePath(options.project);

  await appendAutopilotState(stateFile, {
    taskId: plan.taskId,
    phase: "select",
    status: "planned",
    steps: plan.steps,
    commitMessage: plan.commitMessage,
    updatedAt: new Date().toISOString(),
  });

  return [
    `Autopilot plan for task ${plan.taskId}: ${plan.title}`,
    `Phases: ${plan.phases.join(" -> ")}`,
    ...plan.steps.map((step) => `- ${step}`),
    `Commit: ${plan.commitMessage}`,
    `State: ${stateFile}`,
    PLAN_ONLY_NOTE,
  ].join("\n");
}

function parseCommandId(id: string): Task["id"] {
  const numeric = Number(id);
  return Number.isInteger(numeric) && numeric > 0 && String(numeric) === id ? numeric : id;
}
