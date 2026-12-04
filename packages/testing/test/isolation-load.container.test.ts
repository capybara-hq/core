import { access, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { dockerUnavailable, probeIsolationProfile } from "../src/isolation-load/environment.js";
import { ciProfile } from "../src/isolation-load/profiles/index.js";
import type { IsolationLoadReport } from "../src/isolation-load/report.js";
import { ISOLATED_ARM_GATED, runIsolationLoad } from "../src/isolation-load/run.js";

// Self-test of the isolation-load harness (isolation capacity spec §8): a very short smoke of the
// ci profile that checks the report's shape and that both arms produced data. The full smoke needs
// the isolation profile (Linux, a dedicated user-namespaced Engine, the runtime image: see
// src/isolation-load/README.md) and skips with the probe's reason without it. The control-arm smoke
// needs only Docker, so the driver, fixtures and report keep working on every host.

const docker = dockerUnavailable();
const probe = await probeIsolationProfile();
const isolationSkip = docker ?? (probe.ok ? null : probe.reason);
// Re-enable with task 3b: the isolated arm is gated off until the isolated gate authenticates.
const isolatedArmSkip = isolationSkip ?? ISOLATED_ARM_GATED ?? null;
// CI evidence mode (.github/workflows/isolation-load.yml): a missing isolation profile fails with
// the probe's reason instead of skipping.
const required = process.env.CAPYBARA_TEST_REQUIRE_ISOLATION_LOAD === "1";

describe.runIf(required && isolationSkip !== null)("the isolation profile is required", () => {
  it("is configured", () => {
    throw new Error(`CAPYBARA_TEST_REQUIRE_ISOLATION_LOAD=1 but: ${isolationSkip}`);
  });
});

const SMOKE = { durationMs: 6_000, warmupMs: 1_500, coldBursts: 2 } as const;
const BUDGET_IDS = [
  "warm-p95",
  "warm-p99",
  "cold-p95",
  "cold-p99",
  "rejections",
  "heavy-principal",
  "revocation",
  "cold-wait",
  "lane-start-p95",
  "lane-start-p99",
  "model-first-delta",
  "model-throughput",
];

const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

async function outDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "isolation-load-smoke-"));
  dirs.push(dir);
  return dir;
}

function expectShape(report: IsolationLoadReport) {
  expect(report).toMatchObject({ harness: "isolation-load", version: 1, profile: "ci" });
  expect(report.status).toBe("completed");
  expect(report.budgets.map((b) => b.id)).toEqual(BUDGET_IDS);
  for (const budget of report.budgets) expect(["PASS", "MISS", "SKIPPED"]).toContain(budget.status);
  const control = report.arms.control;
  expect(control?.samples.ok).toBeGreaterThan(0);
  for (const workload of ["model", "channel", "connector"] as const) {
    expect(control?.workloads[workload].warm.count).toBeGreaterThan(0);
  }
  expect(control?.workloads.connector.cold.count).toBeGreaterThan(0);
  expect(control?.heavy.calls).toBeGreaterThan(0);
  expect(control?.resources.postgres.peakBackends).toBeGreaterThan(0);
}

describe.skipIf(isolatedArmSkip !== null)(
  `isolation-load ci profile smoke${isolatedArmSkip ? ` (skipped: ${isolatedArmSkip})` : ""}`,
  () => {
    it("measures both arms and compares every budget", async () => {
      const dir = await outDir();
      const { report, broken } = await runIsolationLoad({
        profile: ciProfile,
        outDir: dir,
        ...SMOKE,
      });
      expect(broken).toBeUndefined();
      expectShape(report);
      expect(report.isolation.available).toBe(true);
      const isolated = report.arms.isolated;
      expect(isolated?.samples.total).toBeGreaterThan(0);
      expect(isolated?.workloads.connector.warm.count).toBeGreaterThan(0);
      expect(isolated?.workloads.connector.cold.count).toBeGreaterThan(0);
      expect(isolated?.resources.sandboxes?.peakCount).toBeGreaterThan(0);
      expect(report.overhead?.warm.p95).toEqual(expect.any(Number));
      expect(report.overhead?.cold.p95).toEqual(expect.any(Number));
      // The grant epoch (1.1a) bounds the sibling's revocation: measured, PASS or MISS.
      expect(report.revocation.status).toBe("measured");
      const revocation = report.budgets.find((b) => b.id === "revocation");
      expect(["PASS", "MISS"]).toContain(revocation?.status);
      await access(join(dir, "report.json"));
      await access(join(dir, "report.md"));
    });
  },
);

// Re-enable with task 3b: drop this block with the gate.
describe.skipIf(docker !== null || ISOLATED_ARM_GATED === undefined)(
  `isolation-load gated isolated arm${docker ? ` (skipped: ${docker})` : ""}`,
  () => {
    it("runs the control arm and reports the isolated budgets skipped with the gate", async () => {
      const dir = await outDir();
      const { report, broken } = await runIsolationLoad({
        profile: ciProfile,
        outDir: dir,
        ...SMOKE,
      });
      expect(broken).toBeUndefined();
      expectShape(report);
      expect(report.arms.isolated).toBeUndefined();
      expect(report.isolation).toEqual({ available: false, reason: ISOLATED_ARM_GATED });
      for (const budget of report.budgets) expect(budget.status).toBe("SKIPPED");
    });
  },
);

describe.skipIf(docker !== null)(
  `isolation-load control arm smoke${docker ? ` (skipped: ${docker})` : ""}`,
  () => {
    it("drives the in-process arm and skips the isolated budgets with the reason", async () => {
      const dir = await outDir();
      const { report, broken } = await runIsolationLoad({
        profile: ciProfile,
        outDir: dir,
        controlOnly: true,
        ...SMOKE,
      });
      expect(broken).toBeUndefined();
      expectShape(report);
      expect(report.arms.isolated).toBeUndefined();
      expect(report.isolation).toEqual({
        available: false,
        reason: "control arm only (--control-only)",
      });
      for (const budget of report.budgets) {
        expect(budget).toMatchObject({
          status: "SKIPPED",
          note: "control arm only (--control-only)",
        });
      }
      await access(join(dir, "report.md"));
    });
  },
);
