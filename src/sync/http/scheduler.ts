/**
 * Request scheduler shared by tracker clients (design doc 4.9).
 *
 * - Writes run one at a time, in order (GitHub and Atlassian both advise serial writes).
 * - Optional sliding-window limits, globally and per key (Jira: 20 writes per 2 s per issue).
 * - 429 and 503 are retried, honouring Retry-After, else exponential backoff with jitter
 *   (Atlassian: start about 2 s, factor 0.7–1.3, about 4 tries).
 * - Network errors are retried only when the caller says the request is safe to repeat.
 *
 * It stays HTTP-generic: after the last retry it hands back the final response, and the client
 * decides what that means (Jira turns an exhausted 429 into a RateLimitError).
 */

export interface RateWindow {
  limit: number;
  windowMs: number;
}

export interface SchedulerClock {
  now(): number;
  sleep(ms: number): Promise<void>;
}

export interface SchedulerOptions {
  /** Retries after the first attempt. Default 4. */
  maxRetries?: number;
  /** First backoff delay when the server gives no Retry-After. Default 2000 ms. */
  baseDelayMs?: number;
  /** No single wait is longer than this, even if Retry-After asks for more. Default 60 s. */
  maxDelayMs?: number;
  /** Backoff is multiplied by a random factor in this range. Default [0.7, 1.3]. */
  jitter?: readonly [number, number];
  /** Run writes one at a time. Default true. */
  serialWrites?: boolean;
  /** Limits applied to every request. */
  globalWindows?: readonly RateWindow[];
  /** Limits applied to writes that share a key (for Jira, the issue). */
  perKeyWindows?: readonly RateWindow[];
  /** Statuses worth retrying. Default 429 and 503. */
  retryStatuses?: readonly number[];
  /**
   * When Retry-After asks for longer than maxDelayMs, return the response at once instead of
   * waiting a capped time and retrying into the same limit (GitHub's hourly create cap).
   */
  giveUpOverMaxDelay?: boolean;
  clock?: SchedulerClock;
  random?: () => number;
}

export interface ScheduleOptions {
  write?: boolean;
  /** Rate-limit bucket for perKeyWindows, e.g. an issue key. */
  key?: string;
  /** Repeat the request after a network error. Only for requests that are safe to repeat. */
  retryNetworkErrors?: boolean;
}

/** A tracker kept answering 429. The run should stop cleanly and try again on a later run. */
export class RateLimitError extends Error {
  constructor(
    readonly provider: string,
    readonly retryAfterMs: number | undefined,
  ) {
    super(
      `${provider} rate limit reached${
        retryAfterMs === undefined ? "" : `; retry in ${Math.ceil(retryAfterMs / 1000)} s`
      }.`,
    );
    this.name = "RateLimitError";
  }
}

export const systemClock: SchedulerClock = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

/** Retry-After as milliseconds: either delta-seconds or an HTTP date. */
export function parseRetryAfter(value: string | null, now: number): number | undefined {
  if (value === null || value.trim() === "") return undefined;
  const trimmed = value.trim();
  if (/^\d+(\.\d+)?$/.test(trimmed)) return Math.round(Number(trimmed) * 1000);
  const at = Date.parse(trimmed);
  if (Number.isNaN(at)) return undefined;
  return Math.max(0, at - now);
}

export class RequestScheduler {
  private readonly maxRetries: number;
  private readonly baseDelayMs: number;
  private readonly maxDelayMs: number;
  private readonly jitter: readonly [number, number];
  private readonly serialWrites: boolean;
  private readonly globalWindows: readonly RateWindow[];
  private readonly perKeyWindows: readonly RateWindow[];
  private readonly retryStatuses: ReadonlySet<number>;
  private readonly giveUpOverMaxDelay: boolean;
  private readonly clock: SchedulerClock;
  private readonly random: () => number;

  private writeChain: Promise<unknown> = Promise.resolve();
  private readonly globalLog: number[] = [];
  private readonly keyLogs = new Map<string, number[]>();

  constructor(options: SchedulerOptions = {}) {
    this.maxRetries = options.maxRetries ?? 4;
    this.baseDelayMs = options.baseDelayMs ?? 2000;
    this.maxDelayMs = options.maxDelayMs ?? 60_000;
    this.jitter = options.jitter ?? [0.7, 1.3];
    this.serialWrites = options.serialWrites ?? true;
    this.globalWindows = options.globalWindows ?? [];
    this.perKeyWindows = options.perKeyWindows ?? [];
    this.retryStatuses = new Set(options.retryStatuses ?? [429, 503]);
    this.giveUpOverMaxDelay = options.giveUpOverMaxDelay ?? false;
    this.clock = options.clock ?? systemClock;
    this.random = options.random ?? Math.random;
  }

  schedule(send: () => Promise<Response>, options: ScheduleOptions = {}): Promise<Response> {
    if (!(options.write && this.serialWrites)) return this.execute(send, options);
    const run = this.writeChain.then(() => this.execute(send, options));
    this.writeChain = run.catch(() => undefined);
    return run;
  }

  /** The backoff before retry `attempt` (0-based) when the server says nothing. */
  backoffMs(attempt: number): number {
    const [low, high] = this.jitter;
    const factor = low + (high - low) * this.random();
    return Math.min(this.maxDelayMs, Math.round(this.baseDelayMs * 2 ** attempt * factor));
  }

  private async execute(send: () => Promise<Response>, options: ScheduleOptions) {
    for (let attempt = 0; ; attempt++) {
      await this.acquire(options);
      let response: Response;
      try {
        response = await send();
      } catch (error) {
        if (!options.retryNetworkErrors || attempt >= this.maxRetries) throw error;
        await this.clock.sleep(this.backoffMs(attempt));
        continue;
      }
      if (!this.retryStatuses.has(response.status) || attempt >= this.maxRetries) {
        return response;
      }
      const retryAfter = parseRetryAfter(response.headers.get("retry-after"), this.clock.now());
      if (this.giveUpOverMaxDelay && retryAfter !== undefined && retryAfter > this.maxDelayMs) {
        return response;
      }
      // Drain the body so the connection can be reused.
      await response.body?.cancel().catch(() => undefined);
      await this.clock.sleep(
        retryAfter === undefined ? this.backoffMs(attempt) : Math.min(this.maxDelayMs, retryAfter),
      );
    }
  }

  /** Waits until every applicable window has room, then records the request. */
  private async acquire(options: ScheduleOptions): Promise<void> {
    const keyLog =
      options.write && options.key && this.perKeyWindows.length > 0
        ? this.keyLog(options.key)
        : undefined;
    for (;;) {
      const now = this.clock.now();
      const wait = Math.max(
        waitFor(this.globalLog, this.globalWindows, now),
        keyLog ? waitFor(keyLog, this.perKeyWindows, now) : 0,
      );
      if (wait <= 0) {
        record(this.globalLog, this.globalWindows, now);
        if (keyLog) record(keyLog, this.perKeyWindows, now);
        return;
      }
      await this.clock.sleep(wait);
    }
  }

  private keyLog(key: string): number[] {
    let log = this.keyLogs.get(key);
    if (!log) {
      log = [];
      this.keyLogs.set(key, log);
    }
    return log;
  }
}

function waitFor(log: number[], windows: readonly RateWindow[], now: number): number {
  let wait = 0;
  for (const { limit, windowMs } of windows) {
    const recent = log.filter((at) => at > now - windowMs);
    if (recent.length >= limit) {
      // Room opens when the oldest request that still counts falls out of the window.
      const oldest = recent[recent.length - limit] ?? now;
      wait = Math.max(wait, oldest + windowMs - now);
    }
  }
  return wait;
}

function record(log: number[], windows: readonly RateWindow[], now: number): void {
  if (windows.length === 0) return;
  log.push(now);
  const longest = Math.max(...windows.map((window) => window.windowMs));
  while (log.length > 0 && (log[0] ?? now) <= now - longest) log.shift();
}
