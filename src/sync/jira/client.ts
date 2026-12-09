import {
  RateLimitError,
  RequestScheduler,
  type SchedulerOptions,
  parseRetryAfter,
} from "../http/scheduler.js";
import type { AdapterContext } from "../registry.js";

export { RateLimitError };

/**
 * Jira Cloud REST client (design doc 4.8, 4.9).
 *
 * Auth is Basic with an Atlassian account email and API token. Scoped API tokens only work
 * through the gateway, https://api.atlassian.com/ex/jira/{cloudId}; classic tokens work on the
 * site URL. In "auto" mode the client looks up the site's cloudId, tries the gateway, and falls
 * back to the site URL if the gateway rejects the token. Whichever works is remembered.
 *
 * Every request goes through a RequestScheduler: writes are serial, each issue gets at most
 * 20 writes per 2 s and 100 per 30 s, and 429/503 are retried with Retry-After or backoff.
 */

export type JiraGatewayMode = "auto" | "cloud" | "site";

export interface JiraClientOptions {
  /** Site URL, e.g. https://example.atlassian.net */
  site: string;
  email: string;
  token: string;
  /** Skips the tenant_info lookup when known. */
  cloudId?: string;
  /** Default "auto". */
  gateway?: JiraGatewayMode;
  fetch?: typeof fetch;
  scheduler?: RequestScheduler;
}

export interface JiraConnection {
  mode: "cloud" | "site";
  baseUrl: string;
  cloudId?: string;
  accountId: string;
  displayName?: string;
  /** The account's profile time zone. JQL dates are read in it. */
  timeZone?: string;
}

export interface JiraRequestOptions {
  query?: Record<string, string | number | boolean | readonly string[] | undefined>;
  body?: unknown;
  /** Rate-limit bucket for a write. Defaults to the issue key or id in the path. */
  issueKey?: string;
}

type Method = "GET" | "POST" | "PUT" | "DELETE";

export const JIRA_GATEWAY = "https://api.atlassian.com/ex/jira";

/** Atlassian's per-issue write limits. */
export const JIRA_PER_ISSUE_WINDOWS = [
  { limit: 20, windowMs: 2_000 },
  { limit: 100, windowMs: 30_000 },
] as const;

export function createJiraScheduler(options: SchedulerOptions = {}): RequestScheduler {
  return new RequestScheduler({ perKeyWindows: JIRA_PER_ISSUE_WINDOWS, ...options });
}

export class JiraApiError extends Error {
  constructor(
    readonly status: number,
    readonly method: string,
    readonly path: string,
    readonly messages: string[],
  ) {
    super(
      `Jira ${method} ${path} failed with ${status}${messages.length ? `: ${messages.join("; ")}` : "."}`,
    );
    this.name = "JiraApiError";
  }
}

export class JiraAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "JiraAuthError";
  }
}

export class JiraClient {
  readonly site: string;
  private readonly authorization: string;
  private readonly fetchImpl: typeof fetch;
  private readonly scheduler: RequestScheduler;
  private readonly gateway: JiraGatewayMode;
  private readonly knownCloudId?: string;
  private connection?: Promise<JiraConnection>;

  constructor(options: JiraClientOptions) {
    if (!options.email || !options.token) {
      throw new JiraAuthError("Jira needs both an account email and an API token.");
    }
    this.site = normalizeSite(options.site);
    this.authorization = `Basic ${Buffer.from(`${options.email}:${options.token}`).toString("base64")}`;
    this.fetchImpl = options.fetch ?? fetch;
    this.scheduler = options.scheduler ?? createJiraScheduler();
    this.gateway = options.gateway ?? "auto";
    this.knownCloudId = options.cloudId;
  }

  /** Finds a base URL that accepts the credentials. Memoized; a failure is retried next call. */
  connect(): Promise<JiraConnection> {
    if (!this.connection) {
      this.connection = this.establish().catch((error) => {
        this.connection = undefined;
        throw error;
      });
    }
    return this.connection;
  }

  get<T>(path: string, options?: JiraRequestOptions): Promise<T> {
    return this.request<T>("GET", path, options);
  }

  post<T>(path: string, body?: unknown, options?: JiraRequestOptions): Promise<T> {
    return this.request<T>("POST", path, { ...options, body });
  }

  put<T>(path: string, body?: unknown, options?: JiraRequestOptions): Promise<T> {
    return this.request<T>("PUT", path, { ...options, body });
  }

  delete<T>(path: string, options?: JiraRequestOptions): Promise<T> {
    return this.request<T>("DELETE", path, options);
  }

  async request<T>(method: Method, path: string, options: JiraRequestOptions = {}): Promise<T> {
    const { baseUrl } = await this.connect();
    return this.send<T>(baseUrl, method, path, options);
  }

  private async send<T>(
    baseUrl: string,
    method: Method,
    path: string,
    options: JiraRequestOptions,
  ): Promise<T> {
    const url = buildUrl(baseUrl, path, options.query);
    const write = method !== "GET";
    const response = await this.scheduler.schedule(
      () =>
        this.fetchImpl(url, {
          method,
          headers: {
            Authorization: this.authorization,
            Accept: "application/json",
            ...(options.body === undefined ? {} : { "Content-Type": "application/json" }),
          },
          body: options.body === undefined ? undefined : JSON.stringify(options.body),
        }),
      {
        write,
        key: write ? (options.issueKey ?? issueKeyFromPath(path)) : undefined,
        // Only GETs are safe to repeat after a dropped connection: a POST may have landed.
        retryNetworkErrors: !write,
      },
    );

    if (response.status === 429) {
      await response.body?.cancel().catch(() => undefined);
      throw new RateLimitError(
        "Jira",
        parseRetryAfter(response.headers.get("retry-after"), Date.now()),
      );
    }
    if (!response.ok) {
      throw new JiraApiError(response.status, method, path, await errorMessages(response));
    }
    if (response.status === 204) return undefined as T;
    const text = await response.text();
    return (text ? JSON.parse(text) : undefined) as T;
  }

  private async establish(): Promise<JiraConnection> {
    if (this.gateway === "site") return this.probe("site", this.site);

    let cloudId = this.knownCloudId;
    if (!cloudId) {
      try {
        cloudId = await this.lookupCloudId();
      } catch (error) {
        if (this.gateway === "cloud") throw error;
      }
    }
    if (!cloudId) return this.probe("site", this.site);

    const gatewayUrl = `${JIRA_GATEWAY}/${encodeURIComponent(cloudId)}`;
    if (this.gateway === "cloud") return this.probe("cloud", gatewayUrl, cloudId);
    try {
      return await this.probe("cloud", gatewayUrl, cloudId);
    } catch (error) {
      if (!(error instanceof JiraAuthError)) throw error;
      try {
        return await this.probe("site", this.site);
      } catch (siteError) {
        if (siteError instanceof JiraAuthError) {
          throw new JiraAuthError(
            `Jira rejected the email and API token both through the API gateway and at ${this.site}. Check the token is current and belongs to that email; a scoped token needs read:jira-work, write:jira-work and read:jira-user.`,
          );
        }
        throw siteError;
      }
    }
  }

  /** GET /rest/api/3/myself: proves the credentials work at this base URL. */
  private async probe(
    mode: "cloud" | "site",
    baseUrl: string,
    cloudId?: string,
  ): Promise<JiraConnection> {
    try {
      const me = await this.send<{ accountId: string; displayName?: string; timeZone?: string }>(
        baseUrl,
        "GET",
        "/rest/api/3/myself",
        {},
      );
      return {
        mode,
        baseUrl,
        cloudId,
        accountId: me.accountId,
        displayName: me.displayName,
        timeZone: me.timeZone,
      };
    } catch (error) {
      if (error instanceof JiraApiError && [401, 403, 404].includes(error.status)) {
        throw new JiraAuthError(
          `Jira rejected the email and API token at ${mode === "cloud" ? "the API gateway" : this.site} (${error.status}).`,
        );
      }
      throw error;
    }
  }

  /** The site's cloudId from the unauthenticated tenant_info endpoint. */
  private async lookupCloudId(): Promise<string> {
    const response = await this.scheduler.schedule(
      () =>
        this.fetchImpl(`${this.site}/_edge/tenant_info`, {
          headers: { Accept: "application/json" },
        }),
      { retryNetworkErrors: true },
    );
    if (!response.ok) {
      throw new JiraApiError(response.status, "GET", "/_edge/tenant_info", []);
    }
    const body = (await response.json()) as { cloudId?: unknown };
    if (typeof body.cloudId !== "string" || body.cloudId === "") {
      throw new JiraApiError(response.status, "GET", "/_edge/tenant_info", ["no cloudId"]);
    }
    return body.cloudId;
  }
}

/** Builds a client from a tracker target: target.site, credentials, options.cloudId/gateway. */
export function jiraClientFromContext(
  context: AdapterContext,
  overrides: Partial<JiraClientOptions> = {},
): JiraClient {
  const { target, credentials } = context;
  if (!target.site) throw new JiraAuthError(`Tracker target "${target.name}" has no site.`);
  if (!credentials.email || !credentials.token) {
    throw new JiraAuthError(
      `Tracker target "${target.name}" is missing Jira credentials${
        credentials.missing.length ? `: set ${credentials.missing.join(", ")}` : ""
      }.`,
    );
  }
  const cloudId = target.options.cloudId;
  const gateway = target.options.gateway;
  return new JiraClient({
    site: target.site,
    email: credentials.email,
    token: credentials.token,
    cloudId: typeof cloudId === "string" && cloudId ? cloudId : undefined,
    gateway: gateway === "cloud" || gateway === "site" || gateway === "auto" ? gateway : undefined,
    ...overrides,
  });
}

function normalizeSite(site: string): string {
  const url = new URL(site);
  return `${url.protocol}//${url.host}`;
}

function buildUrl(baseUrl: string, path: string, query: JiraRequestOptions["query"]): string {
  const url = new URL(`${baseUrl}${path.startsWith("/") ? path : `/${path}`}`);
  for (const [key, value] of Object.entries(query ?? {})) {
    if (value === undefined) continue;
    url.searchParams.set(key, Array.isArray(value) ? value.join(",") : String(value));
  }
  return url.toString();
}

/** The issue key or id in a write path such as /rest/api/3/issue/ICM-12/transitions. */
export function issueKeyFromPath(path: string): string | undefined {
  const match = /\/issue\/([^/?]+)/.exec(path);
  const key = match?.[1];
  return key && key !== "bulk" ? decodeURIComponent(key) : undefined;
}

async function errorMessages(response: Response): Promise<string[]> {
  const text = await response.text().catch(() => "");
  if (!text) return [];
  try {
    const body = JSON.parse(text) as {
      errorMessages?: unknown;
      errors?: unknown;
      message?: unknown;
    };
    const messages: string[] = [];
    if (Array.isArray(body.errorMessages)) {
      messages.push(...body.errorMessages.filter((m): m is string => typeof m === "string"));
    }
    if (body.errors && typeof body.errors === "object") {
      for (const [field, message] of Object.entries(body.errors)) {
        if (typeof message === "string") messages.push(`${field}: ${message}`);
      }
    }
    if (typeof body.message === "string") messages.push(body.message);
    return messages;
  } catch {
    return [text.slice(0, 200)];
  }
}
