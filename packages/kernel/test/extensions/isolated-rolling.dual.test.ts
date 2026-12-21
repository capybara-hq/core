import { AsyncLocalStorage } from "node:async_hooks";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  grantPackageRevision,
  prepareRlsTestDb,
  registerTestExtensionNames,
  runRollingLoad,
  startTestPostgres,
  startTestRedis,
} from "@capybara-hq/testing";
import { expect, it, vi } from "vitest";
import { closeKernelApp, startKernelApp } from "../../src/app.js";
import type { IsolatedCapacity } from "../../src/config/capacity-presets.js";
import { kernelDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import { openExtensionCli } from "../../src/extensions/cli.js";
import { ExtensionHost } from "../../src/extensions/host.js";
import { ExtensionDrainingError, InflightTracker } from "../../src/extensions/inflight.js";
import { InstallAttempts } from "../../src/extensions/install-attempts.js";
import * as authorization from "../../src/extensions/isolated/authorization.js";
import {
  IsolatedExtensionQuota,
  IsolatedLanes,
  IsolatedRejection,
} from "../../src/extensions/isolated/lanes.js";
import { NodeBudgetReader } from "../../src/extensions/isolated/node-budget.js";
import { resolveUpstreamTarget } from "../../src/extensions/isolated/pg-upstream-target.js";
import {
  IsolatedRpcError,
  LocalLaneDrain,
  SupersededBeforeAdmission,
} from "../../src/extensions/isolated/rpc-frame.js";
import { startExtensionSandbox } from "../../src/extensions/isolated/sandbox.js";
import { ExtensionLifecycle } from "../../src/extensions/lifecycle.js";
import { ExtensionRegistry } from "../../src/extensions/registry.js";
import { ExtensionRevisionGrants } from "../../src/extensions/revision-grants.js";
import { ReplicaStatusStore, replicaReportId } from "../../src/extensions/sources.js";
import { asPlatform, withOrgScope } from "../../src/infra/database/org-scope.js";
import { KernelLifecycle } from "../../src/lifecycle/kernel-lifecycle.js";
import { createLogger } from "../../src/log.js";
import { untilAborted } from "../../src/until-aborted.js";
import { pluginTgz } from "../helpers/plugin-packages.js";
import { gate, runConfig } from "../helpers/runs.js";

vi.mock(import("../../src/db/extension-db.js"), async (original) => ({
  ...(await original()),
  assertExtensionSchemaOwner: async () => {},
  assertExtensionSession: async () => {},
}));
vi.mock("../../src/extensions/isolated/pg-upstream-target.js", { spy: true });
vi.mock("../../src/extensions/isolated/pg-multiplexer.js", () => ({
  PgLeaseLimitError: class extends Error {},
  startPgMultiplexer: async () => ({
    openLane: async () => ({
      socketPath: "/gate/.s.PGSQL.5432",
      lease: () => "test",
      close: async () => {},
    }),
    stats: () => ({}),
    close: async () => {},
  }),
}));
vi.mock("../../src/extensions/isolated/sandbox.js", async (original) => ({
  ...(await original<typeof import("../../src/extensions/isolated/sandbox.js")>()),
  probeExtensionSandboxChecks: async () => ({ ok: true }),
  startExtensionSandbox: vi.fn(),
}));

it("serves warm policy requests through real child processes across an install barrier", async () => {
  const [postgres, redis] = await Promise.all([startTestPostgres(), startTestRedis()]);
  const root = await mkdtemp(join(tmpdir(), "capybara-isolated-warm-"));
  const raw = createDb(postgres.url, 2);
  const db = kernelDb(raw);
  const name = "rolling-fixture";
  const orgId = randomUUID();
  const log = createLogger("error");
  const config = runConfig(
    { pg: postgres.url, redis: redis.url },
    {
      extensions: [],
      extensionPermissions: { autoApprove: false },
      roles: ["api"],
      extensionHost: {
        dir: join(root, "cache"),
        isolation: {
          engineUrl: "http://127.0.0.1:1",
          postgresSocket: join(root, "postgres"),
          socketDir: join(root, "sockets"),
          image: `sha256:${"0".repeat(64)}`,
        },
      },
    },
  );
  const apps: Awaited<ReturnType<typeof startKernelApp>>[] = [];
  const url = new URL(postgres.url);
  vi.mocked(resolveUpstreamTarget).mockResolvedValue({
    kind: "tcp",
    host: url.hostname,
    port: Number(url.port),
    tls: false,
  });
  vi.spyOn(NodeBudgetReader.prototype, "admits").mockReturnValue(true);
  // Only this test-owned package runs on local pipes. Keep real child sessions, RPC, lane
  // allocation, registry and grants. The fixture does not issue any SQL from the child.
  const children = new Set<ReturnType<typeof spawn>>();
  const observers = new Set<() => Promise<void>>();
  const flushDispatches = async () => {
    await untilAborted(
      Promise.all([...observers].map((flush) => flush())),
      AbortSignal.timeout(5000),
    );
  };
  const dispatches = new Map<string, number[]>();
  const call = new AsyncLocalStorage<{ failure?: IsolatedRpcError | ExtensionDrainingError }>();
  const launched = new Map<number, number>();
  const starts: number[] = [];
  vi.mocked(startExtensionSandbox).mockImplementation(async (options) => {
    const worker = spawn(
      process.execPath,
      [
        "--conditions=@capybara-hq/source",
        "--import",
        import.meta.resolve("tsx"),
        fileURLToPath(new URL("../helpers/policy-child.ts", import.meta.url)),
      ],
      {
        cwd: options.packageRoot,
        stdio: ["pipe", "pipe", "pipe", "ipc"],
        env: {
          TSX_TSCONFIG_PATH: fileURLToPath(
            new URL("../../../../tsconfig.base.json", import.meta.url),
          ),
        },
      },
    );
    if (!worker.stdin || !worker.stdout || !worker.stderr) throw new Error("Missing child pipes");
    worker.on("message", (id) => {
      if (typeof id === "string" && (id.startsWith("load-") || id === "first-hook"))
        dispatches.set(id, [...(dispatches.get(id) ?? []), performance.now()]);
    });
    children.add(worker);
    if (options.laneClass !== "control" && worker.pid) {
      // The child's process.send callback only acknowledges the write. Echo a
      // marker over the same FIFO as dispatch IDs. Retiring children can exit
      // before replying, so keep observing until their pipes close.
      const closed = gate();
      const flush = async () => {
        if (!worker.connected || worker.killed) return closed.promise;
        const ack = gate();
        const marker = randomUUID();
        const observe = (message: unknown) => {
          if (message === marker) ack.open();
        };
        worker.on("message", observe);
        try {
          const sent = new Promise<void>((resolve, reject) => {
            worker.send({ flush: marker }, (err) => {
              if (err && worker.connected && !worker.killed) reject(err);
              else resolve();
            });
          });
          await Promise.race([sent.then(() => ack.promise), closed.promise]);
        } finally {
          worker.off("message", observe);
        }
      };
      observers.add(flush);
      worker.once("close", () => {
        observers.delete(flush);
        closed.open();
      });
      starts.push(worker.pid);
      launched.set(worker.pid, performance.now());
    }
    const exited = new Promise<void>((resolve) =>
      worker.once("exit", () => {
        children.delete(worker);
        resolve();
      }),
    );
    return {
      input: worker.stdin,
      output: worker.stdout,
      stderr: worker.stderr,
      exited,
      close: async () => {
        worker.kill();
        await exited;
      },
    };
  });
  const archive = (version: string) => {
    const permissions = { hooks: ["tool.preExecute"], policyHooks: ["tool.preExecute"] };
    return pluginTgz({
      manifest: { name, version },
      extension: {
        manifest: { permissions },
        entry: `process.on("message", ({flush}) => { if (flush) process.send(flush); });
        export default {
          name:${JSON.stringify(name)},version:${JSON.stringify(version)},sdk:"^0.1.0-rc.0",
          provides:[],permissions:${JSON.stringify(permissions)},
          setup(ctx) {
            if(this.version==="1.0.0")ctx.hooks.on("tool.preExecute",async ({input})=>{
              if(input.id==="load-chain")await new Promise((resolve,reject)=>
                process.send("first-hook",err=>err?reject(err):resolve()));
            },{mode:"policy"});
            ctx.hooks.on("tool.preExecute", async ({input}) => {
              if(input.id.startsWith("load-")) await new Promise((resolve,reject)=>
                process.send(input.id,err=>err?reject(err):resolve()));
              return {deny:this.version+"|"+process.pid+"|"+input.id};
            }, {mode:"policy"});
          }
        };`,
      },
    });
  };
  type App = (typeof apps)[number];
  const request = async (app: App, id: string) => {
    const decision = await withOrgScope(orgId, () =>
      app.get(ExtensionHost).hooks.run(
        "tool.preExecute",
        {
          orgId,
          accountId: "account",
          agentId: "agent",
          agentVersion: 1,
          conversationId: "conversation",
          runId: "run",
          step: 1,
          callId: id,
          toolKey: "echo",
          specHash: "hash",
          input: { id },
        },
        new AbortController().signal,
      ),
    );
    if (decision.allowed || decision.cause !== "deny")
      throw new Error(`Missing child marker: ${JSON.stringify(decision)}`);
    const [version, pid, returned] = decision.reason.split("|");
    if (!version || !pid || id !== returned || !starts.includes(Number(pid)))
      throw new Error(`Wrong dispatch: ${decision.reason}`);
    return { version, pid: Number(pid), id };
  };
  const lanes = (app: App) => {
    const current = app.get(ExtensionRegistry).current(name);
    if (!current) throw new Error("Missing serving instance");
    const active = (
      app.get(ExtensionHost) as unknown as { isolatedLanes: WeakMap<object, IsolatedLanes> }
    ).isolatedLanes.get(current);
    if (!active) throw new Error("Missing serving lanes");
    return active;
  };
  const ids = new Map<App, number>();
  const start = async (index: number) => {
    const app = await startKernelApp(
      {
        ...config,
        extensionHost: { ...config.extensionHost, dir: join(root, `replica-${index}`) },
      },
      { logger: log, env: {} },
      { signals: new EventEmitter() },
    );
    apps.push(app);
    ids.set(app, index);
    return app;
  };
  const beginJoin = gate();
  let joiningApp: Promise<App> | undefined;
  // split database roles: the extension's own login, provisioned like the worker does
  await registerTestExtensionNames([name]);
  config.db = await prepareRlsTestDb(config.db);
  const cli = await openExtensionCli(config, log);
  const store = cli.app.get(InstallAttempts);
  const finishFirst = gate(),
    finishLookup = gate();
  const paused = gate(),
    release = gate();
  const bothWarm = gate(),
    releaseReceipts = gate();
  try {
    await db
      .insertInto("orgs")
      .values({ id: orgId, name: "Rolling org", slug: "rolling" })
      .execute();
    const prepare = (version: string) =>
      asPlatform("prepare a test package", async () => {
        const bytes = await archive(version);
        const pkg = await cli.installs.ingest(null, bytes, { source: "file", ref: name });
        if (version === "1.0.0") await cli.ops.install(name, pkg.sha256, null);
        const grant = await grantPackageRevision(cli.app as never, bytes, {
          host: "available",
          purposes: [
            "permissions.hooks.policy:tool.preExecute",
            "permissions.hooks:tool.preExecute",
          ].map((key) => ({ key, zh: "检查工具", en: "Check tools" })),
        });
        if (version === "1.0.0") {
          await cli.app.get(ExtensionRevisionGrants).promote(grant.revision);
          await cli.ops.enable(name, null);
        }
        return pkg.sha256;
      });
    const a = await prepare("1.0.0");
    await withOrgScope(orgId, () =>
      db
        .insertInto("component_org_switches")
        .values({ org_id: orgId, kind: "extension", component_id: name, enabled: true })
        .execute(),
    );
    const first = await start(0);
    expect(lanes(first).warmTargets()).toContainEqual(expect.objectContaining({ orgId, count: 1 }));
    const initial = starts.length;
    const source = await request(first, "initial");
    expect(source.version).toBe("1.0.0");
    expect(starts).toHaveLength(initial);
    const second = await start(1);
    const firstSibling = await request(second, "joining");
    expect(firstSibling.pid).not.toBe(source.pid);
    const b = await prepare("2.0.0");
    const install = () =>
      asPlatform("switch the test install", () => cli.ops.install(name, b, null));
    const current = async () =>
      (
        await db
          .selectFrom("extension_installs")
          .select("sha256")
          .where("name", "=", name)
          .executeTakeFirstOrThrow()
      ).sha256;
    // A closing child keeps its serving charge until removal succeeds. A and B
    // fit exactly once that charge clears. Exercise the real quota and its wakeup.
    const retiringHost = first.get(ExtensionHost) as unknown as {
      capacity(): IsolatedCapacity;
      quota: Map<string, IsolatedExtensionQuota>;
    };
    const firstLimits = retiringHost.capacity();
    vi.spyOn(retiringHost, "capacity").mockReturnValue({ ...firstLimits, servingLanes: 2 });
    const quota = retiringHost.quota.get(name);
    const closing = quota?.process("serving");
    if (!quota || !closing) throw new Error("Expected a spare serving charge");
    const removing = gate();
    quota.retryRemoval(async () => {
      removing.open();
      await release.promise;
    }, closing.release);
    await removing.promise;
    expect(quota.atCapacity("serving")).toBe(true);
    expect(lanes(first).warmTargets()).toHaveLength(1);
    const warm = IsolatedLanes.prototype.prewarm;
    let preparing = 0;
    const warmed: boolean[] = [];
    vi.spyOn(IsolatedLanes.prototype, "prewarm").mockImplementation(async function (
      this: IsolatedLanes,
      targets,
      signal,
      reason,
    ) {
      const result = warm.call(this, targets, signal, reason);
      if (reason !== "cutover") return result;
      if (++preparing === 2) paused.open();
      if (preparing > 2) return result;
      const ready = await result;
      warmed.push(ready);
      if (warmed.length === 2) bothWarm.open();
      await releaseReceipts.promise;
      return ready;
    });
    const publish = store.publish.bind(store);
    const publisher = vi.spyOn(store, "publish");
    // Lose the first hint completely, then drive the normal reconcile fallback.
    const missed = gate();
    vi.spyOn(cli.app.get(ExtensionLifecycle), "cutoverHint").mockImplementationOnce(async () =>
      missed.open(),
    );
    const update = install();
    await Promise.race([update, missed.promise]);
    expect(preparing).toBe(0);
    await Promise.all(apps.map((app) => app.get(ExtensionLifecycle).reconcile("periodic")));
    await Promise.race([update, paused.promise]);
    expect(preparing).toBe(2);
    expect(quota.atCapacity("serving")).toBe(true);
    expect(await current()).toBe(a);
    expect(publisher).not.toHaveBeenCalled();
    await expect(install()).rejects.toMatchObject({ code: "conflict" });
    expect(await current()).toBe(a);
    expect(await request(first, "serving")).toMatchObject({ pid: source.pid });
    expect(await request(second, "waiting")).toMatchObject({ pid: firstSibling.pid });
    // Free the retiring charge, but hold both warm receipts so the freeze cannot start yet.
    release.open();
    await Promise.race([update, bothWarm.promise]);
    // Start the time-limited hook only once both replacement children are warm.
    expect(warmed).toEqual([true, true]);
    // Hold a real A policy group between the first reply and the second dispatch.
    const aFirst = first.get(ExtensionRegistry).current(name)?.hooks[0];
    if (!aFirst) throw new Error("Missing first policy");
    const handler = aFirst.handler;
    const started = gate();
    vi.spyOn(aFirst, "handler").mockImplementationOnce(async (...args) => {
      await handler(...args);
      started.open();
      await finishFirst.promise;
    });
    const pauseGroups = vi.spyOn(first.get(ExtensionHost).hooks, "pausePolicyGroups");
    const chain = request(first, "load-chain");
    await Promise.race([started.promise, chain]);

    // Selection sees A, but this org lookup will return only after publication.
    const other = second.get(ExtensionHost);
    const enabled = other.enabledPlugins.bind(other);
    const looking = gate();
    vi.spyOn(other, "enabledPlugins").mockImplementationOnce(async (org) => {
      looking.open();
      await finishLookup.promise;
      return enabled(org);
    });
    const late = request(second, "load-late");
    await Promise.race([looking.promise, late]);
    releaseReceipts.open();
    await vi.waitFor(
      () => {
        expect(pauseGroups).toHaveBeenCalledOnce();
        expect(lanes(second).frozen).toBe(true);
      },
      { timeout: 4000 },
    );
    expect(lanes(first).frozen).toBe(false);
    await flushDispatches();
    expect(dispatches.get("first-hook")).toHaveLength(1);
    expect(dispatches.has("load-chain")).toBe(false);
    finishFirst.open();
    expect(await chain).toMatchObject({ version: "1.0.0", pid: source.pid });
    await flushDispatches();
    expect(dispatches.get("load-chain")).toHaveLength(1);
    await update;
    await vi.waitFor(
      () =>
        expect(apps.map((app) => app.get(ExtensionRegistry).current(name)?.version)).toEqual([
          "2.0.0",
          "2.0.0",
        ]),
      { timeout: 15000 },
    );
    expect(await current()).toBe(b);
    const prepared = starts.length;
    finishLookup.open();
    expect(await late).toMatchObject({ version: "2.0.0" });
    await flushDispatches();
    expect(dispatches.get("load-late")).toHaveLength(1);
    for (const [i, app] of apps.entries()) {
      expect(lanes(app).warmTargets()).toContainEqual(expect.objectContaining({ orgId, count: 1 }));
      expect(await request(app, `published-${i}`)).toMatchObject({ version: "2.0.0" });
    }
    expect(starts).toHaveLength(prepared);
    expect(publisher).toHaveBeenCalledOnce();
    // Crash a real staged child after its warm receipt. Suppress replacement capacity
    // until both replicas have resolved the durable abort.
    const c = await prepare("3.0.0");
    const prior = starts.length;
    const freeze = store.freeze.bind(store);
    let killed = false;
    const capacity = vi.mocked(NodeBudgetReader.prototype.admits);
    const freezeProbe = vi.spyOn(store, "freeze").mockImplementation(async (permit) => {
      const receipts = await db
        .selectFrom("extension_install_participants")
        .select("replica_id")
        .where("attempt_id", "=", permit.attemptId)
        .where("warmed_at", "is not", null)
        .execute();
      if (!killed && receipts.length !== 2) return false;
      if (!killed) {
        const candidate = [...children].find(
          (child) => child.pid && starts.slice(prior).includes(child.pid),
        );
        if (!candidate) throw new Error("Missing staged child");
        capacity.mockReturnValue(false);
        killed = true;
        const exited = new Promise<void>((done) => candidate.once("exit", () => done()));
        candidate.kill();
        await exited;
      }
      return freeze(permit);
    });
    await expect(
      asPlatform("crash after warming", () => cli.ops.install(name, c, null)),
    ).rejects.toMatchObject({
      code: "extension.cutover_blocked",
      details: [{ reason: "participant" }],
    });
    expect(killed).toBe(true);
    expect(await current()).toBe(b);
    await vi.waitFor(
      () =>
        expect(
          apps.every(
            (app) => !lanes(app).frozen && app.get(ExtensionHost).stagedAttempts().length === 0,
          ),
        ).toBe(true),
      { timeout: 10000 },
    );
    capacity.mockReturnValue(true);
    for (const app of apps) expect((await request(app, randomUUID())).version).toBe("2.0.0");
    freezeProbe.mockRestore();
    const reportPath = process.env.CAPYBARA_TEST_ROLLING_REPORT;
    const d = await prepare("4.0.0");
    let joined = false;
    const retiring = new Set<Promise<unknown>>();
    // The policy surface maps host failures to a denial. Observe the typed local
    // cancellation on the original request before that mapping.
    const enter = InflightTracker.prototype.enter;
    vi.spyOn(InflightTracker.prototype, "enter").mockImplementation(function (
      this: InflightTracker,
      ...args
    ) {
      try {
        return enter.apply(this, args);
      } catch (error) {
        const current = call.getStore();
        if (current && error instanceof ExtensionDrainingError) current.failure = error;
        throw error;
      }
    });
    // A's internal drain can be consumed by a successful rebind. Only record
    // terminal refusals, including B's preflight before it can invoke a lane.
    const preflight = IsolatedExtensionQuota.prototype.admitPreflight;
    vi.spyOn(IsolatedExtensionQuota.prototype, "admitPreflight").mockImplementation(function (
      this: IsolatedExtensionQuota,
      ...args
    ) {
      const refused = (error: unknown): never => {
        const current = call.getStore();
        if (current && error instanceof IsolatedRejection) current.failure = error;
        throw error;
      };
      try {
        const result = preflight.apply(this, args);
        return result instanceof Promise ? result.catch(refused) : result;
      } catch (error) {
        return refused(error);
      }
    });
    const invoke = IsolatedLanes.prototype.invoke;
    vi.spyOn(IsolatedLanes.prototype, "invoke").mockImplementation(async function (
      this: IsolatedLanes,
      ...args
    ) {
      try {
        return await invoke.apply(this, args);
      } catch (error) {
        const current = call.getStore();
        if (
          current &&
          !(error instanceof SupersededBeforeAdmission) &&
          (error instanceof LocalLaneDrain ||
            (error instanceof IsolatedRpcError && error.code === "overloaded"))
        )
          current.failure = error;
        throw error;
      }
    });
    const frozenArrivals = new Map<number, number>();
    // Collect more than the default six same-principal preflights per replica,
    // reproducing the frozen burst from the release CI even on fast machines.
    // The measurement run never extends the freeze.
    if (!reportPath)
      publisher.mockImplementationOnce(async (...args) => {
        await vi.waitFor(
          () => {
            expect(frozenArrivals.size).toBe(2);
            expect(Math.min(...frozenArrivals.values())).toBeGreaterThan(6);
          },
          { timeout: 2500 },
        );
        return publish(...args);
      });
    // All replicas share the driver's event loop. Building Nest and registering routes
    // can stall a serving replica's 200 ms capacity read, unlike a separate process.
    // Prepare only that wiring before baseline. Keep the whole kernel start sequence,
    // including replica registration and lane warming, under the replacement load.
    const wired = gate();
    const bootstrap = KernelLifecycle.prototype.onApplicationBootstrap;
    vi.spyOn(KernelLifecycle.prototype, "onApplicationBootstrap").mockImplementationOnce(
      async function (this: KernelLifecycle) {
        wired.open();
        await beginJoin.promise;
        return bootstrap.call(this);
      },
    );
    const replacement = start(2);
    joiningApp = replacement;
    await Promise.race([wired.promise, replacement]);
    expect(apps).toHaveLength(2);
    // Preparing v4 commits a new grant after the v2 warm checks. A poll that
    // started before that commit can otherwise fence the first baseline RPC
    // after admission. Observe the commit on both serving replicas before load.
    for (const app of apps) {
      const host = app.get(ExtensionHost);
      // biome-ignore lint/complexity/useLiteralKeys: drive the same real poll as the joining replica below.
      expect(await host["grantEpoch"].refreshAfterCommit()).toBeDefined();
    }
    const report = await runRollingLoad({
      targetVersion: "4.0.0",
      rate: 40,
      minimumMs: reportPath ? 5000 : 1000,
      snapshot: () =>
        apps.map((app) => ({
          replica: ids.get(app) ?? -1,
          version: app.get(ExtensionRegistry).current(name)?.version ?? "absent",
          ready:
            lanes(app)
              .warmTargets()
              .find((t) => t.orgId === orgId)?.count ?? 0,
          frozen: lanes(app).frozen,
        })),
      starts: () => starts.length,
      launchedAt: (pid) => launched.get(pid),
      flushDispatches,
      dispatches: (id) => dispatches.get(id) ?? [],
      send: async (replica, id) =>
        call.run({}, async () => {
          const app = apps.find((a) => ids.get(a) === replica);
          if (!app) throw new Error("Missing replica");
          if (lanes(app).frozen)
            frozenArrivals.set(replica, (frozenArrivals.get(replica) ?? 0) + 1);
          try {
            const pending = request(app, id);
            if (app === first) retiring.add(pending);
            const result = await pending.finally(() => retiring.delete(pending));
            if (replica === 2) joined = true;
            return result;
          } catch (error) {
            throw call.getStore()?.failure ?? error;
          }
        }),
      replace: async () => {
        // Let the joining replica's epoch poll finish during the launch grant
        // check, after its own serving status has committed (migration 0244).
        const joining = new AsyncLocalStorage<ExtensionHost>();
        const before = ExtensionHost.prototype.warmBeforeServing;
        const pass = vi
          .spyOn(ExtensionHost.prototype, "warmBeforeServing")
          .mockImplementation(function (this: ExtensionHost, stop) {
            return joining.run(this, () => before.call(this, stop));
          });
        const read = authorization.readIsolatedGrant;
        let checks = 0;
        const grant = vi
          .spyOn(authorization, "readIsolatedGrant")
          .mockImplementation(async (...args) => {
            const host = joining.getStore();
            if (host && ++checks === 2) {
              // biome-ignore lint/complexity/useLiteralKeys: drive the real replica poll.
              await host["grantEpoch"].refresh();
            }
            return read(...args);
          });
        try {
          beginJoin.open();
          await replacement;
          expect(checks).toBeGreaterThanOrEqual(2);
        } finally {
          grant.mockRestore();
          pass.mockRestore();
        }
        await vi.waitFor(() => expect(joined).toBe(true), { timeout: 10000 });

        // Stop routing before shutdown. Other replicas keep taking the fixed-rate
        // traffic while the balancer waits for requests already sent to this one.
        apps.shift();
        await Promise.allSettled(retiring);
        await closeKernelApp(first);
      },
      upgrade: async () => {
        await asPlatform("publish under load", () => cli.ops.install(name, d, null));
        await vi.waitFor(
          () =>
            expect(apps.map((app) => app.get(ExtensionRegistry).current(name)?.version)).toEqual([
              "4.0.0",
              "4.0.0",
            ]),
          { timeout: 15000 },
        );
      },
    });
    if (reportPath) await writeFile(reportPath, JSON.stringify(report, null, 2));
    const cutover = report.phases.at(-1);
    const incomplete = cutover?.samples.filter((s) => s.outcome !== "completed");
    expect.soft(cutover?.completed, JSON.stringify(incomplete)).toBe(cutover?.offered);
    expect.soft(cutover?.frozenCompleted).toBe(cutover?.frozenOffers);
    // CI does not archive the optional measurement report. Include sample IDs,
    // schedule lag and typed refusals from any failing phase in the job log.
    for (const phase of report.phases) {
      if (!report.violations.includes(phase.name)) continue;
      const { samples, capacity: _capacity, ...summary } = phase;
      const affected = samples.filter(
        (s) =>
          s.outcome !== "completed" ||
          s.admissionsMs?.length !== 1 ||
          !s.group.ready ||
          (s.launchedMs !== undefined && s.launchedMs > s.sentMs) ||
          (s.group.frozen && s.version !== "4.0.0"),
      );
      console.error("Rolling load violation", JSON.stringify({ ...summary, affected }));
    }
    expect(report.violations).toEqual([]);
    expect(report.phases.map((p) => p.laneStarts)).toEqual([0, 1, 2]);
    for (const replica of [1, 2])
      expect(
        report.phases
          .at(-1)
          ?.samples.some((s) => s.group.replica === replica && s.version === "4.0.0"),
      ).toBe(true);

    // Only one replica is short. The CLI writer has no local lanes and must learn
    // the reason from that replica, even if a sibling has already warmed.
    const e = await prepare("5.0.0");
    const host = second.get(ExtensionHost) as unknown as { capacity(): IsolatedCapacity };
    const limits = host.capacity();
    const cap = vi.spyOn(host, "capacity").mockReturnValue({ ...limits, servingLanes: 1 });
    const replicaId = replicaReportId(second.get(ReplicaStatusStore).replicaId, config.masterKey);
    try {
      await expect(
        asPlatform("attempt an upgrade without overlap", () => cli.ops.install(name, e, null)),
      ).rejects.toMatchObject({
        status: 409,
        code: "extension.cutover_blocked",
        details: [{ reason: "warm_capacity", missingWarmTargets: 1 }],
      });
      expect(await current()).toBe(d);
      expect((await request(second, "still-live")).version).toBe("4.0.0");
      const aborted = await db
        .selectFrom("extension_install_attempts")
        .select(["id", "phase"])
        .where("target_sha", "=", e)
        .executeTakeFirstOrThrow();
      expect(aborted.phase).toBe("aborted");
      const record = await db
        .selectFrom("audit_events")
        .select("detail")
        .where("target", "=", aborted.id)
        .where("action", "=", "extension.cutover_blocked")
        .executeTakeFirstOrThrow();
      expect(record.detail).toMatchObject({ plugin: name, replicaId, missingWarmTargets: 1 });
    } finally {
      cap.mockRestore();
    }
  } finally {
    finishFirst.open();
    finishLookup.open();
    release.open();
    releaseReceipts.open();
    beginJoin.open();
    await joiningApp?.catch(() => undefined);
    await Promise.allSettled(apps.map((app) => closeKernelApp(app)));
    await cli.close();
    await raw.destroy();
    for (const child of children) child.kill();
    vi.restoreAllMocks();
    await Promise.all([postgres.stop(), redis.stop(), rm(root, { force: true, recursive: true })]);
  }
});
