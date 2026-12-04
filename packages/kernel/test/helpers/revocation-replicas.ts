import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  defineExtension,
  type ExtensionContext,
  type ExtensionPermissionDeclarations,
  permissionKeys,
  staticManifestOf,
} from "@capybara-hq/plugin-sdk";
import { startTestPostgres, startTestRedis } from "@capybara-hq/testing";
import { sql } from "kysely";
import { vi } from "vitest";
import { closeKernelApp, KERNEL_FIXTURE_TRUST, startKernelApp } from "../../src/app.js";
import { kernelDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import { writeSnapshot } from "../../src/extensions/approvals.js";
import { openExtensionCli } from "../../src/extensions/cli.js";
import { ExtensionHost } from "../../src/extensions/host.js";
import {
  ExtensionRevisionGrants,
  fullAccessKey,
  type RevisionIdentity,
} from "../../src/extensions/revision-grants.js";
import { ExtensionRevocations } from "../../src/extensions/revocation.js";
import { REVOCATION_ENFORCEMENT } from "../../src/extensions/revocation-leases.js";
import { asPlatform, withOrgScope } from "../../src/infra/database/org-scope.js";
import { prepareKernelDatabase } from "../../src/kernel.js";
import { createLogger } from "../../src/log.js";
import type { KernelOverride } from "../../src/overrides.js";
import { databaseHandles } from "./database.js";
import { pluginTgz } from "./plugin-packages.js";
import { runConfig } from "./runs.js";

/**
 * Two replicas serving one in-process extension under a revision grant, for the revocation
 * dual-replica tests (plan task 1.3e). The sibling drops the fan-out hint, so only the grant epoch
 * reaches it. `enforce` turns on the enforcing branches through the `REVOCATION_ENFORCEMENT` seam
 * (shadow mode otherwise, as in production until plan task 1.5a).
 */

export const REVOCATION_FIXTURE = "revocation-dual";
const ORG = "6f0d7a52-5d43-4a8e-9a33-0f8b7d0e2c11";
const PERMISSIONS: ExtensionPermissionDeclarations = {
  kv: true,
  bus: true,
  lock: true,
  tools: ["echo"],
  hooks: ["tool.preExecute"],
  policyHooks: ["tool.preExecute"],
};
const ECHO = {
  name: "echo",
  description: "Echoes its input. Test fixture only.",
  inputSchema: { type: "object" },
};

declare global {
  var __revocationCtxs: ExtensionContext[] | undefined;
}

async function fixture(): Promise<Uint8Array> {
  const real = defineExtension({
    name: REVOCATION_FIXTURE,
    version: "1.0.0",
    sdk: "^0.1.0-rc.0",
    provides: [],
    permissions: PERMISSIONS,
    setup() {},
  });
  const entry = `import { defineExtension } from "@capybara-hq/plugin-sdk";
export default defineExtension({
  name: ${JSON.stringify(REVOCATION_FIXTURE)},
  version: "1.0.0",
  sdk: "^0.1.0-rc.0",
  provides: [],
  permissions: ${JSON.stringify(PERMISSIONS)},
  setup(ctx) {
    (globalThis.__revocationCtxs ??= []).push(ctx);
    ctx.tools.register(${JSON.stringify(ECHO)}, async () => ({ content: [{ type: "text", text: "echo" }] }));
    ctx.hooks.on("tool.preExecute", async () => undefined, { mode: "policy" });
  },
});
`;
  return pluginTgz({
    manifest: { name: REVOCATION_FIXTURE, version: "1.0.0" },
    extension: { manifest: staticManifestOf(real) as unknown as Record<string, unknown>, entry },
  });
}

export async function startRevocationReplicas(opts: { enforce: boolean }) {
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
  const close = async () => {
    await Promise.allSettled(apps.map((app) => closeKernelApp(app)));
    await cli.close();
    await raw.destroy();
    vi.restoreAllMocks();
    globalThis.__revocationCtxs = undefined;
    await Promise.all([postgres.stop(), redis.stop(), rm(root, { force: true, recursive: true })]);
  };
  try {
    const artifact = await fixture();
    const sha256 = createHash("sha256").update(artifact).digest("hex");
    await asPlatform("stage the revocation fixture", async () => {
      const review = await cli.installs.ingest(null, artifact, { source: "file", ref: "dual" });
      await cli.ops.install(REVOCATION_FIXTURE, review.sha256, null);
      // the legacy snapshot governs admission until the enforcing cutover
      await writeSnapshot(db, REVOCATION_FIXTURE, review.version, await cli.packageSet(sha256), {
        source: "auto",
      });
      await cli.ops.enable(REVOCATION_FIXTURE, null);
    });
    const pkg = await db
      .selectFrom("extension_packages")
      .select(["sha512", "version"])
      .where("sha256", "=", sha256)
      .executeTakeFirstOrThrow();
    if (!pkg.sha512) throw new Error("The package digest is recorded at ingest");
    const revision: RevisionIdentity = {
      plugin: REVOCATION_FIXTURE,
      version: pkg.version,
      sha512: pkg.sha512,
    };
    const keys = permissionKeys(await cli.packageSet(sha256));
    await db.insertInto("orgs").values({ id: ORG, name: "Revocation org", slug: "rev" }).execute();
    await withOrgScope(ORG, () =>
      db
        .insertInto("component_org_switches")
        .values({ org_id: ORG, kind: "extension", component_id: REVOCATION_FIXTURE, enabled: true })
        .execute(),
    );
    // The review also granted server full access, forced by the host lacking isolation.
    const handles = databaseHandles(raw, log);
    await new ExtensionRevisionGrants(handles.db, handles.txHost).record({
      revision,
      purposes: [...keys, fullAccessKey("server")].map((key) => ({
        key,
        zh: `用途 ${key}`,
        en: `Purpose of ${key}`,
      })),
      realms: { server: ["host.no-isolation"] },
      reviewHash: "review-dual",
      approvalScope: { mode: "all" },
      source: "review",
      publisher: { evidence: "none" },
      approvedBy: null,
    });

    const overrides: KernelOverride[] = opts.enforce
      ? [{ provide: REVOCATION_ENFORCEMENT, useValue: true }]
      : [];
    const ctxs: ExtensionContext[] = [];
    for (const replica of [0, 1]) {
      const loadedBefore = globalThis.__revocationCtxs.length;
      apps.push(
        await startKernelApp(
          {
            ...config,
            extensionHost: { ...config.extensionHost, dir: join(root, `cache-${replica}`) },
          },
          {
            logger: log,
            env: {},
            overrides,
            [KERNEL_FIXTURE_TRUST]: { config: true, installDigests: [sha256] },
          },
          { signals: new EventEmitter() },
        ),
      );
      // the ctx this replica's start loaded (each start loads the fixture once)
      const loaded = globalThis.__revocationCtxs.slice(loadedBefore);
      if (loaded.length !== 1 || !loaded[0])
        throw new Error(`Replica ${replica} loads the fixture once`);
      ctxs.push(loaded[0]);
    }
    const [first, second] = apps;
    const [, siblingCtx] = ctxs;
    if (!first || !second || !siblingCtx) throw new Error("Both replicas load the fixture");
    const sibling = second.get(ExtensionHost);
    const dropped = vi.spyOn(sibling, "fenceRevocation").mockResolvedValue();
    const policyOnSibling = () =>
      withOrgScope(ORG, () =>
        sibling.hooks.run(
          "tool.preExecute",
          {
            orgId: ORG,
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
      );
    const epoch = async () =>
      BigInt(
        (
          await sql<{
            epoch: string;
          }>`SELECT epoch::text AS epoch FROM capybara.extension_grant_epoch`.execute(raw)
        ).rows[0]?.epoch ?? "0",
      );
    return {
      revision,
      keys,
      redisUrl: redis.url,
      revocations: first.get(ExtensionRevocations),
      sibling,
      siblingCtx,
      dropped,
      echoOnSibling: () =>
        sibling.tools().some((t) => t.plugin === REVOCATION_FIXTURE && t.spec.name === "echo"),
      policyOnSibling,
      /** The sibling's computed decision: its lease's refused keys. */
      refusedOnSibling: () =>
        [...(sibling.revocationDecisions(REVOCATION_FIXTURE)[0]?.refused ?? [])].sort(),
      epoch,
      close,
    };
  } catch (err) {
    await close();
    throw err;
  }
}
