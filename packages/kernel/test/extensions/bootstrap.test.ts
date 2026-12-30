import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  type BootstrapManifest,
  bootstrapFileName,
  PRIVATE_ENDPOINT_KEY_PREFIX,
  SDK_VERSION,
} from "@capybara-hq/plugin-sdk";
import {
  type FakeNpmPackage,
  type FakeNpmRegistry,
  registerTestExtensionNames,
  startFakeNpmRegistry,
  startTestPostgres,
  startTestRedis,
  type TestContainer,
} from "@capybara-hq/testing";
import { Redis } from "ioredis";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildKernelApp,
  closeKernelApp,
  KERNEL_FIXTURE_TRUST,
  type KernelAppOptions,
  startBuiltKernelApp,
} from "../../src/app.js";
import { PluginImport } from "../../src/catalog/plugin-import.js";
import { PlatformPluginUpdater } from "../../src/catalog/plugin-upgrade.js";
import type { KernelConfig } from "../../src/config/schema.js";
import { type KernelSchemaDb, kernelDb } from "../../src/db/kernel-schema.js";
import { migrate } from "../../src/db/migrator.js";
import { createDb } from "../../src/db/pool.js";
import { ApiError } from "../../src/errors.js";
import { ExtensionAdminOps } from "../../src/extensions/admin-ops.js";
import {
  BOOTSTRAP_LOCK_KEY,
  BOOTSTRAP_LOCK_TTL,
  BootstrapFailedError,
  BootstrapService,
} from "../../src/extensions/bootstrap.js";
import { bootstrapManifestSha256 } from "../../src/extensions/bootstrap-manifest.js";
import { recordedBootstrapPins } from "../../src/extensions/bootstrap-recorded-pins.js";
import { enabledExtensionsByOrg, isExtensionEnabled } from "../../src/extensions/enabled.js";
import { ExtensionHost } from "../../src/extensions/host.js";
import { ExtensionLifecycle } from "../../src/extensions/lifecycle.js";
import { readExtensionPackage } from "../../src/extensions/package.js";
import { ExtensionRevocations } from "../../src/extensions/revocation.js";
import { asPlatform, withOrgScope } from "../../src/infra/database/org-scope.js";
import { LockService } from "../../src/infra/lock/lock.service.js";
import { REDIS } from "../../src/infra/tokens.js";
import { KERNEL_MIGRATIONS_DIR } from "../../src/kernel.js";
import { createLogger, type KernelLogger } from "../../src/log.js";
import {
  BROKERED_ENDPOINT_PINS_SEAM,
  PrivateEndpointMissingError,
  readDeploymentPrivateEndpointGaps,
} from "../../src/net/private-endpoint-preflight.js";
import type { KernelOverride } from "../../src/overrides.js";
import { DeviceProviders } from "../../src/sandbox/providers.js";
import { StorageService } from "../../src/storage/storage.service.js";
import { ToolRegistry } from "../../src/tools/registry.js";
import {
  declaredFixtureFacts,
  grantDeclaredRevision,
} from "../helpers/approve-configured-fixture.js";
import { truncateTables } from "../helpers/db.js";
import { onlyBuiltins } from "../helpers/disabled-tools.js";
import { blobsFor } from "../helpers/extensions.js";
import { accountsFor } from "../helpers/identity.js";
import { LOCK_FAKE_CLOCK, renewalPeriods } from "../helpers/lock-clock.js";
import { MODEL_FAKE } from "../helpers/model-plugins.js";
import { approveBody } from "../helpers/permissions.js";
import {
  bootstrapFixture,
  bootstrapPreseed,
  fakeDialInPkg,
  lifePkg,
  packFake,
  pluginTgz,
} from "../helpers/plugin-packages.js";
import {
  buildKernel,
  createOrgWithProviders,
  gate,
  PW,
  prepareRlsTestConfig,
  type Req,
  runConfig,
  session,
  type TestKernel,
  waitFor,
} from "../helpers/runs.js";
import { runBootstrap } from "./bootstrap-run.js";

const PERM_A = fileURLToPath(new URL("../fixtures/plugins/perm-a/index.ts", import.meta.url));

/**
 * The bootstrap step (package ecosystem spec §7, phase A2 Review Focus 2-4): what each manifest
 * entry turns into, re-runs, a core upgrade, tampered or missing packages, and the required plugins
 * every org gets without config rows. Kernels run with `extensionPermissions.autoApprove` (a test
 * deployment), which grants the bootstrap batch at start; how the batch is reviewed and approved
 * otherwise is `bootstrap-review.test.ts`.
 */

let pgc: TestContainer;
let rd: TestContainer;
let db: KernelSchemaDb;
let destroyDb: () => Promise<void>;
let extensionsDir: string;
const cleanups: (() => Promise<void>)[] = [];

const kernels: TestKernel[] = [];
async function boot(
  fx: { dir: string; manifest: BootstrapManifest } | undefined,
  overrides: Record<string, unknown> = {},
  logger: KernelLogger = createLogger("error"),
  seams: KernelOverride[] = [],
): Promise<TestKernel> {
  const config: KernelConfig = runConfig(
    { pg: pgc.url, redis: rd.url },
    {
      roles: ["api", "worker"],
      extensionHost: { dir: extensionsDir },
      log: { level: "error" },
      ...overrides,
    },
  );
  const k = await buildKernel(config, {
    env: {},
    logger,
    ...(fx !== undefined && { bootstrap: { dir: fx.dir }, bootstrapManifest: fx.manifest }),
    overrides: seams,
  });
  kernels.push(k);
  await k.start();
  return k;
}
// Exercise the negative case with a short lease after an explicit takeover.
const shortLock: KernelOverride[] = [{ provide: BOOTSTRAP_LOCK_TTL, useValue: 1_500 }];

async function stopAll(): Promise<void> {
  while (kernels.length > 0) await kernels.pop()?.close();
}

async function fixture(...args: Parameters<typeof bootstrapFixture>) {
  const fx = await bootstrapFixture(...args);
  cleanups.push(fx.cleanup);
  return fx;
}

async function reset(): Promise<void> {
  await stopAll();
  await truncateTables(
    db,
    "capybara.extension_revision_grant_orgs, capybara.extension_revision_grants, capybara.bootstrap_runs, capybara.catalog_files, capybara.extension_replica_status, capybara.extension_installs, capybara.extension_blobs, capybara.extension_packages, capybara.extension_name_owners, capybara.component_org_switches, capybara.extension_catalog_sources, capybara.catalog_item_versions, capybara.catalog_items, capybara.plugin_import_staging, capybara.audit_events, capybara.memberships, capybara.orgs, capybara.sessions, capybara.local_passwords, capybara.identities, capybara.accounts",
  );
}

const installs = () =>
  db
    .selectFrom("extension_installs")
    .select(["name", "version", "source", "desired_state", "required"])
    .orderBy("name")
    .execute();
const audits = (action: string) =>
  db
    .selectFrom("audit_events")
    .select(["target", "detail"])
    .where("action", "=", action)
    .orderBy("id")
    .execute();
/** The live revision grants of a plugin: version and authority, oldest first. */
const liveGrants = (plugin: string) =>
  db
    .selectFrom("extension_revision_grants")
    .select(["version", "authority"])
    .where("plugin", "=", plugin)
    .where("state", "in", ["approved", "partially_revoked"])
    .orderBy("approved_at")
    .execute();
const catalogItems = async (req: Req) =>
  (await req({ method: "GET", url: "/api/v1/admin/catalog/items" })).json().items as {
    id: string;
    name: string;
    builtin: boolean;
    scope: string;
    disabled: boolean;
    pending: boolean;
  }[];

let admin: Req;
async function loginAdmin(k: TestKernel): Promise<void> {
  await accountsFor(db).createLocal({
    login: "root",
    password: PW,
    displayName: "R",
    superAdmin: true,
  });
  admin = await session(k, "root");
}

beforeAll(async () => {
  [pgc, rd] = await Promise.all([startTestPostgres(), startTestRedis()]);
  await migrate(pgc.url, { schema: "capybara", dir: KERNEL_MIGRATIONS_DIR });
  const raw = createDb(pgc.url, 3);
  db = kernelDb(raw);
  destroyDb = () => raw.destroy();
  extensionsDir = await mkdtemp(join(tmpdir(), "kernel-bootstrap-ext-"));
});
afterAll(async () => {
  await stopAll();
  for (const c of cleanups) await c();
  await destroyDb?.();
  await rm(extensionsDir, { recursive: true, force: true });
  await Promise.all([pgc?.stop(), rd?.stop()]);
});

describe("an incompatible provider pin", () => {
  afterAll(stopAll);

  it("records the refusal without loading code and installs the next compatible pin", async () => {
    await reset();
    const bytes = await pluginTgz({
      manifest: { name: "old-provider" },
      extension: {
        manifest: {
          provides: ["device-provider@1"],
          permissions: { dialIn: { protocol: "local/1" } },
        },
        entry: 'throw new Error("must never be evaluated")',
      },
    });
    const other = { bytes: await lifePkg({ name: "alpha", version: "1.0.0" }), required: true };
    const fx = await fixture([{ bytes, required: false }, other]);
    const first = await boot(fx);
    expect(first.app.get(ExtensionHost).current("alpha")).toBeDefined();
    expect(await installs()).toEqual([expect.objectContaining({ name: "alpha" })]);
    expect(await audits("bootstrap.completed")).toMatchObject([
      {
        detail: {
          results: expect.arrayContaining([
            {
              name: "old-provider",
              version: "1.0.0",
              action: "refused",
              leftDisabled: expect.objectContaining({
                code: "incompatible_extension_point",
                offered: "device-provider@1",
                accepted: "device-provider@2",
              }),
            },
          ]),
        },
      },
    ]);
    await stopAll();
    await boot(fx);
    expect(await audits("bootstrap.completed")).toHaveLength(1);
    await stopAll();
    const next = await boot(
      await fixture([
        { bytes: await lifePkg({ name: "old-provider", version: "2.0.0" }), required: false },
        other,
      ]),
    );
    expect(next.app.get(ExtensionHost).current("old-provider")?.manifest.version).toBe("2.0.0");
  });
});

describe("an enabled provider stored before the kernel changed device-provider majors", () => {
  afterAll(stopAll);

  it("refuses the unchanged install on convergence and registers the refreshed provider", async () => {
    await reset();
    const name = "stored-device";
    const version = "0.0.1";
    const marker = join(extensionsDir, "stored-device-evaluated");
    const bytes = await pluginTgz({
      manifest: { name, version },
      extension: {
        manifest: { provides: ["device-provider@1"] },
        entry: [
          'import { writeFileSync } from "node:fs";',
          'import { defineExtension } from "@capybara-hq/plugin-sdk";',
          `writeFileSync(${JSON.stringify(marker)}, "evaluated");`,
          `export default defineExtension({ name: "${name}", version: "${version}", sdk: "^0.1.0-rc.0",`,
          `  provides: ["device-provider@1"], permissions: {}, setup() { writeFileSync(${JSON.stringify(marker)}, "setup"); } });`,
        ].join("\n"),
      },
    });
    const old = await fixture([{ bytes, required: false }]);
    // Persist the previous kernel's completed run and actual archive. The current kernel
    // would refuse a fresh import before it could create this enabled install.
    const maxBytes = 4 * 1024 * 1024;
    const pkg = await readExtensionPackage(bytes, { maxBytes, hostSdkVersion: SDK_VERSION });
    await blobsFor(db, { maxBytes }).put(pkg, bytes, {
      source: "bootstrap",
      ref: name,
      actor: null,
      store: "pg",
    });
    await db
      .insertInto("extension_installs")
      .values({
        name,
        version,
        sha256: pkg.sha256,
        source: "bootstrap",
        desired_state: "enabled",
      })
      .execute();
    const results = [{ name, version, action: "installed" }];
    await db
      .insertInto("bootstrap_runs")
      .values({
        manifest_sha256: bootstrapManifestSha256(old.manifest),
        completed_at: new Date(),
        results: JSON.stringify(results),
      })
      .execute();
    const inventory = async (req: Req) => {
      const res = await req({ method: "GET", url: "/api/v1/admin/extensions" });
      expect(res.statusCode, res.body).toBe(200);
      return res.json();
    };
    const restarted = await boot(old);
    await loginAdmin(restarted);
    await restarted.app.get(ExtensionLifecycle).reconcile("test");
    expect(await db.selectFrom("bootstrap_runs").select("results").execute()).toEqual([
      { results },
    ]);
    expect(await installs()).toMatchObject([{ name, version, desired_state: "enabled" }]);
    expect(
      await db
        .selectFrom("extension_replica_status")
        .select(["state", "detail"])
        .where("plugin", "=", name)
        .execute(),
    ).toContainEqual({
      state: "failed",
      detail: expect.stringContaining("device-provider@2"),
    });
    expect(restarted.app.get(ExtensionHost).current(name)).toBeUndefined();
    expect(restarted.app.get(DeviceProviders).forDevice(name)).toBeUndefined();
    expect(existsSync(marker)).toBe(false);
    expect(await inventory(admin)).toMatchObject({
      extensions: expect.arrayContaining([expect.objectContaining({ name, version })]),
      bootstrapRefusals: [
        {
          name,
          version,
          action: "refused",
          leftDisabled: {
            code: "incompatible_extension_point",
            offered: "device-provider@1",
            accepted: "device-provider@2",
          },
        },
      ],
    });
    await stopAll();

    const next = await fixture([{ bytes: await fakeDialInPkg({ name }), required: false }]);
    const refreshed = await boot(next);
    expect(refreshed.app.get(DeviceProviders).forDevice(name)).toMatchObject({
      plugin: name,
      version: "0.1.0",
      impl: { dialIn: expect.any(Object) },
    });
    expect((await inventory(await session(refreshed, "root"))).bootstrapRefusals).toEqual([]);
    expect(existsSync(marker)).toBe(false);
  });
});

describe("a fresh deployment", () => {
  let fx: Awaited<ReturnType<typeof bootstrapFixture>>;
  let k: TestKernel;
  beforeAll(async () => {
    await reset();
    fx = await fixture([
      { bytes: await lifePkg({ name: "alpha", version: "1.0.0" }), required: true },
      { bytes: await lifePkg({ name: "beta", version: "1.0.0" }), required: false },
    ]);
    // A development deployment that ran the builtin extensions: their names were claimed (by the
    // same npm package), with no install record. The bootstrap step installs them all the same.
    await db
      .insertInto("extension_name_owners")
      .values({ name: "alpha", package_name: "@test/plugin-alpha" })
      .execute();
    k = await boot(fx);
    await loginAdmin(k);
  });
  afterAll(stopAll);

  it("installs, pre-approves and enables every entry, recorded like a marketplace import", async () => {
    expect(await installs()).toEqual([
      {
        name: "alpha",
        version: "1.0.0",
        source: "bootstrap",
        desired_state: "enabled",
        required: true,
      },
      {
        name: "beta",
        version: "1.0.0",
        source: "bootstrap",
        desired_state: "enabled",
        required: false,
      },
    ]);
    // the batch is granted at start (autoApprove in this test deployment) and both load
    expect(k.app.get(ExtensionHost).current("alpha")?.manifest.version).toBe("1.0.0");
    expect(k.app.get(ExtensionHost).current("beta")?.manifest.version).toBe("1.0.0");
    expect(await liveGrants("alpha")).toEqual([{ version: "1.0.0", authority: "auto" }]);
    expect(await liveGrants("beta")).toEqual([{ version: "1.0.0", authority: "auto" }]);
    // The packages are kept in PG (the object store may be a bootstrap plugin itself)
    const pkgs = await db
      .selectFrom("extension_packages")
      .select(["name", "blob_store", "source", "source_ref"])
      .orderBy("name")
      .execute();
    expect(pkgs).toEqual([
      { name: "alpha", blob_store: "pg", source: "bootstrap", source_ref: "bootstrap:alpha@1.0.0" },
      { name: "beta", blob_store: "pg", source: "bootstrap", source_ref: "bootstrap:beta@1.0.0" },
    ]);
    // Catalog records shaped like a marketplace import, with source bootstrap
    const versions = await db
      .selectFrom("catalog_item_versions as v")
      .innerJoin("catalog_items as i", "i.id", "v.item_id")
      .select(["i.name", "v.version", "v.source", "v.source_ref", "v.integrity"])
      .orderBy("i.name")
      .execute();
    expect(versions).toEqual(
      ["alpha", "beta"].map((name) => ({
        name,
        version: "1.0.0",
        source: "bootstrap",
        source_ref: `bootstrap:${name}@1.0.0`,
        integrity: fx.manifest.plugins.find((p) => p.name === name)?.integrity,
      })),
    );
    const sha = bootstrapManifestSha256(fx.manifest);
    expect(await k.app.get(BootstrapService).isDone(fx.manifest)).toBe(true);
    const completed = await audits("bootstrap.completed");
    expect(completed).toEqual([
      {
        target: sha,
        detail: {
          manifestSha256: sha,
          results: [
            { name: "alpha", action: "installed", version: "1.0.0" },
            { name: "beta", action: "installed", version: "1.0.0" },
          ],
        },
      },
    ]);
  });

  it("the required entry's item is builtin, scope all and not pending: the pin is the consent (core#1226)", async () => {
    const list = await catalogItems(admin);
    const alpha = list.find((i) => i.name === "alpha");
    expect(alpha).toMatchObject({ builtin: true, scope: "all", disabled: false, pending: false });
    expect(list.find((i) => i.name === "beta")).toMatchObject({
      builtin: false,
      pending: false,
    });
    const pending = await admin({ method: "GET", url: "/api/v1/admin/catalog/items?pending=true" });
    expect(pending.json().items).toEqual([]);
    const inbox = await admin({ method: "GET", url: "/api/v1/admin/inbox" });
    expect(inbox.statusCode, inbox.body).toBe(200);
    expect(
      (inbox.json().items as { type: string }[]).filter(
        (i) => i.type === "permission_confirmation",
      ),
    ).toEqual([]);
    // nothing to confirm: the bootstrap batch grant stands
    const ext = await admin({
      method: "GET",
      url: `/api/v1/admin/catalog/items/${alpha?.id}/permission-review`,
    });
    expect(ext.statusCode, ext.body).toBe(200);
    const again = await admin({
      method: "POST",
      url: `/api/v1/admin/catalog/items/${alpha?.id}/confirm`,
      payload: approveBody(ext.json()),
    });
    expect(again.statusCode, again.body).toBe(409);
    expect(again.json().error.code).toBe("extension.not_pending");
    expect(await liveGrants("alpha")).toEqual([{ version: "1.0.0", authority: "auto" }]);
  });

  it("a second run of the same manifest does nothing", async () => {
    const writes = async () =>
      (
        await db
          .selectFrom("audit_events")
          .select("action")
          .where("action", "like", "%.%")
          .where("action", "not like", "auth.%")
          .execute()
      ).length;
    const before = await writes();
    const r = await runBootstrap(k.app.get(BootstrapService), {
      manifest: fx.manifest,
      dir: fx.dir,
      imports: k.app.get(PluginImport),
      updater: k.app.get(PlatformPluginUpdater),
    });
    expect(r.results.map((x) => x.action)).toEqual(["installed", "installed"]);
    await stopAll();
    k = await boot(fx);
    admin = await session(k, "root");
    expect(await writes()).toBe(before);
    expect(await audits("bootstrap.completed")).toHaveLength(1);
    expect((await installs()).map((r) => r.version)).toEqual(["1.0.0", "1.0.0"]);
  });

  it("an org created after bootstrap has the required plugins enabled without config rows", async () => {
    const orgId = await createOrgWithProviders(k, admin, "Later");
    expect(
      await db
        .selectFrom("component_org_switches")
        .where("kind", "=", "extension")
        .select("component_id as plugin")
        .where("org_id", "=", orgId)
        // the org's model providers are switched on by createOrgWithProviders
        .where("component_id", "in", ["alpha", "beta"])
        .execute(),
    ).toEqual([]);
    const enabled = await withOrgScope(orgId, () => k.app.get(ExtensionHost).enabledPlugins(orgId));
    expect(enabled.has("alpha")).toBe(true);
    expect(enabled.has("beta")).toBe(false);
    const list = await admin({ method: "GET", url: `/api/v1/orgs/${orgId}/extensions` });
    expect(list.statusCode).toBe(200);
    const byName = new Map(
      (list.json().extensions as { plugin: string; enabled: boolean; required: boolean }[]).map(
        (p) => [p.plugin, p],
      ),
    );
    expect(byName.get("alpha")).toMatchObject({ enabled: true, required: true });
    expect(byName.get("beta")).toMatchObject({ enabled: false, required: false });
    // The shared helpers every direct reader uses
    expect(await isExtensionEnabled(db, orgId, "alpha")).toBe(true);
    expect(await isExtensionEnabled(db, orgId, "beta")).toBe(false);
    const pairs = await enabledExtensionsByOrg(db, ["alpha", "beta"]).execute();
    expect(pairs).toContainEqual({ org_id: orgId, plugin: "alpha" });
    expect(pairs).not.toContainEqual({ org_id: orgId, plugin: "beta" });
    // A required plugin's tools are available to the org's agents
    const tools = await withOrgScope(orgId, () =>
      k.app.get(ToolRegistry).forAgent(orgId, {
        source: "web",
        disabledTools: onlyBuiltins([{ kind: "plugin", plugin: "alpha", name: "wait" }]),
      }),
    );
    expect(tools.tools.map((t) => t.key)).toEqual(["plugin__alpha__wait"]);
  });

  it("a required plugin cannot be disabled in an org or on the deployment, nor uninstalled (409 extension.required)", async () => {
    const orgId = await createOrgWithProviders(k, admin, "Strict");
    const put = await admin({
      method: "PUT",
      url: `/api/v1/orgs/${orgId}/extensions/alpha`,
      payload: { enabled: false },
    });
    expect(put.statusCode, put.body).toBe(409);
    expect(put.json().error.code).toBe("extension.required");
    for (const [method, url] of [
      ["POST", "/api/v1/admin/extensions/alpha/disable"],
      ["DELETE", "/api/v1/admin/extensions/alpha"],
    ] as const) {
      const res = await admin({ method, url });
      expect(res.statusCode, `${method} ${url}: ${res.body}`).toBe(409);
      expect(res.json().error.code).toBe("extension.required");
    }
    const view = await admin({ method: "GET", url: "/api/v1/admin/extensions/alpha" });
    expect(view.json()).toMatchObject({
      required: true,
      removable: false,
      installSource: "bootstrap",
    });
    expect((await installs()).find((r) => r.name === "alpha")?.desired_state).toBe("enabled");
    // An optional bootstrap plugin is managed like any other
    const off = await admin({ method: "POST", url: "/api/v1/admin/extensions/beta/disable" });
    expect(off.statusCode, off.body).toBe(200);
    expect(
      (await admin({ method: "POST", url: "/api/v1/admin/extensions/beta/enable" })).statusCode,
    ).toBe(200);
  });

  it("records the selected install source when the same package bytes are reused", async () => {
    const read = () =>
      db
        .selectFrom("extension_installs")
        .select(["source", "sha256", "catalog_item_id"])
        .where("name", "=", "beta")
        .executeTakeFirstOrThrow();
    const pinned = await read();
    expect(pinned.source).toBe("bootstrap");
    const ops = k.app.get(ExtensionAdminOps);
    try {
      // org-filter: deployment-wide extension install source regression.
      await asPlatform("test install source", () => ops.install("beta", pinned.sha256, null));
      expect(await read()).toEqual({ ...pinned, source: "file" });
      const stored = await db
        .selectFrom("extension_packages")
        .select("source")
        .where("sha256", "=", pinned.sha256)
        .executeTakeFirstOrThrow();
      expect(stored.source).toBe("bootstrap");
    } finally {
      // org-filter: deployment-wide restoration of the test bootstrap revision.
      await asPlatform("restore bootstrap source", () =>
        ops.install("beta", pinned.sha256, null, undefined, { bootstrap: true }),
      );
    }
    expect(await read()).toEqual(pinned);
  });
});

describe("a core upgrade (Review Focus 3)", () => {
  it("raises a pinned version, keeps a hand-upgraded plugin, clears required from a removed entry", async () => {
    await reset();
    const v1 = await fixture([
      { bytes: await lifePkg({ name: "alpha", version: "1.0.0" }) },
      { bytes: await lifePkg({ name: "beta", version: "1.0.0" }) },
      { bytes: await lifePkg({ name: "gamma", version: "1.0.0" }) },
      { bytes: await lifePkg({ name: "delta", version: "1.0.0" }), required: false },
      { bytes: await lifePkg({ name: "epsilon", version: "1.0.0" }), required: false },
    ]);
    let k = await boot(v1);
    await loginAdmin(k);
    // The super admin disables delta and uninstalls epsilon (both optional)
    for (const [method, url] of [
      ["POST", "/api/v1/admin/extensions/delta/disable"],
      ["POST", "/api/v1/admin/extensions/epsilon/disable"],
      ["DELETE", "/api/v1/admin/extensions/epsilon"],
    ] as const) {
      const res = await admin({ method, url });
      expect(res.statusCode, `${method} ${url}: ${res.body}`).toBeLessThan(300);
    }
    // The super admin upgrades beta by hand above what core pins
    const beta12 = await lifePkg({ name: "beta", version: "1.2.0" });
    const up = await admin({
      method: "POST",
      url: "/api/v1/admin/extensions/packages/file",
      headers: { "content-type": "application/octet-stream" },
      payload: Buffer.from(beta12),
    });
    expect(up.statusCode, up.body).toBe(200);
    const inst = await admin({
      method: "POST",
      url: "/api/v1/admin/extensions/beta/install",
      payload: { sha256: up.json().sha256 },
    });
    expect(inst.statusCode, inst.body).toBe(200);
    await stopAll();

    // The new core: alpha raised (with a new permission, pre-approved), beta still 1.0.0, gamma
    // gone, delta raised, epsilon unchanged, zeta new
    // a required plugin the migration could have left disabled: the next run clears it
    await db
      .updateTable("catalog_items")
      .set({ disabled: true })
      .where("name", "=", "alpha")
      .execute();
    const v2 = await fixture([
      { bytes: await lifePkg({ name: "alpha", version: "1.1.0", policy: true }) },
      { bytes: await lifePkg({ name: "beta", version: "1.0.0" }) },
      { bytes: await lifePkg({ name: "delta", version: "1.1.0" }), required: false },
      { bytes: await lifePkg({ name: "epsilon", version: "1.0.0" }), required: false },
      { bytes: await lifePkg({ name: "zeta", version: "1.0.0" }), required: false },
    ]);
    k = await boot(v2);
    const r = (await audits("bootstrap.completed")).at(-1)?.detail as { results: unknown[] };
    expect(r.results).toEqual([
      { name: "alpha", action: "upgraded", version: "1.1.0" },
      { name: "beta", action: "kept", version: "1.2.0" },
      // upgraded, but still disabled as the admin left it
      { name: "delta", action: "upgraded", version: "1.1.0" },
      // not new to the manifest: the admin's uninstall stands (Ruling 5)
      { name: "epsilon", action: "kept", version: "1.0.0" },
      { name: "zeta", action: "installed", version: "1.0.0" },
      { name: "gamma", action: "required_cleared", version: "1.0.0" },
    ]);
    expect(await installs()).toEqual([
      {
        name: "alpha",
        version: "1.1.0",
        source: "bootstrap",
        desired_state: "enabled",
        required: true,
      },
      { name: "beta", version: "1.2.0", source: "file", desired_state: "enabled", required: true },
      {
        name: "delta",
        version: "1.1.0",
        source: "bootstrap",
        desired_state: "disabled",
        required: false,
      },
      {
        name: "gamma",
        version: "1.0.0",
        source: "bootstrap",
        desired_state: "enabled",
        required: false,
      },
      {
        name: "zeta",
        version: "1.0.0",
        source: "bootstrap",
        desired_state: "enabled",
        required: false,
      },
    ]);
    // gamma left the manifest: no longer builtin, still scope all
    expect(
      await db
        .selectFrom("catalog_items")
        .select(["name", "builtin", "scope", "disabled"])
        .where("name", "in", ["alpha", "gamma"])
        .orderBy("name")
        .execute(),
    ).toEqual([
      { name: "alpha", builtin: true, scope: "all", disabled: false },
      { name: "gamma", builtin: false, scope: "all", disabled: false },
    ]);
    expect(k.app.get(ExtensionHost).current("delta")).toBeUndefined();
    expect(k.app.get(ExtensionHost).current("epsilon")).toBeUndefined();
    // the raised version is granted with the new batch and loads with the added permission
    expect(k.app.get(ExtensionHost).current("alpha")?.manifest.version).toBe("1.1.0");
    expect(k.app.get(ExtensionHost).current("beta")?.manifest.version).toBe("1.2.0");
    expect(k.app.get(ExtensionHost).current("gamma")?.manifest.version).toBe("1.0.0");
    // gamma is an ordinary install now: it can be disabled
    admin = await session(k, "root");
    const off = await admin({ method: "POST", url: "/api/v1/admin/extensions/gamma/disable" });
    expect(off.statusCode, off.body).toBe(200);
  });
});

describe("an upgrade whose pin has no grant yet (rc.199 on prod)", () => {
  it("keeps the serving revision, records nothing as done, and moves once the pin is approved", async () => {
    await reset();
    const v1 = await fixture([
      { bytes: await lifePkg({ name: "alpha", version: "1.0.0" }), required: false },
    ]);
    // autoApprove grants 1.0.0 at the first start (the serving revision has a live grant)
    await boot(v1);
    await stopAll();
    const v2 = await fixture([
      { bytes: await lifePkg({ name: "alpha", version: "1.1.0", policy: true }), required: false },
    ]);
    // a stale preseed: nothing grants the new pin, so the step must not move the install
    let k = await boot(v2, { extensionPermissions: { autoApprove: false } });
    expect(await installs()).toEqual([
      {
        name: "alpha",
        version: "1.0.0",
        source: "bootstrap",
        desired_state: "enabled",
        required: false,
      },
    ]);
    expect(k.app.get(ExtensionHost).current("alpha")?.manifest.version).toBe("1.0.0");
    expect(
      await db
        .selectFrom("bootstrap_runs")
        .select("manifest_sha256")
        .where("manifest_sha256", "=", bootstrapManifestSha256(v2.manifest))
        .execute(),
    ).toEqual([]);
    expect((await liveGrants("alpha")).map((g) => g.version)).toEqual(["1.0.0"]);
    await stopAll();
    // the batch approved (autoApprove stands in for the operator): the next start moves it
    k = await boot(v2);
    expect((await installs()).map((i) => `${i.name}@${i.version}`)).toEqual(["alpha@1.1.0"]);
    expect(k.app.get(ExtensionHost).current("alpha")?.manifest.version).toBe("1.1.0");
  });
});

describe("the pins a kernel trusts besides its own (#1882 review L1)", () => {
  it("serves the latest run's pin; an install pointed back at an earlier one waits as a moved pin", async () => {
    await reset();
    const v1Bytes = await lifePkg({ name: "alpha", version: "1.0.0" });
    const v1 = await fixture([{ bytes: v1Bytes, required: false }]);
    await boot(v1);
    await stopAll();
    const v2 = await fixture([
      { bytes: await lifePkg({ name: "alpha", version: "1.1.0" }), required: false },
    ]);
    await boot(v2);
    await stopAll();
    expect(await recordedBootstrapPins(() => db).pin("alpha", "1.1.0")).toMatchObject({
      npmName: "@test/plugin-alpha",
      integrity: expect.stringMatching(/^sha512-/),
    });
    // a newer kernel (pin 1.2.0) whose bootstrap step has not run: the latest run pinned 1.1.0
    const v3 = await fixture([
      { bytes: await lifePkg({ name: "alpha", version: "1.2.0" }), required: false },
    ]);
    const config: KernelConfig = runConfig(
      { pg: pgc.url, redis: rd.url },
      {
        roles: ["api", "worker"],
        // no config-declared fixture: they load only under the test fixtures' trust
        extensions: [],
        extensionHost: { dir: extensionsDir },
        log: { level: "error" },
      },
    );
    const k = await buildKernel(config, {
      env: {},
      logger: createLogger("error"),
      bootstrapManifest: v3.manifest,
      // the kernel's own trust admission (the rule under test): no fixture digest is trusted
      [KERNEL_FIXTURE_TRUST]: { config: true, installDigests: [] },
    });
    kernels.push(k);
    await k.start();
    expect(k.app.get(ExtensionHost).current("alpha")?.manifest.version).toBe("1.1.0");

    // an install pointed back at the earlier pin waits as a moved pin and never loads
    const old = await db
      .selectFrom("extension_packages")
      .select("sha256")
      .where("sha512", "=", createHash("sha512").update(v1Bytes).digest("hex"))
      .executeTakeFirstOrThrow();
    await db
      .updateTable("extension_installs")
      .set({ version: "1.0.0", sha256: old.sha256 })
      .where("name", "=", "alpha")
      .execute();
    await k.app.get(ExtensionLifecycle).reconcile("test");
    const status = await db
      .selectFrom("extension_replica_status")
      .select(["version", "state", "reason", "detail"])
      .where("plugin", "=", "alpha")
      .execute();
    expect(status).toEqual([
      expect.objectContaining({
        version: "1.0.0",
        state: "pending",
        reason: "bootstrap_pin_moved",
      }),
    ]);
    expect(status[0]?.detail).toContain("capybara bootstrap approve --review-hash");
    expect(k.app.get(ExtensionHost).current("alpha")?.manifest.version).not.toBe("1.0.0");
  });
});

describe("a builtin plugin moved off its pin (core#1226)", () => {
  afterAll(stopAll);

  it("a version the manifest does not pin with a new permission waits for a person's confirmation", async () => {
    await reset();
    const fx = await fixture([{ bytes: await lifePkg({ name: "alpha", version: "1.0.0" }) }]);
    // no automatic grants: the pin is approved as the quickstart's preseed approves it, and the
    // hand upgrade waits for a person (no config-declared extensions, which the batch would hold)
    const k = await boot(fx, {
      extensions: [],
      extensionPermissions: { autoApprove: false },
      bootstrap: { approvedReviews: [await bootstrapPreseed(fx)] },
    });
    await loginAdmin(k);
    expect((await catalogItems(admin)).find((i) => i.name === "alpha")?.pending).toBe(false);
    // The super admin upgrades alpha by hand to a version no manifest pins, asking for more
    const up = await admin({
      method: "POST",
      url: "/api/v1/admin/extensions/packages/file",
      headers: { "content-type": "application/octet-stream" },
      payload: Buffer.from(await lifePkg({ name: "alpha", version: "1.2.0", policy: true })),
    });
    expect(up.statusCode, up.body).toBe(200);
    const inst = await admin({
      method: "POST",
      url: "/api/v1/admin/extensions/alpha/install",
      payload: { sha256: up.json().sha256 },
    });
    expect(inst.statusCode, inst.body).toBe(200);
    const alpha = (await catalogItems(admin)).find((i) => i.name === "alpha");
    expect(alpha).toMatchObject({ builtin: true, pending: true });
    const reviewed = await admin({
      method: "GET",
      url: `/api/v1/admin/catalog/items/${alpha?.id}/permission-review`,
    });
    expect(reviewed.statusCode, reviewed.body).toBe(200);
    expect(reviewed.json().revision.version).toBe("1.2.0");
    const ok = await admin({
      method: "POST",
      url: `/api/v1/admin/catalog/items/${alpha?.id}/confirm`,
      payload: approveBody(reviewed.json()),
    });
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ok.json()).toMatchObject({ pending: false, builtin: true });
    expect(await liveGrants("alpha")).toEqual([
      { version: "1.0.0", authority: "operator" },
      { version: "1.2.0", authority: "super_admin" },
    ]);
  });
});

describe("a required entry that becomes optional (core#720)", () => {
  afterAll(stopAll);

  it("owes its scope sync: an existing org whose scope is all keeps it on, now through an org install", async () => {
    await reset();
    const v1 = await fixture([{ bytes: await lifePkg({ name: "alpha", version: "1.0.0" }) }]);
    let k = await boot(v1);
    await loginAdmin(k);
    const orgId = await createOrgWithProviders(k, admin, "Existing");
    // Always-on while required: enabled without an org row
    expect(await isExtensionEnabled(db, orgId, "alpha")).toBe(true);
    expect(
      await db
        .selectFrom("component_org_switches")
        .where("kind", "=", "extension")
        .select("component_id as plugin")
        .where("org_id", "=", orgId)
        .where("component_id", "=", "alpha")
        .execute(),
    ).toEqual([]);
    await stopAll();

    const v2 = await fixture([
      { bytes: await lifePkg({ name: "alpha", version: "1.0.0" }), required: false },
    ]);
    k = await boot(v2);
    expect(
      await db
        .selectFrom("catalog_items")
        .select(["builtin", "scope"])
        .where("name", "=", "alpha")
        .executeTakeFirst(),
    ).toEqual({ builtin: false, scope: "all" });
    // The scope sync the demotion owed installs the plugin in the org and enables its extension
    // there (its config is valid, so not needs_config)
    await waitFor(
      async () =>
        (await db
          .selectFrom("plugin_installs as p")
          .innerJoin("catalog_items as i", "i.id", "p.item_id")
          .select("p.status")
          .where("p.org_id", "=", orgId)
          .where("i.name", "=", "alpha")
          .where("p.version", "is not", null)
          .executeTakeFirst()) ?? false,
      20_000,
      "the scope sync's install of alpha",
    );
    expect(await isExtensionEnabled(db, orgId, "alpha")).toBe(true);
    expect(
      await db
        .selectFrom("component_org_switches")
        .where("kind", "=", "extension")
        .select("enabled")
        .where("org_id", "=", orgId)
        .where("component_id", "=", "alpha")
        .executeTakeFirst(),
    ).toBeUndefined();
  });
});

describe("same version, different bytes", () => {
  it("keeps the installed package and warns naming the plugin", async () => {
    await reset();
    const v1 = await fixture([{ bytes: await lifePkg({ name: "alpha", version: "1.0.0" }) }]);
    await boot(v1);
    await stopAll();
    // A pin rebuilt from changed code without a version bump
    const v2 = await fixture([
      { bytes: await lifePkg({ name: "alpha", version: "1.0.0", policy: true }) },
    ]);
    expect(v2.manifest.plugins[0]?.integrity).not.toBe(v1.manifest.plugins[0]?.integrity);
    const warns: { msg: string; fields?: Record<string, unknown> }[] = [];
    const base = createLogger("error");
    const logger = new Proxy(base, {
      get(t, k, receiver) {
        if (k === "warn") {
          return (msg: string, fields?: Record<string, unknown>) => {
            warns.push({ msg, ...(fields !== undefined && { fields }) });
          };
        }
        const v = Reflect.get(t, k);
        // children (each class's context logger) forward to the proxy
        return typeof v === "function" ? v.bind(k === "child" ? receiver : t) : v;
      },
    });
    const k = await boot(v2, {}, logger);
    const r = (await audits("bootstrap.completed")).at(-1)?.detail as { results: unknown[] };
    expect(r.results).toEqual([{ name: "alpha", action: "kept", version: "1.0.0" }]);
    expect(k.app.get(ExtensionHost).current("alpha")?.manifest.version).toBe("1.0.0");
    expect(
      warns.filter((w) => w.msg.includes("differs from the installed one at the same version")),
    ).toEqual([
      {
        msg: expect.stringContaining("bootstrap:"),
        fields: { plugin: "alpha", version: "1.0.0", context: "BootstrapService" },
      },
    ]);
  });
});

describe("a pin whose name an organization holds", () => {
  it("warns naming the plugin and the organization (P3-28)", async () => {
    await reset();
    // a later kernel release pins a plugin name an org uploaded meanwhile
    await db.insertInto("orgs").values({ id: "org-held", slug: "held", name: "Held" }).execute();
    await db
      .insertInto("catalog_items")
      .values({
        id: "00000000-0000-4000-8000-0000000000aa",
        name: "omega",
        package_name: "@held/omega",
        publisher: "Held",
        description: "omega",
        latest_version: "1.0.0",
        created_by: null,
        owner_org_id: "org-held",
      })
      .execute();
    const fx = await fixture([
      { bytes: await lifePkg({ name: "omega", version: "1.0.0" }), required: false },
    ]);
    const warns: { msg: string; fields?: Record<string, unknown> }[] = [];
    const base = createLogger("error");
    const logger = new Proxy(base, {
      get(t, k, receiver) {
        if (k === "warn") {
          return (msg: string, fields?: Record<string, unknown>) => {
            warns.push({ msg, ...(fields !== undefined && { fields }) });
          };
        }
        const v = Reflect.get(t, k);
        return typeof v === "function" ? v.bind(k === "child" ? receiver : t) : v;
      },
    });
    await boot(fx, {}, logger);
    // once per bootstrap attempt (the start retries a failed optional entry)
    const held = warns.filter((w) => w.msg.includes("held by an organization"));
    expect(held.length).toBeGreaterThan(0);
    expect(new Set(held.map((w) => JSON.stringify(w))).size).toBe(1);
    expect(held[0]).toEqual({
      msg: expect.stringContaining("bootstrap:"),
      fields: {
        plugin: "omega",
        version: "1.0.0",
        required: false,
        ownerOrgId: "org-held",
        ownerOrg: "Held",
        context: "BootstrapService",
      },
    });
  });
});

describe("the confirm's catalog view during bootstrap", () => {
  it("reads only the confirmed plugin's package: another unreadable package logs no admin-view warning", async () => {
    await reset();
    // beta is optional: a required install whose package cannot be read fails the start gate
    // closed (its grant cannot be checked against the reviewed surface)
    const v1 = await fixture([
      { bytes: await lifePkg({ name: "alpha", version: "1.0.0" }) },
      { bytes: await lifePkg({ name: "beta", version: "1.0.0" }), required: false },
    ]);
    await boot(v1);
    await stopAll();
    // beta's bytes are gone (as when the object store is not loaded yet during bootstrap)
    const beta = await db
      .selectFrom("extension_installs")
      .select("sha256")
      .where("name", "=", "beta")
      .executeTakeFirstOrThrow();
    await db.deleteFrom("extension_blobs").where("sha256", "=", beta.sha256).execute();
    const v2 = await fixture([
      { bytes: await lifePkg({ name: "alpha", version: "1.1.0" }) },
      { bytes: await lifePkg({ name: "beta", version: "1.0.0" }), required: false },
    ]);
    const warns: { msg: string; fields?: Record<string, unknown> }[] = [];
    const base = createLogger("error");
    const logger = new Proxy(base, {
      get(t, k, receiver) {
        if (k === "warn") {
          return (msg: string, fields?: Record<string, unknown>) => {
            warns.push({ msg, ...(fields !== undefined && { fields }) });
          };
        }
        const v = Reflect.get(t, k);
        return typeof v === "function" ? v.bind(k === "child" ? receiver : t) : v;
      },
    });
    const k = await boot(v2, {}, logger);
    const r = (await audits("bootstrap.completed")).at(-1)?.detail as { results: unknown[] };
    expect(r.results).toEqual([
      { name: "alpha", action: "upgraded", version: "1.1.0" },
      { name: "beta", action: "kept", version: "1.0.0" },
    ]);
    expect(k.app.get(ExtensionHost).current("alpha")?.manifest.version).toBe("1.1.0");
    expect(warns.filter((w) => w.msg.includes("unreadable for the admin view"))).toEqual([]);
  });
});

describe("tampered and missing packages (Review Focus 2)", () => {
  const tampered = async (): Promise<{ dir: string; manifest: BootstrapManifest }> => {
    const fx = await fixture([
      { bytes: await lifePkg({ name: "alpha", version: "1.0.0" }) },
      { bytes: await lifePkg({ name: "beta", version: "1.0.0" }) },
    ]);
    const file = join(fx.dir, bootstrapFileName(fx.manifest.plugins[1] as never));
    const bytes = await readFile(file);
    bytes[bytes.length - 10] = (bytes[bytes.length - 10] as number) ^ 1;
    await writeFile(file, bytes);
    return fx;
  };

  beforeEach(reset);

  it("one changed byte: not that entry's package (a workspace entry: missing), nothing installed, the kernel does not start", async () => {
    const fx = await tampered();
    await expect(boot(fx)).rejects.toMatchObject({
      code: "bootstrap.missing_file",
      message: expect.stringContaining("Bootstrap plugin beta 1.0.0"),
    });
    expect(kernels.at(-1)?.port).toBeUndefined();
    kernels.pop();
    expect(await installs()).toEqual([]);
    expect(await db.selectFrom("catalog_items").select("name").execute()).toEqual([]);
    expect(await db.selectFrom("bootstrap_runs").select("manifest_sha256").execute()).toEqual([]);
  });

  it("a missing package: bootstrap.missing_file", async () => {
    const fx = await fixture([{ bytes: await lifePkg({ name: "alpha", version: "1.0.0" }) }]);
    const other = await mkdtemp(join(tmpdir(), "kernel-bootstrap-empty-"));
    cleanups.push(() => rm(other, { recursive: true, force: true }));
    const k = await boot(undefined);
    await expect(
      runBootstrap(k.app.get(BootstrapService), {
        manifest: fx.manifest,
        dir: other,
        imports: k.app.get(PluginImport),
        updater: k.app.get(PlatformPluginUpdater),
      }),
    ).rejects.toMatchObject({
      code: "bootstrap.missing_file",
      message: expect.stringContaining("alpha"),
    });
    expect(await installs()).toEqual([]);
  });

  it("a required entry that fails stops the start; a failed optional one is retried next start", async () => {
    // A package whose plugin is not the one the entry names
    const good = await lifePkg({ name: "alpha", version: "1.0.0" });
    const fx = await fixture([
      { bytes: good },
      { bytes: await lifePkg({ name: "beta", version: "1.0.0" }) },
    ]);
    const wrong = await lifePkg({ name: "other", version: "1.0.0" });
    const beta = fx.manifest.plugins[1] as BootstrapManifest["plugins"][number];
    await writeFile(join(fx.dir, bootstrapFileName(beta)), wrong);
    beta.integrity = `sha512-${createHash("sha512").update(wrong).digest("base64")}`;

    await expect(boot(fx)).rejects.toBeInstanceOf(BootstrapFailedError);
    kernels.pop();
    // alpha was done; the run is not recorded, so the next start tries again
    expect((await installs()).map((r) => r.name)).toEqual(["alpha"]);
    expect(await db.selectFrom("bootstrap_runs").select("manifest_sha256").execute()).toEqual([]);

    beta.required = false;
    const k = await boot(fx);
    expect(k.port).toBeGreaterThan(0);
    expect(k.app.get(ExtensionHost).current("alpha")).toBeDefined();
    expect(await k.app.get(BootstrapService).isDone(fx.manifest)).toBe(false);

    // Fixed in a later image: the next start completes it
    await stopAll();
    const fixed = await lifePkg({ name: "beta", version: "1.0.0" });
    await writeFile(join(fx.dir, bootstrapFileName(beta)), fixed);
    beta.integrity = `sha512-${createHash("sha512").update(fixed).digest("base64")}`;
    const k2 = await boot(fx);
    expect(await k2.app.get(BootstrapService).isDone(fx.manifest)).toBe(true);
    expect((await installs()).map((r) => [r.name, r.version])).toEqual([
      ["alpha", "1.0.0"],
      ["beta", "1.0.0"],
    ]);
  });
});

describe("the private endpoint preflight (net.privateEndpoints, plan P1.2b)", () => {
  beforeEach(reset);
  // alpha stands in for object-store-s3: version 1.0.0 is its ctx.net build
  const brokered: KernelOverride[] = [
    {
      provide: BROKERED_ENDPOINT_PINS_SEAM,
      useValue: [
        {
          plugin: "alpha",
          alias: "store",
          methods: ["GET"],
          target: (c: Readonly<Record<string, unknown>>) =>
            typeof c.endpoint === "string" ? new URL(c.endpoint) : undefined,
          ctxNetFrom: "1.0.0",
        },
      ],
    },
  ];
  const endpoint = { extensionConfig: { alpha: { endpoint: "http://10.9.0.1:9000" } } };

  it("refuses before installing when only an undeclared alias matches", async () => {
    const fx = await fixture([
      { bytes: await lifePkg({ name: "alpha", version: "1.0.0" }), required: true },
    ]);
    const err = await boot(
      fx,
      {
        ...endpoint,
        net: {
          privateEndpoints: { minio: { origin: "http://10.9.0.1:9000", plugins: ["alpha"] } },
        },
      },
      createLogger("error"),
      brokered,
    ).then(
      () => undefined,
      (error: unknown) => error,
    );
    if (err !== undefined) kernels.pop();
    expect(err).toBeInstanceOf(PrivateEndpointMissingError);
    expect((err as Error).message).toContain("minio");
    expect(await installs()).toEqual([]);
  });

  it("shows each undeclared alias once when both deployment scans report it", async () => {
    const name = "object-store-s3";
    const fx = await fixture([
      { bytes: await lifePkg({ name, version: "0.1.0-rc.16" }), required: true },
    ]);
    await boot(fx);
    const origin = "http://10.9.0.1:9000";
    const endpoint = { origin, plugins: [name] };
    const config = runConfig(
      { pg: pgc.url, redis: rd.url },
      {
        extensionConfig: {
          [name]: { endpoint: origin, bucket: "data", forcePathStyle: true },
        },
        net: { privateEndpoints: { minio: endpoint, "legacy-store": endpoint } },
      },
    );
    const gaps = await readDeploymentPrivateEndpointGaps(db, config);
    expect(
      gaps.map(({ plugin, alias, kind, ctxNet }) => ({ plugin, alias, kind, ctxNet })),
    ).toEqual([
      { plugin: name, alias: "minio", kind: "undeclared", ctxNet: true },
      { plugin: name, alias: "legacy-store", kind: "undeclared", ctxNet: true },
    ]);
  });

  it("uses a config-declared revision's grant on setup and reads it again on reload", async () => {
    const dir = await mkdtemp(join(tmpdir(), "kernel-alias-config-"));
    const entry = join(dir, "index.mjs");
    let requests = 0;
    const server = createServer((_req, res) => {
      requests++;
      res.end("endpoint");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      await writeFile(
        entry,
        `export default {
          name: "config-store",
          version: "1.0.0",
          sdk: "^0.1.0-rc.0",
          provides: [],
          permissions: {
            net: { privateEndpoints: [{ alias: "store", purpose: { en: "Storage", zh: "存储" } }] },
          },
          async setup(ctx) {
            await (await ctx.net.fetch(${JSON.stringify(origin)})).text();
          },
        };`,
      );
      const grant = await grantDeclaredRevision(db, await declaredFixtureFacts(entry));
      const k = await boot(undefined, {
        extensions: [entry],
        net: {
          privateEndpoints: { store: { origin, plugins: ["config-store"], allowLoopback: true } },
        },
      });
      const host = k.app.get(ExtensionHost);
      expect(host.current("config-store")?.sha256).toBeNull();
      expect(requests).toBe(1);
      await host.reload("config-store");
      expect(requests).toBe(2);
      await k.app
        .get(ExtensionRevocations)
        .revokeKeys(grant.revision, [`${PRIVATE_ENDPOINT_KEY_PREFIX}store`], { accountId: null });
      await expect(host.reload("config-store")).rejects.toMatchObject({
        cause: { name: "NetDeniedError", code: "net.private_address" },
      });
      expect(requests).toBe(2);
      expect(await audits("extension.permission_denied")).toEqual([
        {
          target: "config-store",
          detail: { plugin: "config-store", item: `revoked ${PRIVATE_ENDPOINT_KEY_PREFIX}store` },
        },
      ]);
    } finally {
      await stopAll();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("refuses before installing anything when the ctx.net build's private endpoint has no alias", async () => {
    const fx = await fixture([
      { bytes: await lifePkg({ name: "alpha", version: "1.0.0" }), required: true },
    ]);
    const err = await boot(fx, endpoint, createLogger("error"), brokered).then(
      () => undefined,
      (e: unknown) => e,
    );
    kernels.pop();
    expect(err).toBeInstanceOf(PrivateEndpointMissingError);
    expect((err as Error).message).toContain(
      "CAPYBARA_NET__PRIVATE_ENDPOINTS__STORE__ORIGIN=http://10.9.0.1:9000",
    );
    expect(await installs()).toEqual([]);
    expect(await db.selectFrom("bootstrap_runs").select("manifest_sha256").execute()).toEqual([]);

    // the alias granted to alpha: the same manifest installs
    await boot(
      fx,
      {
        ...endpoint,
        net: {
          privateEndpoints: {
            store: { origin: "http://10.9.0.1:9000", plugins: ["alpha"] },
          },
        },
      },
      createLogger("error"),
      brokered,
    );
    expect((await installs()).map((r) => r.name)).toEqual(["alpha"]);
  });
});

describe("obtaining the packages: offline directory, else npm (startup bootstrap spec)", () => {
  let reg: FakeNpmRegistry | undefined;
  const tarballs = () => (reg?.requests ?? []).filter((r) => r.includes("/-/"));
  const npmFixture = async () =>
    fixture(
      [
        { bytes: await lifePkg({ name: "alpha", version: "1.0.0" }) },
        { bytes: await lifePkg({ name: "beta", version: "1.0.0" }), required: false },
      ],
      { source: "npm" },
    );
  const serve = async (packages: FakeNpmPackage[]) => {
    reg = await startFakeNpmRegistry({ packages });
    return reg;
  };
  /** A registry URL nothing listens on. */
  const downRegistry = async () => {
    const r = await startFakeNpmRegistry({ packages: [] });
    await r.stop();
    return r.url;
  };

  beforeEach(reset);
  afterEach(async () => {
    await stopAll();
    await reg?.stop();
    reg = undefined;
  });

  it("retains refused downloads for complete offline approval review across starts", async () => {
    const fx = await fixture(
      [
        { bytes: await lifePkg({ name: "alpha", version: "1.0.0" }) },
        {
          bytes: await pluginTgz({
            manifest: { name: "old-provider" },
            extension: {
              manifest: {
                provides: ["device-provider@1"],
                permissions: { dialIn: { protocol: "local/1" } },
              },
            },
          }),
          required: false,
        },
      ],
      { source: "npm" },
    );
    await serve(fx.packages);
    const config = {
      extensions: [],
      extensionPermissions: { autoApprove: false },
      bootstrap: { approvedReviews: [await bootstrapPreseed(fx)] },
      packages: { npmRegistry: reg?.url },
    };
    for (let n = 0; n < 2; ++n) {
      const k = await boot(fx, config);
      expect(k.app.get(ExtensionHost).current("alpha")?.manifest.version).toBe("1.0.0");
      expect((await installs()).map((r) => r.name)).toEqual(["alpha"]);
      expect(tarballs()).toHaveLength(2);
      await stopAll();
    }
  });

  it("a registry mirror serves pinned bytes without any startup attestation request", async () => {
    const fx = await npmFixture();
    await serve(fx.packages);
    const k = await boot(fx, { packages: { npmRegistry: reg?.url } });
    expect((await installs()).map((r) => [r.name, r.version, r.source])).toEqual([
      ["alpha", "1.0.0", "bootstrap"],
      ["beta", "1.0.0", "bootstrap"],
    ]);
    expect(k.app.get(ExtensionHost).current("alpha")?.manifest.version).toBe("1.0.0");
    // One pass downloads both at once, so their requests arrive in any order
    expect(tarballs().sort()).toEqual([
      "/@test/plugin-alpha/-/plugin-alpha-1.0.0.tgz",
      "/@test/plugin-beta/-/plugin-beta-1.0.0.tgz",
    ]);
    expect(reg?.requests.some((path) => path.includes("/attestations/"))).toBe(false);
  });

  /** The object store (required) and a builtin skill plugin, as npm entries. */
  const builtinFixture = async () =>
    fixture(
      [
        { bytes: await packFake("fake-bootstrap-b") },
        { bytes: await skillPkg("delta"), builtin: true },
      ],
      { source: "npm" },
    );

  it("two passes download each package once; a builtin entry only in the second pass", async () => {
    const fx = await builtinFixture();
    await serve(fx.packages);
    const k = await boot(fx, { ...OBJECT_STORE_CONFIG, packages: { npmRegistry: reg?.url } });
    expect(await k.app.get(BootstrapService).isDone(fx.manifest)).toBe(true);
    expect(tarballs()).toEqual([
      "/@test/plugin-fake-bootstrap-b/-/plugin-fake-bootstrap-b-0.1.0.tgz",
      "/@test/plugin-delta/-/plugin-delta-1.0.0.tgz",
    ]);
  });

  it("a builtin entry whose download fails in the second pass: the start continues, the run stays not done", async () => {
    const fx = await builtinFixture();
    // The registry has the object store only
    await serve(fx.packages.filter((p) => p.name !== "@test/plugin-delta"));
    const { logger, lines } = recordingLogger();
    const k = await boot(
      fx,
      { ...OBJECT_STORE_CONFIG, packages: { npmRegistry: reg?.url } },
      logger,
    );
    expect(k.port).toBeGreaterThan(0);
    expect(await k.app.get(BootstrapService).isDone(fx.manifest)).toBe(false);
    expect((await installs()).map((r) => r.name)).toEqual(["fake-bootstrap-b"]);
    const final = lines.find((l) => l.msg.includes("retried on the next start"));
    expect(final?.fields?.failures).toEqual([
      expect.objectContaining({
        name: "delta",
        required: false,
        code: "bootstrap.download_failed",
      }),
    ]);
  });

  it("a file of any name with the pinned sha512 is used; the registry is not asked", async () => {
    const fx = await npmFixture();
    for (const [i, p] of fx.packages.entries()) {
      await writeFile(join(fx.dir, `download-${i}.tgz`), p.tgz);
    }
    await writeFile(join(fx.dir, "notes.txt"), "not a package");
    const k = await boot(fx, { packages: { npmRegistry: await downRegistry() } });
    expect((await installs()).map((r) => r.name)).toEqual(["alpha", "beta"]);
    expect(k.port).toBeGreaterThan(0);
  });

  it("a file named like the entry with other bytes is ignored: the registry's matching bytes are installed", async () => {
    const fx = await npmFixture();
    await writeFile(
      join(fx.dir, bootstrapFileName(fx.manifest.plugins[0] as never)),
      await lifePkg({ name: "alpha", version: "1.0.0", policy: true }),
    );
    await serve(fx.packages);
    await boot(fx, { packages: { npmRegistry: reg?.url } });
    expect((await installs()).map((r) => r.name)).toEqual(["alpha", "beta"]);
    const sha = await db
      .selectFrom("extension_installs")
      .select("sha256")
      .where("name", "=", "alpha")
      .executeTakeFirstOrThrow();
    expect(sha.sha256).toBe(
      createHash("sha256")
        .update(fx.packages[0]?.tgz as Uint8Array)
        .digest("hex"),
    );
  });

  it("refuses startup when a mirror serves the wrong bytes for a required pin", async () => {
    const fx = await npmFixture();
    const other = await lifePkg({ name: "alpha", version: "1.0.0", policy: true });
    // The packument even claims the other bytes' integrity: only the pin counts
    await serve([
      { ...(fx.packages[0] as FakeNpmPackage), tgz: other },
      fx.packages[1] as FakeNpmPackage,
    ]);
    await expect(boot(fx, { packages: { npmRegistry: reg?.url } })).rejects.toMatchObject({
      code: "bootstrap.integrity_mismatch",
      message: expect.stringContaining("Bootstrap plugin alpha 1.0.0"),
    });
    kernels.pop();
    expect(reg?.requests.some((path) => path.includes("/attestations/"))).toBe(false);
    expect(await installs()).toEqual([]);
    expect(await db.selectFrom("catalog_items").select("name").execute()).toEqual([]);
    expect(await db.selectFrom("bootstrap_runs").select("manifest_sha256").execute()).toEqual([]);
  });

  it("the registry unreachable: bootstrap.download_failed naming the plugin, the registry and the directory", async () => {
    const fx = await npmFixture();
    const url = await downRegistry();
    const err = await boot(fx, { packages: { npmRegistry: url } }).then(
      () => undefined,
      (e: unknown) => e as { code: string; message: string },
    );
    kernels.pop();
    expect(err?.code).toBe("bootstrap.download_failed");
    expect(err?.message).toContain("Bootstrap plugin alpha 1.0.0");
    expect(err?.message).toContain(new URL(url).origin);
    expect(err?.message).toContain(fx.dir);
    expect(err?.message).toContain("npm pack @test/plugin-alpha@1.0.0");
    expect(await installs()).toEqual([]);
  });

  it("a workspace entry without a matching file: bootstrap.missing_file (never downloaded)", async () => {
    const fx = await fixture([{ bytes: await lifePkg({ name: "alpha", version: "1.0.0" }) }]);
    const empty = await mkdtemp(join(tmpdir(), "kernel-bootstrap-empty-"));
    cleanups.push(() => rm(empty, { recursive: true, force: true }));
    await serve(fx.packages);
    await expect(
      boot({ dir: empty, manifest: fx.manifest }, { packages: { npmRegistry: reg?.url } }),
    ).rejects.toMatchObject({ code: "bootstrap.missing_file" });
    kernels.pop();
    expect(reg?.requests).toEqual([]);
  });

  it("once done, a restart needs neither the directory nor the registry", async () => {
    const fx = await npmFixture();
    await serve(fx.packages);
    await boot(fx, { packages: { npmRegistry: reg?.url } });
    await stopAll();
    await reg?.stop();
    const before = reg?.requests.length;
    await rm(fx.dir, { recursive: true, force: true });
    const k = await boot(fx, { packages: { npmRegistry: reg?.url } });
    expect(k.port).toBeGreaterThan(0);
    // The service itself checks "done" before touching anything
    const r = await runBootstrap(k.app.get(BootstrapService), {
      manifest: fx.manifest,
      dir: fx.dir,
      imports: k.app.get(PluginImport),
      updater: k.app.get(PlatformPluginUpdater),
    });
    expect(r.results.map((x) => x.action)).toEqual(["installed", "installed"]);
    expect(reg?.requests.length).toBe(before);
  });

  it("packages.npmToken reaches the registry", async () => {
    const fx = await npmFixture();
    await serve(fx.packages);
    await boot(fx, { packages: { npmRegistry: reg?.url, npmToken: "tok-bootstrap" } });
    expect(reg?.authorizations.length).toBeGreaterThan(0);
    expect(new Set(reg?.authorizations)).toEqual(new Set(["Bearer tok-bootstrap"]));
  });
});

describe("a declarative entry", () => {
  afterAll(stopAll);

  it("goes to the catalog only, once the object store (a bootstrap plugin itself) has loaded", async () => {
    await reset();
    const fx = await fixture([
      { bytes: await packFake("fake-bootstrap-b") },
      {
        bytes: await pluginTgz({
          manifest: { name: "delta", version: "1.0.0" },
          files: {
            "skills/hello/SKILL.md":
              "---\nname: hello\ndescription: Says hello.\n---\nSay hello.\n",
          },
        }),
        required: false,
      },
    ]);
    const k = await boot(fx, {
      extensionConfig: {
        "fake-bootstrap-b": { bucket: "bootstrap", secretKey: "s3cret" },
      },
    });
    expect(k.app.get(StorageService).available).toBe(true);
    expect((await installs()).map((r) => [r.name, r.source, r.required])).toEqual([
      ["fake-bootstrap-b", "bootstrap", true],
    ]);
    const delta = await db
      .selectFrom("catalog_item_versions as v")
      .innerJoin("catalog_items as i", "i.id", "v.item_id")
      .select(["v.source", "v.source_ref", "v.extension_sha256"])
      .where("i.name", "=", "delta")
      .executeTakeFirstOrThrow();
    expect(delta).toEqual({
      source: "bootstrap",
      source_ref: "bootstrap:delta@1.0.0",
      extension_sha256: null,
    });
    // The first pass (before the extensions loaded) installed the object store; the pass after
    // the startup reconcile imported delta and completed the run, recording both passes' actions
    expect(await k.app.get(BootstrapService).isDone(fx.manifest)).toBe(true);
    expect((await audits("bootstrap.completed")).at(-1)?.detail).toMatchObject({
      results: [
        { name: "fake-bootstrap-b", action: "installed", version: "0.1.0" },
        { name: "delta", action: "imported", version: "1.0.0" },
      ],
    });
  });
});

describe("a required object store without fixture trust (P5.2)", () => {
  afterAll(stopAll);

  /** Starts a kernel as production does: no fixture trust and no extensionHost.isolation. */
  async function refusedStart(
    declared: Record<string, string>,
    message: string,
    trust: Pick<KernelAppOptions, typeof KERNEL_FIXTURE_TRUST> = {},
  ) {
    const fx = await fixture([{ bytes: await packFake("fake-bootstrap-b") }]);
    // archives are not fixture modules: their names are registered here, not by the helper
    await registerTestExtensionNames(Object.keys(declared));
    const prepared = await prepareRlsTestConfig(
      runConfig(
        { pg: pgc.url, redis: rd.url },
        {
          roles: ["api", "worker"],
          extensions: [],
          extensionHost: { dir: extensionsDir },
          log: { level: "error" },
          ...OBJECT_STORE_CONFIG,
        },
      ),
    );
    const config = { ...prepared, extensions: Object.values(declared) };
    const { logger, lines } = recordingLogger();
    const app = await buildKernelApp(config, {
      env: {},
      logger,
      bootstrap: { dir: fx.dir },
      bootstrapManifest: fx.manifest,
      ...trust,
    });
    try {
      await expect(
        startBuiltKernelApp(app, config, { signals: new EventEmitter() }),
      ).rejects.toThrow(message);
      expect(app.get(StorageService).available).toBe(false);
      return { host: app.get(ExtensionHost), lines };
    } finally {
      await closeKernelApp(app);
    }
  }
  const refusals = async () =>
    (await db.selectFrom("extension_admission_refusals").select("plugin").execute()).map(
      (r) => r.plugin,
    );

  it("refuses to run it in the kernel process and does not start", async () => {
    await reset();
    await db.deleteFrom("extension_admission_refusals").execute();
    const { host, lines } = await refusedStart(
      {},
      "Required object storage fake-bootstrap-b runs only in the isolated extension tier; configure extensionHost.isolation",
    );
    expect(host.current("fake-bootstrap-b")).toBeUndefined();
    expect(lines).toContainEqual({
      level: "error",
      msg: "Extension revision refused",
      fields: expect.objectContaining({
        plugin: "fake-bootstrap-b",
        detail:
          "Object storage runs only in the isolated extension tier, never in the kernel process; configure extensionHost.isolation",
        action: "Configure extensionHost.isolation and restart the replica.",
      }),
    });
    expect(await refusals()).toContain("fake-bootstrap-b");
  });

  it("refuses it in process inside a fixture-trust kernel too: a bootstrap install is no fixture", async () => {
    await reset();
    await db.deleteFrom("extension_admission_refusals").execute();
    // the browser-test kernel's trust: config-declared source fixtures and pinned install digests
    const { host, lines } = await refusedStart(
      {},
      "Required object storage fake-bootstrap-b is unavailable (setup_failed)",
      { [KERNEL_FIXTURE_TRUST]: { config: true, installDigests: [] } },
    );
    expect(host.current("fake-bootstrap-b")).toBeUndefined();
    expect(lines).toContainEqual({
      level: "error",
      msg: "Extension revision refused",
      fields: expect.objectContaining({
        plugin: "fake-bootstrap-b",
        detail:
          "Object storage runs only in the isolated extension tier, never in the kernel process; configure extensionHost.isolation",
      }),
    });
  });

  it("refuses a config-declared store beside it", async () => {
    await reset();
    await db.deleteFrom("extension_admission_refusals").execute();
    const archive = join(extensionsDir, "other-store.tgz");
    await writeFile(
      archive,
      await pluginTgz({
        manifest: { name: "other-store", version: "1.0.0" },
        extension: { manifest: { provides: ["object-store@1"] } as never },
      }),
    );
    await refusedStart(
      { "other-store": archive },
      "Configured extension other-store was refused: other-store provides object-store@1 beside the required plugin fake-bootstrap-b, which alone provides object storage; remove other-store from the extensions list",
    );
    expect(await refusals()).toContain("other-store");
  });
});

/** A declarative plugin shipping a skill (its files need the object store). */
const skillPkg = (name: string, version = "1.0.0") =>
  pluginTgz({
    manifest: { name, version },
    files: {
      "skills/hello/SKILL.md": "---\nname: hello\ndescription: Says hello.\n---\nSay hello.\n",
    },
  });

/** A logger that records error and warn lines and drops the rest. */
function recordingLogger(): {
  logger: KernelLogger;
  lines: { level: string; msg: string; fields?: Record<string, unknown> }[];
} {
  const lines: { level: string; msg: string; fields?: Record<string, unknown> }[] = [];
  const base = createLogger("error");
  const logger = new Proxy(base, {
    get(t, k, receiver) {
      if (k === "warn" || k === "error") {
        return (msg: string, fields?: Record<string, unknown>) => {
          lines.push({ level: k, msg, ...(fields !== undefined && { fields }) });
        };
      }
      const v = Reflect.get(t, k);
      return typeof v === "function" ? v.bind(k === "child" ? receiver : t) : v;
    },
  });
  return { logger, lines };
}

const OBJECT_STORE_CONFIG = {
  extensionConfig: { "fake-bootstrap-b": { bucket: "bootstrap", secretKey: "s3cret" } },
};

/** A declarative plugin with one theme (no assets); `radius` tells the versions apart. */
const themePkg = (name: string, version: string, radius: number) =>
  pluginTgz({
    manifest: { name, version },
    files: {
      "themes/neon.json": JSON.stringify({
        name: { en: "neon en", zh: "neon zh" },
        schemes: { dark: { radius: { sm: radius } }, light: { radius: { md: radius } } },
      }),
    },
  });

/** A skills-only plugin whose skill's description names the version. */
const describedSkillPkg = (name: string, version: string) =>
  pluginTgz({
    manifest: { name, version },
    files: {
      "skills/hello/SKILL.md": `---\nname: hello\ndescription: Says hello ${version}.\n---\nSay hello.\n`,
    },
  });

describe("a declarative entry whose pin moves (core#710)", () => {
  afterAll(stopAll);

  it("a raised pin becomes the platform version; one moved to another source is kept", async () => {
    await reset();
    const v1 = await fixture([
      { bytes: await packFake("fake-bootstrap-b") },
      { bytes: await themePkg("brand", "1.0.0", 2), builtin: true },
      { bytes: await describedSkillPkg("delta", "1.0.0"), required: false },
      { bytes: await describedSkillPkg("omega", "1.0.0"), required: false },
    ]);
    const k = await boot(v1, OBJECT_STORE_CONFIG);
    await loginAdmin(k);
    // The super admin moves omega to 1.2.0 from a file, above what the manifest will pin
    const prep = await admin({
      method: "POST",
      url: "/api/v1/admin/catalog/import/file",
      headers: { "content-type": "application/octet-stream" },
      payload: Buffer.from(await describedSkillPkg("omega", "1.2.0")),
    });
    expect(prep.statusCode, prep.body).toBe(200);
    const { stagingId, review } = prep.json();
    const preview = await admin({
      method: "GET",
      url: `/api/v1/admin/catalog/imports/${stagingId}/update-preview`,
    });
    expect(preview.statusCode, preview.body).toBe(200);
    const updated = await admin({
      method: "POST",
      url: `/api/v1/admin/catalog/imports/${stagingId}/update`,
      payload: { reviewHash: review.reviewHash, diffHash: preview.json().diffHash },
    });
    expect(updated.statusCode, updated.body).toBeLessThan(300);
    await stopAll();

    // The new manifest raises every declarative pin
    const v2 = await fixture([
      { bytes: await packFake("fake-bootstrap-b") },
      { bytes: await themePkg("brand", "1.1.0", 6), builtin: true },
      { bytes: await describedSkillPkg("delta", "1.1.0"), required: false },
      { bytes: await describedSkillPkg("omega", "1.1.0"), required: false },
    ]);
    const k2 = await boot(v2, OBJECT_STORE_CONFIG);
    expect(await k2.app.get(BootstrapService).isDone(v2.manifest)).toBe(true);
    expect((await audits("bootstrap.completed")).at(-1)?.detail).toMatchObject({
      results: [
        { name: "fake-bootstrap-b", action: "kept", version: "0.1.0" },
        { name: "brand", action: "upgraded", version: "1.1.0" },
        { name: "delta", action: "upgraded", version: "1.1.0" },
        // the super admin's version stands, and the result names it
        { name: "omega", action: "kept", version: "1.2.0" },
      ],
    });
    expect(
      await db
        .selectFrom("catalog_items")
        .select(["name", "latest_version", "platform_synced_version", "builtin"])
        .where("name", "in", ["brand", "delta", "omega"])
        .orderBy("name")
        .execute(),
    ).toEqual([
      { name: "brand", latest_version: "1.1.0", platform_synced_version: "1.1.0", builtin: true },
      { name: "delta", latest_version: "1.1.0", platform_synced_version: "1.1.0", builtin: false },
      { name: "omega", latest_version: "1.2.0", platform_synced_version: "1.2.0", builtin: false },
    ]);
    // The platform components moved with it: the skill and the theme of the new version
    const skills = await db
      .selectFrom("platform_skills")
      .select(["plugin_name", "description"])
      .where("plugin_name", "in", ["delta", "omega"])
      .where("deleted_at", "is", null)
      .orderBy("plugin_name")
      .execute();
    expect(skills).toEqual([
      { plugin_name: "delta", description: "Says hello 1.1.0." },
      { plugin_name: "omega", description: "Says hello 1.2.0." },
    ]);
    const theme = await db
      .selectFrom("platform_themes")
      .select("current_version")
      .where("plugin_name", "=", "brand")
      .where("deleted_at", "is", null)
      .executeTakeFirstOrThrow();
    expect(theme.current_version).toBe(2);
  });
});

describe("an entry with an extension whose pin moves (core#727)", () => {
  afterAll(stopAll);

  const platformSkills = (plugin: string) =>
    db
      .selectFrom("platform_skills")
      .select("name")
      .where("plugin_name", "=", plugin)
      .where("deleted_at", "is", null)
      .orderBy("name")
      .execute()
      .then((rows) => rows.map((r) => r.name));
  const platformVersions = () =>
    db
      .selectFrom("catalog_items")
      .select(["name", "latest_version", "platform_synced_version"])
      .where("name", "in", ["alpha", "gamma"])
      .orderBy("name")
      .execute();

  it("the raised extension's version becomes the platform version; a disabled item waits", async () => {
    await reset();
    const v1 = await fixture([
      { bytes: await packFake("fake-bootstrap-b") },
      {
        bytes: await lifePkg({ name: "alpha", version: "1.0.0", skills: ["one"] }),
        required: false,
      },
      {
        bytes: await lifePkg({ name: "gamma", version: "1.0.0", skills: ["one"] }),
        required: false,
      },
    ]);
    const k = await boot(v1, OBJECT_STORE_CONFIG);
    expect(await platformSkills("alpha")).toEqual(["one"]);
    await loginAdmin(k);
    // The super admin disables gamma on the deployment
    const gamma = await db
      .selectFrom("catalog_items")
      .select("id")
      .where("name", "=", "gamma")
      .executeTakeFirstOrThrow();
    const pv = await admin({
      method: "POST",
      url: `/api/v1/admin/catalog/items/${gamma.id}/scope/preview`,
      payload: { disabled: true },
    });
    expect(pv.statusCode, pv.body).toBe(200);
    const off = await admin({
      method: "PUT",
      url: `/api/v1/admin/catalog/items/${gamma.id}/disabled`,
      payload: { disabled: true, scopeHash: pv.json().scopeHash },
    });
    expect(off.statusCode, off.body).toBeLessThan(300);
    await stopAll();

    const v2 = await fixture([
      { bytes: await packFake("fake-bootstrap-b") },
      {
        bytes: await lifePkg({ name: "alpha", version: "1.1.0", skills: ["one", "two"] }),
        required: false,
      },
      {
        bytes: await lifePkg({ name: "gamma", version: "1.1.0", skills: ["one", "two"] }),
        required: false,
      },
    ]);
    const k2 = await boot(v2, OBJECT_STORE_CONFIG);
    expect(await k2.app.get(BootstrapService).isDone(v2.manifest)).toBe(true);
    expect((await audits("bootstrap.completed")).at(-1)?.detail).toMatchObject({
      results: [
        { name: "fake-bootstrap-b", action: "kept", version: "0.1.0" },
        { name: "alpha", action: "upgraded", version: "1.1.0" },
        { name: "gamma", action: "upgraded", version: "1.1.0" },
      ],
    });
    // alpha's platform moved with its extension; gamma's waits until the super admin enables it
    expect(await platformVersions()).toEqual([
      { name: "alpha", latest_version: "1.1.0", platform_synced_version: "1.1.0" },
      { name: "gamma", latest_version: "1.1.0", platform_synced_version: "1.0.0" },
    ]);
    expect(await platformSkills("alpha")).toEqual(["one", "two"]);
    expect(await platformSkills("gamma")).toEqual(["one"]);
    expect((await audits("plugin.platform_updated")).map((a) => a.detail)).toEqual([
      expect.objectContaining({ name: "alpha", from: "1.0.0", to: "1.1.0" }),
    ]);
    expect(k2.app.get(ExtensionHost).current("alpha")?.manifest.version).toBe("1.1.0");

    // A restart with the same manifest changes nothing more
    await stopAll();
    await boot(v2, OBJECT_STORE_CONFIG);
    expect(await platformVersions()).toEqual([
      { name: "alpha", latest_version: "1.1.0", platform_synced_version: "1.1.0" },
      { name: "gamma", latest_version: "1.1.0", platform_synced_version: "1.0.0" },
    ]);
  });

  it("an extension already at the pin whose platform stayed behind is caught up", async () => {
    await reset();
    const v1 = await fixture([
      { bytes: await packFake("fake-bootstrap-b") },
      {
        bytes: await lifePkg({ name: "alpha", version: "1.0.0", skills: ["one"] }),
        required: false,
      },
    ]);
    await boot(v1, OBJECT_STORE_CONFIG);
    await stopAll();
    const v2 = await fixture([
      { bytes: await packFake("fake-bootstrap-b") },
      {
        bytes: await lifePkg({ name: "alpha", version: "1.1.0", skills: ["one", "two"] }),
        required: false,
      },
    ]);
    await boot(v2, OBJECT_STORE_CONFIG);
    await stopAll();
    // A run before core#727 left the platform on 1.0.0 with the extension on 1.1.0
    await db
      .updateTable("catalog_items")
      .set({ platform_synced_version: "1.0.0" })
      .where("name", "=", "alpha")
      .execute();
    await db.deleteFrom("bootstrap_runs").execute();
    await boot(v2, OBJECT_STORE_CONFIG);
    expect((await audits("bootstrap.completed")).at(-1)?.detail).toMatchObject({
      results: [
        { name: "fake-bootstrap-b", action: "kept", version: "0.1.0" },
        { name: "alpha", action: "upgraded", version: "1.1.0" },
      ],
    });
    expect((await platformVersions())[0]).toEqual({
      name: "alpha",
      latest_version: "1.1.0",
      platform_synced_version: "1.1.0",
    });
  });
});

describe("a preinstall with a scope", () => {
  afterAll(stopAll);
  type Item = { id: string; name: string; builtin: boolean; scope: string; disabled: boolean };
  const itemNamed = async (name: string) =>
    (
      (await admin({ method: "GET", url: "/api/v1/admin/catalog/items" })).json().items as Item[]
    ).find((i) => i.name === name);

  it("a preinstall with scope all is on in every org and switchable", async () => {
    await reset();
    const fx = await fixture([
      { bytes: await skillPkg("delta"), required: false },
      { bytes: await packFake("fake-bootstrap-b") },
    ]);
    const first = fx.manifest.plugins[0];
    if (first === undefined) throw new Error("no entry");
    first.scope = "all";
    const k = await boot(fx, OBJECT_STORE_CONFIG);
    await loginAdmin(k);
    expect(await itemNamed("delta")).toMatchObject({
      builtin: false,
      scope: "all",
      disabled: false,
    });
    const orgId = await createOrgWithProviders(k, admin, "Scoped");
    const item = (await itemNamed("delta")) as Item;
    const off = await admin({
      method: "PUT",
      url: `/api/v1/orgs/${orgId}/catalog/${item.id}/switch`,
      payload: { enabled: false },
    });
    expect(off.statusCode, off.body).toBe(200);
  });

  it("a preinstall without scope stays optional and off", async () => {
    await reset();
    const fx = await fixture([
      { bytes: await skillPkg("delta"), required: false },
      { bytes: await packFake("fake-bootstrap-b") },
    ]);
    const k = await boot(fx, OBJECT_STORE_CONFIG);
    await loginAdmin(k);
    expect(await itemNamed("delta")).toMatchObject({ builtin: false, scope: "optional" });
  });
});

describe("a builtin entry", () => {
  afterAll(stopAll);
  type Item = { id: string; name: string; builtin: boolean; scope: string; disabled: boolean };
  const itemNamed = async (name: string) =>
    (
      (await admin({ method: "GET", url: "/api/v1/admin/catalog/items" })).json().items as Item[]
    ).find((i) => i.name === name);

  it("is skipped by the first pass, imported once the object store runs, builtin and locked on in orgs", async () => {
    await reset();
    // Listed before the object store: the first pass would fail it with storage.unavailable
    const fx = await fixture([
      { bytes: await skillPkg("delta"), builtin: true },
      { bytes: await packFake("fake-bootstrap-b") },
    ]);
    expect(fx.manifest.plugins[0]).toMatchObject({ required: false, builtin: true });
    const { logger, lines } = recordingLogger();
    const k = await boot(fx, OBJECT_STORE_CONFIG, logger);
    // Deferred, not failed: no entry failure and no "could not be installed" line in any pass
    expect(lines.filter((l) => l.msg.includes("could not be installed"))).toEqual([]);
    expect(await k.app.get(BootstrapService).isDone(fx.manifest)).toBe(true);
    expect((await audits("bootstrap.completed")).at(-1)?.detail).toMatchObject({
      results: [
        { name: "delta", action: "imported", version: "1.0.0" },
        { name: "fake-bootstrap-b", action: "installed", version: "0.1.0" },
      ],
    });
    await loginAdmin(k);
    expect(await itemNamed("delta")).toMatchObject({
      builtin: true,
      scope: "all",
      disabled: false,
    });
    const orgId = await createOrgWithProviders(k, admin, "Builtin");
    const item = (await itemNamed("delta")) as Item;
    const off = await admin({
      method: "PUT",
      url: `/api/v1/orgs/${orgId}/catalog/${item.id}/switch`,
      payload: { enabled: false },
    });
    expect(off.statusCode, off.body).toBe(409);
    expect(off.json().error.code).toBe("plugin.scope_locked");
  });

  it("a failing builtin entry does not stop the start; the run stays not done", async () => {
    await reset();
    const fx = await fixture([
      { bytes: await packFake("fake-bootstrap-b") },
      { bytes: await skillPkg("delta"), builtin: true },
    ]);
    // The pinned package holds another plugin than the entry names
    const wrong = await skillPkg("other");
    const delta = fx.manifest.plugins[1] as BootstrapManifest["plugins"][number];
    await writeFile(join(fx.dir, bootstrapFileName(delta)), wrong);
    delta.integrity = `sha512-${createHash("sha512").update(wrong).digest("base64")}`;
    const { logger, lines } = recordingLogger();
    const k = await boot(fx, OBJECT_STORE_CONFIG, logger);
    expect(k.port).toBeGreaterThan(0);
    expect(await k.app.get(BootstrapService).isDone(fx.manifest)).toBe(false);
    expect((await installs()).map((r) => r.name)).toEqual(["fake-bootstrap-b"]);
    expect(
      lines.some((l) => l.level === "error" && l.msg.includes("retried on the next start")),
    ).toBe(true);
  });

  it("without a configured object store: skipped by the first pass, failed by the second, the start continues", async () => {
    await reset();
    const fx = await fixture([
      { bytes: await packFake("fake-bootstrap-b") },
      { bytes: await skillPkg("delta"), builtin: true },
    ]);
    const { logger, lines } = recordingLogger();
    // No extensionConfig: fake-bootstrap-b waits for its config, so no object store runs
    const k = await boot(fx, {}, logger);
    expect(k.port).toBeGreaterThan(0);
    expect(k.app.get(StorageService).available).toBe(false);
    expect(await k.app.get(BootstrapService).isDone(fx.manifest)).toBe(false);
    // Tried once, by the second pass
    const failed = lines.filter((l) => l.msg.includes("a plugin could not be installed"));
    expect(failed.map((l) => l.fields?.plugin)).toEqual(["delta"]);
    expect(
      lines.find((l) => l.msg.includes("retried on the next start"))?.fields?.failures,
    ).toEqual([expect.objectContaining({ name: "delta", code: "storage.unavailable" })]);
  });

  it("an org-owned item named like the entry is never touched; the entry fails with plugin.name_taken", async () => {
    await reset();
    await db.insertInto("orgs").values({ id: "org-held", slug: "held", name: "Held" }).execute();
    await db
      .insertInto("catalog_items")
      .values({
        id: "00000000-0000-4000-8000-0000000000bb",
        name: "delta",
        package_name: "@held/delta",
        publisher: "Held",
        description: "delta",
        latest_version: "1.0.0",
        created_by: null,
        owner_org_id: "org-held",
      })
      .execute();
    const before = await db
      .selectFrom("catalog_items")
      .select(["builtin", "scope", "disabled", "scope_version", "updated_at"])
      .where("name", "=", "delta")
      .executeTakeFirstOrThrow();
    const fx = await fixture([
      { bytes: await packFake("fake-bootstrap-b") },
      { bytes: await skillPkg("delta"), builtin: true },
    ]);
    const { logger, lines } = recordingLogger();
    const k = await boot(fx, OBJECT_STORE_CONFIG, logger);
    expect(k.port).toBeGreaterThan(0);
    expect(
      await db
        .selectFrom("catalog_items")
        .select(["builtin", "scope", "disabled", "scope_version", "updated_at"])
        .where("name", "=", "delta")
        .execute(),
    ).toEqual([before]);
    expect(await k.app.get(BootstrapService).isDone(fx.manifest)).toBe(false);
    expect(
      lines.find((l) => l.msg.includes("retried on the next start"))?.fields?.failures,
    ).toEqual([expect.objectContaining({ name: "delta", code: "plugin.name_taken" })]);
  });

  it("a builtin entry a super admin removed is imported again by the next run", async () => {
    await reset();
    const fx = await fixture([
      { bytes: await packFake("fake-bootstrap-b") },
      { bytes: await skillPkg("delta"), builtin: true },
    ]);
    const k = await boot(fx, OBJECT_STORE_CONFIG);
    await loginAdmin(k);
    const item = (await itemNamed("delta")) as Item;
    const del = await admin({ method: "DELETE", url: `/api/v1/admin/catalog/items/${item.id}` });
    expect(del.statusCode, del.body).toBe(204);
    expect(await itemNamed("delta")).toBeUndefined();
    await stopAll();

    // A core upgrade: a new manifest (one more entry) runs the step again
    const extra = await fixture([
      { bytes: await lifePkg({ name: "epsilon", version: "1.0.0" }), required: false },
    ]);
    const epsilon = extra.manifest.plugins[0] as BootstrapManifest["plugins"][number];
    await writeFile(
      join(fx.dir, bootstrapFileName(epsilon)),
      await readFile(join(extra.dir, bootstrapFileName(epsilon))),
    );
    fx.manifest.plugins.push(epsilon);
    const k2 = await boot(fx, OBJECT_STORE_CONFIG);
    expect(await k2.app.get(BootstrapService).isDone(fx.manifest)).toBe(true);
    admin = await session(k2, "root");
    expect(await itemNamed("delta")).toMatchObject({ builtin: true, scope: "all" });
    expect((await audits("bootstrap.completed")).at(-1)?.detail).toMatchObject({
      results: [
        { name: "fake-bootstrap-b", action: "kept" },
        { name: "delta", action: "imported", version: "1.0.0" },
        { name: "epsilon", action: "installed", version: "1.0.0" },
      ],
    });
  });

  it("with an extension: enabled in every org, existing and later, and locked on (not required)", async () => {
    await reset();
    // A deployment with an org before the builtin entry exists
    const before = await fixture([{ bytes: await packFake("fake-bootstrap-b") }]);
    const k1 = await boot(before, OBJECT_STORE_CONFIG);
    await loginAdmin(k1);
    const existing = await createOrgWithProviders(k1, admin, "Existing");
    await stopAll();

    // A core upgrade adds a builtin, not required entry that ships an extension (like file-preview)
    const fx = await fixture([
      { bytes: await packFake("fake-bootstrap-b") },
      { bytes: await lifePkg({ name: "eta", version: "1.0.0" }), builtin: true },
    ]);
    const k = await boot(fx, OBJECT_STORE_CONFIG);
    admin = await session(k, "root");
    expect((await installs()).find((r) => r.name === "eta")).toMatchObject({
      required: false,
      desired_state: "enabled",
    });
    expect(await itemNamed("eta")).toMatchObject({ builtin: true, scope: "all" });
    const later = await createOrgWithProviders(k, admin, "Later");

    for (const orgId of [existing, later]) {
      // No org config row: the builtin item alone turns it on
      expect(
        await db
          .selectFrom("component_org_switches")
          .where("kind", "=", "extension")
          .select("component_id as plugin")
          .where("org_id", "=", orgId)
          .where("component_id", "=", "eta")
          .execute(),
      ).toEqual([]);
      const enabled = await withOrgScope(orgId, () =>
        k.app.get(ExtensionHost).enabledPlugins(orgId),
      );
      expect(enabled.has("eta")).toBe(true);
      expect(await isExtensionEnabled(db, orgId, "eta")).toBe(true);
      expect(await enabledExtensionsByOrg(db, ["eta"]).execute()).toContainEqual({
        org_id: orgId,
        plugin: "eta",
      });
      // The org view: enabled, not switchable, not required
      const list = await admin({ method: "GET", url: `/api/v1/orgs/${orgId}/extensions` });
      expect(list.statusCode, list.body).toBe(200);
      const eta = (list.json().extensions as { plugin: string }[]).find((p) => p.plugin === "eta");
      expect(eta).toMatchObject({ enabled: true, required: false, switchable: false });
      // Its tools reach the org's agents
      const tools = await withOrgScope(orgId, () =>
        k.app.get(ToolRegistry).forAgent(orgId, {
          source: "web",
          disabledTools: onlyBuiltins([{ kind: "plugin", plugin: "eta", name: "wait" }]),
        }),
      );
      expect(tools.tools.map((t) => t.key)).toEqual(["plugin__eta__wait"]);
      // Switching it off is refused: its plugin is builtin
      const off = await admin({
        method: "PUT",
        url: `/api/v1/orgs/${orgId}/extensions/eta`,
        payload: { enabled: false },
      });
      expect(off.statusCode, off.body).toBe(409);
    }
  });
});

const ICON =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"><rect width="1" height="1"/></svg>';

/**
 * fake-im (channel@1, with a setup guide) at `version`: with an icon and its guide, or (`bare`)
 * with neither, like the bootstrap plugins released before they shipped files.
 */
const imPkg = (version: string, bare = false) =>
  packFake("fake-im", async (dir) => {
    for (const file of ["package.json", join(".capybara-plugin", "plugin.json")]) {
      const path = join(dir, file);
      const json = JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
      json.version = version;
      if (file !== "package.json") {
        if (bare) delete json.setupGuides;
        else json.icon = "./icon.svg";
      }
      await writeFile(path, JSON.stringify(json, null, 2));
    }
    const src = join(dir, "src", "index.ts");
    await writeFile(
      src,
      (await readFile(src, "utf8")).replace('version: "0.1.0"', `version: "${version}"`),
    );
    if (bare) await rm(join(dir, "guides"), { recursive: true });
    else await writeFile(join(dir, "icon.svg"), ICON);
  });

describe("bootstrap plugins with an icon and setup guides, no object store", () => {
  afterAll(stopAll);

  /** The item of fake-im, its icon and its guide as the super admin and an org read them. */
  async function expectFilesServed(k: TestKernel, version: string): Promise<void> {
    expect(k.app.get(StorageService).available).toBe(false);
    admin = await session(k, "root");
    const items = (await admin({ method: "GET", url: "/api/v1/admin/catalog/items" })).json()
      .items as { id: string; name: string; latestVersion: string }[];
    const item = items.find((i) => i.name === "fake-im");
    expect(item).toBeDefined();
    const id = item?.id as string;
    const icon = await admin({ method: "GET", url: `/api/v1/admin/catalog/items/${id}/icon` });
    expect(icon.statusCode, icon.body).toBe(200);
    expect(icon.headers["content-type"]).toContain("image/svg+xml");
    expect(icon.body).toBe(ICON);
    const orgId = await createOrgWithProviders(k, admin, `Org ${version}`);
    const orgIcon = await admin({ method: "GET", url: `/api/v1/orgs/${orgId}/catalog/${id}/icon` });
    expect(orgIcon.statusCode, orgIcon.body).toBe(200);
    const guide = await admin({
      method: "GET",
      url: `/api/v1/orgs/${orgId}/catalog/${id}/guides/fake-im-app?mode=webhook`,
    });
    expect(guide.statusCode, guide.body).toBe(200);
    const g = guide.json().guide as { version: string; blocks: { kind: string; text?: string }[] };
    expect(g.version).toBe(version);
    const code = g.blocks.filter((b) => b.kind === "code");
    expect(code).toHaveLength(1);
    expect(code[0]?.text?.length).toBeGreaterThan(0);
    // the bytes are in PG, keyed by the sha256 the version row records
    const v = await db
      .selectFrom("catalog_item_versions")
      .select(["files", "object_prefix"])
      .where("item_id", "=", id)
      .where("version", "=", version)
      .executeTakeFirstOrThrow();
    expect(v.object_prefix).toBeNull();
    const shas = (v.files as { sha256: string }[]).map((f) => f.sha256);
    expect(shas.length).toBe(3);
    const stored = await db
      .selectFrom("catalog_files")
      .select("sha256")
      .where("sha256", "in", shas)
      .execute();
    expect(stored).toHaveLength(new Set(shas).size);
  }

  it("a fresh deployment starts, and the item's icon and guide render", async () => {
    await reset();
    const fx = await fixture([{ bytes: await imPkg("0.2.0"), required: true }]);
    const k = await boot(fx);
    await loginAdmin(k);
    await expectFilesServed(k, "0.2.0");
  });

  it("an upgrade from a version without files stores them on the next manifest", async () => {
    await reset();
    const v1 = await fixture([{ bytes: await imPkg("0.1.0", true), required: true }]);
    await boot(v1);
    await stopAll();
    const v2 = await fixture([{ bytes: await imPkg("0.2.0"), required: true }]);
    const k = await boot(v2);
    await loginAdmin(k);
    expect((await installs()).map((r) => [r.name, r.version])).toEqual([["fake-im", "0.2.0"]]);
    await expectFilesServed(k, "0.2.0");
  });
});

describe("config-declared names and the lock", () => {
  beforeEach(reset);

  it("an entry also declared in the config extensions list is kept: config wins, no install record", async () => {
    const fx = await fixture([{ bytes: await lifePkg({ name: "perm-a", version: "1.0.0" }) }]);
    const k = await boot(fx, { extensions: [MODEL_FAKE, PERM_A] });
    expect(k.app.get(ExtensionHost).sourceOf("perm-a")).toBe("config");
    expect(await installs()).toEqual([]);
    expect((await audits("bootstrap.completed")).at(-1)?.detail).toMatchObject({
      results: [{ name: "perm-a", action: "kept", version: "1.0.0" }],
    });
  });

  it("a run longer than the lock's TTL keeps lock:bootstrap by renewal; another holder cannot take it", async () => {
    const fx = await fixture([{ bytes: await lifePkg({ name: "alpha", version: "1.0.0" }) }]);
    const ttlMs = 30_000;
    const k = await boot(undefined, {}, createLogger("error"), [
      { provide: BOOTSTRAP_LOCK_TTL, useValue: ttlMs },
    ]);
    const probe = new Redis(rd.url);
    const bootstrap = k.app.get(BootstrapService);
    const locks = k.app.get(LockService);
    const now = Date.now();
    vi.useFakeTimers({ ...LOCK_FAKE_CLOCK, now });
    let renewed = false;
    try {
      const imports = {
        prepare: async (...a: Parameters<PluginImport["prepare"]>) => {
          // Hold the bootstrap operation open at the import boundary. Advance only
          // after Redis has applied the previous renewal to this holder's key.
          const owner = await probe.get("lock:bootstrap");
          expect(owner).not.toBeNull();
          const renew = locks.renew.bind(locks);
          const bootstrapRenew = vi.fn(renew);
          const spy = vi
            .spyOn(locks, "renew")
            .mockImplementation((key, holder, ttl) =>
              key === "lock:bootstrap" ? bootstrapRenew(key, holder, ttl) : renew(key, holder, ttl),
            );
          try {
            expect(await renewalPeriods(bootstrapRenew, ttlMs / 3, 8)).toEqual(Array(8).fill(true));
            expect(bootstrapRenew.mock.calls).toEqual(
              Array(8).fill(["lock:bootstrap", owner, ttlMs]),
            );
            expect(Date.now() - now).toBeGreaterThan(2 * ttlMs);
            expect(await probe.get("lock:bootstrap")).toBe(owner);
            expect(await probe.set("lock:bootstrap", "other", "PX", 1_000, "NX")).toBeNull();
            renewed = true;
          } finally {
            spy.mockRestore();
          }
          return k.app.get(PluginImport).prepare(...a);
        },
        confirmBootstrap: (...a: Parameters<PluginImport["confirmBootstrap"]>) =>
          k.app.get(PluginImport).confirmBootstrap(...a),
        prepareGit: (...a: Parameters<PluginImport["prepareGit"]>) =>
          k.app.get(PluginImport).prepareGit(...a),
      };
      const r = await runBootstrap(bootstrap, {
        manifest: fx.manifest,
        dir: fx.dir,
        imports,
        updater: k.app.get(PlatformPluginUpdater),
      });
      expect(renewed).toBe(true);
      expect(r.results).toEqual([{ name: "alpha", action: "installed", version: "1.0.0" }]);
      expect(await probe.exists("lock:bootstrap")).toBe(0);
    } finally {
      vi.useRealTimers();
      probe.disconnect();
    }
  });

  it("a run that loses lock:bootstrap mid-run rejects naming the lock and records nothing as done", async () => {
    const fx = await fixture([{ bytes: await lifePkg({ name: "alpha", version: "1.0.0" }) }]);
    // the lock's TTL is 1.5 s (BOOTSTRAP_LOCK_TTL)
    const k = await boot(undefined, {}, createLogger("error"), shortLock);
    const probe = new Redis(rd.url);
    const bootstrap = k.app.get(BootstrapService);
    try {
      const imports = {
        prepare: async (...a: Parameters<PluginImport["prepare"]>) => {
          // another holder takes the key while the run is busy: the next renewal (500 ms) fails
          await probe.set("lock:bootstrap", "another-replica", "PX", 10_000);
          await new Promise((r) => setTimeout(r, 1_500));
          return k.app.get(PluginImport).prepare(...a);
        },
        confirmBootstrap: (...a: Parameters<PluginImport["confirmBootstrap"]>) =>
          k.app.get(PluginImport).confirmBootstrap(...a),
        prepareGit: (...a: Parameters<PluginImport["prepareGit"]>) =>
          k.app.get(PluginImport).prepareGit(...a),
      };
      await expect(
        runBootstrap(bootstrap, {
          manifest: fx.manifest,
          dir: fx.dir,
          imports,
          updater: k.app.get(PlatformPluginUpdater),
        }),
      ).rejects.toThrow("lock lost: lock:bootstrap");
      const runs = await db
        .selectFrom("bootstrap_runs")
        .select("manifest_sha256")
        .where("manifest_sha256", "=", bootstrapManifestSha256(fx.manifest))
        .execute();
      expect(runs).toEqual([]);
      // the other holder's key is left alone
      expect(await probe.get("lock:bootstrap")).toBe("another-replica");
    } finally {
      await probe.del("lock:bootstrap");
      probe.disconnect();
    }
  });

  it("a crashed holder's lock:bootstrap expires within its TTL and the waiting run goes on", async () => {
    const fx = await fixture([{ bytes: await lifePkg({ name: "alpha", version: "1.0.0" }) }]);
    const k = await boot(undefined);
    const crashed = new Redis(rd.url);
    try {
      // a holder that took the lock and died: nobody renews it
      await crashed.set("lock:bootstrap", "crashed-replica", "PX", 800);
      const t0 = Date.now();
      const r = await runBootstrap(k.app.get(BootstrapService), {
        manifest: fx.manifest,
        dir: fx.dir,
        imports: k.app.get(PluginImport),
        updater: k.app.get(PlatformPluginUpdater),
      });
      expect(Date.now() - t0).toBeGreaterThanOrEqual(500);
      expect(r.results).toEqual([{ name: "alpha", action: "installed", version: "1.0.0" }]);
    } finally {
      crashed.disconnect();
    }
  });

  it("stop() ends a start that waits for the bootstrap lock", async () => {
    const fx = await fixture([{ bytes: await lifePkg({ name: "alpha", version: "1.0.0" }) }]);
    const lockKey = `lock:${BOOTSTRAP_LOCK_KEY}`;
    const holder = new Redis(rd.url);
    try {
      await holder.set(lockKey, "another-replica");
      const config: KernelConfig = runConfig(
        { pg: pgc.url, redis: rd.url },
        { roles: ["api"], extensionHost: { dir: extensionsDir }, log: { level: "error" } },
      );
      const k = await buildKernel(config, {
        env: {},
        logger: createLogger("error"),
        bootstrap: { dir: fx.dir },
        bootstrapManifest: fx.manifest,
      });
      const waiting = gate();
      const redis = k.app.get<Redis>(REDIS);
      const sendCommand = redis.sendCommand.bind(redis);
      const observeContention = vi
        .spyOn(redis, "sendCommand")
        .mockImplementation((command, stream) => {
          const reply = sendCommand(command, stream);
          if (
            command.name !== "set" ||
            command.args[0] !== lockKey ||
            !command.args.includes("NX")
          ) {
            return reply;
          }
          return Promise.resolve(reply).then((result) => {
            if (result === null) waiting.open();
            return result;
          });
        });
      try {
        const started = k.start();
        await Promise.race([
          waiting.promise,
          started.then(() => {
            throw new Error("The kernel started without waiting for the lock");
          }),
        ]);
        await Promise.all([
          expect(started).rejects.toMatchObject({ name: "AbortError" }),
          k.close(),
        ]);
        expect(await holder.get(lockKey)).toBe("another-replica");
        expect(await installs()).toEqual([]);
      } finally {
        observeContention.mockRestore();
        await k.close();
      }
    } finally {
      await holder.del(lockKey);
      holder.disconnect();
    }
  });

  it("reports admission_refused during enableOrWarn as leftDisabled instead of aborting bootstrap", async () => {
    await reset();
    const fx = await fixture([{ bytes: await lifePkg({ name: "alpha", version: "1.0.0" }) }]);
    const k = await boot(fx);
    // Simulate a required plugin left disabled whose enable is refused by trust admission, and
    // clear `bootstrap_runs` so the bootstrap run re-evaluates the entry instead of returning early.
    await db.deleteFrom("bootstrap_runs").execute();
    await db
      .updateTable("extension_installs")
      .set({ desired_state: "disabled", enabled_at: null })
      .where("name", "=", "alpha")
      .execute();
    const ops = k.app.get(ExtensionAdminOps);
    const spy = vi
      .spyOn(ops, "enableUnlessOccupied")
      .mockRejectedValueOnce(
        new ApiError(
          "extension.admission_refused",
          "Extension alpha 1.0.0 did not pass trust admission",
        ),
      );
    try {
      const r = await k.app.get(BootstrapService).run({
        dir: fx.dir,
        manifest: fx.manifest,
        imports: k.app.get(PluginImport),
        updater: k.app.get(PlatformPluginUpdater),
      });
      expect(r.results).toEqual([
        {
          name: "alpha",
          action: "kept",
          version: "1.0.0",
          leftDisabled: {
            code: "extension.admission_refused",
            message: "Extension alpha 1.0.0 did not pass trust admission",
          },
        },
      ]);
      expect(
        await db
          .selectFrom("extension_installs")
          .select("desired_state")
          .where("name", "=", "alpha")
          .executeTakeFirstOrThrow(),
      ).toEqual({ desired_state: "disabled" });
    } finally {
      spy.mockRestore();
    }
  });
});
