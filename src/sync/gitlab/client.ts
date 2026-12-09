import { RateLimitError, RequestScheduler, type SchedulerOptions } from "../http/scheduler.js";

/**
 * A small GitLab REST v4 client: PRIVATE-TOKEN auth, Link-header paging (keyset or offset), and
 * GitLab's limits. A 429 is retried through the shared scheduler after Retry-After, else
 * RateLimit-Reset (epoch seconds), else a minute, which is when GitLab's per-user application
 * limits (issue creation) reset; those 429s carry no headers. A longer wait becomes RateLimitError.
 * https://docs.gitlab.com/user/gitlab_com/rate_limits/
 */

export const GITLAB_API = "https://gitlab.com/api/v4";

export interface GitLabClientOptions {
  token: string;
  /** REST base URL. Self-managed: https://HOST/api/v4. */
  apiUrl?: string;
  fetch?: typeof fetch;
  scheduler?: RequestScheduler;
}

export interface GitLabRequestOptions {
  query?: Record<string, string | number | boolean | undefined>;
  body?: unknown;
}

export interface GitLabResponse<T> {
  status: number;
  data: T;
  /** Absolute URL of the next page, from the Link header. */
  next?: string;
}

export class GitLabApiError extends Error {
  constructor(
    readonly status: number,
    readonly method: string,
    readonly path: string,
    message: string,
  ) {
    super(`GitLab ${method} ${path} failed with ${status}: ${message}`);
    this.name = "GitLabApiError";
  }
}

export class GitLabAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GitLabAuthError";
  }
}

/** Issue creation on GitLab.com is limited to 200 a minute; writes stay well under it, serially. */
export const GITLAB_WRITE_WINDOWS = [
  { limit: 5, windowMs: 1_000 },
  { limit: 150, windowMs: 60_000 },
] as const;

export function createGitLabScheduler(options: SchedulerOptions = {}): RequestScheduler {
  return new RequestScheduler({
    perKeyWindows: GITLAB_WRITE_WINDOWS,
    giveUpOverMaxDelay: true,
    ...options,
  });
}

type Method = "GET" | "POST" | "PUT" | "DELETE";

export class GitLabClient {
  readonly apiUrl: string;
  private readonly token: string;
  private readonly fetchImpl: typeof fetch;
  private readonly scheduler: RequestScheduler;

  constructor(options: GitLabClientOptions) {
    this.apiUrl = (options.apiUrl ?? GITLAB_API).replace(/\/+$/, "");
    this.token = options.token;
    this.fetchImpl = options.fetch ?? fetch;
    this.scheduler = options.scheduler ?? createGitLabScheduler();
  }

  async get<T>(path: string, options: GitLabRequestOptions = {}): Promise<T> {
    return (await this.request<T>("GET", path, options)).data;
  }

  async post<T>(path: string, body?: unknown): Promise<T> {
    return (await this.request<T>("POST", path, { body })).data;
  }

  async put<T>(path: string, body?: unknown): Promise<T> {
    return (await this.request<T>("PUT", path, { body })).data;
  }

  async delete<T>(path: string): Promise<T> {
    return (await this.request<T>("DELETE", path)).data;
  }

  /** `pathOrUrl` may be an absolute URL, as Link headers give. */
  async request<T>(
    method: Method,
    pathOrUrl: string,
    options: GitLabRequestOptions = {},
  ): Promise<GitLabResponse<T>> {
    const url = this.url(pathOrUrl, options.query);
    const path = url.startsWith(this.apiUrl) ? url.slice(this.apiUrl.length) : url;
    const write = method !== "GET";
    const headers: Record<string, string> = {
      Accept: "application/json",
      "PRIVATE-TOKEN": this.token,
    };
    if (options.body !== undefined) headers["Content-Type"] = "application/json";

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

    if (response.status === 429) {
      const seconds = Number(response.headers.get("retry-after"));
      throw new RateLimitError("GitLab", Number.isFinite(seconds) ? seconds * 1000 : undefined);
    }
    if (response.status === 401) {
      throw new GitLabAuthError(
        "GitLab rejected the token (401). Check it is current and has the api scope.",
      );
    }
    if (!response.ok) {
      throw new GitLabApiError(response.status, method, path, await errorMessage(response));
    }
    const text = response.status === 204 ? "" : await response.text();
    return {
      status: response.status,
      data: (text ? JSON.parse(text) : undefined) as T,
      next: nextLink(response.headers.get("link")),
    };
  }

  private url(pathOrUrl: string, query: GitLabRequestOptions["query"]): string {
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

/** A 429 always leaves with the wait in Retry-After, so the scheduler can honour it. */
async function asRetryable(response: Response): Promise<Response> {
  if (response.status !== 429) return response;
  const headers = new Headers(response.headers);
  headers.set("retry-after", String(waitSeconds(response.headers)));
  return new Response(await response.text(), { status: 429, headers });
}

function waitSeconds(headers: Headers): number {
  const retryAfter = headers.get("retry-after");
  if (retryAfter && /^\d+$/.test(retryAfter.trim())) return Math.max(1, Number(retryAfter));
  const reset = Number(headers.get("ratelimit-reset"));
  if (Number.isFinite(reset) && reset > 0) {
    return Math.max(1, Math.ceil(reset - Date.now() / 1000));
  }
  return 60;
}

function nextLink(link: string | null): string | undefined {
  if (!link) return undefined;
  for (const part of link.split(",")) {
    const match = /<([^>]+)>\s*;\s*rel="next"/.exec(part);
    if (match) return match[1];
  }
  return undefined;
}

/** GitLab errors: `{ message: string | string[] | { field: [errors] } }` or `{ error }`. */
async function errorMessage(response: Response): Promise<string> {
  const text = await response.text().catch(() => "");
  try {
    const parsed = JSON.parse(text) as { message?: unknown; error?: string };
    const message = parsed.message;
    if (typeof message === "string") return message;
    if (Array.isArray(message)) return message.join("; ");
    if (message && typeof message === "object") {
      return Object.entries(message as Record<string, unknown>)
        .map(([field, errors]) => `${field} ${Array.isArray(errors) ? errors.join(", ") : errors}`)
        .join("; ");
    }
    return parsed.error ?? (text.slice(0, 200) || response.statusText);
  } catch {
    return text.slice(0, 200) || response.statusText;
  }
}
