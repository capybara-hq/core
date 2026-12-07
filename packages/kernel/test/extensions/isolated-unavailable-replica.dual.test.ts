import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { grantPackageRevision, startTestPostgres, startTestRedis } from "@capybara-hq/testing";
import { expect, it, vi } from "vitest";
import { closeKernelApp, startKernelApp } from "../../src/app.js";
import { ConfiguredExtensionDbIdentity } from "../../src/db/extension-db.js";
import { kernelDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import { openExtensionCli } from "../../src/extensions/cli.js";
import { ExtensionHost, ISOLATION_UNAVAILABLE } from "../../src/extensions/host.js";
import { isolatedRevision } from "../../src/extensions/isolated/revision.js";
import { asPlatform, withOrgScope } from "../../src/infra/database/org-scope.js";
import { prepareKernelDatabase } from "../../src/kernel.js";
import { createLogger } from "../../src/log.js";
import { pluginTgz } from "../helpers/plugin-packages.js";
import { runConfig } from "../helpers/runs.js";

vi.mock("../../src/extensions/isolated/revision.js", { spy: true });
/** Whether the next supervisor probe sees a ready supervisor (one replica at a time starts). */
const supervisor = vi.hoisted(() => ({ ready: false }));
vi.mock("../../src/extensions/isolated/sandbox.js", async (original) => ({
  ...(await original<typeof import("../../src/extensions/isolated/sandbox.js")>()),
  probeExtensionSandboxChecks: async () =>
    supervisor.ready
      ? { ok: true }
      : { ok: false, check: "engine_runtime", message: "the Engine does not answer" },
}));

/**
 * One replica's isolation supervisor fails (plan task 1.5a, per-replica placement): that replica
 * alone fails closed for a revision that runs isolated (it does not serve it, reports it
 * unavailable, logs an error naming it, and never loads it in the kernel process), while the
 * replica whose supervisor is ready serves it.
 */
it("fails closed only on the replica whose supervisor fails; the other one serves", async () => {
  const [postgres, redis] = await Promise.all([startTestPostgres(), startTestRedis()]);
  const root = await mkdtemp(join(tmpdir(), "capybara-isolated-unavailable-"));
  const raw = createDb(postgres.url, 2);
  const db = kernelDb(raw);
  const name = "replica-fixture";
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
  /** The replicas whose isolated generation ran its setup (the sandbox adapter's stand-in). */
  const served: (() => Promise<string>)[] = [];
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
      served.push(async () => {
        const grant = await authorize(orgId);
        if (!grant || grant.signal.aborted) throw new Error("Call refused");
        grant.release();
        return "served";
      });
    },
  }));
  await prepareKernelDatabase(config.db);
  const cli = await openExtensionCli(config, log);
  try {
    await db
      .insertInto("orgs")
      .values({ id: orgId, name: "Replica org", slug: "replica" })
      .execute();
    await asPlatform("stage the isolated extension", async () => {
      // its module throws when imported: an in-process fallback would fail loudly
      const bytes = await pluginTgz({
        manifest: { name, version: "1.0.0" },
        extension: { entry: "throw new Error('Unexpected host import')" },
      });
      const review = await cli.installs.ingest(null, bytes, { source: "file", ref: "replica" });
      await cli.ops.install(name, review.sha256, null);
      // reviewed on a host with isolation: nothing forces full access, it runs isolated
      await grantPackageRevision(cli.app as never, bytes, { host: "available" });
      await cli.ops.enable(name, null);
    });
    await withOrgScope(orgId, () =>
      db
        .insertInto("component_org_switches")
        .values({ org_id: orgId, kind: "extension", component_id: name, enabled: true })
        .execute(),
    );

    // replica A starts while its supervisor fails, replica B once its supervisor is ready
    for (const ready of [false, true]) {
      supervisor.ready = ready;
      apps.push(
        await startKernelApp(
          {
            ...config,
            extensionHost: {
              ...config.extensionHost,
              dir: join(root, `cache-${ready ? "b" : "a"}`),
            },
          },
          { logger: log, env: {} },
          { signals: new EventEmitter() },
        ),
      );
    }
    const [a, b] = apps;
    if (!a || !b) throw new Error("Both replicas start");
    const [hostA, hostB] = [a.get(ExtensionHost), b.get(ExtensionHost)];

    // B serves it isolated: a call through its isolated generation succeeds
    expect(hostB.current(name)).toBeDefined();
    expect(served).toHaveLength(1);
    await expect(served[0]?.()).resolves.toBe("served");

    // A refuses it: nothing loaded, no in-process fallback (the module was never imported in the
    // kernel and no second isolated setup ran), an error log names the plugin
    expect(hostA.current(name)).toBeUndefined();
    expect(vi.mocked(isolatedRevision)).toHaveBeenCalledTimes(1);
    expect(errors).toContainEqual(
      expect.objectContaining({
        msg: "isolation supervisor failing: this replica does not serve an extension that runs isolated",
        plugin: name,
      }),
    );
    // the replica status: A reports it unavailable and serves nothing (org admission and
    // dispatch route its work to B); B serves it
    const rows = await db
      .selectFrom("extension_replica_status")
      .select(["state", "reason", "serving_sha256"])
      .where("plugin", "=", name)
      .orderBy("state")
      .execute();
    expect(rows).toEqual([
      expect.objectContaining({ state: "loaded", serving_sha256: expect.any(String) }),
      { state: "pending", reason: ISOLATION_UNAVAILABLE, serving_sha256: null },
    ]);
    // the placement record of the isolation status page: unavailable on A, isolated on B
    expect(hostA.shadowExecutions().map((e) => [e.plugin, e.would])).toEqual([
      [name, "unavailable"],
    ]);
    expect(hostB.shadowExecutions().map((e) => [e.plugin, e.would])).toEqual([[name, "isolated"]]);
  } finally {
    supervisor.ready = false;
    await Promise.allSettled(apps.map((app) => closeKernelApp(app)));
    await cli.close();
    await raw.destroy();
    vi.restoreAllMocks();
    await Promise.all([postgres.stop(), redis.stop(), rm(root, { force: true, recursive: true })]);
  }
});
