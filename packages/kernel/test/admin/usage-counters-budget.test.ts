import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { UsageCountersService } from "../../src/admin/usage-counters.service.js";
import { counterCodec } from "../../src/extensions/isolated/codecs/counter.js";
import {
  IsolatedLaneColdStart,
  LANE_COLD_START_BUDGET_MS,
  markIsolatedPoint,
} from "../../src/extensions/isolated/cold-start.js";
import { IsolatedRpcError } from "../../src/extensions/isolated/rpc-frame.js";
import type { ExtensionPointServing } from "../../src/extensions/point-serving.js";
import type { ExtensionPointEntry, ExtensionRegistry } from "../../src/extensions/registry.js";
import type { KernelDb } from "../../src/infra/database/kernel-db.js";

/**
 * One usage counter source's time limit in the admin overview (#1519): an isolated source makes
 * two isolated calls, `configured()` and the read, each limited from its ready lane, and its lane
 * may start once on the first. The overview gives it room for both, and logs why a source was
 * left out by closed fields: its own budget ran out (`caller_timeout`), the isolated call's limit
 * (`deadline`), or a lane that did not start (`lane_cold_start`).
 */

const CONFIGURED_MS = counterCodec.methods.configured.maxTimeoutMs;
const READ_MS = counterCodec.methods.readUsageCounters.maxTimeoutMs;
const DAYS = [
  { day: "2026-12-10", from: "2026-12-10T00:00:00.000Z", to: "2026-12-11T00:00:00.000Z" },
];

type Source = {
  configured?: () => Promise<boolean>;
  readUsageCounters: () => Promise<unknown>;
};

function service() {
  const warn = vi.fn();
  const serving = {
    // as ExtensionPointServing.evaluate: configured() first, then the candidate
    evaluate: async (_org: string, _point: string, extension: string, impl: Source) => {
      if (impl.configured && !(await impl.configured())) return undefined;
      return { extension, impl, config: {} };
    },
  } as unknown as ExtensionPointServing;
  const svc = new UsageCountersService({} as KernelDb, {} as ExtensionRegistry, serving, { warn });
  const readSource = (impl: Source) =>
    (
      svc as unknown as {
        readSource: (
          orgId: string,
          tz: string,
          days: typeof DAYS,
          entry: ExtensionPointEntry,
        ) => Promise<{ status: string }>;
      }
    ).readSource("org", "UTC", DAYS, {
      plugin: "counter",
      impl,
      inflight: { run: (signal: AbortSignal, call: (s: AbortSignal) => unknown) => call(signal) },
    } as unknown as ExtensionPointEntry);
  return { readSource, warn };
}

const after = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

describe("usage counter source budgets", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
  });
  afterEach(() => vi.useRealTimers());

  it("gives an isolated source room for its lane start, configured() and the read", async () => {
    // A cold lane takes almost its whole start budget, then each call uses almost its limit.
    const { readSource, warn } = service();
    const source = markIsolatedPoint<Source>({
      configured: async () => {
        await after(LANE_COLD_START_BUDGET_MS - 1 + CONFIGURED_MS - 1);
        return true;
      },
      readUsageCounters: async () => {
        await after(READ_MS - 1);
        return [];
      },
    });
    const read = readSource(source);
    await vi.advanceTimersByTimeAsync(LANE_COLD_START_BUDGET_MS + CONFIGURED_MS + READ_MS);
    await expect(read).resolves.toMatchObject({ status: "empty" });
    expect(warn).not.toHaveBeenCalled();
  });

  it("keeps an in-process source to the read limit", async () => {
    const { readSource, warn } = service();
    const read = readSource({ readUsageCounters: () => after(READ_MS + 1).then(() => []) });
    await vi.advanceTimersByTimeAsync(READ_MS);
    await expect(read).resolves.toMatchObject({ status: "timed_out" });
    expect(warn.mock.calls[0]?.[1]).not.toHaveProperty("budgetMs");
  });

  it("tells the overview's own timeout from the isolated call's deadline and a cold lane", async () => {
    const budgetMs = LANE_COLD_START_BUDGET_MS + CONFIGURED_MS + READ_MS;
    const cases = [
      // the overview's budget ran out while the read was still waiting
      [() => after(budgetMs + 1).then(() => []), "timed_out", { code: "caller_timeout" }],
      // the isolated call's own limit, once its lane was ready
      [() => Promise.reject(new IsolatedRpcError("deadline")), "unavailable", { code: "deadline" }],
      // no ready lane within the lane start budget
      [
        () => Promise.reject(new IsolatedLaneColdStart()),
        "unavailable",
        { code: "deadline", reason: "lane_cold_start" },
      ],
    ] as const;
    for (const [readUsageCounters, status, fields] of cases) {
      const { readSource, warn } = service();
      const read = readSource(markIsolatedPoint<Source>({ readUsageCounters }));
      await vi.advanceTimersByTimeAsync(budgetMs);
      await expect(read).resolves.toMatchObject({ status });
      const logged = warn.mock.calls[0]?.[1] as Record<string, unknown>;
      expect(logged).toMatchObject({ status, ...fields, budgetMs, stage: "read" });
      expect(logged.elapsedMs).toEqual(expect.any(Number));
      if (!("reason" in fields)) expect(logged).not.toHaveProperty("reason");
    }
  });
});
