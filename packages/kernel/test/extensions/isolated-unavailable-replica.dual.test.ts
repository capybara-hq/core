import { createHash, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  configJsonSchema,
  defineExtension,
  SDK_VERSION,
  staticManifestOf,
  type ToolHandler,
  type ToolSpec,
  type TriggerSource,
} from "@capybara-hq/plugin-sdk";
import {
  grantPackageRevision,
  prepareRlsTestDb,
  registerTestExtensionNames,
  startTestPostgres,
  startTestRedis,
} from "@capybara-hq/testing";
import { getQueueToken } from "@nestjs/bullmq";
import type { Queue } from "bullmq";
import { sql } from "kysely";
import { expect, it, vi } from "vitest";
import { z } from "zod";
import { closeKernelApp, startKernelApp } from "../../src/app.js";
import { TRIGGER_DISPATCH_JOB, triggerDispatchJobId } from "../../src/automations/job-ids.js";
import { ClientBuilds } from "../../src/client/client-builds.service.js";
import { ConfiguredExtensionDbIdentity } from "../../src/db/extension-db.js";
import { kernelDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import { DeviceAccessService } from "../../src/device-access/device-access.service.js";
import { ExtensionAdmin } from "../../src/extensions/admin-view.js";
import { approvedInstallForDiagnostic } from "../../src/extensions/approved-permissions.js";
import { openExtensionCli } from "../../src/extensions/cli.js";
import { EffectiveConfigs } from "../../src/extensions/effective-config.js";
import { GrantEpoch } from "../../src/extensions/grant-epoch.js";
import { ExtensionHost } from "../../src/extensions/host.js";
import { InstallAttempts } from "../../src/extensions/install-attempts.js";
import { ExtensionInstalls } from "../../src/extensions/installs.js";
import {
  assertIsolatedSection,
  isolatedDeploymentSchema,
} from "../../src/extensions/isolated/admission.js";
import { createChildSession } from "../../src/extensions/isolated/child-session.js";
import { IsolatedLaneConfig } from "../../src/extensions/isolated/lane-config.js";
import { isolatedRevision } from "../../src/extensions/isolated/revision.js";
import { IsolationStatusReader } from "../../src/extensions/isolated/status.js";
import { ExtensionLifecycle } from "../../src/extensions/lifecycle.js";
import { ensureMigrated, migrationHostServices } from "../../src/extensions/migrate-lock.js";
import { OrgOverrides } from "../../src/extensions/org-overrides.js";
import { permissionSetOfPackage, readExtensionPackage } from "../../src/extensions/package.js";
import { ExtensionRevisionGrants } from "../../src/extensions/revision-grants.js";
import { buildRevisionReview } from "../../src/extensions/revision-review.js";
import { ExtensionRevocations } from "../../src/extensions/revocation.js";
import { ISOLATION_UNAVAILABLE, ReplicaStatusStore } from "../../src/extensions/sources.js";
import { asPlatform, withOrgScope } from "../../src/infra/database/org-scope.js";
import { TransactionHost } from "../../src/infra/database/transaction-host.js";
import { createLogger } from "../../src/log.js";
import { MaintenanceProcessor } from "../../src/runtime/maintenance.js";
import { MAINTENANCE_QUEUE_NAME } from "../../src/runtime/maintenance-queue.js";
import { PrefixedStorage } from "../../src/storage/storage.service.js";
import { ToolRegistry } from "../../src/tools/registry.js";
import { clientPlugin } from "../client/client-env.js";
import { expectSilentCallbackFenced, seedTwoToolCalls } from "../helpers/extension-tool-step.js";
import { accountsFor } from "../helpers/identity.js";
import { pluginTgz } from "../helpers/plugin-packages.js";
import { reviewedMigrationDir } from "../helpers/reviewed-migrations.js";
import { eventsOf, PW, runConfig } from "../helpers/runs.js";
import { MemoryObjectStore } from "../storage/memory-store.js";

vi.mock("../../src/extensions/isolated/revision.js", { spy: true });
vi.mock("../../src/extensions/approved-permissions.js", { spy: true });
/** Whether the next supervisor probe sees a ready supervisor. */
const supervisor = vi.hoisted(() => ({ ready: false, byEngine: new Map<string, boolean>() }));
vi.mock("../../src/extensions/isolated/sandbox.js", async (original) => ({
  ...(await original<typeof import("../../src/extensions/isolated/sandbox.js")>()),
  probeExtensionSandboxChecks: async ({ engineUrl }: { engineUrl: string }) =>
    (supervisor.byEngine.get(engineUrl) ?? supervisor.ready)
      ? { ok: true }
      : { ok: false, check: "engine_runtime", message: "the Engine does not answer" },
}));

/**
 * Replicas with isolation configured whose supervisor readiness the test controls, running one
 * extension the sandbox adapter stand-in serves (each isolated setup adds a call to `served`). The
 * module itself throws when imported: an in-process fallback would fail loudly.
 */
async function startIsolatedReplicas(o: {
  /** The supervisor's readiness as each replica starts (one replica per entry). */
  readiness: boolean[];
  /** The package to run (default: a plain server extension) and the plugin name. */
  bytes?: Uint8Array;
  name?: string;
  source?: TriggerSource;
  tool?: ToolSpec;
  toolHandler?: ToolHandler;
}) {
  const [postgres, redis] = await Promise.all([startTestPostgres(), startTestRedis()]);
  const root = await mkdtemp(join(tmpdir(), "capybara-isolated-replicas-"));
  const raw = createDb(postgres.url, 2);
  const db = kernelDb(raw);
  const name = o.name ?? "replica-fixture";
  const orgId = randomUUID();
  const errors: { msg: string; plugin?: unknown }[] = [];
  const log = createLogger("error", {
    write: (line) => {
      const record = JSON.parse(line) as { level: string; msg: string; plugin?: unknown };
      if (record.level === "error") errors.push(record);
    },
  });
  const config = runConfig(
    { pg: postgres.url, redis: redis.url },
    {
      extensions: [],
      extensionPermissions: { autoApprove: false },
      roles: o.source === undefined ? ["api"] : ["api", "worker"],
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
  /** One entry per isolated setup that ran: a call through that generation. */
  const served: { replica: number; call: () => Promise<string> }[] = [];
  let starting = 0;
  vi.mocked(isolatedRevision).mockImplementation(async ({ manifest, authorize, section }) => ({
    ...manifest,
    ...(section.configSchemas?.deployment && {
      config: { deployment: isolatedDeploymentSchema(section.configSchemas.deployment) },
    }),
    setup(ctx) {
      if (o.source) ctx.provide("trigger-source@1", o.source);
      if (o.tool)
        ctx.tools.register(
          o.tool,
          o.toolHandler ?? (async () => ({ content: [{ type: "text", text: "read" }] })),
        );
      served.push({
        replica: starting,
        call: async () => {
          const grant = await authorize(orgId);
          if (!grant || grant.signal.aborted) throw new Error("Call refused");
          grant.release();
          return "served";
        },
      });
    },
  }));
  const close = async () => {
    supervisor.ready = false;
    supervisor.byEngine.clear();
    await Promise.allSettled(apps.map((app) => closeKernelApp(app)));
    await cli.close();
    await raw.destroy();
    vi.restoreAllMocks();
    await Promise.all([postgres.stop(), redis.stop(), rm(root, { force: true, recursive: true })]);
  };
  // split database roles: the extension's own login, provisioned like the worker does
  await registerTestExtensionNames([name]);
  config.db = await prepareRlsTestDb(config.db);
  const cli = await openExtensionCli(config, log);
  // a package with client code stores its build in object storage: an in-memory one
  const objects = new MemoryObjectStore();
  cli.app
    .get(ClientBuilds)
    .useCliStorage(new PrefixedStorage({ provider: () => objects, plugins: async () => [] }));
  /** Installs a package and grants its revision on the isolation profile (`grant` false: none). */
  const install = (bytes: Uint8Array, grant = true, actor: string | null = null) =>
    asPlatform("stage the isolated extension", async () => {
      const review = await cli.installs.ingest(null, bytes, { source: "file", ref: "replica" });
      await cli.ops.install(name, review.sha256, actor);
      if (grant) await grantPackageRevision(cli.app as never, bytes, { host: "available" });
      return review.sha256;
    });
  try {
    await db
      .insertInto("orgs")
      .values({ id: orgId, name: "Replica org", slug: "replica" })
      .execute();
    await install(
      o.bytes ??
        (await pluginTgz({
          manifest: { name, version: "1.0.0" },
          extension: { entry: "throw new Error('Unexpected host import')" },
        })),
    );
    await asPlatform("enable the isolated extension", () => cli.ops.enable(name, null));
    await withOrgScope(orgId, () =>
      db
        .insertInto("component_org_switches")
        .values({ org_id: orgId, kind: "extension", component_id: name, enabled: true })
        .execute(),
    );
    for (const [replica, ready] of o.readiness.entries()) {
      const isolation = config.extensionHost.isolation;
      if (!isolation) throw new Error("The replica must have a configured engine");
      const engineUrl = `http://127.0.0.1:${replica + 1}`;
      if (o.readiness.length > 1) supervisor.byEngine.set(engineUrl, ready);
      supervisor.ready = ready;
      starting = replica;
      apps.push(
        await startKernelApp(
          {
            ...config,
            extensionHost: {
              ...config.extensionHost,
              dir: join(root, `cache-${replica}`),
              isolation: { ...isolation, engineUrl },
            },
          },
          { logger: log, env: {} },
          { signals: new EventEmitter() },
        ),
      );
      if (o.source) await apps[replica]?.get(MaintenanceProcessor).worker.pause();
    }
  } catch (err) {
    await close();
    throw err;
  }
  const hosts = apps.map((app) => app.get(ExtensionHost));
  /** This replica's status rows of the extension: state, reason, what it serves. */
  const statusRows = () =>
    db
      .selectFrom("extension_replica_status")
      .select(["state", "reason", "serving_sha256", "sha256", "version"])
      .where("plugin", "=", name)
      .orderBy("state")
      .execute();
  /** Records the grant a review on the isolation profile would. */
  const grant = (bytes: Uint8Array) =>
    asPlatform("grant the revision", () =>
      grantPackageRevision(cli.app as never, bytes, { host: "available" }),
    );
  return {
    apps,
    hosts,
    served,
    errors,
    name,
    orgId,
    db,
    install,
    grant,
    statusRows,
    close,
    root,
    dbUrl: postgres.url,
  };
}

it("refreshes a warm isolated config on both replicas without changing the other org's version", async () => {
  const name = "config-version-fixture";
  const version = "1.0.0";
  const deployment = z.object({
    region: z
      .string()
      .default("platform")
      .meta({
        purpose: { en: "Labels the fixture configuration.", zh: "标记测试配置。" },
      }),
  });
  const bytes = await pluginTgz({
    manifest: { name, version },
    extension: {
      entry: "throw new Error('Unexpected host import')",
      manifest: {
        ...staticManifestOf(
          defineExtension({
            name,
            version,
            sdk: "^0.1.0-rc.0",
            provides: [],
            config: { deployment },
            setup() {},
          }),
        ),
      },
      section: { configSchemas: { deployment: configJsonSchema(deployment) } },
    },
  });
  const f = await startIsolatedReplicas({ readiness: [true, true], name, bytes });
  const childRoot = await mkdtemp(join(tmpdir(), "capybara-config-version-child-"));
  const children: ReturnType<typeof createChildSession>[] = [];
  const signal = new AbortController().signal;
  try {
    const otherOrg = randomUUID();
    const accountId = randomUUID();
    await f.db
      .insertInto("orgs")
      .values({ id: otherOrg, name: "Other org", slug: "other" })
      .execute();
    await f.db
      .insertInto("accounts")
      .values({ id: accountId, display_name: "Config editor" })
      .execute();
    await withOrgScope(f.orgId, () =>
      f.db
        .insertInto("memberships")
        .values({ org_id: f.orgId, account_id: accountId, role: "admin" })
        .execute(),
    );
    await writeFile(
      join(childRoot, "index.mjs"),
      `
      export default {
        name: ${JSON.stringify(name)}, version: "1.0.0", sdk: "^0.1.0-rc.0", provides: [],
        permissions: { tools: ["read"] },
        setup(ctx) {
          ctx.tools.register({ name: "read", description: "Read region", inputSchema: {} },
            (_input, call) => call.config.region);
        },
      };
    `,
    );
    async function warm(app: Awaited<ReturnType<typeof startKernelApp>>, orgId: string) {
      const child = createChildSession(
        childRoot,
        async () => {
          throw new Error("Unexpected broker call");
        },
        { postgresDir: "/gate" },
      );
      children.push(child);
      await child.handle(
        "initialize",
        {
          entry: "index.mjs",
          nonce: randomUUID(),
          mode: "org",
          orgId,
          db: {
            login: "extension_fixture",
            url: "postgresql://extension_fixture@localhost/db?host=%2Fgate",
          },
        },
        signal,
      );
      const call = vi.fn((method: string, payload: unknown) =>
        child.handle(method, structuredClone(payload), signal),
      );
      const lane = new IsolatedLaneConfig({ call, close: () => void child.close() }, orgId);
      const read = async () => {
        const config = await withOrgScope(orgId, () => app.get(EffectiveConfigs).get(orgId, name));
        if (!config.ok) throw new Error("Invalid fixture config");
        return lane.withVersion(config.config, signal, (configVersion) =>
          call("invoke", {
            configVersion,
            callback: "tool:read",
            invocation: randomUUID(),
            args: [{}, {}],
          }),
        );
      };
      await expect(read()).resolves.toBe("platform");
      await expect(read()).resolves.toBe("platform");
      return {
        read,
        preparations: () =>
          call.mock.calls.filter(([method]) => method === "config.prepare").length,
      };
    }
    const affected = await Promise.all(f.apps.map((app) => warm(app, f.orgId)));
    const unaffected = await Promise.all(f.apps.map((app) => warm(app, otherOrg)));
    const admin = f.apps[0];
    if (!admin) throw new Error("Missing config writer replica");
    const overrides = admin.get(OrgOverrides);
    await withOrgScope(f.orgId, () =>
      overrides.save(f.orgId, name, { region: "custom" }, [], { accountId }),
    );
    for (const lane of affected) {
      await expect(lane.read()).resolves.toBe("custom");
      await expect(lane.read()).resolves.toBe("custom");
      expect(lane.preparations()).toBe(2);
    }
    for (const lane of unaffected) {
      await expect(lane.read()).resolves.toBe("platform");
      expect(lane.preparations()).toBe(1);
    }
    await withOrgScope(f.orgId, () => overrides.reset(f.orgId, name, { accountId }));
    for (const lane of affected) {
      await expect(lane.read()).resolves.toBe("platform");
      expect(lane.preparations()).toBe(3);
    }
  } finally {
    await Promise.allSettled(children.map((child) => child.close()));
    await f.close();
    await rm(childRoot, { recursive: true, force: true });
  }
});

it("uses the same reviewed silent invocation policy for isolated registrations", async () => {
  const name = "isolated-silent";
  const version = "1.0.0";
  const spec = {
    name: "read",
    description: "Read the test fixture.",
    inputSchema: { type: "object" },
    defaultPolicy: "allow" as const,
  };
  const bytes = await pluginTgz({
    manifest: { name, version },
    extension: {
      manifest: {
        permissions: {
          tools: [{ value: "read", purpose: { zh: "读取测试夹具。", en: "Reads the fixture." } }],
          silentTools: [
            {
              value: "read",
              purpose: { zh: "无需确认即可读取夹具。", en: "Reads the fixture without asking." },
            },
          ],
        },
      },
      entry: "throw new Error('Unexpected host import')",
    },
  });
  const revision = {
    plugin: name,
    version,
    sha512: createHash("sha512").update(bytes).digest("hex"),
  };
  let release!: () => void;
  let start!: () => void;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  const started = new Promise<void>((resolve) => {
    start = resolve;
  });
  const toolHandler = vi.fn(async () => {
    start();
    await released;
    return { content: [{ type: "text" as const, text: "read" }] };
  });
  const r = await startIsolatedReplicas({
    readiness: [true, true],
    bytes,
    name,
    tool: spec,
    toolHandler,
  });
  // As on a loaded runner: each replica's grant epoch poll falls behind after the start, so a
  // policy read finds no fresh epoch on that replica and falls back to the fail-closed "ask"
  // until that replica reads the epoch afresh
  const caughtUp = new WeakSet<GrantEpoch>();
  const fresh = GrantEpoch.prototype.fresh;
  const ensureFresh = GrantEpoch.prototype.ensureFresh;
  const stale = vi.spyOn(GrantEpoch.prototype, "fresh").mockImplementation(function (
    this: GrantEpoch,
  ) {
    return caughtUp.has(this) ? fresh.call(this) : undefined;
  });
  const read = vi.spyOn(GrantEpoch.prototype, "ensureFresh").mockImplementation(function (
    this: GrantEpoch,
  ) {
    caughtUp.add(this);
    return ensureFresh.call(this);
  });
  try {
    const [primary, sibling] = r.apps;
    const siblingHost = r.hosts[1];
    if (!primary || !sibling || !siblingHost) throw new Error("Expected two isolated replicas");
    const missed = vi.spyOn(siblingHost, "fenceRevocation").mockResolvedValue();
    const generation = siblingHost.current(name)?.generation;
    const resolved = (registry: ToolRegistry) =>
      withOrgScope(r.orgId, async () => {
        const { tools } = await registry.forAgent(r.orgId, { source: "web" });
        const tool = tools.find((tool) => tool.key === `plugin__${name}__read`);
        if (!tool) throw new Error("The isolated tool remains registered");
        return tool;
      });
    const primaryRegistry = primary.get(ToolRegistry);
    const siblingRegistry = sibling.get(ToolRegistry);
    // both replicas' leases confirm the silent tool before its policy is read
    const confirmed = await Promise.all(
      r.hosts.map((host) => host.current(name)?.confirmSilentTool("read") ?? false),
    );
    expect(confirmed).toEqual([true, true]);
    stale.mockRestore();
    read.mockRestore();
    // What the pipeline decides by (pipeline.ts: silentDefault.confirm(), which reads the grant
    // epoch afresh), not the listing's defaultPolicy: that is a snapshot of the epoch a replica
    // last polled, "ask" whenever that poll is behind, as on a loaded runner
    const listed = await resolved(siblingRegistry);
    expect(listed).toMatchObject({ untrustedSchema: true });
    expect(await listed.silentDefault?.confirm()).toBe(true);
    expect(await (await resolved(primaryRegistry)).silentDefault?.confirm()).toBe(true);

    const toolKey = `plugin__${name}__read`;
    const step = await seedTwoToolCalls(sibling, r.db, r.orgId, toolKey);
    const pending = step.run();
    await Promise.race([
      started,
      pending.then(() => {
        throw new Error("First tool never started");
      }),
    ]);

    const key = "permissions.tools.silent:read";
    const revokedAt = performance.now();
    const { grant } = await primary
      .get(ExtensionRevocations)
      .revokeKeys(revision, [key], { accountId: null });
    expect(await resolved(primaryRegistry)).toMatchObject({ defaultPolicy: "ask" });
    await expect
      .poll(async () => (await resolved(siblingRegistry)).defaultPolicy, { timeout: 5_000 })
      .toBe("ask");
    expect(performance.now() - revokedAt).toBeLessThan(5_000);
    await expect.poll(() => missed.mock.calls.length).toBeGreaterThan(0);

    release();
    expect(await pending).toMatchObject({ kind: "suspended", waitingFor: { kind: "approval" } });
    expect(toolHandler).toHaveBeenCalledTimes(1);
    const events = await withOrgScope(r.orgId, () => eventsOf(r.db, step.conversationId));
    expect(
      events.filter(({ type }) => type === "tool_result").map(({ payload }) => payload),
    ).toEqual([expect.objectContaining({ callId: "first", content: "read", isError: false })]);
    expect(events.find(({ type }) => type === "approval_requested")?.payload).toMatchObject({
      callId: "second",
      toolKey,
    });

    await primary.get(ExtensionRevisionGrants).restoreKeys(revision, [key], null, {
      generation: grant.generation,
      disabledKeys: grant.disabledKeys,
    });
    await expect
      .poll(async () => (await resolved(siblingRegistry)).defaultPolicy, { timeout: 5_000 })
      .toBe("allow");
    expect(siblingHost.current(name)?.generation).toBe(generation);
    await expectSilentCallbackFenced({
      app: sibling,
      db: r.db,
      orgId: r.orgId,
      plugin: name,
      tool: spec.name,
      revoke: () =>
        primary.get(ExtensionRevocations).revokeKeys(revision, [key], { accountId: null }),
      readDefaultPolicy: async () => (await resolved(siblingRegistry)).defaultPolicy,
    });
    expect(toolHandler).toHaveBeenCalledTimes(1);
  } finally {
    stale.mockRestore();
    read.mockRestore();
    release();
    await r.close();
  }
});

const UNAVAILABLE_LOG =
  "isolation supervisor failing: this replica does not serve an extension that runs isolated";

/**
 * One replica's isolation supervisor fails (plan task 1.5a, per-replica placement): that replica
 * alone fails closed for a revision that runs isolated (it does not serve it, reports it
 * unavailable, logs an error naming it, never loads it in the kernel process, and a call it takes
 * gets the route gate's unavailable answer: work is not routed around it), while the replica whose
 * supervisor is ready serves it.
 */
it("fails closed only on the replica whose supervisor fails; the other one serves", async () => {
  const r = await startIsolatedReplicas({ readiness: [false, true] });
  try {
    const [hostA, hostB] = r.hosts as [ExtensionHost, ExtensionHost];
    // B serves it isolated: a call through its isolated generation succeeds
    expect(hostB.current(r.name)).toBeDefined();
    expect(r.served.map((s) => s.replica)).toEqual([1]);
    await expect(r.served[0]?.call()).resolves.toBe("served");
    expect(await hostB.unavailable(r.name)).toBe(false);

    // A refuses it: nothing loaded, no in-process fallback (the module was never imported in the
    // kernel and no second isolated setup ran); a call on A gets the unavailable answer
    expect(hostA.current(r.name)).toBeUndefined();
    expect(vi.mocked(isolatedRevision)).toHaveBeenCalledTimes(1);
    expect(await hostA.unavailable(r.name)).toBe(true);
    expect(r.errors).toContainEqual(
      expect.objectContaining({ msg: UNAVAILABLE_LOG, plugin: r.name }),
    );
    // the replica status: A reports it unavailable and serves nothing; B serves it
    expect(await r.statusRows()).toEqual([
      expect.objectContaining({ state: "loaded", serving_sha256: expect.any(String) }),
      expect.objectContaining({
        state: "pending",
        reason: ISOLATION_UNAVAILABLE,
        serving_sha256: null,
      }),
    ]);
    const status = await asPlatform("read the deployment extension status", () =>
      r.apps[1]?.get(ExtensionAdmin).get(r.name),
    );
    const request = () =>
      r.apps[0]
        ?.getHttpAdapter()
        .getInstance()
        .inject({
          method: "GET",
          url: `/plugins/${r.name}/test`,
        });
    const checks = vi.mocked(approvedInstallForDiagnostic);
    checks.mockClear();
    const [unavailable] = await Promise.all([request(), request(), request()]);
    expect(checks).toHaveBeenCalledTimes(1);
    expect(unavailable?.statusCode).toBe(503);
    expect(unavailable?.json().error).toMatchObject({
      code: "extension.unavailable",
      message: "This replica's isolation supervisor is unavailable",
    });
    expect(status?.status).toBe("degraded");
    expect(status?.serving).toBe("serving");
    expect(status?.replicas).toContainEqual(
      expect.objectContaining({ reason: ISOLATION_UNAVAILABLE, detail: null }),
    );
    // the placement record of the isolation status page: unavailable on A, isolated on B
    expect(hostA.replicaPlacements().map((e) => [e.plugin, e.placement])).toEqual([
      [r.name, "unavailable"],
    ]);
    expect(hostB.replicaPlacements().map((e) => [e.plugin, e.placement])).toEqual([
      [r.name, "isolated"],
    ]);
    const appA = r.apps[0];
    const appB = r.apps[1];
    if (!appA || !appB) throw new Error("Both replicas are required");
    const localA = appA.get(ReplicaStatusStore).replicaId;
    const localB = appB.get(ReplicaStatusStore).replicaId;
    await r.db
      .updateTable("extension_replica_status")
      .set({ version: "2.0.0", serving_version: "1.0.0", state: "pending", reason: "approval" })
      .where("replica_id", "=", localB)
      .where("plugin", "=", r.name)
      .execute();
    await r.db
      .updateTable("extension_replica_isolation")
      .set({
        placement: JSON.stringify([{ plugin: r.name, version: "2.0.0", placement: "unavailable" }]),
      })
      .where("replica_id", "=", localA)
      .execute();
    const report = () =>
      asPlatform("read replica isolation status", () => appB.get(IsolationStatusReader).replicas());
    const adminStatus = () =>
      asPlatform("read extension loading status", () => appB.get(ExtensionAdmin).get(r.name));
    expect((await report()).paused).toMatchObject([
      { version: "2.0.0", serving: "serving", servingVersions: ["1.0.0"] },
    ]);
    expect((await adminStatus()).replicas).toContainEqual(
      expect.objectContaining({
        version: "2.0.0",
        servingVersion: "1.0.0",
      }),
    );
    await r.db
      .updateTable("extension_replica_status")
      .set({ heartbeat_at: new Date(0) })
      .where("plugin", "=", r.name)
      .execute();
    expect((await adminStatus()).serving).toBe("unknown");
    expect((await report()).paused).toMatchObject([{ serving: "unknown", servingVersions: [] }]);

    const revision = await r.db
      .selectFrom("extension_packages")
      .select(["version", "sha512"])
      .where("name", "=", r.name)
      .executeTakeFirstOrThrow();
    if (!revision.sha512) throw new Error("The archive digest must be recorded");
    const sha512 = revision.sha512;
    await asPlatform("revoke the degraded plugin's grant", () =>
      appA
        .get(ExtensionRevisionGrants)
        .revoke({ plugin: r.name, version: revision.version, sha512 }, null),
    );
    await hostA.converge();
    const refused = await request();
    expect(refused?.statusCode).toBe(503);
    expect(refused?.json().error.message).toBe(`Extension ${r.name} is not available right now`);
  } finally {
    await r.close();
  }
});

it("unloads a running isolated revision when the supervisor fails, and loads it again once ready", async () => {
  const r = await startIsolatedReplicas({ readiness: [true] });
  try {
    const [app] = r.apps;
    const [host] = r.hosts as [ExtensionHost];
    const lifecycle = app?.get(ExtensionLifecycle);
    if (!lifecycle) throw new Error("The replica runs its lifecycle");
    expect(host.current(r.name)).toBeDefined();
    expect(r.served).toHaveLength(1);

    // the supervisor fails: the next period's probe sees it and the revision is unloaded
    supervisor.ready = false;
    await lifecycle.reconcile("periodic");
    expect(host.current(r.name)).toBeUndefined();
    expect(await host.unavailable(r.name)).toBe(true);
    expect(await r.statusRows()).toEqual([
      expect.objectContaining({ state: "pending", reason: ISOLATION_UNAVAILABLE }),
    ]);
    expect(r.errors).toContainEqual(
      expect.objectContaining({ msg: UNAVAILABLE_LOG, plugin: r.name }),
    );

    const report = await asPlatform("read the isolation report", () =>
      app?.get(IsolationStatusReader).replicas(),
    );
    expect(report?.paused).toMatchObject([{ plugin: r.name, serving: "none" }]);
    expect(report?.replicas).toMatchObject([{ failedCheck: "engine_runtime" }]);
    expect(JSON.stringify(report)).not.toContain("the Engine does not answer");

    // Ready again: the next period loads it isolated again (a new isolated setup).
    supervisor.ready = true;
    await lifecycle.reconcile("periodic");
    expect(host.current(r.name)).toBeDefined();
    expect(r.served).toHaveLength(2);
    await expect(r.served[1]?.call()).resolves.toBe("served");
    expect(await r.statusRows()).toEqual([expect.objectContaining({ state: "loaded" })]);
    // never in the kernel process: only isolated setups ran
    expect(vi.mocked(isolatedRevision)).toHaveBeenCalledTimes(2);
  } finally {
    await r.close();
  }
});

it("keeps a plugin with client code serving while its upgrade waits for a grant", async () => {
  const name = "client-upgrade";
  // client code is browser realm: beside an isolated server it needs a browser full-access grant,
  // so without a grant the isolated section check would refuse it
  const v1 = await clientPlugin({ name, components: [{ id: "board", slot: "org.page" }] });
  const r = await startIsolatedReplicas({ readiness: [true], bytes: v1, name });
  try {
    const [host] = r.hosts as [ExtensionHost];
    expect(host.current(name)?.version).toBe("1.0.0");
    // The fixture records a grant separately. Establish the approved source pointer too.
    const primary = r.apps[0];
    if (!primary) throw new Error("Missing source replica");
    await asPlatform("promote the source revision", () =>
      primary.get(ExtensionRevisionGrants).promote({
        plugin: name,
        version: "1.0.0",
        sha512: createHash("sha512").update(v1).digest("hex"),
      }),
    );
    // A changed browser realm requires its own review before the install can move.
    const v2 = await clientPlugin({
      name,
      version: "2.0.0",
      components: [
        { id: "board", slot: "org.page" },
        { id: "panel", slot: "org.page" },
      ],
    });
    await expect(r.install(v2, false)).rejects.toMatchObject({
      code: "extension.permission_review_stale",
    });
    const lower = await clientPlugin({
      name,
      version: "1.5.0",
      components: [
        { id: "board", slot: "org.page" },
        { id: "panel", slot: "org.page" },
      ],
    });
    await expect(r.install(lower, false)).rejects.toMatchObject({
      code: "extension.permission_review_stale",
    });
    await host.converge();
    const install = await r.db
      .selectFrom("extension_installs")
      .select(["version", "sha256", "approved_version", "candidate_version", "candidate_sha512"])
      .where("name", "=", name)
      .executeTakeFirstOrThrow();
    expect(install).toMatchObject({
      version: "1.0.0",
      approved_version: "1.0.0",
      candidate_version: "2.0.0",
      candidate_sha512: createHash("sha512").update(v2).digest("hex"),
    });
    const admin = await accountsFor(r.db).createLocal({
      login: "build-admin",
      password: PW,
      displayName: "Build admin",
      superAdmin: true,
    });
    const build = (version: string) =>
      clientPlugin({
        name,
        version,
        components: [
          { id: "board", slot: "org.page" },
          { id: "panel", slot: "org.page" },
        ],
      });
    const stageBuild = async (version: string, actor: string | null) => {
      await expect(r.install(await build(version), false, actor)).rejects.toMatchObject({
        code: "extension.permission_review_stale",
      });
      return (
        await r.db
          .selectFrom("extension_installs")
          .select("candidate_version")
          .where("name", "=", name)
          .executeTakeFirstOrThrow()
      ).candidate_version;
    };
    const b = "3.0.0+git.bbbbbbbbbbbb";
    const c = "3.0.0+git.cccccccccccc";
    expect(await stageBuild(b, null)).toBe(b);
    expect(await stageBuild(c, null)).toBe(b);
    expect(await stageBuild(c, admin.id)).toBe(c);
    expect(await stageBuild("2.5.0", admin.id)).toBe(c);
    expect(host.current(name)?.version).toBe("1.0.0");
    expect(await r.statusRows()).toEqual([
      expect.objectContaining({
        sha256: install.sha256,
        serving_sha256: install.sha256,
        state: "loaded",
      }),
    ]);
  } finally {
    await r.close();
  }
});

it("never starts an upgrade approved between its grant read and its activation in a tier the grant did not decide", async () => {
  const name = "race-upgrade";
  // Raw egress forces v1 into the kernel process. Dropping it leaves v2
  // isolatable, so reusing v1's tier for v2 would start it outside its reviewed realm.
  const pkg = (version: string, permissions: Record<string, unknown>) =>
    pluginTgz({
      manifest: { name, version },
      extension: {
        manifest: { permissions },
        entry: [
          'import { defineExtension } from "@capybara-hq/plugin-sdk";',
          `export default defineExtension({ name: ${JSON.stringify(name)}, version: ${JSON.stringify(version)}, sdk: "^0.1.0-rc.0", provides: [], permissions: ${JSON.stringify(permissions)}, setup() {} });`,
        ].join("\n"),
      },
    });
  const v1 = await pkg("1.0.0", {
    fullAccess: { rawEgress: { purpose: { en: "Calls a private endpoint", zh: "访问私有端点" } } },
  });
  const r = await startIsolatedReplicas({ readiness: [true], bytes: v1, name });
  try {
    const [host] = r.hosts as [ExtensionHost];
    expect(host.current(name)?.version).toBe("1.0.0");
    expect(host.replicaPlacements().find((p) => p.plugin === name)).toMatchObject({
      placement: "in_process",
      decision: {
        server: { mode: "full-access", forcingKeys: ["permissions.fullaccess.rawegress"] },
      },
    });
    expect(r.served).toHaveLength(0);

    // Only the two manual convergences below may read the grant. A periodic reconcile
    // could consume the one-shot grant hook and turn the first manual pass into the second.
    const [app] = r.apps;
    if (!app) throw new Error("Missing upgrade replica");
    const lifecycle = app.get(ExtensionLifecycle);
    await lifecycle.reconcile("periodic");
    await lifecycle.stop();

    const v2 = await pkg("2.0.0", {});
    const v2Sha = await r.install(v2, false);
    // the super admin approves v2 right after this convergence read its (missing) grant
    const read = (host as unknown as { grantSurfaces: (d: unknown) => Promise<unknown> })
      .grantSurfaces;
    const spy = vi
      .spyOn(
        host as unknown as { grantSurfaces: (d: unknown) => Promise<unknown> },
        "grantSurfaces",
      )
      .mockImplementationOnce(async function (this: unknown, desired) {
        const surfaces = await read.call(host, desired);
        await r.grant(v2);
        return surfaces;
      });
    await host.converge();
    spy.mockRestore();
    // not activated in this convergence: v1 keeps serving, v2 is pending, nothing started v2
    expect(host.current(name)?.version).toBe("1.0.0");
    expect(r.served).toHaveLength(0);
    const rows = await r.statusRows();
    expect(rows).toContainEqual(
      expect.objectContaining({ sha256: v2Sha, state: "pending", reason: "approval" }),
    );
    expect(rows.some((row) => row.state === "failed")).toBe(false);

    // the next convergence (the one the approval triggers) places v2 by its grant: isolated
    await host.converge();
    expect(host.current(name)?.version).toBe("2.0.0");
    expect(host.replicaPlacements().find((p) => p.plugin === name)).toMatchObject({
      placement: "isolated",
      decision: { server: { mode: "isolated" } },
    });
    expect(r.served).toHaveLength(1);
  } finally {
    await r.close();
  }
});

it("delays a trigger event only for a confirmed isolation refusal of an authorized revision", async () => {
  const name = "isolated-source";
  const events = vi.fn<TriggerSource["events"]>(() => [
    {
      type: "item.created",
      name: { en: "Item created", zh: "项目已创建" },
      directed: false,
      facts: {},
    },
  ]);
  const bytes = await pluginTgz({
    manifest: { name, version: "1.0.0" },
    extension: {
      manifest: { provides: ["trigger-source@1"] },
      entry: [
        'import { defineExtension } from "@capybara-hq/plugin-sdk";',
        "throw new Error('Unexpected host import');",
        `export default defineExtension({ name: "${name}", version: "1.0.0", sdk: "^0.1.0-rc.0", provides: ["trigger-source@1"], permissions: {}, setup() {} });`,
      ].join("\n"),
    },
  });
  const r = await startIsolatedReplicas({
    readiness: [false, true],
    bytes,
    name,
    source: { events, visible: async ({ accountIds }) => accountIds },
  });
  try {
    const [appA, appB] = r.apps;
    if (!appA || !appB) throw new Error("Both replicas are required");
    const degraded = appA.get(MaintenanceProcessor).worker;
    const ready = appB.get(MaintenanceProcessor).worker;
    const queue = appA.get<Queue>(getQueueToken(MAINTENANCE_QUEUE_NAME));
    const stateOf = async (id: string) =>
      (
        await r.db
          .selectFrom("trigger_events")
          .select("state")
          .where("id", "=", id)
          .executeTakeFirstOrThrow()
      ).state;
    const enqueue = async (older = false) => {
      const eventId = randomUUID();
      await r.db
        .insertInto("trigger_events")
        .values({
          id: eventId,
          org_id: r.orgId,
          plugin: name,
          type: "item.created",
          subject: JSON.stringify({ kind: "item", id: eventId, title: "Item" }),
          summary: "An item was created.",
          dedupe_key: eventId,
          ...(older && { created_at: sql<Date>`now() - interval '2 minutes'` }),
        })
        .execute();
      await queue.add(
        TRIGGER_DISPATCH_JOB,
        { orgId: r.orgId, eventId },
        {
          jobId: triggerDispatchJobId(eventId),
          attempts: 1,
        },
      );
      return { eventId, jobId: triggerDispatchJobId(eventId) };
    };

    const claimOnce = async (jobId: string) => {
      const onActive = (job: { id?: string }) => {
        if (job.id === jobId) void degraded.pause(true);
      };
      degraded.on("active", onActive);
      try {
        degraded.resume();
        await vi.waitFor(async () => expect(await queue.getJobState(jobId)).toBe("delayed"));
        await degraded.pause();
      } finally {
        degraded.off("active", onActive);
      }
    };
    const delayed = await enqueue();
    await claimOnce(delayed.jobId);
    expect(await stateOf(delayed.eventId)).toBe("pending");
    expect((await queue.getJob(delayed.jobId))?.attemptsMade).toBe(0);
    expect(events).not.toHaveBeenCalled();
    const job = await queue.getJob(delayed.jobId);
    if (!job) throw new Error("The delayed job must still exist");
    await job.promote();
    ready.resume();
    await vi.waitFor(async () => expect(await stateOf(delayed.eventId)).toBe("dispatched"));
    await ready.pause();
    expect(events).toHaveBeenCalledTimes(1);

    const expired = await enqueue(true);
    degraded.resume();
    await vi.waitFor(async () => expect(await stateOf(expired.eventId)).toBe("undelivered"));
    await degraded.pause();

    const previouslyDelayed = await enqueue();
    await claimOnce(previouslyDelayed.jobId);
    await r.db
      .updateTable("trigger_events")
      .set({ created_at: sql<Date>`now() - interval '2 minutes'` })
      .where("id", "=", previouslyDelayed.eventId)
      .execute();
    const overdue = await queue.getJob(previouslyDelayed.jobId);
    if (!overdue) throw new Error("The overdue job must still exist");
    await overdue.promote();
    ready.resume();
    await vi.waitFor(async () =>
      expect(await stateOf(previouslyDelayed.eventId)).toBe("undelivered"),
    );
    await ready.pause();

    const settleDelayedOnB = async (jobId: string, eventId: string) => {
      const job = await queue.getJob(jobId);
      if (!job) throw new Error("The delayed job must still exist");
      await job.promote();
      ready.resume();
      await vi.waitFor(async () => expect(await stateOf(eventId)).toBe("undelivered"));
      await ready.pause();
    };
    const setOrgEnabled = (enabled: boolean) =>
      r.db
        .updateTable("component_org_switches")
        .set({ enabled })
        .where("kind", "=", "extension")
        .where("component_id", "=", name)
        .where("org_id", "=", r.orgId)
        .execute();
    const orgOff = await enqueue();
    await claimOnce(orgOff.jobId);
    await setOrgEnabled(false);
    await settleDelayedOnB(orgOff.jobId, orgOff.eventId);
    await setOrgEnabled(true);

    const pluginOff = await enqueue();
    await claimOnce(pluginOff.jobId);
    const setInstallEnabled = (enabled: boolean) =>
      r.db
        .updateTable("extension_installs")
        .set({ desired_state: enabled ? "enabled" : "disabled" })
        .where("name", "=", name)
        .execute();
    const lifecycleA = appA.get(ExtensionLifecycle);
    await setInstallEnabled(false);
    // Exercise a periodic reconciliation during the disabled window. A loses its refusal.
    await lifecycleA.reconcile("periodic");
    await settleDelayedOnB(pluginOff.jobId, pluginOff.eventId);
    await setInstallEnabled(true);

    supervisor.byEngine.set("http://127.0.0.1:2", false);
    // A claims the next event. Both hosts being unloaded is insufficient evidence that
    // A has recorded a fresh isolation refusal for the re-enabled install.
    await lifecycleA.reconcile("periodic");
    await appB.get(ExtensionLifecycle).reconcile("periodic");
    expect(await appA.get(ReplicaStatusStore).isolationRefusal(name)).toBeDefined();
    expect(r.hosts.every((host) => host.current(name) === undefined)).toBe(true);
    const allDegraded = await enqueue();
    await claimOnce(allDegraded.jobId);
    expect((await queue.getJob(allDegraded.jobId))?.attemptsMade).toBe(0);
    expect(await stateOf(allDegraded.eventId)).toBe("pending");
    await r.db
      .updateTable("trigger_events")
      .set({ created_at: sql<Date>`now() - interval '2 minutes'` })
      .where("id", "=", allDegraded.eventId)
      .execute();
    await settleDelayedOnB(allDegraded.jobId, allDegraded.eventId);

    // From here the test edits replica A's own rows (its status reason, package, heartbeats and
    // isolation heartbeat). A's convergence writes them back (a periodic reconcile restores
    // isolation_unavailable), so a convergence between an edit and the dispatch read would undo
    // it. Finish the one in flight, then stop A's lifecycle: nothing on A rewrites them any more
    await lifecycleA.reconcile("periodic");
    await lifecycleA.stop();
    const local = (
      await r.db
        .selectFrom("extension_replica_status")
        .select("replica_id")
        .where("plugin", "=", name)
        .where("reason", "=", ISOLATION_UNAVAILABLE)
        .where("replica_id", "=", appA.get(ReplicaStatusStore).replicaId)
        .executeTakeFirstOrThrow()
    ).replica_id;
    const setLocalReason = (reason: string) =>
      r.db
        .updateTable("extension_replica_status")
        .set({ reason })
        .where("plugin", "=", name)
        .where("replica_id", "=", local)
        .execute();
    const settleWithoutDelay = async () => {
      const event = await enqueue();
      degraded.resume();
      await vi.waitFor(async () => expect(await stateOf(event.eventId)).toBe("undelivered"));
      await degraded.pause();
    };
    await setLocalReason("config");
    await settleWithoutDelay();
    await setLocalReason(ISOLATION_UNAVAILABLE);

    const install = await r.db
      .selectFrom("extension_installs")
      .select("sha256")
      .where("name", "=", name)
      .executeTakeFirstOrThrow();
    const localStatus = () =>
      r.db
        .updateTable("extension_replica_status")
        .where("replica_id", "=", local)
        .where("plugin", "=", name);
    // The refusal is from another package with the same advertised version.
    await localStatus()
      .set({ sha256: "0".repeat(64) })
      .execute();
    await settleWithoutDelay();
    await localStatus()
      .set({ sha256: install.sha256, heartbeat_at: new Date(0) })
      .execute();
    await settleWithoutDelay();
    await localStatus().set({ heartbeat_at: sql<Date>`now()` }).execute();

    const localIsolation = () =>
      r.db.updateTable("extension_replica_isolation").where("replica_id", "=", local);
    await localIsolation()
      .set({ heartbeat_at: new Date(0) })
      .execute();
    await settleWithoutDelay();
    await localIsolation().set({ heartbeat_at: sql<Date>`now()` }).execute();

    const revision = await r.db
      .selectFrom("extension_packages")
      .select(["version", "sha512"])
      .where("name", "=", name)
      .executeTakeFirstOrThrow();
    const { sha512, version } = revision;
    if (!sha512) throw new Error("The archive digest must be recorded");
    await asPlatform("revoke the isolated source's grant", () =>
      appA.get(ExtensionRevisionGrants).revoke({ plugin: name, version, sha512 }, null),
    );
    await settleWithoutDelay();
    expect(events).toHaveBeenCalledTimes(1);
  } finally {
    await r.close();
  }
});

it("expands a host service schema under review intent without starting the target", async () => {
  const name = "host-stage";
  const a = await pluginTgz({
    manifest: { name, version: "1.0.0" },
    extension: { entry: "export default {}" },
  });
  const r = await startIsolatedReplicas({ readiness: [true], name, bytes: a });
  try {
    const app = r.apps[0],
      host = r.hosts[0];
    if (!app || !host) throw new Error("Missing source replica");
    await app.get(ExtensionLifecycle).stop();
    const grants = app.get(ExtensionRevisionGrants);
    const attempts = app.get(InstallAttempts);
    const previous = {
      plugin: name,
      version: "1.0.0",
      sha512: createHash("sha512").update(a).digest("hex"),
    };
    await asPlatform("promote the serving revision", () => grants.promote(previous));
    const old = host.current(name);
    expect(old?.version).toBe("1.0.0");
    const reviewer = (
      await accountsFor(r.db).createLocal({
        login: "stage-reviewer",
        password: PW,
        displayName: "Reviewer",
        superAdmin: true,
      })
    ).id;
    const ddl = "CREATE TABLE IF NOT EXISTS echo_state (id bigint PRIMARY KEY);";
    const version = "2.0.0";
    const bytes = await pluginTgz({
      manifest: { name, version },
      extension: {
        manifest: {
          tables: ["echo_state"],
          permissions: { deviceAccess: { services: ["echo"], hostServices: ["echo"] } },
        },
        section: { migrations: "./migrations" },
      },
      files: { "migrations/0001_echo.sql": ddl },
    });
    const pkg = await readExtensionPackage(bytes, {
      maxBytes: 64 * 1024 * 1024,
      hostSdkVersion: SDK_VERSION,
    });
    const revision = {
      plugin: name,
      version,
      sha512: createHash("sha512").update(bytes).digest("hex"),
    };
    const set = permissionSetOfPackage(pkg);
    const review = buildRevisionReview({
      revision,
      pkg,
      set,
      host: "available",
      approvalScope: { mode: "all" },
      publisher: { evidence: "none" },
    });
    expect(review.acknowledge).toEqual(["device"]);
    const { sha256 } = await asPlatform("store the reviewed target", () =>
      app.get(ExtensionInstalls).ingest(null, bytes, { source: "file", ref: "host-stage" }),
    );
    const source = await r.db
      .selectFrom("extension_installs")
      .selectAll()
      .where("name", "=", name)
      .executeTakeFirstOrThrow();
    const permit = await app.get(TransactionHost).run(async () =>
      attempts.prepare({
        plugin: name,
        previousSha: source.sha256,
        sha256,
        installGeneration: source.install_generation,
        permissions: set,
        configHash: await attempts.configHash(name),
        drainSeconds: 30,
        reviewer,
        review,
        ack: { reviewHash: review.hash, realms: ["device"] },
      }),
    );
    const starts = vi.spyOn(DeviceAccessService.prototype, "ensureHostService");
    const dir = await mkdtemp(join(r.root, "expand-"));
    await writeFile(join(dir, "0001_echo.sql"), ddl);
    const identity = app.get(ConfiguredExtensionDbIdentity);
    const migration = {
      ...(await reviewedMigrationDir(dir)),
      hostServices: migrationHostServices(pkg.section),
    };
    expect(migration.hostServices).toEqual(["echo"]);
    expect(
      await ensureMigrated(
        {
          db: r.db,
          dbUrl: r.dbUrl,
          extensionDb: () => identity.resolve(name),
          bus: { publish: async () => {} },
        },
        name,
        sha256,
        migration,
        permit,
      ),
    ).toBe("migrated");
    const attempt = await r.db
      .selectFrom("extension_install_attempts")
      .selectAll()
      .select(sql<number>`extract(epoch from (expires_at-clock_timestamp()))*1000`.as("remaining"))
      .where("id", "=", permit.attemptId)
      .executeTakeFirstOrThrow();
    expect(attempt.migrated_at).not.toBeNull();
    expect(attempt.review_intent?.realms).toEqual({
      device: ["permissions.deviceaccess.host:echo"],
    });
    expect(await grants.live(revision)).toBeUndefined();
    // Keep the adapter stub below the real isolated admission gate. No engine runs here.
    const stub = vi.mocked(isolatedRevision);
    const ready = stub.getMockImplementation();
    if (!ready) throw new Error("Missing sandbox adapter");
    stub.mockImplementation(async (options) => {
      assertIsolatedSection(options.section, options.grant);
      return ready(options);
    });
    const count = r.served.length;
    const stage = host.stageInstall({ ...attempt, section: pkg.section }, false);
    const refusal = await stage.then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(stub.mock.calls.at(-1)?.[0].grant?.deviceFullAccess).not.toBe(true);
    expect(refusal).toBeInstanceOf(Error);
    expect((refusal as Error).message).toMatch(/requires trusted execution/);
    expect(host.current(name)).toBe(old);
    expect(r.served).toHaveLength(count);
    expect(starts).not.toHaveBeenCalled();
    // A new approval invalidates the old warm permit. Hand the approved target to normal convergence.
    await attempts.abort(name, permit.attemptId);
    await r.grant(bytes);
    await r.db
      .updateTable("extension_installs")
      .set({ sha256, version, migrated_sha: sha256 })
      .where("name", "=", name)
      .execute();
    await asPlatform("publish the approved revision", () => grants.promote(revision));
    await host.converge();
    expect(host.current(name)?.version).toBe(version);
    expect(stub.mock.calls.at(-1)?.[0].grant?.deviceFullAccess).toBe(true);
    expect(r.served).toHaveLength(count + 1);
  } finally {
    await r.close();
  }
});
