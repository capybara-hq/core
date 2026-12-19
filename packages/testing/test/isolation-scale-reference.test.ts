import { describe, expect, it } from "vitest";
import { armOrgNames } from "../src/isolation-load/arm.js";
import type { Sample } from "../src/isolation-load/driver.js";
import {
  renderReference,
  summarizePhase,
  summarizePhases,
} from "../src/isolation-load/scale-reference.js";
import type { Measurement } from "../src/isolation-load/scale-worker.js";

const sample = (over: Partial<Sample>): Sample => ({
  arm: "isolated",
  phase: "steady-a",
  workload: "connector",
  principal: "member",
  member: 0,
  replica: 0,
  kind: "warm",
  issuedAt: 0,
  endedAt: 5,
  latencyMs: 4,
  ok: true,
  ...over,
});

describe("the 4.3b reference round summary", () => {
  it("counts failures, refusals and hangs, and buckets warm latency by minute", () => {
    const summary = summarizePhase([
      sample({ issuedAt: 0, endedAt: 3, latencyMs: 2 }),
      sample({ issuedAt: 30_000, endedAt: 30_010, latencyMs: 8 }),
      sample({ issuedAt: 61_000, endedAt: 61_020, latencyMs: 20 }),
      // a cold probe and a heavy call are not member warm latency
      sample({ issuedAt: 1_000, kind: "cold", latencyMs: 90 }),
      sample({ issuedAt: 1_000, principal: "heavy", latencyMs: 90 }),
      sample({ issuedAt: 2_000, endedAt: 2_040, ok: false, reason: "overloaded" }),
      sample({ issuedAt: 3_000, ok: false, reason: "deadline" }),
      sample({ issuedAt: 4_000, ok: false, reason: "aborted" }),
      // aborted on a fenced replica is the drill, not a hang
      sample({ issuedAt: 5_000, ok: false, reason: "aborted", kind: "fenced" }),
      sample({ issuedAt: 6_000, workload: "model", firstDeltaMs: 7 }),
    ]);
    expect(summary.attempts).toBe(10);
    expect(summary.ok).toBe(6);
    expect(summary.failed).toEqual({ overloaded: 1, deadline: 1, aborted: 2 });
    expect(summary.hung).toBe(2);
    expect(summary.refusals.count).toBe(1);
    expect(summary.refusals.endToEnd.p99).toBe(40);
    expect(summary.connector).toMatchObject({ count: 3, p50: 8, p99: 20 });
    expect(summary.connectorEndToEnd.p99).toBe(20);
    expect(summary.modelFirstDelta.p95).toBe(7);
    expect(summary.minutes.map(({ minute, count, p99 }) => ({ minute, count, p99 }))).toEqual([
      { minute: 0, count: 2, p99: 8 },
      { minute: 1, count: 1, p99: 20 },
    ]);
  });

  it("splits the two measured phases and leaves traced and warm-up calls out", () => {
    const phases = summarizePhases([
      sample({ phase: "warmup" }),
      sample({ phase: "steady-a", traced: true }),
      sample({ phase: "steady-a" }),
      sample({ phase: "steady-b" }),
      sample({ phase: "steady-b" }),
    ]);
    expect(phases["steady-a"].attempts).toBe(1);
    expect(phases["steady-b"].attempts).toBe(2);
  });

  it("renders every phase, the recovery by minute and resources", () => {
    const phases = summarizePhases([
      sample({ phase: "steady-a", latencyMs: 30 }),
      sample({ phase: "steady-b", latencyMs: 6 }),
    ]);
    const row = () =>
      ({
        phases: { isolated: phases, control: phases },
        usage: {
          isolated: { kernel: { cpuCores: 1.5, rssPeakBytes: 2 ** 30, rssMeanBytes: 0 } },
          control: { kernel: { cpuCores: 1, rssPeakBytes: 2 ** 29, rssMeanBytes: 0 } },
        },
        hostResources: {
          samples: [
            { elapsedMs: 0, busyPercent: 20, nonFreeBytes: 2 ** 32 },
            { elapsedMs: 1, busyPercent: null, nonFreeBytes: 2 ** 31 },
          ],
          unavailable: 0,
        },
      }) as unknown as Measurement;
    const markdown = renderReference({
      revision: "abc",
      hosts: 2,
      normal: [row(), row()],
      overload: [row(), row()],
    });
    expect(markdown).toContain("| 1 | isolated | N=500 | 1 | none | 0 (p99 n/a) | 0 |");
    expect(markdown).toContain("| 2 | isolated | 2N=1000 |");
    expect(markdown).toContain("| 2 | control | back to N=500 |");
    expect(markdown).toContain("| 1 | N | 1 | 1 | 6.0 ms | 6.0 ms |");
    expect(markdown).not.toContain("Fairness");
    expect(markdown).toContain(
      "| 1 | normal | 20% | 4.00 GiB | 1.50 cores, RSS peak 1.00 GiB | 1.00 cores, RSS peak 0.50 GiB |",
    );
  });
});

describe("an arm's orgs", () => {
  // The kernel derives an org's slug from its name: two orgs with one name collide on the second
  // create (`org.slug_taken`), which failed the first reference round's fairness step on host 1.
  it("have distinct names, so a scale fairness step's second org gets its own slug", () => {
    expect(armOrgNames(false)).toHaveLength(1);
    const heavy = armOrgNames(true);
    expect(heavy).toHaveLength(2);
    expect(new Set(heavy).size).toBe(2);
  });
});
