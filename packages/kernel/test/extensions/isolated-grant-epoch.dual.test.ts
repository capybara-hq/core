import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { grantPackageRevision, startTestPostgres, startTestRedis } from "@capybara-hq/testing";
import { sql } from "kysely";
import { expect, it, vi } from "vitest";
import { closeKernelApp, startKernelApp } from "../../src/app.js";
import { ScopeWriter } from "../../src/catalog/scope-writer.js";
import { ConfiguredExtensionDbIdentity } from "../../src/db/extension-db.js";
import { kernelDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import { openExtensionCli } from "../../src/extensions/cli.js";
import { ExtensionHost } from "../../src/extensions/host.js";
import type { IsolatedInvocationGrant } from "../../src/extensions/isolated/authorization.js";
import { isolatedRevision } from "../../src/extensions/isolated/revision.js";
import { asPlatform, withOrgScope } from "../../src/infra/database/org-scope.js";
import { TransactionHost } from "../../src/infra/database/transaction-host.js";
import { prepareKernelDatabase } from "../../src/kernel.js";
import { createLogger } from "../../src/log.js";
import { pluginTgz } from "../helpers/plugin-packages.js";
import { runConfig } from "../helpers/runs.js";

vi.mock("../../src/extensions/isolated/revision.js", { spy: true });
// the supervisor is ready on both replicas: an isolated revision is placed in a lane (a failing
// one would leave it unavailable there, plan task 1.5a)
vi.mock("../../src/extensions/isolated/sandbox.js", async (original) => ({
  ...(await original<typeof import("../../src/extensions/isolated/sandbox.js")>()),
  probeExtensionSandboxChecks: async () => ({ ok: true }),
}));

it("bounds a missed revocation and an epoch outage to 5 s on the sibling, and keeps other orgs serving", async () => {
  const [postgres, redis] = await Promise.all([startTestPostgres(), startTestRedis()]);
  const root = await mkdtemp(join(tmpdir(), "capybara-isolated-revocation-"));
  const raw = createDb(postgres.url, 2);
  const db = kernelDb(raw);
  const name = "revocation-fixture";
  const orgId = randomUUID();
  const otherOrgId = randomUUID();
  const itemId = randomUUID();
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
  const callbacks: ((org: string) => Promise<string>)[] = [];
  const authorizers: ((org: string) => Promise<IsolatedInvocationGrant | undefined>)[] = [];
  const resolve = ConfiguredExtensionDbIdentity.prototype.resolve;
  vi.spyOn(ConfiguredExtensionDbIdentity.prototype, "resolve").mockImplementation(async function (
    this: ConfiguredExtensionDbIdentity,
    plugin,
  ) {
    const resolved = await resolve.call(this, plugin);
    return plugin === name ? { ...resolved, dedicated: true } : resolved;
  });
  // Substitute the sandbox adapter, keeping the real host's grant cache and scoped SQL.
  vi.mocked(isolatedRevision).mockImplementation(async ({ manifest, authorize }) => ({
    ...manifest,
    setup() {
      authorizers.push(authorize);
      callbacks.push(async (org) => {
        const grant = await authorize(org);
        if (!grant || grant.signal.aborted) throw new Error("Callback refused");
        grant.release();
        return "admitted";
      });
    },
  }));
  await prepareKernelDatabase(config.db);
  const cli = await openExtensionCli(config, log);
  try {
    await db
      .insertInto("orgs")
      .values([
        { id: orgId, name: "Revocation org", slug: "revocation" },
        { id: otherOrgId, name: "Other org", slug: "other" },
      ])
      .execute();
    await db
      .insertInto("catalog_items")
      .values({
        id: itemId,
        name,
        package_name: "@acme/plugin-revocation",
        publisher: "Acme",
        description: "Revocation fixture",
        latest_version: "1.0.0",
        policy: "allow",
        scope: "all",
        scope_version: 1,
      })
      .execute();
    await asPlatform("stage the test extension", async () => {
      const bytes = await pluginTgz({
        manifest: { name, version: "1.0.0" },
        extension: { entry: "throw new Error('Unexpected host import')" },
      });
      const review = await cli.installs.ingest(null, bytes, { source: "file", ref: "revocation" });
      await cli.ops.install(name, review.sha256, null, undefined, { catalogItemId: itemId });
      // admission reads the revision's own grant
      await grantPackageRevision(cli.app as never, bytes, { host: "available" });
      await cli.ops.enable(name, null);
    });

    for (const replica of [0, 1]) {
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
    const [first, second] = apps;
    const [firstCallback, secondCallback] = callbacks;
    if (!first || !second || !firstCallback || !secondCallback) {
      throw new Error("Both replicas must be available");
    }
    const holdOnSibling = async (org: string) => {
      const grant = await withOrgScope(
        org,
        () => authorizers[1]?.(org) ?? Promise.resolve(undefined),
      );
      if (!grant) throw new Error("The sibling refused a grant it should issue");
      return grant;
    };
    // The sibling never sees the revocation hint and runs no reconcile: only the epoch can act.
    const sibling = second.get(ExtensionHost);
    vi.spyOn(sibling, "refreshIsolatedOrgIntent").mockResolvedValue();
    vi.spyOn(sibling, "revokeIsolatedInvocations").mockImplementation(() => {});
    vi.spyOn(sibling, "revalidateIsolatedInvocations").mockResolvedValue();

    await expect(firstCallback(orgId)).resolves.toBe("admitted");
    await expect(secondCallback(orgId)).resolves.toBe("admitted");
    await expect(secondCallback(otherOrgId)).resolves.toBe("admitted");
    const inFlight = await holdOnSibling(orgId);
    const otherInFlight = await holdOnSibling(otherOrgId);

    const writer = first.get(ScopeWriter);
    const tx = first.get(TransactionHost);
    await withOrgScope(orgId, () =>
      tx.run(() => writer.setOrgSwitch({ kind: "plugin", id: itemId }, orgId, false, null)),
    );
    const committedAt = performance.now();
    await vi.waitFor(
      async () => {
        await expect(secondCallback(orgId)).rejects.toThrow("Callback refused");
        expect(inFlight.signal.aborted).toBe(true);
      },
      { timeout: 5_000, interval: 50 },
    );
    expect(performance.now() - committedAt).toBeLessThan(5_000);
    await expect(secondCallback(otherOrgId)).resolves.toBe("admitted");
    expect(otherInFlight.signal.aborted).toBe(false);
    // The hint did reach the sibling and was dropped there.
    await vi.waitFor(() => expect(sibling.refreshIsolatedOrgIntent).toHaveBeenCalled());

    // Epoch outage: an exclusive lock makes every epoch read hang. Admissions are refused and
    // in-flight calls are fenced within the bound; both recover once the epoch is readable.
    await raw.connection().execute(async (conn) => {
      await sql`BEGIN`.execute(conn);
      await sql`LOCK TABLE capybara.extension_grant_epoch IN ACCESS EXCLUSIVE MODE`.execute(conn);
      const lockedAt = performance.now();
      try {
        await vi.waitFor(
          async () => {
            // No decision is made while the epoch is unreadable: refused as unconfirmed (#2195).
            await expect(secondCallback(otherOrgId)).rejects.toMatchObject({
              code: "refused",
              reason: "epoch_unconfirmed",
            });
            expect(otherInFlight.signal.aborted).toBe(true);
          },
          { timeout: 5_000, interval: 50 },
        );
        expect(performance.now() - lockedAt).toBeLessThan(5_000);
      } finally {
        await sql`ROLLBACK`.execute(conn);
      }
    });
    await vi.waitFor(() => expect(secondCallback(otherOrgId)).resolves.toBe("admitted"));
  } finally {
    await Promise.allSettled(apps.map((app) => closeKernelApp(app)));
    await cli.close();
    await raw.destroy();
    vi.restoreAllMocks();
    await Promise.all([postgres.stop(), redis.stop(), rm(root, { force: true, recursive: true })]);
  }
});
