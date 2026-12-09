import type { Task } from "../schemas/index.js";

export function parseCommandId(id: string): string | number {
  const numeric = Number(id);
  return Number.isInteger(numeric) && numeric > 0 && String(numeric) === id ? numeric : id;
}

export function parseCsvIds(value: string | undefined): Array<Task["id"]> {
  if (!value?.trim()) {
    return [];
  }

  return value
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean)
    .map(parseCommandId);
}

export function nextTaskId(tasks: Task[]): number {
  let highest = 0;
  for (const { id } of tasks) {
    if (typeof id === "number" || /^[1-9]\d*$/.test(id)) highest = Math.max(highest, Number(id));
  }
  if (!Number.isSafeInteger(highest + 1)) throw new Error("Numeric task IDs exhausted.");
  return highest + 1;
}
