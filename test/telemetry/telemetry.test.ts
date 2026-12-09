import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { computeTokenCost } from "../../src/telemetry/cost.js";
import {
  createTelemetryRecord,
  formatUsageSummary,
  isTelemetryEnabled,
} from "../../src/telemetry/telemetry.js";
import { getOrCreateUserId } from "../../src/telemetry/user-id.js";
import { Logger } from "../../src/utils/logger.js";

describe("telemetry", () => {
  it("computes cost from catalog per-million rates and zero for local/free models", () => {
    expect(
      computeTokenCost("openai", "gpt-4.1", { inputTokens: 1_000_000, outputTokens: 1_000_000 }),
    ).toBe(10);
    expect(
      computeTokenCost("ollama", "llama3.1", { inputTokens: 1_000_000, outputTokens: 1_000_000 }),
    ).toBe(0);
  });

  it("creates telemetry records and usage summaries", () => {
    const record = createTelemetryRecord({
      userId: "user",
      commandName: "parse",
      modelUsed: "gpt-4.1",
      providerName: "openai",
      inputTokens: 10,
      outputTokens: 20,
      timestamp: new Date("2026-06-19T12:00:00.000Z"),
    });

    expect(record.totalTokens).toBe(30);
    expect(record.currency).toBe("USD");
    expect(formatUsageSummary(record)).toMatch(/30 tokens/);
  });

  it("requires explicit telemetry opt-in", () => {
    expect(isTelemetryEnabled(undefined)).toBe(false);
    expect(isTelemetryEnabled(true)).toBe(true);
    expect(isTelemetryEnabled("yes please")).toBe(false);
    expect(isTelemetryEnabled("false")).toBe(false);
    expect(isTelemetryEnabled("0")).toBe(false);
  });
});

describe("user id", () => {
  it("persists and reuses a generated user id", async () => {
    const dir = await mkdtemp(join(tmpdir(), "imperial-user-id-"));
    const first = await getOrCreateUserId({ configDir: dir });
    const second = await getOrCreateUserId({ configDir: dir });

    expect(second).toBe(first);
  });

  it("warns and returns an in-memory id when persistence fails", async () => {
    const dir = await mkdtemp(join(tmpdir(), "imperial-user-id-unwritable-"));
    const blocker = join(dir, "missing");
    await writeFile(blocker, "not a directory", "utf8");
    const warnings: string[] = [];

    const id = await getOrCreateUserId({
      userIdPath: join(blocker, "user-id"),
      warn: (message) => warnings.push(message),
    });

    expect(id).toBeTruthy();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/using in-memory id/);
  });

  it("warns and returns an in-memory id when reading an existing path fails", async () => {
    const dir = await mkdtemp(join(tmpdir(), "imperial-user-id-directory-"));
    const warnings: string[] = [];

    const id = await getOrCreateUserId({
      userIdPath: dir,
      warn: (message) => warnings.push(message),
    });

    expect(id).toBeTruthy();
    expect(warnings).toEqual(["Could not read telemetry user id; using in-memory id."]);
  });

  it("replaces a blank persisted user id with a new persisted value", async () => {
    const dir = await mkdtemp(join(tmpdir(), "imperial-user-id-blank-"));
    const userIdPath = join(dir, "user-id");
    await writeFile(userIdPath, "\n", "utf8");

    const id = await getOrCreateUserId({ userIdPath });

    expect(id).toBeTruthy();
    await expect(readFile(userIdPath, "utf8")).resolves.toBe(`${id}\n`);
  });
});

describe("logger", () => {
  it("filters by log level and treats debug as a strict boolean", () => {
    const messages: string[] = [];
    const logger = new Logger({
      level: "warn",
      debug: false,
      sink: (level, message) => messages.push(`${level}:${message}`),
    });

    logger.info("hidden");
    logger.warn("shown");

    expect(messages).toEqual(["warn:shown"]);
  });
});
