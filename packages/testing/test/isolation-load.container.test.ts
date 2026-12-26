import { createHash, randomUUID } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import { EventEmitter } from "node:events";
import { access, cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  AccountsService,
  asPlatform,
  closeKernelApp,
  createDb,
  createLogger,
  ExtensionAdminOps,
  ExtensionHost,
  ExtensionInstalls,
  ExtensionRegistry,
  ExtensionRevisionGrants,
  ISOLATED_SERVING_DIAGNOSTICS,
  type IsolatedServingDiagnostic,
  KernelConfigSchema,
  kernelAppHttp,
  kernelDb,
  startKernelApp,
  withOrgScope,
} from "@capybara-hq/kernel";
import { packPlugin } from "@capybara-hq/plugin-tools/pack";
import { afterAll, describe, expect, it, vi } from "vitest";
import {
  isolatedCallBudget,
  LANE_COLD_START_BUDGET_MS,
} from "../../kernel/src/extensions/isolated/cold-start.js";
import { IsolatedLanes } from "../../kernel/src/extensions/isolated/lanes.js";
import { fakeExtensionDir, packFixture } from "../src/fixtures.js";
import { startArm } from "../src/isolation-load/arm.js";
import { runCapacity } from "../src/isolation-load/capacity.js";
import * as channels from "../src/isolation-load/channel-windows.js";
import type { Sample } from "../src/isolation-load/driver.js";
import {
  dockerUnavailable,
  engineGet,
  probeIsolationProfile,
} from "../src/isolation-load/environment.js";
import { LATENCY_ROWS } from "../src/isolation-load/expectation-run.js";
import { installHostMetrics } from "../src/isolation-load/host-metrics.js";
import {
  FIXTURE_NAMES,
  type Infra,
  loadFixtureSeam,
  startInfra,
  upstreamUrls,
  WORKLOADS,
} from "../src/isolation-load/infra.js";
import { capacityProfile, ciProfile } from "../src/isolation-load/profiles/index.js";
import type { IsolationLoadReport } from "../src/isolation-load/report.js";
import { type RunOptions, runIsolationLoad } from "../src/isolation-load/run.js";
import { selfTestScale } from "../src/isolation-load/self-test.js";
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
/**
 * The smokes' share of each calibration rule's sample count and of the leak check's wait
 * (`RunOptions.selfTest`).
 */
const SMOKE_SCALE = selfTestScale(0.01);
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

function cutoverCounters(telemetry: ReturnType<typeof installHostMetrics>, plugin: string) {
  return async (metric: string, reason?: string) =>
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
}

async function startCutoverFixture(
  infra: Infra,
  workDir: string,
  servingLanes: number,
  installedConnector?: Uint8Array,
) {
  const { isolation } = infra;
  if (!isolation) throw new Error("No isolation profile");
  const plugin = WORKLOADS.connector.plugin;
  await registerTestExtensionNames(FIXTURE_NAMES);
  const db = await prepareRlsTestDb({
    ...KernelConfigSchema.shape.db.parse({ url: infra.pgAdminUrl }),
    rls: "enforce",
  });
  const warnings: string[] = [];
  const config = testKernelConfig(
    { pg: db.url, redis: infra.redisUrl },
    {
      db,
      roles: ["api"],
      extensions: isolation.archives.filter(
        (_, i) => !installedConnector || FIXTURE_NAMES[i] !== plugin,
      ),
      extensionHost: {
        dir: join(workDir, "cutover-cache"),
        capacity: { laneClass: "standard", servingLanes, maxLanesPerGroup: 1 },
        isolation: {
          engineUrl: isolation.engineUrl,
          image: isolation.image,
          socketDir: isolation.socketDir,
          postgresSocket: isolation.postgresSocket,
        },
      },
    },
  );
  const app = await startKernelApp(
    config,
    {
      env: {},
      ...loadFixtureSeam(isolation.modelSha512),
      logger: createLogger("warn", {
        write: (line) => {
          warnings.push(line);
        },
      }),
    },
    { signals: new EventEmitter() },
  );
  const host = app.get(ExtensionHost);
  const registry = app.get(ExtensionRegistry);
  const owner = "cutover-admin";
  const raw = createDb(infra.pgAdminUrl, 1);
  const close = async () => {
    try {
      await closeKernelApp(app);
    } finally {
      await raw.destroy();
    }
  };
  try {
    const install = async (bytes: Uint8Array, upgrade = false) => {
      await asPlatform("stage the isolation load connector install", async () => {
        const archive = await app.get(ExtensionInstalls).ingest(null, bytes, {
          source: "file",
          ref: plugin,
        });
        const ops = app.get(ExtensionAdminOps);
        // An enabled install reconciles as soon as its pointer moves. Review the upgrade first.
        if (upgrade) await grantPackageRevision(app, bytes, { host: "available" });
        await ops.install(plugin, archive.sha256, null);
        if (!upgrade) await grantPackageRevision(app, bytes, { host: "available" });
        await ops.enable(plugin, null);
      });
      await host.converge();
    };
    if (installedConnector) await install(installedConnector);
    const account = await app.get(AccountsService).createLocal({
      login: owner,
      password: TEST_PASSWORD,
      displayName: "Cutover admin",
      superAdmin: true,
    });
    const req = await login({ http: kernelAppHttp(app) }, owner);
    const database = kernelDb(raw);
    const addOrg = async (name: string) => {
      const orgId = await createOrg(req, name);
      await enableOrgExtension(req, orgId, plugin);
      await asPlatform("allow the MCP fixture at its host address", () =>
        database
          .insertInto("org_network_allowances")
          .values({
            id: randomUUID(),
            org_id: orgId,
            entry: new URL(upstreamUrls(infra, "isolated").mcp).origin,
          })
          .execute(),
      );
      return orgId;
    };
    const orgId = await addOrg("Cutover");
    return {
      app,
      host,
      registry,
      database,
      install,
      close,
      warnings,
      orgId,
      addOrg,
      async disableOrg(epochOnly = false) {
        if (epochOnly) {
          await withOrgScope(orgId, () =>
            database
              .updateTable("component_org_switches")
              .set({ enabled: false })
              .where("org_id", "=", orgId)
              .where("kind", "=", "extension")
              .where("component_id", "=", plugin)
              .returning("org_id")
              .executeTakeFirstOrThrow(),
          );
          return;
        }
        const result = await req({
          method: "PUT",
          url: `/api/v1/orgs/${orgId}/extensions/${plugin}`,
          payload: { enabled: false },
        });
        expect(result.statusCode, result.body).toBe(200);
      },
      async invoke(targetOrg = orgId): Promise<string | undefined> {
        const tool = registry
          .current(plugin)
          ?.tools.find((entry) => entry.spec.name === WORKLOADS.connector.tool);
        if (!tool) throw new Error("The fixture tool is not loaded");
        const callId = randomUUID();
        const diagnostics = channel(ISOLATED_SERVING_DIAGNOSTICS);
        let laneId: string | undefined;
        const observe = (event: unknown) => {
          const sample = event as IsolatedServingDiagnostic;
          if (sample.callId === callId) laneId = sample.laneId;
        };
        diagnostics.subscribe(observe);
        try {
          const result = await withOrgScope(targetOrg, () =>
            tool.handler(
              { url: upstreamUrls(infra, "isolated").mcp, key: "cutover" },
              {
                orgId: targetOrg,
                accountId: account.id,
                agentId: "cutover-agent",
                conversationId: "cutover-conversation",
                rootConversationId: "cutover-conversation",
                callId,
                idempotencyKey: callId,
                signal: AbortSignal.timeout(10_000),
                config: undefined,
                role: "member",
              },
            ),
          );
          const content = (result as { content?: { type?: string; text?: string }[] })
            ?.content?.[0];
          if (content?.type !== "text" || !content.text)
            throw new Error("The fixture invocation was refused");
          if (!Number.isFinite(JSON.parse(content.text).hits))
            throw new Error("The fixture returned no hit count");
          return laneId;
        } finally {
          diagnostics.unsubscribe(observe);
        }
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}

// The short smoke warmup can end before the first gateway connects. Observe
// the real cold paths on both arms, outside the scheduled sample cohorts.
async function runSmoke(options: RunOptions) {
  try {
    const result = await driveSmoke(options);
    // Calibration errors are recorded in completed reports. Surface them inside
    // the log retention boundary, before a missing expectation obscures the cause.
    if (result.report.calibrationFailure !== undefined)
      throw new Error(`Smoke calibration failed: ${result.report.calibrationFailure}`);
    return result;
  } catch (error) {
    await keepFailedSmokeLogs(options.outDir);
    throw error;
  }
}

/**
 * A failed smoke's kernel and upstream logs go to the workflow artifact (`$OUT/logs/smoke-failures`),
 * since its temporary directory is removed after the suite (#1519: a refusal before the drive left
 * no record). Only on failure, so a passing run's artifact keeps its size.
 */
async function keepFailedSmokeLogs(dir: string): Promise<void> {
  if (!required || process.env.GITHUB_ACTIONS !== "true" || !process.env.OUT) return;
  // a run refused before it started (a capacity step's directory) left nothing to keep
  if (
    !(await access(dir).then(
      () => true,
      () => false,
    ))
  )
    return;
  // under $OUT/logs: the workflow uploads it (isolation-load.yml), not every folder of $OUT
  const target = join(process.env.OUT, "logs", "smoke-failures", basename(dir));
  await cp(dir, target, {
    recursive: true,
    filter: (source) => !/\.(jsonl|tgz)$/.test(source) && !source.includes("/cache-"),
  }).catch((error: unknown) => console.warn("could not keep the failed smoke's logs", error));
}

async function driveSmoke(options: RunOptions) {
  const result = await runIsolationLoad({
    // A shape smoke runs every calibration probe at 1% of the rules' counts and waits 1% of the
    // leak check's 30 s (#1519): the full ones take over 4 minutes a run on a 4 vCPU host. Its
    // expectations are then no data, its latency rows never judged.
    selfTest: SMOKE_SCALE,
    ...options,
    async beforeDrive(arm, infra) {
      const { model, channel } = upstreamUrls(infra, arm.kind);
      // The 1.5 s smoke warmup can be shorter than one isolated lane start.
      // Require a complete stream on every replica before offering concurrent
      // model calls. Keep the sample floor and the failure budget unchanged.
      await Promise.all(
        arm.replicas.map(async ({ index }) => {
          const ready = await arm.call(
            index,
            "model",
            { url: `${model}/stream`, deltas: 8, intervalMs: 50 },
            randomUUID(),
          );
          if (!ready.ok)
            throw new Error(
              `${arm.kind} replica ${index} model startup failed (${ready.error.code ?? ready.error.name}: ${ready.error.message})`,
            );
          expect(ready.answer.deltas).toBe(8);
        }),
      );
      const updates = options.profile.load.channel.updatesPerInbound;
      return Promise.all(
        arm.replicas.map(async ({ index }) => {
          const reply = await arm.call(
            index,
            "channel",
            {
              url: channel,
              appId: "isolation-load",
              key: `channel-smoke-${index}`,
              chatId: "chat-0",
              text: "Inbound event",
              updates,
            },
            randomUUID(),
          );
          if (!reply.ok)
            throw new Error(
              `${arm.kind} replica ${index} channel startup failed (${reply.error.code ?? reply.error.name})`,
            );
          expect(reply.answer.channelUpdates).toBe(updates);
          return {
            replica: index,
            dispatchMs: reply.answer.startedAt - reply.acceptedAt,
            deliveryMs: reply.latencyMs,
          };
        }),
      );
    },
  });
  const arms = Object.values(result.report.arms);
  // Temporary smoke directories are removed after the suite. Retain only timings
  // and window counts in the workflow artifact, including on a broken run.
  if (
    required &&
    process.env.GITHUB_ACTIONS === "true" &&
    process.env.OUT &&
    !options.controlOnly
  ) {
    const dir = join(process.env.OUT, "channel-smoke");
    await mkdir(dir, { recursive: true });
    const label = options.profile.name === "capacity" ? basename(options.outDir) : "ci";
    const evidence = arms.map((a) => ({
      arm: a.kind,
      starts: a.channelColdStarts,
      windows: a.channel.windows,
    }));
    await writeFile(join(dir, `${label}.json`), JSON.stringify(evidence, null, 2));
  }
  for (const arm of arms) {
    expect(arm.channelColdStarts).toHaveLength(arm.replicas);
    for (const start of arm.channelColdStarts) {
      expect(start.source).toBe("beforeDrive");
      expect(start.dispatchMs).toBeGreaterThan(0);
      expect(start.deliveryMs).toBeGreaterThanOrEqual(start.dispatchMs ?? 0);
    }
  }
  return result;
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
    } else if (LATENCY_ROWS.some((row) => row.id === budget.id)) {
      // a hardware-derived latency row: a window whose control rose over 20% or whose control-arm
      // CPU pressure passed its pin is invalid, not judged (#1519; a short smoke on a shared host)
      expect(["PASS", "MISS", "SKIPPED", "invalid: host saturated"]).toContain(budget.status);
    } else {
      expect(["PASS", "MISS", "SKIPPED"]).toContain(budget.status);
    }
  }
  const extra = report.upstreamMode === "split" ? 1 : 0;
  for (const arm of Object.values(report.arms)) {
    expect(arm.model.firstDelta.count).toBeGreaterThan(0);
    expect(arm.model.firstDelta.count).toBe(arm.workloads.model.warm.count);
    expect(arm.model.deltasPerSecond.count).toBe(arm.model.firstDelta.count);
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
  for (const arm of [control, report.arms.isolated]) {
    if (!arm) continue;
    const events = arm.channel.windows.reduce((n, w) => n + w.completed, 0);
    expect(arm.channel.windows.map((w) => w.phase)).toEqual(["steady-a", "steady-b"]);
    expect(arm.channel.windows.every((w) => w.completed > 0 && w.issued === w.scheduled)).toBe(
      true,
    );
    expect(arm.channel.windows.reduce((n, w) => n + w.eventual, 0)).toBe(
      arm.workloads.channel.calls,
    );
    expect(events).toBeGreaterThan(0);
    expect(arm.channel).toMatchObject({ callbacks: events, sends: events, updates: 2 * events });
    expect(arm.workloads.channel.failures).toBe(0);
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
  if (kind === "isolated") {
    // The kernel traced the call's kv, SQL and net callbacks and its preflight (2.2h step 0).
    expect(member?.kernel?.callbacks).toBeGreaterThanOrEqual(4);
    expect(member?.kernel?.preflight).toBe("admitted");
    expect(measured?.preflight?.length).toBeGreaterThan(0);
  } else {
    expect(member?.kernel).toBeUndefined();
  }
  expect(member?.residuals).toMatchObject({
    handlerOutsideMcpMs: expect.any(Number),
    externalIpcResidualMs: expect.any(Number),
    replicaUncoveredMs: expect.any(Number),
  });
  // The 3 s smoke steady-b phase can leave one replica without a warm member connector call, so
  // its tail is empty. What must hold: every call a tail selects has every stage recorded, and
  // the heavy phase has a tail somewhere. On failure, name the calls and stages that were missing.
  const tails = (measured?.memberStages ?? []).flatMap(({ replica, phases }) =>
    phases.map(({ phase, calls, tails }) => ({
      replica,
      phase,
      calls,
      byReplicaLatency: tails.byReplicaLatency,
      byDriverRtt: tails.byDriverRtt,
    })),
  );
  const incomplete = rows
    .filter(
      (row) =>
        row.principal === "member" && row.workload === "connector" && row.kind === "warm" && row.ok,
    )
    .flatMap((row) => {
      const missing = Object.entries({
        driverRoundTripMs: row.driverRoundTripMs,
        dispatchMs: row.dispatchMs,
        upstreamMs: row.connectorTiming?.upstreamMs,
        responseTransportMs: kind === "control" ? 0 : row.timing?.responseTransportMs,
        handlerOutsideMcpMs: row.residuals?.handlerOutsideMcpMs,
        replicaUncoveredMs: row.residuals?.replicaUncoveredMs,
      }).flatMap(([stage, value]) => (value === undefined ? [stage] : []));
      return missing.length ? [{ replica: row.replica, phase: row.phase, missing }] : [];
    });
  // Member connector outcomes per replica, phase, kind and refusal: an empty tail shows here.
  const outcomes: Record<string, number> = {};
  for (const row of rows) {
    if (row.principal !== "member" || row.workload !== "connector") continue;
    const key = `r${row.replica} ${row.phase} ${row.kind} ${row.ok ? "ok" : (row.reason ?? "error")}`;
    outcomes[key] = (outcomes[key] ?? 0) + 1;
  }
  const detail = JSON.stringify({ outcomes, tails, incomplete: incomplete.slice(0, 20) });
  console.info(`isolation-load ${kind} smoke member stages: ${detail}`);
  for (const tail of tails) {
    expect(tail.byReplicaLatency.pairedCalls, detail).toBe(tail.byReplicaLatency.selectedCalls);
    expect(tail.byDriverRtt.pairedCalls, detail).toBe(tail.byDriverRtt.selectedCalls);
  }
  expect(
    tails.some(
      ({ phase, byReplicaLatency }) => phase === "steady-b" && byReplicaLatency.pairedCalls > 0,
    ),
    detail,
  ).toBe(true);
  expect(measured?.resourceDiagnostics?.at(-1)?.host.delta.fullUs).toBeNull();
  expect(measured?.resourceDiagnostics?.at(-1)?.postgresWaits.events).toEqual(
    expect.arrayContaining([expect.objectContaining({ backend: "kernel" })]),
  );
  expect(heavy?.mcp).toMatchObject({ requests: 1, roles: ["heavy-upstream"] });
}

describe.skipIf(isolationSkip !== null)(
  `isolation-load ci profile smoke${isolationSkip ? ` (skipped: ${isolationSkip})` : ""}`,
  () => {
    it("runs the counter contract isolated and refuses a custom method (2.5c)", async () => {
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
        // the kernel's warnings (a left-out source's closed code, stage, budget and elapsed time),
        // shown with a failed overview
        const warnings: string[] = [];
        const app = await startKernelApp(
          config,
          {
            env: {},
            logger: createLogger("warn", {
              write: (line) => {
                warnings.push(line.slice(0, 600));
                if (warnings.length > 50) warnings.shift();
              },
            }),
          },
          { signals: new EventEmitter() },
        );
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
          // catalog 11 marks counter@1: the SDK contract runs isolated
          expect(registry.current(extension)?.isolated).toBe(true);
          // the object the overview reads (the registry's entry) keeps the lane start budget
          const listed = registry.list("counter").find((entry) => entry.plugin === extension)?.impl;
          expect(isolatedCallBudget(listed, 1)).toBe(1 + LANE_COLD_START_BUDGET_MS);
          // a counter that offers a custom method is refused there, with the closed reason
          expect(registry.current(legacy)).toBeUndefined();
          const statusDb = createDb(db.url, 1);
          const legacyStatus = await kernelDb(statusDb)
            .selectFrom("extension_replica_status")
            .select(["state", "detail"])
            .where("plugin", "=", legacy)
            .executeTakeFirst()
            .finally(() => statusDb.destroy());
          expect(legacyStatus).toMatchObject({
            state: "failed",
            detail: expect.stringContaining(
              "setup refused a provider method its extension point does not define",
            ),
          });
          await app.get(AccountsService).createLocal({
            login: "counter-admin",
            password: TEST_PASSWORD,
            displayName: "Counter admin",
            superAdmin: true,
          });
          const admin = await login({ http: kernelAppHttp(app) }, "counter-admin");
          const a = await createOrg(admin, "Usage A");
          const b = await createOrg(admin, "Usage B");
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
            const started = performance.now();
            const report = await admin({
              method: "GET",
              url: `/api/v1/admin/overview/usage-counters?orgId=${orgId}&tz=UTC`,
            });
            const context = `overview answered after ${Math.round(performance.now() - started)} ms: ${report.body}; kernel warnings:\n${warnings.join("\n")}`;
            expect(report.statusCode, context).toBe(200);
            expect(report.json(), context).toMatchObject({
              orgId,
              // the refused counter serves nothing, so the overview lists only the other one
              sources: [
                { extension, status: "ready", observations: [{ metric: "messages", count }] },
              ],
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
      ["warm", "prewarms an admitted replacement before switching"],
      ["hint", "withdraws a revoked revision while cutover is at capacity"],
      ["epoch", "withdraws a revoked revision without a revocation hint"],
      ["partial", "withdraws a partially revoked revision on the grant epoch"],
      ["disable", "does not block another reload or deployment disable while prewarming"],
      ["timeout", "publishes the confirmed replacement when warm capacity times out"],
    ] as const)("%s cutover: %s", async (action, _label) => {
      if (!probe.ok) throw new Error(probe.reason);
      const dir = await outDir();
      const telemetry = installHostMetrics();
      const infra = await startInfra({ workDir: dir, isolation: probe.profile });
      try {
        const plugin = WORKLOADS.connector.plugin;
        const original = action === "disable" ? await packFixture(plugin, dir) : undefined;
        const replica = await startCutoverFixture(
          infra,
          dir,
          action === "warm" ? 2 : 1,
          original?.bytes,
        );
        const internals = replica.host as unknown as {
          prewarmCutover: ExtensionHost["prewarmCutover"];
          isolatedCutovers: ExtensionHost["isolatedCutovers"];
          isolatedLanes: ExtensionHost["isolatedLanes"];
          quota: ExtensionHost["quota"];
        };
        let expire: (() => void) | undefined;
        const prewarmCutover = internals.prewarmCutover.bind(replica.host);
        const staging = vi.spyOn(internals, "prewarmCutover").mockImplementationOnce((...args) => {
          // The host installs its deadline synchronously before the first await. Capture it
          // here so an idle lane's wakeup at the same delay cannot stand in for that deadline.
          const set = globalThis.setTimeout;
          const timer = vi
            .spyOn(globalThis, "setTimeout")
            .mockImplementationOnce((callback, ms, ...timerArgs) => {
              if (ms === 120_000) expire = () => callback(...timerArgs);
              return set(callback, ms, ...timerArgs);
            });
          try {
            return prewarmCutover(...args);
          } finally {
            timer.mockRestore();
          }
        });
        let releaseCharge: (() => void) | undefined;
        const quota = internals.quota.get(plugin);
        const charge = quota?.process.bind(quota);
        const holdQuota =
          action === "timeout" && quota && charge
            ? vi.spyOn(quota, "process").mockImplementation((kind, laneClass) => {
                const lease = charge(kind, laneClass);
                if (!lease || kind !== "serving") return lease;
                // Keep the original process charge until the test releases it, even if the
                // Engine finishes retiring the idle lane while the replacement is staging.
                releaseCharge = lease.release;
                return { ...lease, release: () => {} };
              })
            : undefined;
        try {
          const previous = replica.registry.current(plugin);
          if (!previous?.isolated) throw new Error("Expected an isolated connector");
          const { invoke } = replica;
          const first = await invoke();
          expect(first).toBeDefined();
          await waitFor(
            async () => previous.confirmedForCutover(),
            5_000,
            "old grant confirmation",
          );

          const total = cutoverCounters(telemetry, plugin);
          const cutovers = await total("capybara.isolation.lane_starts", "cutover");
          const coldWaits = await total("capybara.isolation.cold_wait");
          const fallbacks = "capybara.isolation.cutover_cold_fallbacks";
          const previousFallbacks = action === "timeout" ? await total(fallbacks) : 0;
          if (action === "epoch" || action === "partial") {
            vi.spyOn(replica.host, "fenceRevocation").mockResolvedValue();
            vi.spyOn(replica.host, "revokeIsolatedInvocations").mockImplementation(() => {});
          }
          const replacement = replica.host.reload(plugin);
          const settled = replacement.catch(() => undefined);

          if (action === "warm") {
            await replacement;
            const after = await invoke();
            expect(after).toBeDefined();
            expect(after).not.toBe(first);
            expect(await total("capybara.isolation.lane_starts", "cutover")).toBe(cutovers + 1);
            expect(await total("capybara.isolation.cold_wait")).toBe(coldWaits);
            return;
          }

          await waitFor(
            async () => {
              if (!expire || action !== "timeout") return expire !== undefined;
              const candidate = internals.isolatedCutovers.get(plugin)?.candidate;
              const lanes = candidate && internals.isolatedLanes.get(candidate);
              // biome-ignore lint/complexity/useLiteralKeys: verify that the candidate is waiting on serving capacity.
              return (lanes?.["warming"].size ?? 0) > 0;
            },
            10_000,
            "staged serving prewarm",
          );
          expect(replica.registry.current(plugin)).toBe(previous);

          if (action === "timeout") {
            expect(releaseCharge).toBeTypeOf("function");
            expect(quota?.atCapacity("serving")).toBe(true);
            expect(expire).toBeTypeOf("function");
            expire?.();
            const next = await replacement;
            expect(replica.registry.current(plugin)).toBe(next);
            expect(next).not.toBe(previous);
            expect(await total(fallbacks)).toBe(previousFallbacks + 1);
            expect(
              replica.warnings.some((line) =>
                line.includes("Isolated cutover reached its prewarm deadline"),
              ),
            ).toBe(true);
            return;
          }

          if (action === "disable") {
            const other = WORKLOADS.channel.plugin;
            const oldOther = replica.registry.current(other);
            const reloadOther = replica.host.reload(other);
            await waitFor(
              async () => replica.registry.current(other) !== oldOther,
              10_000,
              "unrelated reload while the connector is staged",
            );
            expect(replica.registry.current(plugin)).toBe(previous);
            const disabled = asPlatform("disable the staged connector", () =>
              replica.app.get(ExtensionAdminOps).disable(plugin, null),
            );
            await waitFor(
              async () => replica.registry.current(plugin) === undefined,
              1_000,
              "withdrawal of the disabled connector",
            );
            await disabled;
            await reloadOther;
          } else {
            const grant = await asPlatform("find the cutover fixture grant", () =>
              replica.database
                .selectFrom("extension_revision_grants")
                .select(["version", "sha512"])
                .where("plugin", "=", plugin)
                .where("state", "=", "approved")
                .executeTakeFirstOrThrow(),
            );
            await asPlatform("revoke the staged connector grant", () => {
              const grants = replica.app.get(ExtensionRevisionGrants);
              const revision = { plugin, ...grant };
              return action === "partial"
                ? grants.revokeKeys(revision, ["permissions.kv"], null)
                : grants.revoke(revision, null);
            });
            if (action === "hint") await replica.host.fenceRevocation(plugin);
          }
          await waitFor(
            async () => replica.registry.current(plugin) !== previous,
            5_000,
            "revoked revision to be withdrawn",
          );
          await expect(invoke()).rejects.toThrow();
          await settled;
          await waitFor(
            async () =>
              (
                await engineGet(
                  probe.profile.engineSocket,
                  `/containers/capybara-extension-${first}/json`,
                )
              ).status === 404,
            5_000,
            "old connector lanes to close",
          );
        } finally {
          staging.mockRestore();
          holdQuota?.mockRestore();
          try {
            await replica.close();
          } finally {
            releaseCharge?.();
          }
        }
      } finally {
        await infra.stop();
      }
    });

    it.each(["hint", "epoch"] as const)(
      "keeps another org on the old lane during staged withdrawal via %s",
      async (signal) => {
        if (!probe.ok) throw new Error(probe.reason);
        const dir = await outDir();
        const infra = await startInfra({ workDir: dir, isolation: probe.profile });
        try {
          const plugin = WORKLOADS.connector.plugin;
          const replica = await startCutoverFixture(infra, dir, 4);
          let release!: () => void;
          const publication = new Promise<void>((resolve) => {
            release = resolve;
          });
          let staged!: (lanes: IsolatedLanes) => void;
          const staging = new Promise<IsolatedLanes>((resolve) => {
            staged = resolve;
          });
          const prewarm = IsolatedLanes.prototype.prewarm;
          const spy = vi
            .spyOn(IsolatedLanes.prototype, "prewarm")
            .mockImplementation(async function (this: IsolatedLanes, targets, abort, reason) {
              const ready = prewarm.call(this, targets, abort, reason);
              if (reason === "cutover") {
                staged(this);
                await publication;
              }
              return ready;
            });
          let replacement: ReturnType<ExtensionHost["reload"]> | undefined;
          try {
            const otherOrg = await replica.addOrg("Other cutover org");
            const first = await replica.invoke();
            const other = await replica.invoke(otherOrg);
            expect(first).toBeDefined();
            expect(other).toBeDefined();
            const previous = replica.registry.current(plugin);
            await waitFor(
              async () => previous?.confirmedForCutover() === true,
              5_000,
              "old grant confirmation",
            );
            replacement = replica.host.reload(plugin);
            void replacement.catch(() => {});
            const candidate = await Promise.race([
              staging,
              replacement.then(() => {
                throw new Error("Replacement published before staging");
              }),
            ]);
            await waitFor(
              async () => candidate.warmTargets().length === 2,
              10_000,
              "both candidate lanes before the cutover",
            );

            await replica.disableOrg(signal === "epoch");
            await waitFor(
              async () => {
                const status = await engineGet(
                  probe.profile.engineSocket,
                  `/containers/capybara-extension-${first}/json`,
                );
                return (
                  status.status === 404 &&
                  candidate.warmTargets().every((target) => target.orgId !== replica.orgId)
                );
              },
              5_000,
              "only the revoked organization's lanes to close",
            );
            expect(candidate.warmTargets()).toEqual([{ mode: "org", orgId: otherOrg, count: 1 }]);
            expect(replica.registry.current(plugin)).toBe(previous);
            await expect(replica.invoke()).rejects.toThrow();
            await expect(replica.invoke(otherOrg)).resolves.toBe(other);

            // The hint can close lanes before the epoch poll observes the switch. Prove withdrawal
            // first, then settle that epoch before the replacement's final grant read.
            // biome-ignore lint/complexity/useLiteralKeys: drive the host's private epoch poll.
            expect(await replica.host["grantEpoch"].refreshAfterCommit()).toBeDefined();
            await waitFor(
              async () => previous?.confirmedForCutover() === true,
              5_000,
              "old grant confirmation after org withdrawal",
            );
            release();
            await replacement;
            expect(replica.registry.current(plugin)).not.toBe(previous);
            await expect(replica.invoke()).rejects.toThrow();
            const current = await replica.invoke(otherOrg);
            expect(current).toBeDefined();
            expect(current).not.toBe(other);
          } finally {
            release();
            await replacement?.catch(() => {});
            spy.mockRestore();
            await replica.close();
          }
        } finally {
          await infra.stop();
        }
      },
    );

    it.each([1, 2])("guards an installed SHA change with %i serving slots", async (slots) => {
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
        // The old and staged revisions share the serving quota. One slot is occupied
        // by the old connector until publication, so its replacement needs a second.
        const replica = await startCutoverFixture(infra, dir, slots, original.bytes);
        try {
          const first = replica.registry.current(plugin);
          expect(first).toMatchObject({ sha256: original.sha256, isolated: true });
          const total = cutoverCounters(telemetry, plugin);
          const oldLane = await replica.invoke();
          expect(oldLane).toBeDefined();
          const starts = await total("capybara.isolation.lane_starts", "cutover");
          if (slots === 1) {
            const warm = vi.spyOn(IsolatedLanes.prototype, "prewarm");
            try {
              await expect(
                replica.install(await readFile(archive.file), true),
              ).rejects.toMatchObject({
                status: 409,
                code: "extension.cutover_blocked",
                details: [{ reason: "warm_capacity", missingWarmTargets: 1 }],
              });
              expect(warm).not.toHaveBeenCalledWith(
                expect.anything(),
                expect.anything(),
                "cutover",
              );
              expect(replica.registry.current(plugin)).toBe(first);
              expect(await replica.invoke()).toBe(oldLane);
            } finally {
              warm.mockRestore();
            }
            return;
          }
          await replica.install(await readFile(archive.file), true);
          expect(replica.registry.current(plugin)).toMatchObject({
            sha256: archive.sha256,
            isolated: true,
          });
          const receipts = await replica.database
            .selectFrom("extension_install_attempts as a")
            .innerJoin("extension_install_participants as p", "p.attempt_id", "a.id")
            .innerJoin("extension_replica_isolation as r", (join) =>
              join
                .onRef("r.replica_id", "=", "p.replica_id")
                .onRef("r.cutover_incarnation", "=", "p.incarnation"),
            )
            .where("a.plugin", "=", plugin)
            .where("a.previous_sha", "=", original.sha256)
            .where("a.target_sha", "=", archive.sha256)
            .select(["a.phase", "p.warmed_at", "p.frozen_at"])
            .execute();
          expect(receipts).toEqual([
            { phase: "published", warmed_at: expect.any(Date), frozen_at: expect.any(Date) },
          ]);
          expect(await total("capybara.isolation.lane_starts", "cutover")).toBe(starts + 1);
          const before = await total("capybara.isolation.cold_wait");
          const newLane = await replica.invoke();
          expect(newLane).toBeDefined();
          expect(newLane).not.toBe(oldLane);
          expect(await total("capybara.isolation.cold_wait")).toBe(before);
        } finally {
          await replica.close();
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
            { url: upstreamUrls(infra, "isolated").mcp, key: "before-crash" },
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
            { url: upstreamUrls(infra, "isolated").model, deltas: 40, intervalMs: 100 },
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
      if (!infra.isolation) throw new Error("No isolation profile");
      const guardRoot = dirname(infra.isolation.socketDir);
      expect(guardRoot).not.toBe(probe.profile.stateDirectory);
      await expect(access(guardRoot)).rejects.toMatchObject({ code: "ENOENT" });
      await access(probe.profile.stateDirectory);
    });

    it("measures both arms and compares every budget", async () => {
      const dir = await outDir();
      const { report, broken } = await runSmoke({
        profile: ciProfile,
        outDir: dir,
        splitHeavyUpstream: true,
        diagnostics: true,
        ...SMOKE,
      });
      // This six-second smoke run exercises the real sample floor, including both arms.
      expect(broken).toMatch(/Too few pre-heavy model samples in the control arm/);
      expect(report.budgets.filter((b) => b.id.startsWith("model-")).map((b) => b.status)).toEqual([
        "SKIPPED",
        "SKIPPED",
      ]);
      expect(report).toMatchObject({ upstreamMode: "split", diagnosticsEnabled: true });
      expectShape(report);
      expect(report.isolation.available).toBe(true);
      // the smoke's scaled calibration ran every probe and stays below the rules' floors: the
      // latency rows are no data, never judged
      expect(report.expectations?.usable).toBe(false);
      expect(report.expectations?.reasons.join("\n")).toMatch(
        /lane start probe: 1 samples, fewer than 100/,
      );
      const isolated = report.arms.isolated;
      expect(isolated?.samples.total).toBeGreaterThan(0);
      expect(isolated?.host?.channelStreams.frames).toBeGreaterThan(0);
      expect(isolated?.host?.channelStreams.peakOpen).toBeGreaterThan(0);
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

    it("ramps the capacity profile, stops at its step cap and records the observations", async () => {
      const dir = await outDir();
      const report = await runCapacity({
        // The full profile would fence the single replica 40 times during this smoke.
        // Leave room for several complete, unfenced streams even in the short burst.
        profile: {
          ...capacityProfile,
          load: {
            ...capacityProfile.load,
            cold: { ...capacityProfile.load.cold, bursts: SMOKE.coldBursts },
            model: { ...capacityProfile.load.model, streamLength: 8 },
          },
        },
        outDir: dir,
        skipRevocation: true,
        mixes: ["reference"],
        // Keep the channel schedule reproducible across both arms.
        seed: 5,
        runner: runSmoke,
        ramp: {
          startMembers: 200,
          growth: 2,
          // One step, then the fairness phase: three harness runs in all, inside the container
          // project's timeout on a slow runner. The stop at a miss (and the bisection) are covered
          // by the capacity unit tests with a fake runner.
          maxSteps: 1,
          bisect: false,
          // Allow about twelve warm connector arrivals per window at 0.8/s and 1.2/s.
          // A short Poisson window can otherwise have no usable warm percentiles.
          steadyMs: 15_000,
          burstMs: 10_000,
        },
        warmupMs: 1_500,
        fairnessMs: 4_000,
        // A short burst holds few cold samples: the smoke checks the plumbing, not the p99.
        minColdSamples: 1,
        minWarmSamples: 1,
        // The smoke checks the ramp's plumbing, not capacity: a CI runner in short windows misses
        // §1's budgets at any size. The step is made to pass, so it is the sustainable load (a
        // lower bound at the step cap); the measured budgets stay in the step.
        adjustStep: (verdict) =>
          verdict.misses.some((m) => m.startsWith("overloaded:"))
            ? verdict
            : { ...verdict, pass: true, misses: [] },
      });
      expect(report.status).toBe("completed");
      const [mix] = report.mixes;
      expect(mix?.stop).toBe("max-steps");
      expect(mix?.steps.map((step) => step.members)).toEqual([200]);
      expect(mix?.sustainable).toMatchObject({
        members: 200,
        lowerBound: true,
        rating: { rating: 200 },
      });
      // Each step judged both windows on both arms: the burst raised the offered load.
      const step = mix?.steps[0];
      expect(step?.channelColdStarts?.map((s) => s.arm)).toEqual(["control", "isolated"]);
      expect(step?.budgets?.steady.map((b) => b.id)).toEqual(expect.arrayContaining(["warm-p95"]));
      expect(step?.budgets?.burst.map((b) => b.id)).toEqual(expect.arrayContaining(["warm-p95"]));
      expect(step?.offered.burst.modelStreams).toBeGreaterThan(
        step?.offered.steady.modelStreams ?? 0,
      );
      const persisted = JSON.parse(
        await readFile(join(dir, step?.dir ?? "", "report.json"), "utf8"),
      ) as IsolationLoadReport;
      for (const phase of ["steady", "burst"] as const) {
        expect(
          persisted.callbackWindows?.[phase]?.["isolation-load-model/net.read/admitted"],
        ).toBeGreaterThan(0);
      }
      const samples = (await readFile(join(dir, step?.dir ?? "", "samples-isolated.jsonl"), "utf8"))
        .split("\n")
        .map((line) => JSON.parse(line) as Sample);
      expect(samples.some((sample) => sample.phase === "steady-b")).toBe(true);
      const models = samples.filter(
        (sample) => sample.phase !== "warmup" && sample.workload === "model",
      );
      expect(
        models.some((sample) => sample.kind === "warm" && sample.ok && sample.deltas === 8),
      ).toBe(true);
      expect(models.filter((sample) => !sample.ok)).toEqual([]);
      // The fairness phase ran with the adaptive cap and without it, with the kernel trace on.
      expect(mix?.fairness?.members).toBe(200);
      expect(mix?.observations?.heavyCalls.capOn).toBeGreaterThan(0);
      expect(mix?.observations?.heavyCalls.capOff).toBeGreaterThan(0);
      expect(mix?.observations?.inFlight.windows).toBeGreaterThan(0);
      expect(mix?.observations?.loopTargets).toEqual({ adaptiveCap: 40, callbacks: 60 });
      expect(mix?.observations?.preflight?.length).toBeGreaterThan(0);
      expect(mix?.sustainable?.callbacksPerSecond.steady).toEqual(expect.any(Number));
      expect(report.host.services?.postgres?.version).toEqual(expect.any(String));
      const markdown = await readFile(join(dir, "capacity-report.md"), "utf8");
      expect(markdown).toContain("### Observations for 2.2g–2.2i (record only)");
      expect(markdown).toContain("Grant check share");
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
        // This control-only smoke checks report shape. Issue one real channel call at
        // each phase boundary so a late timer on a shared runner cannot stop replay.
        // Both arms of measured runs keep the full Poisson schedule and pacing checks.
        const schedule = channels.channelSchedule;
        const fixture = vi.spyOn(channels, "channelSchedule").mockImplementationOnce((...args) => {
          const next = schedule(...args);
          return (rate, duration) => {
            const [first] = next(rate, duration).offers;
            if (!first) throw new Error("Missing smoke channel offer");
            const offers = [{ ...first, offset: 0 }];
            const digest = createHash("sha256").update(JSON.stringify(offers)).digest("hex");
            return { rate, offers, digest };
          };
        });
        const { report, broken } = await runSmoke({
          profile: { ...ciProfile, replicas: [replicas] },
          outDir: dir,
          controlOnly: true,
          splitHeavyUpstream: replicas === 2,
          diagnostics: replicas === 2,
          ...SMOKE,
        }).finally(() => fixture.mockRestore());
        expect(broken).toBeUndefined();
        expect(report.upstreamMode).toBe(replicas === 2 ? "split" : "shared");
        expect(report.arms.control?.channel.windows.map((w) => w.scheduled)).toEqual([1, 1]);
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
