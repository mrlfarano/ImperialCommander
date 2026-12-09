import type { AdapterContext } from "../registry.js";
import { LinearAdapter } from "./adapter.js";
import { LinearAuthError, LinearClient } from "./client.js";

export { LinearAdapter } from "./adapter.js";
export { LinearClient } from "./client.js";

/** The registry's factory for `provider: "linear"` targets. */
export function createLinearAdapter(context: AdapterContext): LinearAdapter {
  const { target, credentials } = context;
  if (!credentials.token) {
    const env = target.auth.tokenEnv ?? "LINEAR_API_KEY";
    throw new LinearAuthError(`Tracker target "${target.name}" has no Linear API key: set ${env}.`);
  }
  const apiUrl = target.options.apiUrl;
  return new LinearAdapter({
    client: new LinearClient({
      apiKey: credentials.token,
      url: typeof apiUrl === "string" && apiUrl ? apiUrl : undefined,
    }),
    target,
    dryRun: context.dryRun,
  });
}
