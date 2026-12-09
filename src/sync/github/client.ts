import { RateLimitError, RequestScheduler, type SchedulerOptions } from "../http/scheduler.js";

/**
 * A small GitHub REST client: bearer auth, the pinned API version, Link-header paging, ETags,
 * and GitHub's rate limits. Primary limits and secondary limits (403 or 429 with "secondary rate
 * limit", Retry-After or x-ratelimit-reset) are retried through the shared RequestScheduler; a
 * limit that outlasts the scheduler becomes RateLimitError so the engine stops cleanly.
 * https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api
 */

export const GITHUB_API = "https://api.github.com";
/** The docs for issue dependencies are written against this version. */
export const GITHUB_API_VERSION = "2026-03-10";

export interface GitHubClientOptions {
  token: string;
  /** REST base URL. GitHub Enterprise Server: https://HOST/api/v3. */
  apiUrl?: string;
  apiVersion?: string;
  fetch?: typeof fetch;
  scheduler?: RequestScheduler;
}

export interface GitHubRequestOptions {
  query?: Record<string, string | number | boolean | undefined>;
  body?: unknown;
  /** Sent as If-None-Match; a 304 comes back as `notModified`. */
  etag?: string;
  /** Rate-limit as a write. Default: any method but GET. */
  write?: boolean;
}

export interface GitHubResponse<T> {
  status: number;
  data: T;
  etag?: string;
  /** Absolute URL of the next page, from the Link header. */
  next?: string;
  notModified: boolean;
}

export class GitHubApiError extends Error {
  constructor(
    readonly status: number,
    readonly method: string,
    readonly path: string,
    message: string,
  ) {
    super(`GitHub ${method} ${path} failed with ${status}: ${message}`);
    this.name = "GitHubApiError";
  }
}

export class GitHubAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GitHubAuthError";
  }
}

/**
 * GitHub asks for serial writes with at least a second between them, and at most 80
 * content-creating requests a minute. Writes share one bucket.
 */
export const GITHUB_WRITE_WINDOWS = [
  { limit: 1, windowMs: 1_000 },
  { limit: 80, windowMs: 60_000 },
] as const;

export function createGitHubScheduler(options: SchedulerOptions = {}): RequestScheduler {
  return new RequestScheduler({
    perKeyWindows: GITHUB_WRITE_WINDOWS,
    // The hourly cap can ask for a long wait; give up and let the next run resume.
    giveUpOverMaxDelay: true,
    ...options,
  });
}

type Method = "GET" | "POST" | "PATCH" | "PUT" | "DELETE";

export class GitHubClient {
  readonly apiUrl: string;
  private readonly token: string;
  private readonly apiVersion: string;
  private readonly fetchImpl: typeof fetch;
  private readonly scheduler: RequestScheduler;

  constructor(options: GitHubClientOptions) {
    this.apiUrl = (options.apiUrl ?? GITHUB_API).replace(/\/+$/, "");
    this.token = options.token;
    this.apiVersion = options.apiVersion ?? GITHUB_API_VERSION;
    this.fetchImpl = options.fetch ?? fetch;
    this.scheduler = options.scheduler ?? createGitHubScheduler();
  }

  async get<T>(path: string, options: GitHubRequestOptions = {}): Promise<T> {
    return (await this.request<T>("GET", path, options)).data;
  }

  async post<T>(path: string, body?: unknown): Promise<T> {
    return (await this.request<T>("POST", path, { body })).data;
  }

  async patch<T>(path: string, body?: unknown): Promise<T> {
    return (await this.request<T>("PATCH", path, { body })).data;
  }

  async delete<T>(path: string): Promise<T> {
    return (await this.request<T>("DELETE", path)).data;
  }

  /**
   * A GraphQL call (Projects v2 has no REST API). Queries count as reads and mutations as
   * writes for rate limiting. GraphQL errors throw GitHubApiError with the server's messages.
   */
  async graphql<T>(query: string, variables: Record<string, unknown> = {}): Promise<T> {
    const mutation = /^\s*mutation\b/.test(query);
    const response = await this.request<{
      data?: T;
      errors?: Array<{ message?: string; type?: string }>;
    }>("POST", this.graphqlUrl(), { body: { query, variables }, write: mutation });
    const errors = response.data?.errors ?? [];
    if (errors.length > 0) {
      const message = errors.map((e) => e.message).join("; ");
      if (errors.some((e) => e.type === "RATE_LIMITED")) throw new RateLimitError("GitHub", 60_000);
      const status = errors.some((e) => e.type === "NOT_FOUND") ? 404 : 422;
      throw new GitHubApiError(status, "POST", "/graphql", message);
    }
    return response.data?.data as T;
  }

  /** api.github.com/graphql, or https://HOST/api/graphql on Enterprise Server. */
  private graphqlUrl(): string {
    return /\/api\/v3$/.test(this.apiUrl)
      ? this.apiUrl.replace(/\/api\/v3$/, "/api/graphql")
      : `${this.apiUrl}/graphql`;
  }

  /** `pathOrUrl` may be an absolute URL, as Link headers give. */
  async request<T>(
    method: Method,
    pathOrUrl: string,
    options: GitHubRequestOptions = {},
  ): Promise<GitHubResponse<T>> {
    const url = this.url(pathOrUrl, options.query);
    const path = url.startsWith(this.apiUrl) ? url.slice(this.apiUrl.length) : url;
    const write = options.write ?? method !== "GET";
    const headers: Record<string, string> = {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${this.token}`,
      "X-GitHub-Api-Version": this.apiVersion,
    };
    if (options.body !== undefined) headers["Content-Type"] = "application/json";
    if (options.etag) headers["If-None-Match"] = options.etag;

    const response = await this.scheduler.schedule(
      async () =>
        asRetryable(
          await this.fetchImpl(url, {
            method,
            headers,
            body: options.body === undefined ? undefined : JSON.stringify(options.body),
          }),
        ),
      { write, key: write ? "write" : undefined, retryNetworkErrors: !write },
    );

    if (response.status === 304) {
      return { status: 304, data: undefined as T, notModified: true, etag: options.etag };
    }
    if (response.status === 429) {
      throw new RateLimitError("GitHub", retryAfterMs(response));
    }
    if (response.status === 401) {
      throw new GitHubAuthError(
        "GitHub rejected the token (401). Check it is current; a fine-grained token needs Issues: read and write on the repository.",
      );
    }
    if (!response.ok) {
      throw new GitHubApiError(response.status, method, path, await errorMessage(response));
    }
    const text = response.status === 204 ? "" : await response.text();
    return {
      status: response.status,
      data: (text ? JSON.parse(text) : undefined) as T,
      etag: response.headers.get("etag") ?? undefined,
      next: nextLink(response.headers.get("link")),
      notModified: false,
    };
  }

  private url(pathOrUrl: string, query: GitHubRequestOptions["query"]): string {
    const url = new URL(
      /^https?:\/\//.test(pathOrUrl)
        ? pathOrUrl
        : `${this.apiUrl}${pathOrUrl.startsWith("/") ? pathOrUrl : `/${pathOrUrl}`}`,
    );
    for (const [key, value] of Object.entries(query ?? {})) {
      if (value !== undefined) url.searchParams.set(key, String(value));
    }
    return url.toString();
  }
}

/**
 * GitHub reports secondary limits as 403 (or 429) with a message, and primary limits as 403 with
 * x-ratelimit-remaining: 0. The scheduler retries 429s, so those come back as 429 carrying the
 * wait in Retry-After. A plain permission 403 is left alone.
 */
async function asRetryable(response: Response): Promise<Response> {
  if (response.status !== 403 && response.status !== 429) return response;
  const limited =
    response.status === 429 ||
    response.headers.get("x-ratelimit-remaining") === "0" ||
    response.headers.has("retry-after");
  const body = await response.text();
  if (!limited && !/secondary rate limit/i.test(body)) {
    return new Response(body, { status: 403, headers: response.headers });
  }
  const headers = new Headers(response.headers);
  headers.set("retry-after", String(waitSeconds(response.headers)));
  return new Response(body, { status: 429, headers });
}

/** Retry-After, else x-ratelimit-reset when the primary limit is spent, else GitHub's 60 s. */
function waitSeconds(headers: Headers): number {
  const retryAfter = headers.get("retry-after");
  if (retryAfter && /^\d+$/.test(retryAfter.trim())) return Number(retryAfter);
  const reset = Number(headers.get("x-ratelimit-reset"));
  if (headers.get("x-ratelimit-remaining") === "0" && Number.isFinite(reset) && reset > 0) {
    return Math.max(1, Math.ceil(reset - Date.now() / 1000));
  }
  return 60;
}

function retryAfterMs(response: Response): number | undefined {
  const value = Number(response.headers.get("retry-after"));
  return Number.isFinite(value) && value > 0 ? value * 1000 : undefined;
}

function nextLink(link: string | null): string | undefined {
  if (!link) return undefined;
  for (const part of link.split(",")) {
    const match = /<([^>]+)>\s*;\s*rel="next"/.exec(part);
    if (match) return match[1];
  }
  return undefined;
}

async function errorMessage(response: Response): Promise<string> {
  const text = await response.text().catch(() => "");
  try {
    const parsed = JSON.parse(text) as { message?: string; errors?: Array<{ message?: string }> };
    const details = (parsed.errors ?? []).map((e) => e.message).filter(Boolean);
    return [parsed.message, ...details].filter(Boolean).join("; ") || response.statusText;
  } catch {
    return text.slice(0, 200) || response.statusText;
  }
}
