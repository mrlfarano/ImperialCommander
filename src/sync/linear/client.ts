import { RateLimitError, RequestScheduler, type SchedulerOptions } from "../http/scheduler.js";

/**
 * Linear's GraphQL API. A personal API key goes in Authorization as is; an OAuth token as Bearer.
 * Rate limits come back as HTTP 429 or an error with extensions.code RATELIMITED, and are
 * retried through the shared scheduler; a limit that outlasts it becomes RateLimitError.
 * https://linear.app/developers/rate-limiting
 */

export const LINEAR_API = "https://api.linear.app/graphql";

export interface LinearClientOptions {
  apiKey: string;
  url?: string;
  fetch?: typeof fetch;
  scheduler?: RequestScheduler;
}

export interface LinearGraphQLError {
  message?: string;
  extensions?: { code?: string; type?: string; userPresentableMessage?: string };
}

export class LinearApiError extends Error {
  constructor(
    readonly status: number,
    readonly errors: LinearGraphQLError[],
  ) {
    const detail = errors
      .map((e) => e.extensions?.userPresentableMessage ?? e.message)
      .filter(Boolean)
      .join("; ");
    super(`Linear request failed (${status})${detail ? `: ${detail}` : ""}`);
    this.name = "LinearApiError";
  }

  get notFound(): boolean {
    return this.errors.some(
      (e) =>
        /not.?found/i.test(e.extensions?.code ?? "") ||
        /not found|could not find/i.test(`${e.message} ${e.extensions?.userPresentableMessage}`),
    );
  }

  /** The server refused the request as such (bad input, permissions), as opposed to failing. */
  get rejected(): boolean {
    return this.status < 500 && !this.notFound;
  }
}

export class LinearAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LinearAuthError";
  }
}

export function createLinearScheduler(options: SchedulerOptions = {}): RequestScheduler {
  // The quota is per hour: a long Retry-After means stop and resume on the next run.
  return new RequestScheduler({ giveUpOverMaxDelay: true, ...options });
}

export class LinearClient {
  private readonly url: string;
  private readonly authorization: string;
  private readonly fetchImpl: typeof fetch;
  private readonly scheduler: RequestScheduler;

  constructor(options: LinearClientOptions) {
    this.url = options.url ?? LINEAR_API;
    this.authorization = options.apiKey.startsWith("lin_oauth_")
      ? `Bearer ${options.apiKey}`
      : options.apiKey;
    this.fetchImpl = options.fetch ?? fetch;
    this.scheduler = options.scheduler ?? createLinearScheduler();
  }

  async request<T>(query: string, variables: Record<string, unknown> = {}): Promise<T> {
    const mutation = /^\s*mutation\b/.test(query);
    const response = await this.scheduler.schedule(
      async () =>
        asRetryable(
          await this.fetchImpl(this.url, {
            method: "POST",
            headers: { Authorization: this.authorization, "Content-Type": "application/json" },
            body: JSON.stringify({ query, variables }),
          }),
        ),
      { write: mutation, retryNetworkErrors: !mutation },
    );
    if (response.status === 429) {
      const seconds = Number(response.headers.get("retry-after"));
      throw new RateLimitError("Linear", Number.isFinite(seconds) ? seconds * 1000 : undefined);
    }
    const text = await response.text();
    let parsed: { data?: T; errors?: LinearGraphQLError[] } = {};
    try {
      parsed = text ? JSON.parse(text) : {};
    } catch {
      throw new LinearApiError(response.status, [{ message: text.slice(0, 200) }]);
    }
    const errors = parsed.errors ?? [];
    if (
      response.status === 401 ||
      errors.some((e) => e.extensions?.code === "AUTHENTICATION_ERROR")
    ) {
      throw new LinearAuthError(
        "Linear rejected the API key. Check it is current and has access to the team.",
      );
    }
    if (!response.ok || errors.length > 0) throw new LinearApiError(response.status, errors);
    return parsed.data as T;
  }
}

/** A rate-limited reply, whatever its status, becomes a 429 with the wait in Retry-After. */
async function asRetryable(response: Response): Promise<Response> {
  const text = await response.text();
  // Errors can arrive with any status, 200 included.
  if (response.status === 429 || /"RATELIMITED"/.test(text)) return withRetryAfter(response, text);
  const empty = response.status === 204 || response.status === 304;
  return new Response(empty ? null : text, { status: response.status, headers: response.headers });
}

function withRetryAfter(response: Response, body: string): Response {
  const headers = new Headers(response.headers);
  if (!headers.has("retry-after")) {
    // X-RateLimit-*-Reset is epoch milliseconds.
    const reset = Number(
      headers.get("x-ratelimit-requests-reset") ?? headers.get("x-ratelimit-complexity-reset"),
    );
    const seconds =
      Number.isFinite(reset) && reset > 0 ? Math.ceil((reset - Date.now()) / 1000) : 60;
    headers.set("retry-after", String(Math.max(1, seconds)));
  }
  return new Response(body, { status: 429, headers });
}
