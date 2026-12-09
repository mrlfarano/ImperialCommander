import type { AdapterContext } from "../registry.js";
import { JiraAdapter } from "./adapter.js";
import { jiraClientFromContext } from "./client.js";

export { JiraAdapter } from "./adapter.js";
export { JiraClient, jiraClientFromContext } from "./client.js";

/** The registry's factory for `provider: "jira"` targets. */
export function createJiraAdapter(context: AdapterContext): JiraAdapter {
  return new JiraAdapter({
    client: jiraClientFromContext(context),
    target: context.target,
    dryRun: context.dryRun,
  });
}
