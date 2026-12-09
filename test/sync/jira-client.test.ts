import { RequestScheduler, type SchedulerClock } from "../../src/sync/http/scheduler.js";
import {
  JIRA_PER_ISSUE_WINDOWS,
  JiraApiError,
  JiraAuthError,
  JiraClient,
  type JiraClientOptions,
  RateLimitError,
  issueKeyFromPath,
  jiraClientFromContext,
} from "../../src/sync/jira/client.js";
import type { AdapterContext } from "../../src/sync/registry.js";
import { parseTrackerTargets } from "../../src/sync/targets.js";

const SITE = "https://example.atlassian.net";
const GATEWAY = "https://api.atlassian.com/ex/jira/cloud-123";
const TOKEN = "secret-token-value";

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: string;
}

type Handler = (call: Call) => Response | Promise<Response>;

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });

const me = () => json(200, { accountId: "acc-1", displayName: "Sync Bot" });

/**
 * A fake Jira: tenant_info answers with cloud-123, and `myself` works at whichever bases are
 * listed in `accepts`. Other requests go to `handler`.
 */
function fakeJira(accepts: string[], handler: Handler = () => json(200, {})) {
  const calls: Call[] = [];
  const fetchImpl = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const call: Call = {
      url: String(input),
      method: init.method ?? "GET",
      headers: (init.headers ?? {}) as Record<string, string>,
      body: init.body === undefined ? undefined : String(init.body),
    };
    calls.push(call);
    if (call.url === `${SITE}/_edge/tenant_info`) return json(200, { cloudId: "cloud-123" });
    if (call.url.endsWith("/rest/api/3/myself")) {
      return accepts.some((base) => call.url.startsWith(base))
        ? me()
        : json(401, { errorMessages: ["Unauthorized"] });
    }
    return handler(call);
  }) as typeof fetch;
  return { calls, fetchImpl };
}

function fakeClock(): SchedulerClock & { t: number } {
  const clock = {
    t: 0,
    now: () => clock.t,
    sleep: async (ms: number) => {
      clock.t += ms;
    },
  };
  return clock;
}

function client(fetchImpl: typeof fetch, options: Partial<JiraClientOptions> = {}) {
  const clock = fakeClock();
  const scheduler = new RequestScheduler({
    clock,
    random: () => 0.5,
    perKeyWindows: JIRA_PER_ISSUE_WINDOWS,
  });
  return {
    clock,
    jira: new JiraClient({
      site: `${SITE}/jira/your-work`,
      email: "bot@example.com",
      token: TOKEN,
      fetch: fetchImpl,
      scheduler,
      ...options,
    }),
  };
}

describe("JiraClient connection", () => {
  it("prefers the API gateway, found through tenant_info, and sends Basic auth", async () => {
    const { calls, fetchImpl } = fakeJira([GATEWAY, SITE]);
    const { jira } = client(fetchImpl);

    const connection = await jira.connect();
    await jira.get("/rest/api/3/project/ICM");

    expect(connection).toEqual({
      mode: "cloud",
      baseUrl: GATEWAY,
      cloudId: "cloud-123",
      accountId: "acc-1",
      displayName: "Sync Bot",
    });
    expect(calls.at(-1)?.url).toBe(`${GATEWAY}/rest/api/3/project/ICM`);
    const expected = `Basic ${Buffer.from(`bot@example.com:${TOKEN}`).toString("base64")}`;
    expect(calls.at(-1)?.headers.Authorization).toBe(expected);
    // tenant_info is unauthenticated: never send the token to it.
    expect(calls[0]?.headers.Authorization).toBeUndefined();
  });

  it("connects once and reuses it", async () => {
    const { calls, fetchImpl } = fakeJira([GATEWAY]);
    const { jira } = client(fetchImpl);
    await Promise.all([jira.get("/a"), jira.get("/b")]);
    expect(calls.filter((c) => c.url.endsWith("/myself"))).toHaveLength(1);
    expect(calls.filter((c) => c.url.endsWith("/tenant_info"))).toHaveLength(1);
  });

  it("falls back to the site URL when the gateway rejects a classic token", async () => {
    const { calls, fetchImpl } = fakeJira([SITE]);
    const { jira } = client(fetchImpl);

    expect(await jira.connect()).toMatchObject({ mode: "site", baseUrl: SITE });
    await jira.get("/rest/api/3/myself");
    expect(calls.at(-1)?.url).toBe(`${SITE}/rest/api/3/myself`);
  });

  it("skips tenant_info when the cloudId is configured, and honours a fixed mode", async () => {
    const cloud = fakeJira([GATEWAY]);
    await client(cloud.fetchImpl, { cloudId: "cloud-123", gateway: "cloud" }).jira.connect();
    expect(cloud.calls.map((c) => c.url)).toEqual([`${GATEWAY}/rest/api/3/myself`]);

    const site = fakeJira([GATEWAY, SITE]);
    await client(site.fetchImpl, { gateway: "site" }).jira.connect();
    expect(site.calls.map((c) => c.url)).toEqual([`${SITE}/rest/api/3/myself`]);

    const strict = fakeJira([SITE]);
    await expect(client(strict.fetchImpl, { gateway: "cloud" }).jira.connect()).rejects.toThrow(
      JiraAuthError,
    );
  });

  it("explains rejected credentials without revealing the token, and retries the connection later", async () => {
    let accept: string[] = [];
    const { fetchImpl } = fakeJira([], () => json(200, {}));
    const flexible = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/myself") && accept.some((base) => url.startsWith(base))) return me();
      return fetchImpl(input, init);
    }) as typeof fetch;
    const { jira } = client(flexible);

    const error = await jira.connect().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(JiraAuthError);
    expect(String((error as Error).message)).toMatch(/both through the API gateway and at/);
    expect(String((error as Error).message)).not.toContain(TOKEN);

    accept = [SITE];
    await expect(jira.connect()).resolves.toMatchObject({ mode: "site" });
  });

  it("uses the site URL when tenant_info is unavailable", async () => {
    const { fetchImpl } = fakeJira([SITE]);
    const noTenant = (async (input: string | URL | Request, init?: RequestInit) =>
      String(input).endsWith("/tenant_info")
        ? new Response("nope", { status: 404 })
        : fetchImpl(input, init)) as typeof fetch;
    expect(await client(noTenant).jira.connect()).toMatchObject({ mode: "site" });
  });
});

describe("JiraClient requests", () => {
  it("sends JSON bodies and query strings, and returns parsed JSON or nothing for 204", async () => {
    const { calls, fetchImpl } = fakeJira([GATEWAY], (call) =>
      call.method === "PUT" ? new Response(null, { status: 204 }) : json(201, { id: "10001" }),
    );
    const { jira } = client(fetchImpl);

    const created = await jira.post<{ id: string }>(
      "/rest/api/3/issue",
      { fields: { summary: "Hi" } },
      { query: { updateHistory: false, expand: ["names", "schema"], skip: undefined } },
    );
    const updated = await jira.put("/rest/api/3/issue/ICM-1", { fields: {} });

    expect(created).toEqual({ id: "10001" });
    expect(updated).toBeUndefined();
    const post = calls.find((c) => c.method === "POST");
    expect(post?.url).toBe(`${GATEWAY}/rest/api/3/issue?updateHistory=false&expand=names%2Cschema`);
    expect(post?.headers["Content-Type"]).toBe("application/json");
    expect(JSON.parse(post?.body ?? "{}")).toEqual({ fields: { summary: "Hi" } });
  });

  it("turns Jira's error body into a readable JiraApiError", async () => {
    const { fetchImpl } = fakeJira([GATEWAY], () =>
      json(400, { errorMessages: ["Bad JQL"], errors: { summary: "Summary is required." } }),
    );
    const error = await client(fetchImpl)
      .jira.post("/rest/api/3/issue", {})
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(JiraApiError);
    expect(error).toMatchObject({
      status: 400,
      messages: ["Bad JQL", "summary: Summary is required."],
    });
    expect((error as Error).message).toBe(
      "Jira POST /rest/api/3/issue failed with 400: Bad JQL; summary: Summary is required.",
    );
  });

  it("retries a 429, and raises RateLimitError when Jira keeps refusing", async () => {
    let calls = 0;
    const { fetchImpl } = fakeJira([GATEWAY], () => {
      calls++;
      return calls === 1 ? json(429, {}, { "Retry-After": "2" }) : json(200, { ok: true });
    });
    const { jira, clock } = client(fetchImpl);
    await expect(jira.get("/rest/api/3/search")).resolves.toEqual({ ok: true });
    expect(clock.t).toBe(2000);

    const stubborn = fakeJira([GATEWAY], () => json(429, {}, { "Retry-After": "30" }));
    const error = await client(stubborn.fetchImpl)
      .jira.get("/rest/api/3/search")
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RateLimitError);
    expect(error).toMatchObject({ provider: "Jira", retryAfterMs: 30_000 });
  });

  it("limits writes per issue to 20 per 2 s, without slowing other issues", async () => {
    const { fetchImpl } = fakeJira([GATEWAY], () => new Response(null, { status: 204 }));
    const { jira, clock } = client(fetchImpl);
    await jira.connect();

    for (let i = 0; i < 20; i++) await jira.put("/rest/api/3/issue/ICM-1", {});
    await jira.post("/rest/api/3/issue/ICM-2/transitions", {});
    expect(clock.t).toBe(0);

    await jira.post("/rest/api/3/issue/ICM-1/comment", {});
    expect(clock.t).toBe(2000);
  });

  it("repeats a GET after a dropped connection but never a write", async () => {
    let drops = 0;
    const { fetchImpl } = fakeJira([GATEWAY], () => {
      drops++;
      if (drops % 2 === 1) throw new TypeError("fetch failed");
      return json(200, {});
    });
    const { jira } = client(fetchImpl);

    await expect(jira.get("/rest/api/3/issue/ICM-1")).resolves.toEqual({});
    await expect(jira.post("/rest/api/3/issue", {})).rejects.toThrow("fetch failed");
  });
});

describe("helpers", () => {
  it("finds the issue in a write path", () => {
    expect(issueKeyFromPath("/rest/api/3/issue/ICM-12")).toBe("ICM-12");
    expect(issueKeyFromPath("/rest/api/3/issue/10042/transitions")).toBe("10042");
    expect(issueKeyFromPath("/rest/api/3/issue")).toBeUndefined();
    expect(issueKeyFromPath("/rest/api/3/issue/bulk")).toBeUndefined();
    expect(issueKeyFromPath("/rest/api/3/issueLink")).toBeUndefined();
  });

  it("builds a client from a tracker target and its credentials", async () => {
    const { targets } = parseTrackerTargets({
      main: {
        provider: "jira",
        site: SITE,
        options: { cloudId: "cloud-123", gateway: "cloud" },
      },
    });
    const target = targets[0];
    if (!target) throw new Error("target");
    const context: AdapterContext = {
      target,
      credentials: { email: "bot@example.com", token: TOKEN, missing: [] },
      dryRun: false,
    };
    const { calls, fetchImpl } = fakeJira([GATEWAY]);

    await jiraClientFromContext(context, { fetch: fetchImpl }).connect();
    expect(calls.map((c) => c.url)).toEqual([`${GATEWAY}/rest/api/3/myself`]);

    expect(() =>
      jiraClientFromContext({
        ...context,
        credentials: { missing: ["IMPCOM_JIRA_TOKEN", "IMPCOM_JIRA_EMAIL"] },
      }),
    ).toThrow(/set IMPCOM_JIRA_TOKEN, IMPCOM_JIRA_EMAIL/);
  });
});
