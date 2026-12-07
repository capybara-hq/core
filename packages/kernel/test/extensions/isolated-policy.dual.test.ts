import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { defineExtension, staticManifestOf } from "@capybara-hq/plugin-sdk";
import { grantPackageRevision, startTestPostgres, startTestRedis } from "@capybara-hq/testing";
import { sql } from "kysely";
import { expect, it, vi } from "vitest";
import { closeKernelApp, KERNEL_FIXTURE_TRUST, startKernelApp } from "../../src/app.js";
import { kernelDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import { ExtensionAdminOps } from "../../src/extensions/admin-ops.js";
import { ExtensionBlobs } from "../../src/extensions/blobs.js";
import { openExtensionCli } from "../../src/extensions/cli.js";
import { ExtensionHost } from "../../src/extensions/host.js";
import { IsolatedExtensionQuota, IsolatedLanes } from "../../src/extensions/isolated/lanes.js";
import { IsolatedRpcPeer } from "../../src/extensions/isolated/rpc.js";
import { startExtensionSandbox } from "../../src/extensions/isolated/sandbox.js";
import { asPlatform, withOrgScope } from "../../src/infra/database/org-scope.js";
import { KernelEvents } from "../../src/infra/events/kernel-events.js";
import { prepareKernelDatabase } from "../../src/kernel.js";
import { createLogger } from "../../src/log.js";
import { lifePkg } from "../helpers/plugin-packages.js";
import { runConfig } from "../helpers/runs.js";

vi.mock("../../src/extensions/isolated/sandbox.js", { spy: true });

it("both replicas enforce an approved policy through startup, reclassification and disablement", async () => {
  const [postgres, redis] = await Promise.all([startTestPostgres(), startTestRedis()]);
  const root = await mkdtemp(join(tmpdir(), "capybara-policy-dual-"));
  const raw = createDb(postgres.url, 2);
  const db = kernelDb(raw);
  const name = "reclassified-policy";
  const orgId = "78a6ab1b-d22a-4358-b9c1-619e0064c464";
  const log = createLogger("error");
  const config = runConfig(
    { pg: postgres.url, redis: redis.url },
    {
      extensions: [],
      extensionPermissions: { autoApprove: false },
      extensionHost: { dir: join(root, "cache") },
      roles: ["api"],
    },
  );
  const apps: Awaited<ReturnType<typeof startKernelApp>>[] = [];
  const lanes: IsolatedLanes[] = [];
  await prepareKernelDatabase(config.db);
  const cli = await openExtensionCli(config, log);
  try {
    const trusted = await lifePkg({ name, version: "1.0.0", policy: true });
    const isolated = await lifePkg({ name, version: "2.0.0", policy: true });
    const install = async (artifact: Uint8Array) =>
      asPlatform("test deployment policy installs", async () => {
        const review = await cli.installs.ingest(null, artifact, { source: "file", ref: "policy" });
        await cli.ops.install(name, review.sha256, null);
        // admission reads the revision's own grant
        await grantPackageRevision(cli.app as never, artifact, { host: "not_configured" });
      });
    await install(isolated);
    // Enabling an untrusted policy revision is refused at enable time; set desired_state directly
    // to exercise replica startup fail-closed against an already-enabled reclassified row.
    await expect(
      asPlatform("refuse enabling isolated policy revision", () => cli.ops.enable(name, null)),
    ).rejects.toMatchObject({ code: "extension.admission_refused", status: 409 });
    await db
      .updateTable("extension_installs")
      .set({ desired_state: "enabled", enabled_at: sql<Date>`now()` as unknown as Date })
      .where("name", "=", name)
      .execute();
    await db.insertInto("orgs").values({ id: orgId, name: "Policy org", slug: "policy" }).execute();
    await withOrgScope(orgId, () =>
      db
        .insertInto("component_org_switches")
        .values({ org_id: orgId, kind: "extension", component_id: name, enabled: true })
        .execute(),
    );
    const digest = createHash("sha256").update(trusted).digest("hex");
    for (const replica of [0, 1]) {
      apps.push(
        await startKernelApp(
          {
            ...config,
            extensionHost: { ...config.extensionHost, dir: join(root, `cache-${replica}`) },
          },
          {
            logger: log,
            env: {},
            [KERNEL_FIXTURE_TRUST]: { config: true, installDigests: [digest] },
          },
          { signals: new EventEmitter() },
        ),
      );
    }
    const hosts = apps.map((app) => app.get(ExtensionHost));
    const outcomes = () =>
      Promise.all(
        hosts.map((host) =>
          withOrgScope(orgId, () =>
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
                input: { deny: true },
              },
              new AbortController().signal,
            ),
          ),
        ),
      );
    const converge = () => Promise.all(hosts.map((host) => host.converge()));
    const assertUnavailable = async () => {
      for (const result of await outcomes()) {
        expect(result).toMatchObject({ allowed: false, plugin: name, notLoaded: true });
      }
    };
    await assertUnavailable();
    await asPlatform("start from a disabled policy upgrade", () => cli.ops.disable(name, null));
    await converge();
    expect(await outcomes()).toEqual([{ allowed: true }, { allowed: true }]);
    await install(trusted);
    let resumeSync!: () => void;
    const ready = new Promise<void>((resolve) => {
      resumeSync = resolve;
    });
    const sync = apps.map((app) => {
      const blobs = app.get(ExtensionBlobs);
      const original = blobs.get.bind(blobs);
      return vi.spyOn(blobs, "get").mockImplementation(async (revision) => {
        await ready;
        return original(revision);
      });
    });
    const firstReplica = apps[0];
    if (!firstReplica) throw new Error("Expected first replica");
    // `enable` commits `desired_state = "enabled"` before its post-commit admin view reads blobs
    // (which shares `firstReplica`'s spied `ExtensionBlobs`); wait for the commit before converging
    // both replicas, then resume `ready` so both `enabling` and `warming` complete together.
    const enabling = asPlatform("enable policy while replicas load it", () =>
      firstReplica.get(ExtensionAdminOps).enable(name, null),
    );
    let warming: Promise<unknown> | undefined;
    try {
      await vi.waitFor(
        async () => {
          const row = await db
            .selectFrom("extension_installs")
            .select("desired_state")
            .where("name", "=", name)
            .executeTakeFirst();
          expect(row?.desired_state).toBe("enabled");
        },
        { timeout: 10_000 },
      );
      warming = converge();
      await vi.waitFor(
        () => {
          expect(sync[0]?.mock.calls.length ?? 0).toBeGreaterThanOrEqual(2);
          expect(sync[1]).toHaveBeenCalled();
        },
        { timeout: 10_000 },
      );
      await assertUnavailable();
    } finally {
      resumeSync();
      await Promise.all([enabling, warming]);
      for (const call of sync) call.mockRestore();
    }
    for (const result of await outcomes()) {
      expect(result).toMatchObject({ allowed: false, plugin: name, cause: "deny" });
    }
    const isolatedSha = createHash("sha256").update(isolated).digest("hex");
    // Advancing a serving policy extension to a revision the host refuses in the isolated tier is
    // refused at install time (#1504); update the install row directly to simulate live
    // reclassification of the serving revision so both replicas converge and fail closed.
    await expect(
      asPlatform("refuse advancing serving policy to isolated revision", () =>
        cli.ops.install(name, isolatedSha, null),
      ),
    ).rejects.toMatchObject({ code: "extension.admission_refused", status: 409 });
    await db
      .updateTable("extension_installs")
      .set({ sha256: isolatedSha, version: "2.0.0" })
      .where("name", "=", name)
      .execute();
    await converge();
    await assertUnavailable();

    // Substitute only the private attachment. A live handle from one replica is invalid on
    // the other replica's pipe even while both invocations and the required policy are active.
    const handles: string[] = [];
    let release!: () => void;
    const paired = new Promise<void>((resolve) => {
      release = resolve;
    });
    const staticManifest = staticManifestOf(
      defineExtension({ name, version: "1.0.0", sdk: "*", provides: [], setup() {} }),
    );
    vi.mocked(startExtensionSandbox).mockImplementation(async () => {
      const input = new PassThrough();
      const output = new PassThrough();
      const stderr = new PassThrough();
      let exit!: () => void;
      const exited = new Promise<void>((resolve) => {
        exit = resolve;
      });
      const peer = new IsolatedRpcPeer(input, output, {
        onClose: () => exit(),
        async handle(method, payload) {
          if (method === "initialize") {
            return {
              nonce: (payload as { nonce: string }).nonce,
              manifest: staticManifest,
              callbacks: [],
            };
          }
          const { invocation } = payload as { invocation: string };
          handles.push(invocation);
          if (handles.length === 2) release();
          await paired;
          const other = handles.find((handle) => handle !== invocation);
          await expect(
            peer.call("broker.kv.get", { invocation: other, args: ["x"] }),
          ).rejects.toMatchObject({ code: "refused" });
          return peer.call("broker.kv.get", { invocation, args: ["x"] });
        },
      });
      return { input, output, stderr, exited, close: async () => peer.close() };
    });
    for (const _host of hosts) {
      const lane = new IsolatedLanes({
        sandbox: { engineUrl: "http://engine-proxy", image: "test", packageRoot: root },
        entry: "index.mjs",
        manifest: staticManifest,
        credential: {
          login: "unused",
          url: "postgresql:///db",
          database: "db",
          source: {
            current: () => {
              throw new Error("Deployment lanes open no database gate");
            },
            recover: async () => undefined,
          },
        },
        socketDir: root,
        rls: "enforce",
        revision: digest,
        signal: new AbortController().signal,
        quota: new IsolatedExtensionQuota(),
        cleanupFault: () => {},
        broker: async () => "admitted",
      });
      lanes.push(lane);
      await lane.register();
    }
    expect(
      await Promise.all(
        lanes.map((lane) => lane.invoke("check", [], { mode: "deployment", role: "api" })),
      ),
    ).toEqual(["admitted", "admitted"]);
    const [first] = apps;
    const [, second] = hosts;
    if (!first || !second) throw new Error("Both replicas must be available");
    const remoteRevocation = vi.spyOn(second, "revokeIsolatedInvocations");
    await first.get(KernelEvents).emit("extension.org-disabled", { orgId, plugin: name });
    await vi.waitFor(() => {
      expect(remoteRevocation).toHaveBeenCalledWith({ orgId, plugin: name });
    });
    remoteRevocation.mockRestore();
    await assertUnavailable();
    await asPlatform("test policy revocation", () => cli.ops.disable(name, null));
    await converge();
    expect(await outcomes()).toEqual([{ allowed: true }, { allowed: true }]);
  } finally {
    await Promise.allSettled(lanes.map((lane) => lane.close()));
    await Promise.allSettled(apps.map((app) => closeKernelApp(app)));
    await cli.close();
    await raw.destroy();
    vi.restoreAllMocks();
    await Promise.all([postgres.stop(), redis.stop(), rm(root, { force: true, recursive: true })]);
  }
});
