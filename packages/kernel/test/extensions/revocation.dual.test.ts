import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  defineExtension,
  type ExtensionContext,
  permissionKeys,
  staticManifestOf,
} from "@capybara-hq/plugin-sdk";
import { startTestPostgres, startTestRedis } from "@capybara-hq/testing";
import { sql } from "kysely";
import { expect, it, vi } from "vitest";
import { closeKernelApp, KERNEL_FIXTURE_TRUST, startKernelApp } from "../../src/app.js";
import { kernelDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import { writeSnapshot } from "../../src/extensions/approvals.js";
import { openExtensionCli } from "../../src/extensions/cli.js";
import { ExtensionHost } from "../../src/extensions/host.js";
import { ExtensionRevisionGrants } from "../../src/extensions/revision-grants.js";
import { ExtensionRevocations } from "../../src/extensions/revocation.js";
import { asPlatform } from "../../src/infra/database/org-scope.js";
import { prepareKernelDatabase } from "../../src/kernel.js";
import { createLogger } from "../../src/log.js";
import { databaseHandles } from "../helpers/database.js";
import { pluginTgz } from "../helpers/plugin-packages.js";
import { runConfig } from "../helpers/runs.js";

const NAME = "revocation-dual";
const PERMISSIONS = { kv: true, bus: true, tools: ["echo"] };
const ECHO = {
  name: "echo",
  description: "Echoes its input. Test fixture only.",
  inputSchema: { type: "object" },
};

declare global {
  var __revocationCtxs: ExtensionContext[] | undefined;
}

/** An in-process extension whose setup hands its ctx to the test (one per replica). */
async function fixture(): Promise<Uint8Array> {
  const real = defineExtension({
    name: NAME,
    version: "1.0.0",
    sdk: "^0.1.0-rc.0",
    provides: [],
    permissions: PERMISSIONS,
    setup() {},
  });
  const entry = `import { defineExtension } from "@capybara-hq/plugin-sdk";
export default defineExtension({
  name: ${JSON.stringify(NAME)},
  version: "1.0.0",
  sdk: "^0.1.0-rc.0",
  provides: [],
  permissions: ${JSON.stringify(PERMISSIONS)},
  setup(ctx) {
    (globalThis.__revocationCtxs ??= []).push(ctx);
    ctx.tools.register(${JSON.stringify(ECHO)}, async () => ({ content: [{ type: "text", text: "echo" }] }));
  },
});
`;
  return pluginTgz({
    manifest: { name: NAME, version: "1.0.0" },
    extension: { manifest: staticManifestOf(real) as unknown as Record<string, unknown>, entry },
  });
}

it("bounds a revocation whose hint the sibling dropped to 5 s, withdraws a registration and keeps unaffected permissions serving", async () => {
  const [postgres, redis] = await Promise.all([startTestPostgres(), startTestRedis()]);
  const root = await mkdtemp(join(tmpdir(), "capybara-revocation-dual-"));
  const raw = createDb(postgres.url, 2);
  const db = kernelDb(raw);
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
  globalThis.__revocationCtxs = [];
  await prepareKernelDatabase(config.db);
  const cli = await openExtensionCli(config, log);
  try {
    const artifact = await fixture();
    const sha256 = createHash("sha256").update(artifact).digest("hex");
    await asPlatform("stage the revocation fixture", async () => {
      const review = await cli.installs.ingest(null, artifact, { source: "file", ref: "dual" });
      await cli.ops.install(NAME, review.sha256, null);
      // the legacy snapshot governs admission until the enforcing cutover
      await writeSnapshot(db, NAME, review.version, await cli.packageSet(review.sha256), {
        source: "auto",
      });
      await cli.ops.enable(NAME, null);
    });
    const pkg = await db
      .selectFrom("extension_packages")
      .select(["sha512", "version"])
      .where("sha256", "=", sha256)
      .executeTakeFirstOrThrow();
    if (!pkg.sha512) throw new Error("The package digest is recorded at ingest");
    const revision = { plugin: NAME, version: pkg.version, sha512: pkg.sha512 };
    const keys = permissionKeys(await cli.packageSet(sha256));
    expect(keys).toEqual(["permissions.bus", "permissions.kv", "permissions.tools:echo"]);
    const handles = databaseHandles(raw, log);
    await new ExtensionRevisionGrants(handles.db, handles.txHost).record({
      revision,
      purposes: keys.map((key) => ({ key, zh: `用途 ${key}`, en: `Purpose of ${key}` })),
      reviewHash: "review-dual",
      approvalScope: { mode: "all" },
      source: "review",
      publisher: { evidence: "none" },
      approvedBy: null,
    });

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
            [KERNEL_FIXTURE_TRUST]: { config: true, installDigests: [sha256] },
          },
          { signals: new EventEmitter() },
        ),
      );
    }
    const [first, second] = apps;
    const [, siblingCtx] = globalThis.__revocationCtxs;
    if (!first || !second || !siblingCtx) throw new Error("Both replicas load the fixture");
    const sibling = second.get(ExtensionHost);
    const echoOnSibling = () =>
      sibling.tools().some((t) => t.plugin === NAME && t.spec.name === "echo");
    // The sibling drops the fan-out hint: only the grant epoch can reach it.
    const dropped = vi.spyOn(sibling, "fenceRevocation").mockResolvedValue();

    await expect(siblingCtx.kv.set("k", "v", { ttlSeconds: 60 })).resolves.toBeUndefined();
    await expect(siblingCtx.bus.publish("revocation", {})).resolves.toBeUndefined();
    expect(echoOnSibling()).toBe(true);

    const epoch = async () =>
      BigInt(
        (
          await sql<{
            epoch: string;
          }>`SELECT epoch::text AS epoch FROM capybara.extension_grant_epoch`.execute(raw)
        ).rows[0]?.epoch ?? "0",
      );
    const before = await epoch();
    const revocations = first.get(ExtensionRevocations);
    const partial = await revocations.revokeKeys(revision, ["permissions.kv"], {
      accountId: null,
      reason: "dual-replica test",
    });
    const committedAt = performance.now();
    expect(await epoch()).toBe(before + 1n);
    expect(partial.grant.state).toBe("partially_revoked");
    await vi.waitFor(
      () =>
        expect(siblingCtx.kv.get("k")).rejects.toMatchObject({ name: "ExtensionPermissionError" }),
      { timeout: 5_000, interval: 50 },
    );
    expect(performance.now() - committedAt).toBeLessThan(5_000);
    // unaffected permissions keep serving
    await expect(siblingCtx.bus.publish("revocation", {})).resolves.toBeUndefined();
    expect(echoOnSibling()).toBe(true);

    // a registration key: the sibling withdraws the tool, the rest stays as it was
    await revocations.revokeKeys(revision, ["permissions.tools:echo"], { accountId: null });
    const withdrawnAt = performance.now();
    await vi.waitFor(() => expect(echoOnSibling()).toBe(false), { timeout: 5_000, interval: 50 });
    expect(performance.now() - withdrawnAt).toBeLessThan(5_000);
    await expect(siblingCtx.bus.publish("revocation", {})).resolves.toBeUndefined();
    await expect(siblingCtx.kv.get("k")).rejects.toMatchObject({
      name: "ExtensionPermissionError",
    });
    expect(await revocations.view(revision)).toMatchObject({
      state: "partially_revoked",
      withdrawn: ["permissions.kv", "permissions.tools:echo"],
      serving: ["permissions.bus"],
    });
    // the hints did reach the sibling and were dropped there
    await vi.waitFor(() => expect(dropped).toHaveBeenCalledWith(NAME));
  } finally {
    await Promise.allSettled(apps.map((app) => closeKernelApp(app)));
    await cli.close();
    await raw.destroy();
    vi.restoreAllMocks();
    globalThis.__revocationCtxs = undefined;
    await Promise.all([postgres.stop(), redis.stop(), rm(root, { force: true, recursive: true })]);
  }
});
