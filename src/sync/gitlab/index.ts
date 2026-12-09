import type { AdapterContext } from "../registry.js";
import { GitLabAdapter } from "./adapter.js";
import { GitLabAuthError, GitLabClient } from "./client.js";

export { GitLabAdapter } from "./adapter.js";
export { GitLabClient } from "./client.js";

/** The registry's factory for `provider: "gitlab"` targets. */
export function createGitLabAdapter(context: AdapterContext): GitLabAdapter {
  const { target, credentials } = context;
  if (!credentials.token) {
    const env = target.auth.tokenEnv ?? "GITLAB_TOKEN";
    throw new GitLabAuthError(`Tracker target "${target.name}" has no GitLab token: set ${env}.`);
  }
  const apiUrl = target.options.apiUrl;
  return new GitLabAdapter({
    client: new GitLabClient({
      token: credentials.token,
      apiUrl: typeof apiUrl === "string" && apiUrl ? apiUrl : undefined,
    }),
    target,
    dryRun: context.dryRun,
  });
}
