import { isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export interface ProjectRootOptions {
  env?: NodeJS.ProcessEnv;
  args?: { projectRoot?: string };
  sessionRoot?: string;
}

export function resolveAgentProjectRoot(options: ProjectRootOptions = {}): string {
  const trusted =
    options.env?.IMPERIAL_PROJECT_ROOT ?? process.env.IMPERIAL_PROJECT_ROOT ?? options.sessionRoot;
  const requested = options.args?.projectRoot;
  if (trusted === undefined) return absoluteRoot(requested, true);
  const root = absoluteRoot(trusted);
  if (
    requested !== undefined &&
    absoluteRoot(requested) !== root &&
    absoluteRoot(requested, true) !== root
  ) {
    throw new Error(
      "projectRoot differs from the MCP server workspace. Set IMPERIAL_PROJECT_ROOT when launching the server.",
    );
  }
  return root;
}

function absoluteRoot(value: string | undefined, encoded = false): string {
  if (!value) {
    throw new Error("An absolute project root is required.");
  }

  const decoded = value.startsWith("file://")
    ? fileURLToPath(value)
    : encoded
      ? decodeURIComponent(value)
      : value;

  if (!isAbsolute(decoded)) {
    throw new Error(`Project root must be absolute: ${decoded}`);
  }

  return resolve(decoded);
}
