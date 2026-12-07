import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { grantPackageRevision, startTestPostgres, startTestRedis } from "@capybara-hq/testing";
import { expect, it, vi } from "vitest";
import { closeKernelApp, startKernelApp } from "../../src/app.js";
import { ClientBuilds } from "../../src/client/client-builds.service.js";
import { ConfiguredExtensionDbIdentity } from "../../src/db/extension-db.js";
import { kernelDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import { ExtensionAdmin } from "../../src/extensions/admin-view.js";
import { openExtensionCli } from "../../src/extensions/cli.js";
import { ExtensionHost, ISOLATION_UNAVAILABLE } from "../../src/extensions/host.js";
import { isolatedRevision } from "../../src/extensions/isolated/revision.js";
import { ExtensionLifecycle } from "../../src/extensions/lifecycle.js";
import { asPlatform, withOrgScope } from "../../src/infra/database/org-scope.js";
import { prepareKernelDatabase } from "../../src/kernel.js";
import { createLogger } from "../../src/log.js";
import { PrefixedStorage } from "../../src/storage/storage.service.js";
import { clientPlugin } from "../client/client-env.js";
import { pluginTgz } from "../helpers/plugin-packages.js";
import { runConfig } from "../helpers/runs.js";
import { MemoryObjectStore } from "../storage/memory-store.js";

vi.mock("../../src/extensions/isolated/revision.js", { spy: true });
/** Whether the next supervisor probe sees a ready supervisor. */
const supervisor = vi.hoisted(() => ({ ready: false }));
vi.mock("../../src/extensions/isolated/sandbox.js", async (original) => ({
  ...(await original<typeof import("../../src/extensions/isolated/sandbox.js")>()),
  probeExtensionSandboxChecks: async () =>
    supervisor.ready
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
  /** One entry per isolated setup that ran: a call through that generation. */
  const served: { replica: number; call: () => Promise<string> }[] = [];
  let starting = 0;
  const resolve = ConfiguredExtensionDbIdentity.prototype.resolve;
  vi.spyOn(ConfiguredExtensionDbIdentity.prototype, "resolve").mockImplementation(async function (
    this: ConfiguredExtensionDbIdentity,
    plugin,
  ) {
    const resolved = await resolve.call(this, plugin);
    return plugin === name ? { ...resolved, dedicated: true } : resolved;
  });
  vi.mocked(isolatedRevision).mockImplementation(async ({ manifest, authorize }) => ({
    ...manifest,
    setup() {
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
    await Promise.allSettled(apps.map((app) => closeKernelApp(app)));
    await cli.close();
    await raw.destroy();
    vi.restoreAllMocks();
    await Promise.all([postgres.stop(), redis.stop(), rm(root, { force: true, recursive: true })]);
  };
  await prepareKernelDatabase(config.db);
  const cli = await openExtensionCli(config, log);
  // a package with client code stores its build in object storage: an in-memory one
  const objects = new MemoryObjectStore();
  cli.app
    .get(ClientBuilds)
    .useCliStorage(new PrefixedStorage({ provider: () => objects, plugins: async () => [] }));
  /** Installs a package and grants its revision on the isolation profile (`grant` false: none). */
  const install = (bytes: Uint8Array, grant = true) =>
    asPlatform("stage the isolated extension", async () => {
      const review = await cli.installs.ingest(null, bytes, { source: "file", ref: "replica" });
      await cli.ops.install(name, review.sha256, null);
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
      supervisor.ready = ready;
      starting = replica;
      apps.push(
        await startKernelApp(
          {
            ...config,
            extensionHost: { ...config.extensionHost, dir: join(root, `cache-${replica}`) },
          },
          { logger: log, env: {} },
          { signals: new EventEmitter() },
        ),
      );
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
  return { apps, hosts, served, errors, name, install, grant, statusRows, close };
}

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
    expect(status?.status).toBe("degraded");
    // the placement record of the isolation status page: unavailable on A, isolated on B
    expect(hostA.replicaPlacements().map((e) => [e.plugin, e.placement])).toEqual([
      [r.name, "unavailable"],
    ]);
    expect(hostB.replicaPlacements().map((e) => [e.plugin, e.placement])).toEqual([
      [r.name, "isolated"],
    ]);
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

    // ready again: the next period loads it isolated again (a new isolated setup)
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
    // v2 changes its permissions and has no grant yet (no review): installed, not admitted
    const v2 = await clientPlugin({
      name,
      version: "2.0.0",
      components: [
        { id: "board", slot: "org.page" },
        { id: "panel", slot: "org.page" },
      ],
    });
    const v2Sha = await r.install(v2, false);
    await host.converge();
    // v1 keeps serving; v2 waits for its approval (never refused as a trust failure)
    expect(host.current(name)?.version).toBe("1.0.0");
    const rows = await r.statusRows();
    expect(rows).toContainEqual(
      expect.objectContaining({ sha256: v2Sha, state: "pending", reason: "approval" }),
    );
    expect(rows.some((row) => row.state === "failed")).toBe(false);
  } finally {
    await r.close();
  }
});

it("never starts an upgrade approved between its grant read and its activation in a tier the grant did not decide", async () => {
  const name = "race-upgrade";
  // v1 reads secrets (server full access, in process under its grant); v2 drops them: its
  // decision is isolated. Both modules load in process only if placed there.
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
  const v1 = await pkg("1.0.0", { secrets: true });
  const r = await startIsolatedReplicas({ readiness: [true], bytes: v1, name });
  try {
    const [host] = r.hosts as [ExtensionHost];
    expect(host.current(name)?.version).toBe("1.0.0");
    expect(r.served).toHaveLength(0);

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
    expect(r.served).toHaveLength(1);
  } finally {
    await r.close();
  }
});
