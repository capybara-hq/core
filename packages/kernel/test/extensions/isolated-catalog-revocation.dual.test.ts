import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionContext } from "@capybara-hq/plugin-sdk";
import { grantPackageRevision, startTestPostgres, startTestRedis } from "@capybara-hq/testing";
import { expect, it, vi } from "vitest";
import { closeKernelApp, startKernelApp } from "../../src/app.js";
import { ScopeWriter } from "../../src/catalog/scope-writer.js";
import { ConfiguredExtensionDbIdentity } from "../../src/db/extension-db.js";
import { kernelDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import { openExtensionCli } from "../../src/extensions/cli.js";
import { readIsolatedGrant } from "../../src/extensions/isolated/authorization.js";
import { isolatedRevision } from "../../src/extensions/isolated/revision.js";
import { ISOLATED_REVOKED_TOPIC } from "../../src/extensions/lifecycle-topics.js";
import { asPlatform, withOrgScope } from "../../src/infra/database/org-scope.js";
import { TransactionHost } from "../../src/infra/database/transaction-host.js";
import { KERNEL_BUS } from "../../src/infra/tokens.js";
import { prepareKernelDatabase } from "../../src/kernel.js";
import { createLogger } from "../../src/log.js";
import { pluginTgz } from "../helpers/plugin-packages.js";
import { runConfig } from "../helpers/runs.js";

vi.mock("../../src/extensions/isolated/revision.js", { spy: true });
vi.mock("../../src/extensions/isolated/authorization.js", { spy: true });
// the supervisor is ready on both replicas: an isolated revision is placed in a lane (a failing
// one would leave it unavailable there, plan task 1.5a)
vi.mock("../../src/extensions/isolated/sandbox.js", async (original) => ({
  ...(await original<typeof import("../../src/extensions/isolated/sandbox.js")>()),
  probeExtensionSandboxChecks: async () => ({ ok: true }),
}));

it("refreshes warm isolated callbacks after catalog intent or grant membership changes", async () => {
  const [postgres, redis] = await Promise.all([startTestPostgres(), startTestRedis()]);
  const root = await mkdtemp(join(tmpdir(), "capybara-isolated-revocation-"));
  const raw = createDb(postgres.url, 2);
  const db = kernelDb(raw);
  const name = "revocation-fixture";
  const orgId = randomUUID();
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
  const callbacks: (() => Promise<string>)[] = [];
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
      callbacks.push(async () => {
        const grant = await authorize(orgId);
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
      .values({ id: orgId, name: "Revocation org", slug: "revocation" })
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
    const grant = await asPlatform("stage the test extension", async () => {
      const bytes = await pluginTgz({
        manifest: { name, version: "1.0.0" },
        extension: { entry: "throw new Error('Unexpected host import')" },
      });
      const review = await cli.installs.ingest(null, bytes, { source: "file", ref: "revocation" });
      await cli.ops.install(name, review.sha256, null, undefined, { catalogItemId: itemId });
      // admission reads the revision's own grant
      const grant = await grantPackageRevision(cli.app as never, bytes, {
        host: "available",
        approvalScope: { mode: "named", orgs: [orgId] },
      });
      await cli.ops.enable(name, null);
      return grant;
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
    const received = vi.fn();
    const unsubscribe = await second
      .get<ExtensionContext["bus"]>(KERNEL_BUS)
      .subscribe(ISOLATED_REVOKED_TOPIC, received);
    try {
      const read = vi.mocked(readIsolatedGrant);
      await expect(firstCallback()).resolves.toBe("admitted");
      await expect(secondCallback()).resolves.toBe("admitted");
      const afterFirst = read.mock.calls.length;
      expect(afterFirst).toBeGreaterThan(0);
      await expect(secondCallback()).resolves.toBe("admitted");
      expect(read).toHaveBeenCalledTimes(afterFirst);

      const writer = first.get(ScopeWriter);
      const tx = first.get(TransactionHost);
      const bus = first.get<ExtensionContext["bus"]>(KERNEL_BUS);
      const send = bus.publish.bind(bus);
      const beforePublish = vi.fn();
      const publish = vi.spyOn(bus, "publish").mockImplementation(async (topic, payload) => {
        if (topic === ISOLATED_REVOKED_TOPIC) {
          beforePublish(await firstCallback().catch((error: unknown) => error));
        }
        await send(topic, payload);
      });
      const switchOff = () =>
        writer.setOrgSwitch({ kind: "plugin", id: itemId }, orgId, false, null);
      const hint = expect.objectContaining({ catalog: true, orgId, origin: expect.any(String) });
      const rollback = new Error("Rollback the catalog switch");
      await expect(
        withOrgScope(orgId, () =>
          tx.run(async () => {
            await switchOff();
            throw rollback;
          }),
        ),
      ).rejects.toBe(rollback);
      expect(publish).not.toHaveBeenCalledWith(ISOLATED_REVOKED_TOPIC, expect.anything());
      await expect(secondCallback()).resolves.toBe("admitted");
      expect(read).toHaveBeenCalledTimes(afterFirst);

      await withOrgScope(orgId, () => tx.run(switchOff));
      expect(beforePublish).toHaveBeenCalledWith(
        expect.objectContaining({ message: "Callback refused" }),
      );
      await vi.waitFor(() => expect(received).toHaveBeenCalledWith(hint));
      await expect(secondCallback()).rejects.toThrow("Callback refused");
      expect(read.mock.calls.length).toBeGreaterThan(afterFirst);

      await withOrgScope(orgId, () =>
        tx.run(() => writer.setOrgSwitch({ kind: "plugin", id: itemId }, orgId, true, null)),
      );
      await vi.waitFor(() => expect(secondCallback()).resolves.toBe("admitted"), {
        timeout: 5_000,
      });
      await expect(firstCallback()).resolves.toBe("admitted");
      const { plugin, version, sha512 } = grant.revision;
      const { generation } = grant;
      const membership = { plugin, version, sha512, generation, org_id: orgId };
      await asPlatform("withdraw a named grant membership without a Redis hint", () =>
        db
          .deleteFrom("extension_revision_grant_orgs")
          .where("plugin", "=", plugin)
          .where("version", "=", version)
          .where("sha512", "=", sha512)
          .where("generation", "=", generation)
          .where("org_id", "=", orgId)
          .execute(),
      );
      await vi.waitFor(
        async () => {
          await expect(firstCallback()).rejects.toThrow("Callback refused");
          await expect(secondCallback()).rejects.toThrow("Callback refused");
        },
        { timeout: 12_000 },
      );
      await asPlatform("add back the named grant membership without a Redis hint", () =>
        db.insertInto("extension_revision_grant_orgs").values(membership).execute(),
      );
      await vi.waitFor(
        async () => {
          await expect(firstCallback()).resolves.toBe("admitted");
          await expect(secondCallback()).resolves.toBe("admitted");
        },
        { timeout: 12_000 },
      );
    } finally {
      await unsubscribe();
    }
  } finally {
    await Promise.allSettled(apps.map((app) => closeKernelApp(app)));
    await cli.close();
    await raw.destroy();
    vi.restoreAllMocks();
    await Promise.all([postgres.stop(), redis.stop(), rm(root, { force: true, recursive: true })]);
  }
});
