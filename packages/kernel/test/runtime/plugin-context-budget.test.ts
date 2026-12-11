import { CONTEXT_LIMITS, type ContextProvider } from "@capybara-hq/plugin-sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CapabilityAvailability } from "../../src/extensions/capability-availability.js";
import {
  IsolatedLaneColdStart,
  LANE_COLD_START_BUDGET_MS,
  markIsolatedPoint,
} from "../../src/extensions/isolated/cold-start.js";
import { IsolatedRpcError } from "../../src/extensions/isolated/rpc-frame.js";
import type { ExtensionPointDefaults } from "../../src/extensions/point-defaults.js";
import type { ExtensionRegistry } from "../../src/extensions/registry.js";
import type { KernelDb } from "../../src/infra/database/kernel-db.js";
import type { TransactionHost } from "../../src/infra/database/transaction-host.js";
import type { KernelLogger } from "../../src/log.js";
import {
  type PluginContextInput,
  PluginContextService,
} from "../../src/runtime/plugin-context.service.js";

/**
 * The time limit each context provider gets at run start: the SDK's CONTEXT_LIMITS.timeoutMs in
 * process; for an isolated provider (marked by the kernel) that plus the lane start budget, and a
 * lane that did not start in time is logged apart from the provider's own timeout (#1519).
 */

type Provide = ContextProvider["provide"];

function service(provide: Provide, isolated = false) {
  const impl: ContextProvider = { provide };
  if (isolated) markIsolatedPoint(impl);
  const warn = vi.fn();
  const svc = new PluginContextService(
    {} as KernelDb,
    { appendIn: vi.fn(), notify: vi.fn() },
    {} as TransactionHost,
    {
      providersFor: vi.fn(async () => ({
        providers: [{ extension: "memory", impl, config: {} }],
        failed: new Set<string>(),
      })),
    } as unknown as Pick<ExtensionPointDefaults, "providersFor">,
    { orgDenials: vi.fn(async () => new Set<string>()) } as Pick<
      CapabilityAvailability,
      "orgDenials"
    >,
    { list: vi.fn(() => []) } as unknown as Pick<ExtensionRegistry, "list">,
    { warn } as unknown as KernelLogger,
  );
  return { svc, warn };
}

function input(signal = new AbortController().signal): PluginContextInput {
  return {
    orgId: "org",
    conversationId: "conversation",
    runId: "run",
    agentId: "agent",
    agentName: "Keeper",
    ownerAccountId: "owner",
    ownerName: "O",
    triggerAccountId: "owner",
    source: "web",
    role: "owner",
    kind: "chat",
    toolKeysByPlugin: async () => new Map(),
    signal,
  };
}

/** A provider that answers only when its signal aborts, with that reason. */
function hanging(seen: AbortSignal[]): Provide {
  return ({ signal }) =>
    new Promise((_resolve, reject) => {
      seen.push(signal);
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
}

const skipped = (warn: ReturnType<typeof vi.fn>) =>
  warn.mock.calls.map(([, fields]) => (fields as { reason: string }).reason);

describe("context provider budgets at run start", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  });
  afterEach(() => vi.useRealTimers());

  it("gives an in-process provider exactly the SDK timeout", async () => {
    const seen: AbortSignal[] = [];
    const { svc, warn } = service(hanging(seen));
    const recorded = svc.record(input());
    await vi.advanceTimersByTimeAsync(CONTEXT_LIMITS.timeoutMs - 1);
    expect(seen[0]?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(seen[0]?.aborted).toBe(true);
    await expect(recorded).resolves.toBe(true);
    expect(skipped(warn)).toEqual(["timed out"]);
  });

  it("adds the lane start budget for an isolated provider", async () => {
    const seen: AbortSignal[] = [];
    const { svc, warn } = service(hanging(seen), true);
    const recorded = svc.record(input());
    await vi.advanceTimersByTimeAsync(CONTEXT_LIMITS.timeoutMs + LANE_COLD_START_BUDGET_MS - 1);
    expect(seen[0]?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await expect(recorded).resolves.toBe(true);
    expect(skipped(warn)).toEqual(["timed out"]);
  });

  it("logs a lane that did not start apart from the provider's own timeout", async () => {
    const cold = service(async () => {
      throw new IsolatedLaneColdStart();
    }, true);
    await expect(cold.svc.record(input())).resolves.toBe(true);
    expect(cold.warn).toHaveBeenCalledWith(
      "context provider skipped for this run",
      expect.objectContaining({ plugin: "memory", reason: "lane_cold_start" }),
    );
    const late = service(async () => {
      throw new IsolatedRpcError("deadline");
    }, true);
    await expect(late.svc.record(input())).resolves.toBe(true);
    expect(skipped(late.warn)).toEqual(["timed out"]);
  });

  it("logs an isolated provider's closed code and elapsed time, never its message", async () => {
    const cold = service(async () => {
      await new Promise((resolve) => setTimeout(resolve, LANE_COLD_START_BUDGET_MS));
      throw new IsolatedLaneColdStart();
    }, true);
    vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
    const recorded = cold.svc.record(input());
    await vi.advanceTimersByTimeAsync(LANE_COLD_START_BUDGET_MS);
    await expect(recorded).resolves.toBe(true);
    expect(cold.warn).toHaveBeenCalledWith(
      "context provider skipped for this run",
      expect.objectContaining({
        reason: "lane_cold_start",
        isolated: {
          code: "deadline",
          reason: "lane_cold_start",
          elapsedMs: LANE_COLD_START_BUDGET_MS,
        },
      }),
    );
    const secret = "child-chosen secret text";
    const failed = service(async () => {
      throw new Error(secret);
    }, true);
    await expect(failed.svc.record(input())).resolves.toBe(true);
    expect(failed.warn).toHaveBeenCalledWith(
      "context provider skipped for this run",
      expect.objectContaining({ reason: "failed", isolated: { code: "other", elapsedMs: 0 } }),
    );
    expect(JSON.stringify(failed.warn.mock.calls)).not.toContain(secret);
    // An in-process provider's skip carries no isolated fields.
    const local = service(async () => {
      throw new IsolatedRpcError("deadline");
    });
    await expect(local.svc.record(input())).resolves.toBe(true);
    expect(local.warn.mock.calls[0]?.[1]).not.toHaveProperty("isolated");
  });

  it("logs the service's own time limit as caller_timeout and a run abort as caller_aborted", async () => {
    // An isolated call ended by its caller's signal answers `cancelled`, whichever signal it was.
    const cancelled: Provide = ({ signal }) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(new IsolatedRpcError("cancelled")), {
          once: true,
        });
      });
    const timedOut = service(cancelled, true);
    const recorded = timedOut.svc.record(input());
    await vi.advanceTimersByTimeAsync(CONTEXT_LIMITS.timeoutMs + LANE_COLD_START_BUDGET_MS);
    await expect(recorded).resolves.toBe(true);
    expect(timedOut.warn).toHaveBeenCalledWith(
      "context provider skipped for this run",
      expect.objectContaining({
        reason: "timed out",
        isolated: { code: "caller_timeout", elapsedMs: expect.any(Number) },
      }),
    );
    const aborted = service(cancelled, true);
    const run = new AbortController();
    const stopped = aborted.svc.record(input(run.signal));
    run.abort();
    await expect(stopped).resolves.toBe(true);
    expect(aborted.warn).toHaveBeenCalledWith(
      "context provider skipped for this run",
      expect.objectContaining({
        reason: "run aborted",
        isolated: { code: "caller_aborted", elapsedMs: expect.any(Number) },
      }),
    );
  });

  it("stops waiting for an isolated provider at once when the run aborts", async () => {
    const seen: AbortSignal[] = [];
    const { svc, warn } = service(hanging(seen), true);
    const run = new AbortController();
    const recorded = svc.record(input(run.signal));
    await vi.advanceTimersByTimeAsync(CONTEXT_LIMITS.timeoutMs + 1_000);
    run.abort();
    await expect(recorded).resolves.toBe(true);
    expect(seen[0]?.aborted).toBe(true);
    expect(skipped(warn)).toEqual(["run aborted"]);
  });
});
