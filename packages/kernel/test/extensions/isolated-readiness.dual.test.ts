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
import { ExtensionHost } from "../../src/extensions/host.js";
import type { LaneDemandSample } from "../../src/extensions/isolated/demand.js";
import type { IsolatedLanes, WarmLaneTarget } from "../../src/extensions/isolated/lanes.js";
import { isolatedRevision } from "../../src/extensions/isolated/revision.js";
import { ExtensionRegistry } from "../../src/extensions/registry.js";
import { asPlatform, withOrgScope } from "../../src/infra/database/org-scope.js";
import { prepareKernelDatabase } from "../../src/kernel.js";
import { createLogger } from "../../src/log.js";
import { pluginTgz } from "../helpers/plugin-packages.js";
import { gate, runConfig } from "../helpers/runs.js";

vi.mock("../../src/extensions/isolated/revision.js", { spy: true });
// the supervisor is ready on both replicas: an isolated revision is placed in a lane (a failing
// one would leave it unavailable there, plan task 1.5a)
vi.mock("../../src/extensions/isolated/sandbox.js", async (original) => ({
  ...(await original<typeof import("../../src/extensions/isolated/sandbox.js")>()),
  probeExtensionSandboxChecks: async () => ({ ok: true }),
}));

it("holds the joining replica until enabled policy groups without history are warm", async () => {
  const [postgres, redis] = await Promise.all([startTestPostgres(), startTestRedis()]);
  const root = await mkdtemp(join(tmpdir(), "capybara-isolated-warm-"));
  const raw = createDb(postgres.url, 2);
  const db = kernelDb(raw);
  const name = "warm-fixture";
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
  const resolve = ConfiguredExtensionDbIdentity.prototype.resolve;
  vi.spyOn(ConfiguredExtensionDbIdentity.prototype, "resolve").mockImplementation(async function (
    this: ConfiguredExtensionDbIdentity,
    plugin,
  ) {
    const resolved = await resolve.call(this, plugin);
    return plugin === name ? { ...resolved, dedicated: true } : resolved;
  });
  const entered = gate();
  const release = gate();
  const warmed: string[][] = [];
  vi.mocked(isolatedRevision).mockImplementation(async ({ manifest, onLanes, authorize }) => ({
    ...manifest,
    setup(ctx) {
      ctx.hooks.on("tool.preExecute", () => ({ deny: "blocked" }), { mode: "policy" });
      const lane = {
        warmTargets: () => [{ mode: "org", orgId, count: 1 }],
        startupWarmTargets: (samples: LaneDemandSample[]) =>
          samples.map((s) => ({ ...s, count: 1 })),
        prewarm: async (targets: WarmLaneTarget[]) => {
          warmed.push(targets.map((t) => t.orgId ?? ""));
          if (warmed.length === 2) {
            expect(await authorize(orgId)).toBeUndefined();
            entered.open();
            await release.promise;
          }
          return true;
        },
        warmStatus: (targets: WarmLaneTarget[]) => targets.length,
        revokeOrg: vi.fn(),
        beginDrain: vi.fn(),
        abortDraining: vi.fn(),
        activate: vi.fn(),
      };
      onLanes?.(lane as unknown as IsolatedLanes);
    },
  }));
  await prepareKernelDatabase(config.db);
  const cli = await openExtensionCli(config, log);
  try {
    await db.insertInto("orgs").values({ id: orgId, name: "Policy org", slug: "policy" }).execute();
    await asPlatform("install isolated startup fixture", async () => {
      const bytes = await pluginTgz({
        manifest: { name },
        extension: {
          manifest: {
            permissions: { hooks: ["tool.preExecute"], policyHooks: ["tool.preExecute"] },
          },
          entry: 'throw new Error("Unexpected host import")',
        },
      });
      const review = await cli.installs.ingest(null, bytes, { source: "file", ref: "warm" });
      await cli.ops.install(name, review.sha256, null);
      await grantPackageRevision(cli.app as never, bytes, {
        host: "available",
        purposes: [
          "permissions.hooks.policy:tool.preExecute",
          "permissions.hooks:tool.preExecute",
        ].map((key) => ({ key, zh: "检查工具", en: "Check tools" })),
      });
      await cli.ops.enable(name, null);
    });
    await withOrgScope(orgId, () =>
      db
        .insertInto("component_org_switches")
        .values({ org_id: orgId, kind: "extension", component_id: name, enabled: true })
        .execute(),
    );
    const start = (replica: number) =>
      startKernelApp(
        {
          ...config,
          extensionHost: { ...config.extensionHost, dir: join(root, `cache-${replica}`) },
        },
        { logger: log, env: {} },
        { signals: new EventEmitter() },
      );
    apps.push(await start(0));
    expect(isolatedRevision).toHaveBeenCalled();
    expect(warmed).toEqual([[orgId]]);
    const next = start(1).then((app) => {
      apps.push(app);
    });
    try {
      await Promise.race([entered.promise, next]);
      expect(apps).toHaveLength(1);
      expect(warmed).toEqual([[orgId], [orgId]]);
    } finally {
      release.open();
      await next;
    }
    expect(apps).toHaveLength(2);
    const [first, second] = apps;
    const old = first?.get(ExtensionRegistry).current(name);
    const sibling = second?.get(ExtensionRegistry).current(name);
    if (!first || !second || !old || !sibling) throw new Error("Missing isolated generation");
    const active = old.inflight.enter(new AbortController().signal);
    const replacement = await first.get(ExtensionHost).reload(name);
    try {
      expect(replacement.generation).toBeGreaterThan(old.generation);
      expect(active.signal.aborted).toBe(false);
      expect(() => old.inflight.enter(new AbortController().signal)).toThrow(/draining/);
      expect(second.get(ExtensionRegistry).current(name)).toBe(sibling);
    } finally {
      active.leave();
    }
    const remaining = replacement.inflight.enter(new AbortController().signal);
    const reason = new Promise<unknown>((resolve) => {
      remaining.signal.addEventListener("abort", () => resolve(remaining.signal.reason), {
        once: true,
      });
    });
    // Leave exactly the infrastructure reserve. The tracker must not use a new 30 s grace.
    await first.get(ExtensionHost).drainReplica(2000);
    expect(await reason).toMatchObject({ code: "draining" });
    remaining.leave();
    const unaffected = sibling.inflight.enter(new AbortController().signal);
    expect(unaffected.signal.aborted).toBe(false);
    unaffected.leave();
  } finally {
    await Promise.allSettled(apps.map((app) => closeKernelApp(app)));
    await cli.close();
    await raw.destroy();
    vi.restoreAllMocks();
    await Promise.all([postgres.stop(), redis.stop(), rm(root, { force: true, recursive: true })]);
  }
});
