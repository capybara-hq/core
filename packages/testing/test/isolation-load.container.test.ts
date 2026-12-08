import { EventEmitter } from "node:events";
import { access, cp, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  AccountsService,
  asPlatform,
  closeKernelApp,
  createDb,
  ExtensionAdminOps,
  ExtensionHost,
  ExtensionInstalls,
  ExtensionRegistry,
  ExtensionRevisionGrants,
  KernelConfigSchema,
  kernelAppHttp,
  kernelDb,
  startKernelApp,
  withOrgScope,
} from "@capybara-hq/kernel";
import { packPlugin } from "@capybara-hq/plugin-tools/pack";
import { afterAll, describe, expect, it } from "vitest";
import { fakeExtensionDir, packFixture } from "../src/fixtures.js";
import { installLoadConnector, startArm } from "../src/isolation-load/arm.js";
import { dockerUnavailable, probeIsolationProfile } from "../src/isolation-load/environment.js";
import { installHostMetrics } from "../src/isolation-load/host-metrics.js";
import { startInfra, WORKLOADS } from "../src/isolation-load/infra.js";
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

function expectShape(report: IsolationLoadReport) {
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
  const control = report.arms.control;
  expect(control?.samples.ok).toBeGreaterThan(0);
  for (const workload of ["model", "channel", "connector"] as const) {
    expect(control?.workloads[workload].warm.count).toBeGreaterThan(0);
  }
  expect(control?.workloads.connector.cold.count).toBeGreaterThan(0);
  expect(control?.heavy.calls).toBeGreaterThan(0);
  expect(control?.resources.postgres.peakBackends).toBeGreaterThan(0);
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

    it.each([
      {
        servingLanes: 2,
        revoke: false,
        label: "prewarms an admitted replacement before switching",
      },
      {
        servingLanes: 1,
        revoke: true,
        label: "withdraws a revoked revision while cutover is at capacity",
      },
    ])("$label", async ({ servingLanes, revoke }) => {
      if (!probe.ok) throw new Error(probe.reason);
      const dir = await outDir();
      const telemetry = installHostMetrics();
      const infra = await startInfra({ workDir: dir, isolation: probe.profile });
      try {
        const arm = await startArm({
          kind: "isolated",
          replicas: 1,
          infra,
          workDir: dir,
          capacity: { servingLanes, maxLanesPerGroup: 1 },
        });
        try {
          const replica = arm.replicas[0];
          if (!replica) throw new Error("Expected an isolated replica");
          const plugin = WORKLOADS.connector.plugin;
          const previous = replica.registry.current(plugin);
          if (!previous?.isolated) throw new Error("Expected an isolated connector");
          const invoke = () =>
            arm.call(0, "connector", { url: infra.mcp.url, key: "cutover" }, "member");
          const first = await invoke();
          expect(first.serving?.laneId).toBeDefined();
          await waitFor(
            async () => previous.confirmedForCutover(),
            5_000,
            "old grant confirmation",
          );

          const total = async (metric: string, reason?: string) =>
            (await telemetry.collect()).reduce(
              (count, point) =>
                point.name === metric &&
                point.attributes.plugin === plugin &&
                (reason === undefined || point.attributes.reason === reason) &&
                typeof point.value === "number"
                  ? count + point.value
                  : count,
              0,
            );
          const started = "capybara.isolation.lane_starts";
          const registrations = await total(started, "registration");
          const cutovers = await total(started, "cutover");
          const coldWaits = await total("capybara.isolation.cold_wait");
          const replacement = replica.host.reload(plugin);
          const settled = replacement.catch(() => undefined);

          if (revoke) {
            await waitFor(
              async () => (await total(started, "registration")) > registrations,
              10_000,
              "replacement registration at the full serving quota",
            );
            expect(replica.registry.current(plugin)).toBe(previous);
            const url = new URL(infra.pgAdminUrl);
            url.pathname = `/${arm.database}`;
            const raw = createDb(url.toString(), 1);
            let grant: { version: string; sha512: string };
            try {
              grant = await asPlatform("find the cutover fixture grant", () =>
                kernelDb(raw)
                  .selectFrom("extension_revision_grants")
                  .select(["version", "sha512"])
                  .where("plugin", "=", plugin)
                  .where("state", "=", "approved")
                  .executeTakeFirstOrThrow(),
              );
            } finally {
              await raw.destroy();
            }
            await asPlatform("revoke the staged connector revision", () =>
              replica.app.get(ExtensionRevisionGrants).revoke({ plugin, ...grant }, null),
            );
            await replica.host.fenceRevocation(plugin);
            expect(replica.registry.current(plugin)).not.toBe(previous);
            await expect(invoke()).rejects.toThrow();
            await settled;
            expect(replica.registry.current(plugin)).not.toBe(previous);
          } else {
            await replacement;
            const after = await invoke();
            expect(after.serving?.laneId).toBeDefined();
            expect(after.serving?.laneId).not.toBe(first.serving?.laneId);
            expect(await total(started, "cutover")).toBe(cutovers + 1);
            expect(await total("capybara.isolation.cold_wait")).toBe(coldWaits);
          }
        } finally {
          await arm.close();
        }
      } finally {
        await infra.stop();
      }
    });

    it("records cold waits for the first invocation after an installed SHA changes", async () => {
      if (!probe.ok) throw new Error(probe.reason);
      const dir = await outDir();
      const plugin = WORKLOADS.connector.plugin;
      const upgraded = join(dir, "upgraded");
      await cp(fakeExtensionDir(plugin), upgraded, {
        recursive: true,
        filter: (path) => !path.endsWith("/node_modules"),
      });
      await symlink(
        fileURLToPath(new URL("../node_modules", import.meta.url)),
        join(upgraded, "node_modules"),
      );
      for (const relative of ["package.json", ".capybara-plugin/plugin.json", "src/index.ts"]) {
        const path = join(upgraded, relative);
        const before = await readFile(path, "utf8");
        await writeFile(path, before.replace('"0.1.0"', '"0.1.1"'));
      }
      const archive = await packPlugin(upgraded, dir);
      const telemetry = installHostMetrics();
      const infra = await startInfra({ workDir: dir, isolation: probe.profile });
      try {
        const original = await packFixture(plugin, dir);
        const arm = await startArm({
          kind: "isolated",
          replicas: 1,
          infra,
          workDir: dir,
          capacity: { servingLanes: 1, maxLanesPerGroup: 1 },
          installedConnector: original.bytes,
        });
        try {
          const replica = arm.replicas[0];
          if (!replica) throw new Error("Expected an isolated replica");
          const first = replica.registry.current(plugin);
          expect(first).toMatchObject({ sha256: original.sha256, isolated: true });
          const call = () =>
            arm.call(0, "connector", { url: infra.mcp.url, key: "installed-cutover" }, "member");
          await call();
          await installLoadConnector(replica, await readFile(archive.file));
          await replica.host.converge();
          expect(replica.registry.current(plugin)).toMatchObject({
            sha256: archive.sha256,
            isolated: true,
          });
          const coldCount = async () =>
            (await telemetry.collect()).reduce(
              (count, point) =>
                count +
                (point.name === "capybara.isolation.cold_wait" &&
                point.attributes.plugin === plugin &&
                typeof point.value === "number"
                  ? point.value
                  : 0),
              0,
            );
          const before = await coldCount();
          await call();
          const cold = (await coldCount()) - before;
          console.info(
            `Installed SHA cutover: ${cold}/1 post-cutover connector calls waited for a cold lane.`,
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
