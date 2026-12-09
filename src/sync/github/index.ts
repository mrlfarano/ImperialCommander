import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { AdapterContext } from "../registry.js";
import { GitHubAdapter } from "./adapter.js";
import { GitHubAuthError, GitHubClient } from "./client.js";

export { GitHubAdapter } from "./adapter.js";
export { GitHubClient } from "./client.js";

const run = promisify(execFile);

/** `gh auth token`, for targets with auth.useGhCli. Undefined when gh is missing or logged out. */
export async function ghCliToken(
  exec: (file: string, args: string[]) => Promise<{ stdout: string }> = run,
): Promise<string | undefined> {
  try {
    const { stdout } = await exec("gh", ["auth", "token"]);
    return stdout.trim() || undefined;
  } catch {
    return undefined;
  }
}

/** The registry's factory for `provider: "github"` targets. */
export async function createGitHubAdapter(context: AdapterContext): Promise<GitHubAdapter> {
  const { target, credentials } = context;
  const token = credentials.token ?? (target.auth.useGhCli ? await ghCliToken() : undefined);
  if (!token) {
    const env = target.auth.tokenEnv ?? "GITHUB_TOKEN";
    throw new GitHubAuthError(
      `Tracker target "${target.name}" has no GitHub token: set ${env}${
        target.auth.useGhCli ? ", or log in with `gh auth login`" : ""
      }.`,
    );
  }
  const apiUrl = target.options.apiUrl;
  const apiVersion = target.options.apiVersion;
  return new GitHubAdapter({
    client: new GitHubClient({
      token,
      apiUrl: typeof apiUrl === "string" && apiUrl ? apiUrl : undefined,
      apiVersion: typeof apiVersion === "string" && apiVersion ? apiVersion : undefined,
    }),
    target,
    dryRun: context.dryRun,
  });
}
