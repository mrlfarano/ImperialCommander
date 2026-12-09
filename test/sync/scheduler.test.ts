import {
  RequestScheduler,
  type SchedulerClock,
  type SchedulerOptions,
  parseRetryAfter,
} from "../../src/sync/http/scheduler.js";

/** A clock whose sleep advances time instantly and records each wait. */
function fakeClock(): SchedulerClock & { t: number; sleeps: number[] } {
  const clock = {
    t: 0,
    sleeps: [] as number[],
    now: () => clock.t,
    sleep: async (ms: number) => {
      clock.sleeps.push(ms);
      clock.t += ms;
    },
  };
  return clock;
}

const respond = (status: number, headers: Record<string, string> = {}) =>
  new Response(status === 204 ? null : "{}", { status, headers });

function setup(options: SchedulerOptions = {}) {
  const clock = fakeClock();
  const scheduler = new RequestScheduler({ clock, random: () => 0.5, ...options });
  return { clock, scheduler };
}

describe("parseRetryAfter", () => {
  it("reads seconds and HTTP dates, and ignores junk", () => {
    expect(parseRetryAfter("3", 0)).toBe(3000);
    expect(parseRetryAfter("1.5", 0)).toBe(1500);
    const now = Date.parse("2026-12-09T10:00:00Z");
    expect(parseRetryAfter("Wed, 09 Dec 2026 10:00:05 GMT", now)).toBe(5000);
    expect(parseRetryAfter("Wed, 09 Dec 2026 09:00:00 GMT", now)).toBe(0);
    expect(parseRetryAfter("soon", 0)).toBeUndefined();
    expect(parseRetryAfter(null, 0)).toBeUndefined();
  });
});

describe("RequestScheduler retries", () => {
  it("passes a success straight through", async () => {
    const { clock, scheduler } = setup();
    const response = await scheduler.schedule(async () => respond(200));
    expect(response.status).toBe(200);
    expect(clock.sleeps).toEqual([]);
  });

  it("waits as long as Retry-After says on a 429, then retries", async () => {
    const { clock, scheduler } = setup();
    const replies = [respond(429, { "Retry-After": "3" }), respond(200)];
    const response = await scheduler.schedule(async () => replies.shift() ?? respond(500));
    expect(response.status).toBe(200);
    expect(clock.sleeps).toEqual([3000]);
  });

  it("hands back a 429 at once when asked to give up on waits longer than the cap", async () => {
    const { clock, scheduler } = setup({ giveUpOverMaxDelay: true });
    let calls = 0;
    const hour = await scheduler.schedule(async () => {
      calls += 1;
      return respond(429, { "Retry-After": "3600" });
    });
    expect(hour.status).toBe(429);
    expect(calls).toBe(1);
    expect(clock.sleeps).toEqual([]);

    const replies = [respond(429, { "Retry-After": "30" }), respond(200)];
    expect((await scheduler.schedule(async () => replies.shift() ?? respond(500))).status).toBe(
      200,
    );
    expect(clock.sleeps).toEqual([30_000]);
  });

  it("backs off exponentially with jitter, then hands back the last response", async () => {
    const { clock, scheduler } = setup({ random: () => 0 });
    let sends = 0;
    const response = await scheduler.schedule(async () => {
      sends++;
      return respond(503);
    });
    expect(response.status).toBe(503);
    expect(sends).toBe(5);
    // 2 s × 2^n × 0.7
    expect(clock.sleeps).toEqual([1400, 2800, 5600, 11200]);
  });

  it("keeps jitter within 0.7–1.3 and caps any one wait", async () => {
    const high = setup({ random: () => 1 }).scheduler;
    expect(high.backoffMs(0)).toBe(2600);
    const capped = setup({ maxDelayMs: 5000 });
    expect(capped.scheduler.backoffMs(6)).toBe(5000);

    const replies = [respond(429, { "Retry-After": "600" }), respond(200)];
    await capped.scheduler.schedule(async () => replies.shift() ?? respond(500));
    expect(capped.clock.sleeps).toEqual([5000]);
  });

  it("does not retry other errors", async () => {
    const { clock, scheduler } = setup();
    let sends = 0;
    for (const status of [400, 401, 404, 500]) {
      const response = await scheduler.schedule(async () => {
        sends++;
        return respond(status);
      });
      expect(response.status).toBe(status);
    }
    expect(sends).toBe(4);
    expect(clock.sleeps).toEqual([]);
  });

  it("repeats after a network error only when the request is safe to repeat", async () => {
    const { scheduler } = setup();
    let sends = 0;
    const flaky = async () => {
      sends++;
      if (sends === 1) throw new TypeError("fetch failed");
      return respond(200);
    };

    await expect(scheduler.schedule(flaky, { write: true })).rejects.toThrow("fetch failed");
    sends = 0;
    await expect(scheduler.schedule(flaky, { retryNetworkErrors: true })).resolves.toMatchObject({
      status: 200,
    });
    expect(sends).toBe(2);
  });
});

describe("RequestScheduler ordering and limits", () => {
  it("runs writes one at a time, in order, even when one fails", async () => {
    const { scheduler } = setup();
    let inFlight = 0;
    let maxInFlight = 0;
    const order: number[] = [];
    const write = (n: number, fail = false) =>
      scheduler.schedule(
        async () => {
          inFlight++;
          maxInFlight = Math.max(maxInFlight, inFlight);
          await new Promise((resolve) => setTimeout(resolve, 1));
          inFlight--;
          order.push(n);
          if (fail) throw new Error("boom");
          return respond(200);
        },
        { write: true },
      );

    const results = await Promise.allSettled([write(1), write(2, true), write(3)]);

    expect(maxInFlight).toBe(1);
    expect(order).toEqual([1, 2, 3]);
    expect(results.map((r) => r.status)).toEqual(["fulfilled", "rejected", "fulfilled"]);
  });

  it("lets reads overlap", async () => {
    const { scheduler } = setup();
    let inFlight = 0;
    let maxInFlight = 0;
    const read = () =>
      scheduler.schedule(async () => {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 1));
        inFlight--;
        return respond(200);
      });
    await Promise.all([read(), read(), read()]);
    expect(maxInFlight).toBe(3);
  });

  it("holds the 21st write to one key until the 2 s window has room; other keys are free", async () => {
    const { clock, scheduler } = setup({ perKeyWindows: [{ limit: 20, windowMs: 2000 }] });
    const sentAt: number[] = [];
    const write = (key: string) =>
      scheduler.schedule(
        async () => {
          sentAt.push(clock.t);
          clock.t += 10;
          return respond(200);
        },
        { write: true, key },
      );

    for (let i = 0; i < 20; i++) await write("ICM-1");
    await write("ICM-2");
    expect(clock.sleeps).toEqual([]);

    await write("ICM-1");
    expect(sentAt.at(-1)).toBe(2000);
  });

  it("applies every window, so the 30 s limit also holds", async () => {
    const { clock, scheduler } = setup({
      perKeyWindows: [
        { limit: 20, windowMs: 2000 },
        { limit: 100, windowMs: 30_000 },
      ],
    });
    for (let i = 0; i < 101; i++) {
      await scheduler.schedule(async () => respond(200), { write: true, key: "ICM-1" });
    }
    // Five bursts of 20 fill the 30 s window; the 101st waits for the first to expire.
    expect(clock.t).toBe(30_000);
  });

  it("applies global windows to reads too", async () => {
    const { clock, scheduler } = setup({ globalWindows: [{ limit: 2, windowMs: 1000 }] });
    for (let i = 0; i < 3; i++) await scheduler.schedule(async () => respond(200));
    expect(clock.t).toBe(1000);
  });
});
