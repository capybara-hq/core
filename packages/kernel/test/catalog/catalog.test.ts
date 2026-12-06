import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type FakeNpmRegistry,
  fakeExtensionEntry,
  startFakeNpmRegistry,
  startTestPostgres,
  startTestRedis,
  startTestS3,
  type TestContainer,
  type TestS3,
} from "@capybara-hq/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CatalogService } from "../../src/catalog/catalog.service.js";
import { CatalogScopeService } from "../../src/catalog/catalog-scope.service.js";
import { PluginImport } from "../../src/catalog/plugin-import.js";
import type { KernelConfig } from "../../src/config/schema.js";
import { type KernelSchemaDb, kernelDb } from "../../src/db/kernel-schema.js";
import { migrate } from "../../src/db/migrator.js";
import { createDb } from "../../src/db/pool.js";
import { ExtensionAdminOps } from "../../src/extensions/admin-ops.js";
import { ExtensionRevisionGrants } from "../../src/extensions/revision-grants.js";
import { asPlatform } from "../../src/infra/database/org-scope.js";
import { KERNEL_MIGRATIONS_DIR } from "../../src/kernel.js";
import { StorageService } from "../../src/storage/storage.service.js";
import { importReviewConfirmation } from "../helpers/catalog-review.js";
import { truncateTables } from "../helpers/db.js";
import { accountsFor } from "../helpers/identity.js";
import { MODEL_FAKE } from "../helpers/model-plugins.js";
import { approveBody } from "../helpers/permissions.js";
import { legacyTgz, packFake } from "../helpers/plugin-packages.js";
import { PW, type Req, runConfig, session, startKernel, type TestKernel } from "../helpers/runs.js";
import { bundlePlugin, skillPlugin } from "./packages.js";

/**
 * The platform catalog's items (one kind: every item is a plugin): list and detail, scope,
 * delete, installing an item's extension on the deployment, and the import entry points that are
 * not about the review itself (plugin-import.test.ts covers the review).
 */

const OBJECT_STORE = fakeExtensionEntry("fake-object-store");
const CONNECTOR = fakeExtensionEntry("fake-connector");

const MAX_BYTES = 4 * 1024 * 1024;
const sha256 = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
const sri = (b: Uint8Array) => `sha512-${createHash("sha512").update(b).digest("base64")}`;

let pgc: TestContainer;
let rd: TestContainer;
let s3: TestS3;
let db: KernelSchemaDb;
let destroyDb: () => Promise<void>;
let reg: FakeNpmRegistry;
let pluginsDir: string;
/** The fake `fake-tools-ui` packed (a plugin with an extension, version 0.1.0). */
let toolsUi: Uint8Array;
let k: TestKernel;
let admin: Req;
let member: Req;
let memberId: string;
let adminId: string;

beforeAll(async () => {
  [pgc, rd, s3] = await Promise.all([startTestPostgres(), startTestRedis(), startTestS3()]);
  await migrate(pgc.url, { schema: "capybara", dir: KERNEL_MIGRATIONS_DIR });
  const raw = createDb(pgc.url, 3);
  db = kernelDb(raw);
  destroyDb = () => raw.destroy();
  toolsUi = await packFake("fake-tools-ui");
  pluginsDir = await mkdtemp(join(tmpdir(), "kernel-directory-"));
  reg = await startFakeNpmRegistry({
    packages: [
      { name: "@capybara-hq/test-plugin-fake-tools-ui", version: "0.1.0", tgz: toolsUi },
      {
        name: "@acme/plugin-pdf-tools",
        version: "2.0.0",
        tgz: await skillPlugin("pdf-tools", { version: "2.0.0" }),
      },
      {
        name: "@acme/plugin-tampered",
        version: "1.0.0",
        tgz: await skillPlugin("tampered"),
        integrity: sri(new Uint8Array(1)),
      },
      {
        name: "@acme/plugin-legacy",
        version: "1.0.0",
        tgz: await legacyTgz({ packageName: "@acme/plugin-legacy" }),
      },
    ],
  });
  const config: KernelConfig = runConfig(
    { pg: pgc.url, redis: rd.url },
    {
      roles: ["api", "worker"],
      extensionHost: { dir: pluginsDir },
      packages: { maxBytes: MAX_BYTES, npmRegistry: reg.url },
      extensions: [OBJECT_STORE, MODEL_FAKE, CONNECTOR],
      extensionConfig: {
        "fake-object-store": {
          endpoint: s3.endpoint,
          region: s3.region,
          bucket: s3.bucket,
          accessKeyId: s3.accessKey,
          secretAccessKey: s3.secretKey,
          forcePathStyle: true,
        },
      },
    },
  );
  k = await startKernel(config, { env: {} });
  const accounts = accountsFor(db);
  adminId = (
    await accounts.createLocal({
      login: "root",
      password: PW,
      displayName: "R",
      superAdmin: true,
    })
  ).id;
  memberId = (await accounts.createLocal({ login: "mem", password: PW, displayName: "M" })).id;
  admin = await session(k, "root");
  member = await session(k, "mem");
  // Warm up storage: a fresh SeaweedFS sometimes takes seconds for its first write (volume
  // allocation); keep that out of the first case's time limit
  const warm = new TextEncoder().encode("warm");
  await k.app
    .get(StorageService)
    .deployment()
    .put("warmup/probe", warm, { contentType: "text/plain", size: warm.byteLength });
  await k.app.get(StorageService).deployment().delete("warmup/probe");
});

afterAll(async () => {
  await k?.close();
  await destroyDb?.();
  await reg?.stop();
  await rm(pluginsDir, { recursive: true, force: true });
  await Promise.all([pgc?.stop(), rd?.stop(), s3?.stop()]);
});

async function resetCatalog(): Promise<void> {
  await truncateTables(
    db,
    "capybara.plugin_import_staging, capybara.catalog_item_versions, capybara.catalog_items, capybara.extension_installs, capybara.extension_blobs, capybara.extension_packages, capybara.extension_permission_snapshots, capybara.audit_events",
  );
  await k.app.get(StorageService).deployment().deletePrefix("directory/");
}

const prepareFile = (req: Req, bytes: Uint8Array) =>
  req({
    method: "POST",
    url: "/api/v1/admin/catalog/import/file",
    headers: { "content-type": "application/octet-stream" },
    payload: Buffer.from(bytes),
  });
const prepareNpm = (req: Req, body: Record<string, unknown>) =>
  req({ method: "POST", url: "/api/v1/admin/catalog/import/npm", payload: body });
const confirm = (req: Req, stagingId: string, review: { reviewHash: string }) =>
  req({
    method: "POST",
    url: `/api/v1/admin/catalog/imports/${stagingId}/confirm`,
    payload: importReviewConfirmation(review),
  });

/** prepare (file or npm response) -> confirm; returns the item. */
async function confirmed(prepared: Awaited<ReturnType<Req>>) {
  expect(prepared.statusCode, prepared.body).toBe(200);
  const s = prepared.json();
  const res = await confirm(admin, s.stagingId, s.review);
  expect(res.statusCode, res.body).toBe(201);
  return res.json().item;
}

const importFile = async (bytes: Uint8Array) => confirmed(await prepareFile(admin, bytes));

async function nothingStored(): Promise<void> {
  expect(await db.selectFrom("catalog_items").select("id").execute()).toEqual([]);
  expect(await db.selectFrom("catalog_item_versions").select("item_id").execute()).toEqual([]);
  expect(await db.selectFrom("extension_packages").select("sha256").execute()).toEqual([]);
  expect(await db.selectFrom("plugin_import_staging").select("id").execute()).toEqual([]);
  expect((await k.app.get(StorageService).deployment().list("directory/")).items).toEqual([]);
}

describe("items", () => {
  beforeAll(resetCatalog);

  it("an import creates the item with its listing fields and audits catalog.imported", async () => {
    const item = await importFile(await skillPlugin("pdf-tools"));
    expect(item).toMatchObject({
      name: "pdf-tools",
      publisher: "Acme",
      displayName: null,
      description: "pdf-tools plugin",
      policy: "allow",
      latestVersion: "1.0.0",
      versions: ["1.0.0"],
      installs: 0,
      source: "file",
    });
    const audit = await db
      .selectFrom("audit_events")
      .select(["target", "detail"])
      .where("action", "=", "catalog.imported")
      .execute();
    expect(audit).toEqual([
      {
        target: item.id,
        detail: expect.objectContaining({ name: "pdf-tools", version: "1.0.0", source: "file" }),
      },
    ]);
    expect(audit[0]?.detail).not.toHaveProperty("kind");
  });

  it("from npm: source npm with the integrity; a mismatching integrity is 502 and writes nothing", async () => {
    const item = await confirmed(
      await prepareNpm(admin, { package: "@acme/plugin-pdf-tools", version: "2.0.0" }),
    );
    expect(item).toMatchObject({ latestVersion: "2.0.0", source: "npm" });
    const v = await db
      .selectFrom("catalog_item_versions")
      .select(["source", "source_ref", "integrity"])
      .where("version", "=", "2.0.0")
      .executeTakeFirstOrThrow();
    expect(v).toMatchObject({ source: "npm", source_ref: "@acme/plugin-pdf-tools@2.0.0" });
    expect(v.integrity).toMatch(/^sha512-/);
    const before = await db.selectFrom("catalog_item_versions").select("version").execute();
    const bad = await prepareNpm(admin, { package: "@acme/plugin-tampered" });
    expect(bad.statusCode).toBe(502);
    expect(bad.json().error.code).toBe("packages.npm_failed");
    expect(await db.selectFrom("catalog_item_versions").select("version").execute()).toEqual(
      before,
    );
  });

  it("an old-format package from npm is the ordinary 422 catalog.invalid_manifest", async () => {
    const res = await prepareNpm(admin, { package: "@acme/plugin-legacy" });
    expect(res.statusCode, res.body).toBe(422);
    expect(res.json().error.code).toBe("catalog.invalid_manifest");
    expect(res.json().error.message).toMatch(
      /\.capybara-plugin\/plugin\.json not found in the package.*capybara-plugin pack/,
    );
  });

  it("concurrent confirms of the same version: one 201, one 409, distinct prefixes, the winner's files intact", async () => {
    const a = await skillPlugin("pdf-tools", {
      version: "3.0.0",
      files: { "skills/pdf-tools/a.txt": "A".repeat(4096) },
    });
    const b = await skillPlugin("pdf-tools", {
      version: "3.0.0",
      files: { "skills/pdf-tools/a.txt": "B".repeat(4096) },
    });
    const [pa, pb] = await Promise.all([prepareFile(admin, a), prepareFile(admin, b)]);
    expect([pa.statusCode, pb.statusCode]).toEqual([200, 200]);
    const res = await Promise.all(
      [pa, pb].map((p) => confirm(admin, p.json().stagingId, p.json().review)),
    );
    expect(res.map((r) => r.statusCode).sort()).toEqual([201, 409]);
    expect(res.find((r) => r.statusCode === 409)?.json().error.code).toBe("catalog.version_exists");
    const prefixes = new Set(
      (await k.app.get(StorageService).deployment().list("directory/")).items
        .map((i) => i.key)
        .filter((key) => key.includes("/3.0.0/"))
        .map((key) => key.split("/").slice(0, 4).join("/")),
    );
    expect(prefixes.size).toBe(2);
    const v = await db
      .selectFrom("catalog_item_versions")
      .selectAll()
      .where("version", "=", "3.0.0")
      .executeTakeFirstOrThrow();
    const d = k.app.get(StorageService).deployment();
    for (const f of v.files) {
      const got = await d.get(`${v.object_prefix}${f.path}`);
      expect(got, f.path).not.toBeNull();
      const bytes = new Uint8Array(await new Response(got?.body).arrayBuffer());
      expect(sha256(bytes), f.path).toBe(f.sha256);
    }
  });

  it("list paging: limit / offset, nextOffset points at the next page", async () => {
    await importFile(await skillPlugin("b-skill"));
    const p1 = await admin({ method: "GET", url: "/api/v1/admin/catalog/items?limit=1" });
    expect(p1.statusCode, p1.body).toBe(200);
    expect(p1.json().items).toHaveLength(1);
    expect(p1.json().nextOffset).toBe(1);
    const p2 = await admin({
      method: "GET",
      url: "/api/v1/admin/catalog/items?limit=1&offset=1",
    });
    expect(p2.json().items).toHaveLength(1);
    expect(p2.json().items[0].id).not.toBe(p1.json().items[0].id);
    expect(p2.json().nextOffset).toBeNull();
    const bad = await admin({ method: "GET", url: "/api/v1/admin/catalog/items?limit=5000" });
    expect(bad.statusCode).toBe(400);
  });

  it("the detail has every version with its manifest", async () => {
    const id = (
      await db
        .selectFrom("catalog_items")
        .select("id")
        .where("name", "=", "pdf-tools")
        .executeTakeFirstOrThrow()
    ).id;
    const res = await admin({ method: "GET", url: `/api/v1/admin/catalog/items/${id}` });
    expect(res.statusCode, res.body).toBe(200);
    const detail = res.json();
    expect(detail.item.versions).toEqual(["3.0.0", "2.0.0", "1.0.0"]);
    expect(detail.versions[1]).toMatchObject({ version: "2.0.0", source: "npm" });
    expect(detail.versions[0].manifest).toMatchObject({
      name: "pdf-tools",
      skills: [{ path: "./skills/pdf-tools" }],
    });
    expect(detail.hasIcon).toBe(false);
  });

  it("refreshes dependency edges when a new import changes the selected fallback version", async () => {
    const dependency = await importFile(await skillPlugin("fallback-dependency"));
    const root = await importFile(await skillPlugin("fallback-root"));
    await db
      .updateTable("catalog_items")
      .set({ platform_synced_version: null })
      .where("id", "=", root.id)
      .execute();

    await importFile(
      await bundlePlugin({
        name: "fallback-root",
        version: "2.0.0",
        skills: ["fallback-root"],
        dependencies: [{ name: "fallback-dependency", version: "^1.0.0" }],
      }),
    );

    const edges = await db
      .selectFrom("catalog_dependency_edges")
      .select(["item_version", "dependency_item_id", "dependency_version"])
      .where("item_id", "=", root.id)
      .execute();
    expect(edges).toEqual([
      { item_version: "2.0.0", dependency_item_id: dependency.id, dependency_version: "1.0.0" },
    ]);
  });
});

describe("importing an item's extension", () => {
  beforeAll(resetCatalog);

  it("confirm installs and enables it, linked to the item; install-deployment and the policy route are gone (404)", async () => {
    const item = await importFile(toolsUi);
    expect(item).toMatchObject({ name: "fake-tools-ui", latestVersion: "0.1.0", pending: false });
    const pkg = await db
      .selectFrom("extension_packages")
      .selectAll()
      .where("sha256", "=", sha256(toolsUi))
      .executeTakeFirstOrThrow();
    expect(pkg).toMatchObject({ source: "catalog", source_ref: `${item.id}@0.1.0` });
    const row = await db
      .selectFrom("extension_installs")
      .selectAll()
      .where("name", "=", "fake-tools-ui")
      .executeTakeFirstOrThrow();
    expect(row).toMatchObject({ catalog_item_id: item.id, desired_state: "enabled" });
    expect(
      await db
        .selectFrom("extension_catalog_sources")
        .selectAll()
        .where("plugin", "=", "fake-tools-ui")
        .execute(),
    ).toMatchObject([{ plugin: "fake-tools-ui", item_id: item.id }]);
    // Reinstalling the same package outside the catalog keeps the source item
    await asPlatform("Reinstall the deployment extension as the test super admin", () =>
      k.app.get(ExtensionAdminOps).install("fake-tools-ui", sha256(toolsUi), adminId),
    );
    const kept = await db
      .selectFrom("extension_installs")
      .select("catalog_item_id")
      .where("name", "=", "fake-tools-ui")
      .executeTakeFirstOrThrow();
    expect(kept.catalog_item_id).toBe(item.id);
    const gone = await admin({
      method: "POST",
      url: `/api/v1/admin/catalog/items/${item.id}/install-deployment`,
      payload: { version: "0.1.0" },
    });
    expect(gone.statusCode).toBe(404);
    const policy = await admin({
      method: "PUT",
      url: `/api/v1/admin/catalog/items/${item.id}/policy`,
      payload: { policy: "disabled" },
    });
    expect(policy.statusCode).toBe(404);
  });

  it("pending: an item whose extension is not installed on the deployment", async () => {
    await asPlatform(
      "Remove the deployment extension to make its catalog item pending",
      async () => {
        const ops = k.app.get(ExtensionAdminOps);
        await ops.disable("fake-tools-ui", null);
        await ops.uninstall("fake-tools-ui", null);
      },
    );
    const list = await admin({ method: "GET", url: "/api/v1/admin/catalog/items" });
    expect(
      list.json().items.find((i: { name: string }) => i.name === "fake-tools-ui"),
    ).toMatchObject({ pending: true });
  });

  it("confirm installs and enables a pending, never-deployed item and writes a web snapshot", async () => {
    const list = await admin({ method: "GET", url: "/api/v1/admin/catalog/items?pending=true" });
    const item = list.json().items.find((i: { name: string }) => i.name === "fake-tools-ui");
    expect(item).toMatchObject({ pending: true });
    expect(item.permissionsHash).toMatch(/^[0-9a-f]{16}$/);
    const url = `/api/v1/admin/catalog/items/${item.id}`;
    const existing = await admin({ method: "GET", url: `${url}/permission-review` });
    expect(existing.statusCode, existing.body).toBe(200);
    await k.app
      .get(ExtensionRevisionGrants)
      .revoke({ plugin: "fake-tools-ui", ...existing.json().revision }, null);
    const reviewed = await admin({ method: "GET", url: `${url}/permission-review` });
    expect(reviewed.statusCode, reviewed.body).toBe(200);
    const body = approveBody(reviewed.json());
    expect(reviewed.json().review.acknowledge).toEqual(expect.arrayContaining(["server"]));
    const missing = await admin({
      method: "POST",
      url: `${url}/confirm`,
      payload: { revision: body.revision, reviewHash: body.reviewHash },
    });
    expect(missing.statusCode, missing.body).toBe(409);
    expect(missing.json().error.code).toBe("plugin.full_access_ack_invalid");
    const created = await admin({
      method: "POST",
      url: "/api/v1/me/tokens",
      payload: { name: "pending confirm PAT" },
    });
    expect([200, 201]).toContain(created.statusCode);
    const { token } = created.json();
    for (const payload of [body, { revision: body.revision, reviewHash: body.reviewHash }]) {
      const denied = await k.http.inject({
        method: "POST",
        url: `${url}/confirm`,
        payload,
        headers: { authorization: `Bearer ${token}` },
      });
      expect(denied.statusCode, denied.body).toBe(403);
      if (payload === body)
        expect(denied.json().error.code).toBe("extension.full_access_ack_token_refused");
    }
    const stale = await admin({
      method: "POST",
      url: `/api/v1/admin/catalog/items/${item.id}/confirm`,
      payload: { ...body, reviewHash: `review:v1:${"0".repeat(64)}` },
    });
    expect(stale.json().error.code).toBe("extension.permission_review_stale");
    expect(
      await db
        .selectFrom("extension_installs")
        .select("name")
        .where("name", "=", "fake-tools-ui")
        .execute(),
    ).toEqual([]);
    const ok = await admin({
      method: "POST",
      url: `/api/v1/admin/catalog/items/${item.id}/confirm`,
      payload: body,
    });
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ok.json()).toMatchObject({ pending: false, permissionsHash: null });
    expect(
      await db
        .selectFrom("extension_installs")
        .select(["desired_state", "catalog_item_id"])
        .where("name", "=", "fake-tools-ui")
        .executeTakeFirstOrThrow(),
    ).toEqual({ desired_state: "enabled", catalog_item_id: item.id });
    expect(
      await db
        .selectFrom("extension_permission_snapshots")
        .select("source")
        .where("plugin", "=", "fake-tools-ui")
        .executeTakeFirstOrThrow(),
    ).toEqual({ source: "web" });
    const none = await admin({ method: "GET", url: "/api/v1/admin/catalog/items?pending=true" });
    expect(none.json().items).toEqual([]);
  });

  it("a confirm that stopped before the enable is retried: installed, approved and disabled -> enabled", async () => {
    await asPlatform(
      "Seed a disabled deployment extension before the next import confirmation",
      () => k.app.get(ExtensionAdminOps).disable("fake-tools-ui", null),
    );
    const id = (
      await db
        .selectFrom("catalog_items")
        .select("id")
        .where("name", "=", "fake-tools-ui")
        .executeTakeFirstOrThrow()
    ).id;
    const adminView = (
      await admin({ method: "GET", url: "/api/v1/admin/extensions/fake-tools-ui" })
    ).json();
    // its one catalog item owns its tab on the platform's Plugins surface
    expect(adminView).toMatchObject({ canonicalItemId: id, sourceItemIds: [id] });
    const reviewed = await admin({
      method: "GET",
      url: `/api/v1/admin/catalog/items/${id}/permission-review`,
    });
    expect(reviewed.statusCode, reviewed.body).toBe(200);
    const body = approveBody(reviewed.json());
    const ok = await admin({
      method: "POST",
      url: `/api/v1/admin/catalog/items/${id}/confirm`,
      payload: body,
    });
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ok.json().pending).toBe(false);
    expect(
      (
        await db
          .selectFrom("extension_installs")
          .select("desired_state")
          .where("name", "=", "fake-tools-ui")
          .executeTakeFirstOrThrow()
      ).desired_state,
    ).toBe("enabled");
    // enabled and covered: nothing to confirm
    const again = await admin({
      method: "POST",
      url: `/api/v1/admin/catalog/items/${id}/confirm`,
      payload: body,
    });
    expect(again.json().error.code).toBe("extension.not_pending");
  });

  it("importing the same fake-tools-ui version from npm is 409 catalog.version_exists", async () => {
    const res = await prepareNpm(admin, { package: "@capybara-hq/test-plugin-fake-tools-ui" });
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe("catalog.version_exists");
  });

  it("delete is refused while the extension is enabled (409 catalog.extension_enabled); after a disable it deletes and keeps the install record", async () => {
    const id = (
      await db
        .selectFrom("catalog_items")
        .select("id")
        .where("name", "=", "fake-tools-ui")
        .where("deleted_at", "is", null)
        .executeTakeFirstOrThrow()
    ).id;
    const installRow = () =>
      db
        .selectFrom("extension_installs")
        .select(["desired_state", "catalog_item_id"])
        .where("name", "=", "fake-tools-ui")
        .executeTakeFirst();
    expect((await installRow())?.desired_state).toBe("enabled");
    const refused = await admin({ method: "DELETE", url: `/api/v1/admin/catalog/items/${id}` });
    expect(refused.statusCode, refused.body).toBe(409);
    expect(refused.json().error).toMatchObject({
      code: "catalog.extension_enabled",
      details: [{ extension: "fake-tools-ui" }],
    });
    expect(refused.json().error.message).toContain("fake-tools-ui");
    // nothing changed: the item is live, no catalog.removed audit
    const live = await db
      .selectFrom("catalog_items")
      .select("deleted_at")
      .where("id", "=", id)
      .executeTakeFirstOrThrow();
    expect(live.deleted_at).toBeNull();
    expect(
      await db
        .selectFrom("audit_events")
        .select("id")
        .where("action", "=", "catalog.removed")
        .where("target", "=", id)
        .execute(),
    ).toEqual([]);

    await asPlatform("Disable the deployment extension so its catalog item can be deleted", () =>
      k.app.get(ExtensionAdminOps).disable("fake-tools-ui", null),
    );
    const del = await admin({ method: "DELETE", url: `/api/v1/admin/catalog/items/${id}` });
    expect(del.statusCode, del.body).toBe(204);
    // the disabled extension keeps its install record: the super admin uninstalls it separately
    expect(await installRow()).toEqual({ desired_state: "disabled", catalog_item_id: id });
  });
});

describe("scope, delete and permissions", () => {
  beforeAll(resetCatalog);

  it("a bad scope is 400; a deleted item is hidden and the name can be imported again", async () => {
    const item = await importFile(await skillPlugin("pdf-tools"));
    const bad = await admin({
      method: "PUT",
      url: `/api/v1/admin/catalog/items/${item.id}/scope`,
      payload: { scope: "maybe", scopeHash: "x" },
    });
    expect(bad.statusCode).toBe(400);

    const del = await admin({ method: "DELETE", url: `/api/v1/admin/catalog/items/${item.id}` });
    expect(del.statusCode).toBe(204);
    const list = await admin({ method: "GET", url: "/api/v1/admin/catalog/items" });
    expect(list.json().items).toEqual([]);
    const all = await admin({
      method: "GET",
      url: "/api/v1/admin/catalog/items?includeDeleted=true",
    });
    expect(all.json().items).toHaveLength(1);
    const again = await admin({ method: "DELETE", url: `/api/v1/admin/catalog/items/${item.id}` });
    expect(again.statusCode).toBe(404);
    expect(again.json().error.code).toBe("catalog.item_not_found");
    const reimport = await importFile(await skillPlugin("pdf-tools"));
    expect(reimport.id).not.toBe(item.id);
  });

  it("a missing item is 404", async () => {
    const res = await admin({
      method: "GET",
      url: "/api/v1/admin/catalog/items/00000000-0000-0000-0000-000000000000",
    });
    expect(res.statusCode).toBe(404);
    expect(res.json().error.code).toBe("catalog.item_not_found");
  });

  it("non super admins get 403 (reads and writes)", async () => {
    const item = await db.selectFrom("catalog_items").select("id").executeTakeFirstOrThrow();
    const calls = [
      prepareFile(member, await skillPlugin("x", { version: "5.0.0" })),
      prepareNpm(member, { package: "@acme/plugin-pdf-tools" }),
      member({ method: "GET", url: "/api/v1/admin/catalog/items" }),
      member({ method: "GET", url: `/api/v1/admin/catalog/items/${item.id}` }),
      member({
        method: "POST",
        url: `/api/v1/admin/catalog/items/${item.id}/scope/preview`,
        payload: { scope: "all" },
      }),
      member({
        method: "PUT",
        url: `/api/v1/admin/catalog/items/${item.id}/scope`,
        payload: { scope: "all", scopeHash: "x" },
      }),
      member({
        method: "PUT",
        url: `/api/v1/admin/catalog/items/${item.id}/disabled`,
        payload: { disabled: false },
      }),
      member({ method: "DELETE", url: `/api/v1/admin/catalog/items/${item.id}` }),
    ];
    for (const res of await Promise.all(calls)) {
      expect(res.statusCode, res.body).toBe(403);
    }
    // Uploads authenticate before reading the body: a huge body from a non admin is 403, not 413
    const huge = await prepareFile(member, new Uint8Array(MAX_BYTES * 2));
    expect(huge.statusCode, huge.body).toBe(403);
  });

  it("re-checked when run: an actor no longer a super admin gets forbidden on writes", async () => {
    const item = await db.selectFrom("catalog_items").select("id").executeTakeFirstOrThrow();
    await expect(
      k.app.get(CatalogScopeService).setDisabled(memberId, item.id, { disabled: false }),
    ).rejects.toMatchObject({
      code: "forbidden",
    });
    await expect(
      k.app.get(PluginImport).prepare(memberId, await skillPlugin("y", { version: "6.0.0" }), {
        kind: "file",
        ref: "upload",
      }),
    ).rejects.toMatchObject({ code: "forbidden" });
    await expect(k.app.get(CatalogService).remove(memberId, item.id)).rejects.toMatchObject({
      code: "forbidden",
    });
  });

  it("a rejected import writes nothing", async () => {
    await resetCatalog();
    const res = await prepareFile(admin, await skillPlugin("bad", { skillMd: "no frontmatter" }));
    expect(res.statusCode).toBe(422);
    await nothingStored();
  });
});
