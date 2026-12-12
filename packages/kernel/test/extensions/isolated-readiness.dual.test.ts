import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { grantPackageRevision, startTestPostgres, startTestRedis } from "@capybara-hq/testing";
import { expect, it, vi } from "vitest";
import { closeKernelApp, startKernelApp } from "../../src/app.js";
import * as busModule from "../../src/ctx/bus.js";
import { ConfiguredExtensionDbIdentity } from "../../src/db/extension-db.js";
import { kernelDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import { openExtensionCli } from "../../src/extensions/cli.js";
import { ExtensionHost } from "../../src/extensions/host.js";
import * as authorization from "../../src/extensions/isolated/authorization.js";
import { NodeBudgetReader } from "../../src/extensions/isolated/node-budget.js";
import { isolatedRevision } from "../../src/extensions/isolated/revision.js";
import { IsolatedRpcPeer } from "../../src/extensions/isolated/rpc.js";
import { startExtensionSandbox } from "../../src/extensions/isolated/sandbox.js";
import { ExtensionRegistry } from "../../src/extensions/registry.js";
import { asPlatform, withOrgScope } from "../../src/infra/database/org-scope.js";
import { ReplicaPresence } from "../../src/infra/presence/replica-presence.js";
import { prepareKernelDatabase } from "../../src/kernel.js";
import { KernelLifecycle } from "../../src/lifecycle/kernel-lifecycle.js";
import { createLogger } from "../../src/log.js";
import { GatewayRole } from "../../src/roles/gateway-role.js";
import { WorkerRole } from "../../src/roles/worker-role.js";
import { pluginTgz } from "../helpers/plugin-packages.js";
import { gate, runConfig, waitFor } from "../helpers/runs.js";

vi.mock("../../src/extensions/isolated/revision.js", { spy: true });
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
      socket: "/gate/.s.PGSQL.5432",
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
      roles: ["api", "worker", "gateway"],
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
  const warmed: string[] = [];
  const withdrawn = randomUUID();
  const disabled = randomUUID(),
    deleted = randomUUID(),
    ungranted = randomUUID();
  const transitions: boolean[] = [];
  const read = authorization.readIsolatedGrant;
  vi.spyOn(authorization, "readIsolatedGrant").mockImplementation(async (dbHandle, grant) => {
    const allowed = await read(dbHandle, grant);
    if (grant.orgId === withdrawn) {
      transitions.push(allowed);
      if (allowed)
        await withOrgScope(withdrawn, () =>
          db
            .updateTable("component_org_switches")
            .set({ enabled: false })
            .where("org_id", "=", withdrawn)
            .where("component_id", "=", name)
            .execute(),
        );
    }
    return allowed;
  });
  const starts = [
    vi.spyOn(WorkerRole.prototype, "start"),
    vi.spyOn(GatewayRole.prototype, "start"),
    vi.spyOn(ReplicaPresence.prototype, "start"),
    vi.spyOn(KernelLifecycle.prototype, "listen"),
  ];
  const url = new URL(postgres.url);
  const { resolveUpstreamTarget } = await import(
    "../../src/extensions/isolated/pg-upstream-target.js"
  );
  vi.mocked(resolveUpstreamTarget).mockResolvedValue({
    kind: "tcp",
    host: url.hostname,
    port: Number(url.port),
    tls: false,
  });
  vi.spyOn(NodeBudgetReader.prototype, "admits").mockReturnValue(true);
  const callbacks: ((payload: unknown) => void)[] = [];
  const originalBus = busModule.createBus;
  vi.spyOn(busModule, "createBus").mockImplementation((...args) => {
    const bus = originalBus(...args);
    return {
      ...bus,
      subscribe: async (topic, fn) => {
        if (topic === "probe") callbacks.push(fn);
        return bus.subscribe(topic, fn);
      },
    };
  });
  const deliver = async () => {
    const callback = callbacks[1];
    if (!callback) throw new Error("Missing bus subscription");
    await callback({ orgId, payload: "probe" });
  };
  const calls = vi.fn();
  let hold: ReturnType<typeof gate> | undefined;
  let called = gate();
  const cancelled = vi.fn();
  const secondPass = gate(),
    openPass = gate();
  const warm = ExtensionHost.prototype.warmBeforeServing;
  let passes = 0;
  vi.spyOn(ExtensionHost.prototype, "warmBeforeServing").mockImplementation(async function (
    this: ExtensionHost,
    stop,
  ) {
    await warm.call(this, stop);
    if (++passes === 4) {
      secondPass.open();
      await openPass.promise;
    }
  });
  vi.mocked(startExtensionSandbox).mockImplementation(async () => {
    const input = new PassThrough(),
      output = new PassThrough(),
      stderr = new PassThrough();
    const exit = gate();
    const peer = new IsolatedRpcPeer(input, output, {
      onClose: () => exit.open(),
      handle: async (method, payload, signal) => {
        if (method === "initialize") {
          const init = payload as { nonce: string; orgId?: string };
          if (init.orgId) {
            warmed.push(init.orgId);
            if (passes === 2 && init.orgId === orgId) {
              entered.open();
              await release.promise;
            }
          }
          const manifest = vi.mocked(isolatedRevision).mock.calls.at(-1)?.[0].section.manifest;
          return {
            nonce: init.nonce,
            manifest,
            callbacks: [
              { kind: "bus", topic: "probe", id: "bus:probe:0" },
              {
                kind: "hook.policy",
                mount: "tool.preExecute",
                id: "hook.policy:tool.preExecute:0",
              },
            ],
          };
        }
        if (method === "invoke") {
          calls();
          called.open();
          const wait = hold;
          if (wait)
            await Promise.race([
              wait.promise,
              new Promise<void>((resolve) =>
                signal.addEventListener("abort", () => {
                  cancelled(signal.reason);
                  resolve();
                }),
              ),
            ]);
          return { kind: "allow" };
        }
        return null;
      },
    });
    return { input, output, stderr, exited: exit.promise, close: async () => peer.close() };
  });
  const request = (host: ExtensionHost) =>
    withOrgScope(orgId, () =>
      host.hooks.run(
        "tool.preExecute",
        {
          orgId,
          accountId: "a",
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
    );
  await prepareKernelDatabase(config.db);
  const cli = await openExtensionCli(config, log);
  try {
    await db.insertInto("orgs").values({ id: orgId, name: "Policy org", slug: "policy" }).execute();
    for (const id of [disabled, deleted, ungranted, withdrawn])
      await db
        .insertInto("orgs")
        .values({ id, name: id, slug: id, deleted_at: id === deleted ? new Date() : null })
        .execute();
    await asPlatform("install isolated startup fixture", async () => {
      const bytes = await pluginTgz({
        manifest: { name },
        extension: {
          manifest: {
            permissions: {
              bus: true,
              hooks: ["tool.preExecute"],
              policyHooks: ["tool.preExecute"],
            },
          },
          entry: 'throw new Error("Unexpected host import")',
        },
      });
      const review = await cli.installs.ingest(null, bytes, { source: "file", ref: "warm" });
      await cli.ops.install(name, review.sha256, null);
      await grantPackageRevision(cli.app as never, bytes, {
        host: "available",
        approvalScope: { mode: "named", orgs: [orgId, disabled, deleted, withdrawn] },
        purposes: [
          "permissions.bus",
          "permissions.hooks.policy:tool.preExecute",
          "permissions.hooks:tool.preExecute",
        ].map((key) => ({ key, zh: "检查工具", en: "Check tools" })),
      });
      await cli.ops.enable(name, null);
      // Discovery already excludes these stale groups. Demand must pass the independent launch gate.
      await db
        .insertInto("extension_lane_demand")
        .values(
          [disabled, deleted, ungranted, withdrawn].map((org_id) => ({
            plugin: name,
            revision: review.sha256,
            mode: "org" as const,
            org_id,
            sampled_at: new Date(),
            unary_demand: 1,
            stream_demand: 0,
          })),
        )
        .execute();
    });
    for (const id of [orgId, disabled, deleted, ungranted, withdrawn])
      await withOrgScope(id, () =>
        db
          .insertInto("component_org_switches")
          .values({ org_id: id, kind: "extension", component_id: name, enabled: id !== disabled })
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
    expect(warmed).toEqual([orgId]);
    expect(transitions).toEqual([true, false]);
    const app = apps[0];
    if (!app) throw new Error("Missing first replica");
    const first = app.get(ExtensionHost);
    expect(await request(first)).toEqual({ allowed: true });
    expect(calls).toHaveBeenCalledTimes(1);
    for (const spy of starts) spy.mockClear();
    const next = start(1).then((app) => {
      apps.push(app);
    });
    try {
      await Promise.race([entered.promise, next]);
      expect(warmed).toEqual([orgId, orgId]);
      const options = vi.mocked(isolatedRevision).mock.calls.at(-1)?.[0];
      if (!options) throw new Error("Missing replica options");
      await expect(deliver()).rejects.toMatchObject({ code: "refused" });
      expect(calls).toHaveBeenCalledTimes(1);
      expect(await options.authorize(orgId)).toBeUndefined();
      for (const spy of starts) expect(spy).not.toHaveBeenCalled();
      release.open();
      await Promise.race([secondPass.promise, next]);
      for (const spy of starts) expect(spy).not.toHaveBeenCalled();
      await expect(deliver()).rejects.toMatchObject({ code: "refused" });
      expect(calls).toHaveBeenCalledTimes(1);
      expect(await options.authorize(orgId)).toBeUndefined();
    } finally {
      release.open();
      openPass.open();
      await next;
    }
    for (const spy of starts) expect(spy).toHaveBeenCalledOnce();
    const second = apps[1]?.get(ExtensionHost);
    if (!second) throw new Error("Missing second replica");
    expect(await request(second)).toEqual({ allowed: true });
    expect(calls).toHaveBeenCalledTimes(2);
    expect(warmed).toEqual([orgId, orgId]);
    // Startup and the withdrawal above advanced the epoch. A poll catching up during
    // replacement authorization must fail closed, so settle it before testing the drain.
    const { epoch } = await db
      .selectFrom("extension_grant_epoch")
      .select("epoch")
      .where("id", "=", 1)
      .executeTakeFirstOrThrow();
    await waitFor(
      async () => {
        const seen = first["grantEpoch"].fresh();
        return seen !== undefined && BigInt(seen) >= BigInt(epoch);
      },
      undefined,
      "the first replica to observe the startup grant changes",
    );
    const old = app.get(ExtensionRegistry).current(name);
    if (!old) throw new Error("Missing original generation");
    hold = gate();
    called = gate();
    const pending = request(first);
    await Promise.race([called.promise, pending]);
    expect(calls).toHaveBeenCalledTimes(3);
    const replacement = await first.reload(name);
    expect(replacement.generation).toBeGreaterThan(old.generation);
    hold.open();
    hold = undefined;
    expect(await pending).toEqual({ allowed: true });
    hold = gate();
    called = gate();
    const long = request(first);
    await Promise.race([called.promise, long]);
    expect(calls).toHaveBeenCalledTimes(4);
    await first.drainReplica(2000);
    expect(await long).toMatchObject({ allowed: false });
    expect(cancelled).toHaveBeenCalledWith(expect.objectContaining({ code: "draining" }));
    hold.open();
    hold = undefined;
    expect(await request(second)).toEqual({ allowed: true });
    await deliver();
    expect(calls).toHaveBeenCalledTimes(6);
  } finally {
    release.open();
    openPass.open();
    hold?.open();
    await Promise.allSettled(apps.map((app) => closeKernelApp(app)));
    await cli.close();
    await raw.destroy();
    vi.restoreAllMocks();
    await Promise.all([postgres.stop(), redis.stop(), rm(root, { force: true, recursive: true })]);
  }
});
