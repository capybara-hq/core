import { createHash, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startTestPostgres, startTestRedis } from "@capybara-hq/testing";
import { sql } from "kysely";
import { expect, it, vi } from "vitest";
import { closeKernelApp, startKernelApp } from "../../src/app.js";
import { ConfiguredExtensionDbIdentity } from "../../src/db/extension-db.js";
import { kernelDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import { openExtensionCli } from "../../src/extensions/cli.js";
import { ExtensionHost } from "../../src/extensions/host.js";
import { isolatedRevision } from "../../src/extensions/isolated/revision.js";
import { ExtensionLifecycle } from "../../src/extensions/lifecycle.js";
import {
  ExtensionRevisionGrants,
  effectiveRealms,
  fullAccessKey,
} from "../../src/extensions/revision-grants.js";
import { asPlatform, withOrgScope } from "../../src/infra/database/org-scope.js";
import { prepareKernelDatabase } from "../../src/kernel.js";
import { createLogger } from "../../src/log.js";
import { pluginTgz } from "../helpers/plugin-packages.js";
import { runConfig } from "../helpers/runs.js";

vi.mock("../../src/extensions/isolated/revision.js", { spy: true });
vi.mock("../../src/extensions/isolated/sandbox.js", async (original) => ({
  ...(await original<typeof import("../../src/extensions/isolated/sandbox.js")>()),
  probeExtensionSandboxChecks: async () => ({ ok: true }),
}));

// Two current replicas compete for retirement. The previous replica reports either no
// catalog (pre-reporting images) or an earlier catalog. Only the sandbox adapter is substituted.
it.each([
  { point: "push-provider@1", catalog: null },
  { point: "web-fetch@1", catalog: 11 },
  { point: "policy", catalog: 13 },
])("retires $point once after the old replica drains", async ({ point, catalog }) => {
  const policy = point === "policy";
  const forcing = policy
    ? "permissions.hooks.policy:tool.preExecute"
    : `execution.provider.unsupported:${point}`;
  const [postgres, redis] = await Promise.all([startTestPostgres(), startTestRedis()]);
  const root = await mkdtemp(join(tmpdir(), "capybara-isolated-point-retirement-"));
  const raw = createDb(postgres.url, 2);
  const db = kernelDb(raw);
  const name = "point-retirement";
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
  /** One entry per isolated setup that ran, with the replica it ran on. */
  const served: number[] = [];
  let starting = 0;
  const resolve = ConfiguredExtensionDbIdentity.prototype.resolve;
  vi.spyOn(ConfiguredExtensionDbIdentity.prototype, "resolve").mockImplementation(async function (
    this: ConfiguredExtensionDbIdentity,
    plugin,
  ) {
    const resolved = await resolve.call(this, plugin);
    return plugin === name ? { ...resolved, dedicated: true } : resolved;
  });
  // only the sandbox adapter is substituted: the isolated generation provides its point
  vi.mocked(isolatedRevision).mockImplementation(async ({ manifest }) => ({
    ...manifest,
    setup(ctx) {
      if (policy) ctx.hooks.on("tool.preExecute", () => ({ deny: "blocked" }), { mode: "policy" });
      else if (point === "web-fetch@1") {
        ctx.provide("web-fetch@1", {
          fetch: async () => {
            throw new Error("not invoked");
          },
        });
      } else ctx.provide("push-provider@1", { apps: () => [], send: async () => [] });
      served.push(starting);
    },
  }));
  await prepareKernelDatabase(config.db);
  const cli = await openExtensionCli(config, log);
  try {
    const bytes = await pluginTgz({
      manifest: { name, version: "1.0.0" },
      extension: {
        manifest: policy
          ? { permissions: { hooks: ["tool.preExecute"], policyHooks: ["tool.preExecute"] } }
          : ({ provides: [point] } as never),
        entry: "throw new Error('Unexpected host import')",
      },
    });
    const revision = {
      plugin: name,
      version: "1.0.0",
      sha512: createHash("sha512").update(bytes).digest("hex"),
    };
    await db.insertInto("orgs").values({ id: orgId, name: "Push org", slug: "push" }).execute();
    await asPlatform("stage the provider", async () => {
      const review = await cli.installs.ingest(null, bytes, { source: "file", ref: "push" });
      await cli.ops.install(name, review.sha256, null);
      // the grant a review before the mark recorded: server full access forced by the provider
      // contract
      await cli.app.get(ExtensionRevisionGrants).record({
        revision,
        purposes: [
          ...(policy ? [forcing, "permissions.hooks:tool.preExecute"] : [`provides:${point}`]).map(
            (key) => ({ key, zh: "提供服务", en: "Serves the point" }),
          ),
          { key: fullAccessKey("server"), zh: "完全访问", en: "Full access" },
        ],
        realms: { server: [forcing] },
        reviewHash: "review:before-the-mark",
        approvalScope: { mode: "all" },
        source: "operator_cli",
        publisher: { evidence: "pin_only" },
        approvedBy: null,
      });
      await cli.ops.enable(name, null);
    });
    await withOrgScope(orgId, () =>
      db
        .insertInto("component_org_switches")
        .values({ org_id: orgId, kind: "extension", component_id: name, enabled: true })
        .execute(),
    );
    // Model the previous image through its live isolation report.
    await sql`INSERT INTO capybara.extension_replica_isolation
      (replica_id, state, placement, heartbeat_at, catalog_version, catalog_reported_at)
      VALUES ('previous-image', 'available', '[]'::jsonb, now(), ${catalog}, now())`.execute(raw);
    for (const replica of [0, 1]) {
      starting = replica;
      apps.push(
        await startKernelApp(
          {
            ...config,
            extensionHost: {
              ...config.extensionHost,
              dir: join(root, `cache-${replica}`),
            },
          },
          { logger: log, env: {} },
          { signals: new EventEmitter() },
        ),
      );
    }
    const hosts = apps.map((app) => app.get(ExtensionHost));
    const lifecycles = apps.map((app) => app.get(ExtensionLifecycle));
    const grants = cli.app.get(ExtensionRevisionGrants);
    const statusRows = () =>
      db
        .selectFrom("extension_replica_status")
        .select(["state", "reason"])
        .where("plugin", "=", name)
        .execute();
    const audits = () =>
      db
        .selectFrom("audit_events")
        .select("detail")
        .where("target", "=", name)
        .where("action", "=", "extension.full_access_retired")
        .execute();
    const servesIsolated = async () => {
      for (const host of hosts) {
        expect(host.current(name)).toBeDefined();
        if (policy)
          expect(
            await withOrgScope(orgId, () =>
              host.hooks.run(
                "tool.preExecute",
                {
                  orgId,
                  accountId: "account",
                  agentId: "agent",
                  agentVersion: 1,
                  conversationId: "conversation",
                  runId: "run",
                  step: 1,
                  callId: "call",
                  toolKey: "echo",
                  specHash: "hash",
                  input: {},
                },
                new AbortController().signal,
              ),
            ),
          ).toMatchObject({ allowed: false, cause: "deny", reason: "blocked" });
        expect(host.replicaPlacements().find((p) => p.plugin === name)).toMatchObject({
          decision: { server: { mode: "isolated" }, fullAccess: {} },
          placement: "isolated",
        });
      }
      expect(await statusRows()).toEqual([
        expect.objectContaining({ state: "loaded" }),
        expect.objectContaining({ state: "loaded" }),
      ]);
    };

    // the mixed window: both new replicas serve it isolated, under the grant as it was
    expect(new Set(served)).toEqual(new Set([0, 1]));
    await servesIsolated();
    await Promise.all(lifecycles.map((l) => l.reconcile("periodic")));
    expect((await grants.live(revision))?.retiredForcing).toEqual({});
    if (catalog !== null) {
      // A reused ID with a fresh heartbeat but a stale catalog report cannot release the gate.
      await sql`UPDATE capybara.extension_replica_isolation SET catalog_version = 14,
        heartbeat_at = catalog_reported_at + interval '1 second'
        WHERE replica_id = 'previous-image'`.execute(raw);
      await Promise.all(lifecycles.map((l) => l.reconcile("periodic")));
    }
    const before = await grants.live(revision);
    expect(before && effectiveRealms(before).server).toEqual([forcing]);
    expect(await audits()).toHaveLength(0);

    // the previous image is gone: the next periodic convergence retires the key, exactly once
    await sql`DELETE FROM capybara.extension_replica_isolation
      WHERE replica_id = 'previous-image'`.execute(raw);
    await Promise.all(lifecycles.map((l) => l.reconcile("periodic")));
    const after = await grants.live(revision);
    if (policy) expect(after?.keys).toContain(forcing);
    expect(after?.retiredForcing).toEqual({ server: [forcing] });
    expect(after?.retiredKeys).toEqual([fullAccessKey("server")]);
    expect(after && effectiveRealms(after)).toEqual({});
    // one deployment row, whatever the race, and its copy for the org that enabled it
    const rows = await audits();
    const deployment = rows.filter((r) => !(r.detail as { via?: string }).via);
    expect(deployment).toHaveLength(1);
    expect(rows.filter((r) => (r.detail as { via?: string }).via === "platform")).toHaveLength(1);
    expect(deployment[0]?.detail).toMatchObject({
      forcingKey: forcing,
      reason: "extension point marked isolatable",
      realmRetired: true,
    });

    // both replicas keep serving it isolated; nothing waits for a review
    await Promise.all(lifecycles.map((l) => l.reconcile("periodic")));
    await servesIsolated();
    expect(await statusRows()).not.toContainEqual(expect.objectContaining({ state: "pending" }));
  } finally {
    await Promise.allSettled(apps.map((app) => closeKernelApp(app)));
    await cli.close();
    await raw.destroy();
    vi.restoreAllMocks();
    await Promise.all([postgres.stop(), redis.stop(), rm(root, { force: true, recursive: true })]);
  }
});
