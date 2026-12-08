import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { access, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AccountsService,
  asPlatform,
  closeKernelApp,
  ExtensionAdminOps,
  ExtensionHost,
  ExtensionInstalls,
  ExtensionRegistry,
  KernelConfigSchema,
  kernelAppHttp,
  startKernelApp,
  withOrgScope,
} from "@capybara-hq/kernel";
import { afterAll, describe, expect, it } from "vitest";
import { packFixture } from "../src/fixtures.js";
import { startArm } from "../src/isolation-load/arm.js";
import type { Sample } from "../src/isolation-load/driver.js";
import {
  dockerUnavailable,
  engineGet,
  probeIsolationProfile,
} from "../src/isolation-load/environment.js";
import { startInfra } from "../src/isolation-load/infra.js";
import { ciProfile } from "../src/isolation-load/profiles/index.js";
import type { IsolationLoadReport } from "../src/isolation-load/report.js";
import { runIsolationLoad } from "../src/isolation-load/run.js";
import {
  createOrg,
  enableOrgExtension,
  grantPackageRevision,
  login,
  TEST_PASSWORD,
  testKernelConfig,
  waitFor,
} from "../src/kernel-helpers.js";
import { prepareRlsTestDb, registerTestExtensionNames } from "../src/rls-test-db.js";

// Self-test of the isolation-load harness (isolation capacity spec §8): a very short smoke of the
// ci profile that checks the report's shape and that both arms produced data. The full smoke needs
// the isolation profile (Linux, a dedicated user-namespaced Engine, the runtime image: see
// src/isolation-load/README.md) and skips with the probe's reason without it. The control-arm smoke
// needs only Docker, so the driver, fixtures and report keep working on every host.

const docker = dockerUnavailable();
const probe = await probeIsolationProfile();
const isolationSkip = docker ?? (probe.ok ? null : probe.reason);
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

function expectShape(report: IsolationLoadReport, replicas = 2) {
  expect(report).toMatchObject({ harness: "isolation-load", version: 1, profile: "ci" });
  expect(report.status).toBe("completed");
  expect(report.budgets.map((b) => b.id)).toEqual(BUDGET_IDS);
  for (const budget of report.budgets) {
    if (
      budget.id === "heavy-principal" &&
      report.arms.isolated &&
      (report.arms.control?.fairness.rise ?? 0) > 0.2
    ) {
      expect(budget.status).toBe("invalid: host/harness saturated");
    } else {
      expect(["PASS", "MISS", "SKIPPED"]).toContain(budget.status);
    }
  }
  const extra = report.upstreamMode === "split" ? 1 : 0;
  for (const arm of Object.values(report.arms)) {
    const processes = arm.processes ?? [];
    expect(processes).toHaveLength(replicas + 2 + extra);
    expect(new Set(processes.map((entry) => entry.pid)).size).toBe(replicas + 2 + extra);
    expect(processes.find((entry) => entry.role === "driver")?.pid).toBe(process.pid);
    expect(processes.filter((entry) => entry.role === "replica")).toHaveLength(replicas);
    expect(processes.filter((entry) => entry.role === "upstream")).toHaveLength(1);
    expect(processes.filter((entry) => entry.role === "heavy-upstream")).toHaveLength(extra);
    for (const entry of processes) {
      expect(entry.phases.map((phase) => phase.phase)).toEqual(["warmup", "steady-a", "steady-b"]);
      for (const phase of entry.phases) {
        expect(phase.pid).toBe(entry.pid);
        expect(phase.cpuCores).toBeGreaterThanOrEqual(0);
        expect(phase.eventLoopDelayMs).toMatchObject({
          p50: expect.any(Number),
          p99: expect.any(Number),
          max: expect.any(Number),
        });
      }
    }
    expect(arm.fairnessByReplica?.find((view) => view.replica === 0)?.heavyCalls).toBeGreaterThan(
      0,
    );
    expect(arm.fairnessByReplica?.slice(1).every((view) => view.heavyCalls === 0)).toBe(true);
  }
  const control = report.arms.control;
  expect(control?.samples.ok).toBeGreaterThan(0);
  for (const workload of ["model", "channel", "connector"] as const) {
    expect(control?.workloads[workload].warm.count).toBeGreaterThan(0);
  }
  expect(control?.workloads.connector.cold.count).toBeGreaterThan(0);
  expect(control?.heavy.calls).toBeGreaterThan(0);
  expect(control?.resources.postgres.peakBackends).toBeGreaterThan(0);
}

async function expectDiagnostics(
  report: IsolationLoadReport,
  dir: string,
  kind: "control" | "isolated",
) {
  const measured = report.arms[kind];
  expect(measured?.resourceDiagnostics?.map(({ phase }) => phase)).toEqual([
    "warmup",
    "steady-a",
    "steady-b",
  ]);
  expect(measured?.serviceProbes).toHaveLength(2);
  expect(
    measured?.serviceProbes?.[0]?.phases.at(-1)?.services.every(({ count }) => count > 0),
  ).toBe(true);
  const artifact = await readFile(join(dir, `samples-${kind}.jsonl`), "utf8");
  const rows = artifact.split("\n").map((line) => JSON.parse(line) as Sample);
  const connectors = rows.filter((row) => row.workload === "connector" && row.ok);
  const member = connectors.find((row) => row.principal === "member" && row.phase === "steady-b");
  const heavy = connectors.find((row) => row.principal === "heavy");
  expect(member?.mcp).toMatchObject({
    requests: 1,
    roles: ["upstream"],
    serverMs: expect.any(Number),
  });
  expect(member?.connectorTiming?.upstreamMs).toBeGreaterThan(0);
  expect(member?.diagnosticId).toMatch(new RegExp(`^load-${kind}-[0-9]+$`));
  expect(member?.residuals).toMatchObject({
    handlerOutsideMcpMs: expect.any(Number),
    externalIpcResidualMs: expect.any(Number),
    replicaUncoveredMs: expect.any(Number),
  });
  const phase = measured?.memberStages?.[0]?.phases.at(-1);
  expect(phase?.tails.byReplicaLatency.pairedCalls).toBeGreaterThan(0);
  expect(phase?.tails.byDriverRtt.pairedCalls).toBeGreaterThan(0);
  expect(measured?.resourceDiagnostics?.at(-1)?.host.delta.fullUs).toBeNull();
  expect(measured?.resourceDiagnostics?.at(-1)?.postgresWaits.events).toEqual(
    expect.arrayContaining([expect.objectContaining({ backend: "kernel" })]),
  );
  expect(heavy?.mcp).toMatchObject({ requests: 1, roles: ["heavy-upstream"] });
}

describe.skipIf(isolationSkip !== null)(
  `isolation-load ci profile smoke${isolationSkip ? ` (skipped: ${isolationSkip})` : ""}`,
  () => {
    it("keeps both counter contracts trusted on an isolation-capable host", async () => {
      if (!probe.ok) throw new Error(probe.reason);
      const extension = "isolation-load-counter";
      const legacy = "isolation-load-legacy-counter";
      const workDir = await outDir();
      const infra = await startInfra({ workDir, isolation: probe.profile });
      try {
        const isolation = infra.isolation;
        if (!isolation) throw new Error("No isolation profile");
        const names = [extension, legacy] as const;
        const archives = await Promise.all(names.map((name) => packFixture(name, workDir)));
        await registerTestExtensionNames(names);
        const db = await prepareRlsTestDb({
          ...KernelConfigSchema.shape.db.parse({ url: infra.pgAdminUrl }),
          rls: "enforce",
        });
        const config = testKernelConfig(
          { pg: db.url, redis: infra.redisUrl },
          {
            db,
            roles: ["api"],
            extensions: [],
            extensionHost: {
              dir: join(workDir, "cache"),
              isolation: {
                engineUrl: isolation.engineUrl,
                image: isolation.image,
                socketDir: isolation.socketDir,
                postgresSocket: isolation.postgresSocket,
              },
            },
          },
        );
        const app = await startKernelApp(config, { env: {} }, { signals: new EventEmitter() });
        try {
          // Configured archives require isolation. Stage ordinary installs to exercise tier selection.
          const installs = app.get(ExtensionInstalls);
          const ops = app.get(ExtensionAdminOps);
          await asPlatform("stage the counter placement fixtures", async () => {
            for (const [index, name] of names.entries()) {
              const archive = archives[index];
              if (!archive) throw new Error(`Missing archive for ${name}`);
              const review = await installs.ingest(null, archive.bytes, {
                source: "file",
                ref: name,
              });
              await ops.install(name, review.sha256, null);
              await grantPackageRevision(app, archive.bytes, { host: "available" });
              await ops.enable(name, null);
            }
          });
          const host = app.get(ExtensionHost);
          await host.converge();
          expect(host.isolationRecord().probe?.result).toMatchObject({ ok: true });
          const registry = app.get(ExtensionRegistry);
          expect(registry.current(extension)?.isolated).toBe(false);
          const legacyInstance = registry.current(legacy);
          expect(legacyInstance?.isolated).toBe(false);
          const legacyProvider = legacyInstance?.provided.get("counter@1") as
            | { get(): Promise<number> }
            | undefined;
          if (!legacyProvider) throw new Error("The custom counter registration was lost");
          await app.get(AccountsService).createLocal({
            login: "counter-admin",
            password: TEST_PASSWORD,
            displayName: "Counter admin",
            superAdmin: true,
          });
          const admin = await login({ http: kernelAppHttp(app) }, "counter-admin");
          const a = await createOrg(admin, "Usage A");
          const b = await createOrg(admin, "Usage B");
          await enableOrgExtension(admin, a, legacy);
          await expect(withOrgScope(a, () => legacyProvider.get())).resolves.toBe(17);
          for (const [orgId, count] of [
            [a, 8],
            [b, 54],
          ] as const) {
            await enableOrgExtension(admin, orgId, extension);
            const result = await admin({
              method: "PUT",
              url: `/api/v1/orgs/${orgId}/extensions/${extension}/overrides`,
              payload: { values: { count } },
            });
            expect(result.statusCode, result.body).toBe(200);
          }
          for (const [orgId, count] of [
            [a, 9],
            [b, 55],
            [a, 9],
          ] as const) {
            const report = await admin({
              method: "GET",
              url: `/api/v1/admin/overview/usage-counters?orgId=${orgId}&tz=UTC`,
            });
            expect(report.statusCode, report.body).toBe(200);
            expect(report.json()).toMatchObject({
              orgId,
              sources:
                orgId === a
                  ? [
                      { extension, status: "ready", observations: [{ metric: "messages", count }] },
                      { extension: legacy, status: "unsupported", observations: [] },
                    ]
                  : [{ extension, status: "ready", observations: [{ metric: "messages", count }] }],
            });
          }
        } finally {
          await closeKernelApp(app);
        }
      } finally {
        await infra.stop();
      }
    });

    it("fails on a replica crash and reclaims its sandbox lane", async () => {
      if (!probe.ok) throw new Error(probe.reason);
      const workDir = await outDir();
      const infra = await startInfra({ workDir, isolation: probe.profile });
      try {
        const arm = await startArm({ kind: "isolated", replicas: 2, infra, workDir });
        try {
          const [replica, sibling] = arm.replicas;
          if (!replica || !sibling) throw new Error("Missing test replicas");
          await arm.phase("steady-a");
          const warmed = await arm.call(
            0,
            "connector",
            { url: infra.mcp.url, key: "before-crash" },
            randomUUID(),
          );
          const laneId = warmed.ok && warmed.answer.serving?.laneId;
          if (!laneId) throw new Error("The replica did not serve a connector call in a lane");
          const path = `/containers/capybara-extension-${laneId}/json`;
          const socket = probe.profile.engineSocket;
          expect((await engineGet(socket, path)).status).toBe(200);

          const pending = arm.call(
            0,
            "model",
            { url: infra.model.url, deltas: 40, intervalMs: 100 },
            randomUUID(),
          );
          const rejection = expect(pending).rejects.toThrow(
            `kernel-isolated-0 (PID ${replica.pid})`,
          );
          process.kill(replica.pid, "SIGKILL");
          await rejection;
          expect(infra.processes.signal.aborted).toBe(true);
          await infra.processes.close();
          for (const pid of [replica.pid, sibling.pid, infra.upstream.pid]) {
            expect(() => process.kill(pid, 0)).toThrow();
          }
          // Leave guard and Engine running while waiting for the killed replica's own lane.
          await waitFor(
            async () => (await engineGet(socket, path)).status === 404,
            15_000,
            "the crashed replica's sandbox to be removed",
          );
        } finally {
          await arm.close();
        }
      } finally {
        await infra.stop();
      }
    });

    it("measures both arms and compares every budget", async () => {
      const dir = await outDir();
      const { report, broken } = await runIsolationLoad({
        profile: ciProfile,
        outDir: dir,
        splitHeavyUpstream: true,
        diagnostics: true,
        ...SMOKE,
      });
      expect(broken).toBeUndefined();
      expect(report).toMatchObject({ upstreamMode: "split", diagnosticsEnabled: true });
      expectShape(report);
      expect(report.isolation.available).toBe(true);
      const isolated = report.arms.isolated;
      expect(isolated?.samples.total).toBeGreaterThan(0);
      expect(isolated?.workloads.connector.warm.count).toBeGreaterThan(0);
      await expectDiagnostics(report, dir, "control");
      await expectDiagnostics(report, dir, "isolated");
      expect(isolated?.workloads.connector.cold.count).toBeGreaterThan(0);
      expect(isolated?.resources.sandboxes?.peakCount).toBeGreaterThan(0);
      expect(report.overhead?.warm.p95).toEqual(expect.any(Number));
      expect(report.overhead?.cold.p95).toEqual(expect.any(Number));
      // The grant epoch (1.1a) bounds the sibling's revocation: measured, PASS or MISS.
      expect(report.revocation.status).toBe("measured");
      const revocation = report.budgets.find((b) => b.id === "revocation");
      expect(["PASS", "MISS"]).toContain(revocation?.status);
      await access(join(dir, "report.json"));
      const markdown = await readFile(join(dir, "report.md"), "utf8");
      expect(markdown).toContain("| Inbound queue + IPC p95 |");
      expect(markdown).toMatch(
        /\| isolated \| replica 0 \| .*\| steady-b \| .*\| (?:[\d.]+ ms|n\/a) \|/,
      );
    });
  },
);

describe.skipIf(docker !== null)(
  `isolation-load control arm smoke${docker ? ` (skipped: ${docker})` : ""}`,
  () => {
    it.each([1, 2, 3])(
      "drives the control arm with %i separate replica processes",
      async (replicas) => {
        const dir = await outDir();
        const { report, broken } = await runIsolationLoad({
          profile: { ...ciProfile, replicas: [replicas] },
          outDir: dir,
          controlOnly: true,
          splitHeavyUpstream: replicas === 2,
          diagnostics: replicas === 2,
          ...SMOKE,
        });
        expect(broken).toBeUndefined();
        expect(report.upstreamMode).toBe(replicas === 2 ? "split" : "shared");
        expectShape(report, replicas);
        if (replicas === 2) await expectDiagnostics(report, dir, "control");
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
      },
    );
  },
);
