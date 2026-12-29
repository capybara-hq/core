import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type FakeMarketplace,
  type FakeNpmRegistry,
  startFakeMarketplace,
  startFakeNpmRegistry,
  startTestPostgres,
  startTestRedis,
  type TestContainer,
} from "@capybara-hq/testing";
import { Redis } from "ioredis";
import { sql } from "kysely";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { MARKETPLACES_REFRESH_JOB } from "../../src/catalog/job-ids.js";
import {
  MARKETPLACE_ENTRIES_MAX,
  MarketplacesService,
} from "../../src/catalog/marketplaces.service.js";
import { PluginImport } from "../../src/catalog/plugin-import.js";
import { OFFICIAL_MARKETPLACE_ID } from "../../src/catalog/publisher-policy.js";
import { resolveConfig } from "../../src/config/load.js";
import { type KernelConfig, MARKETPLACE_OFFICIAL_URL_DEFAULT } from "../../src/config/schema.js";
import { ConfigError } from "../../src/config/types.js";
import { type KernelSchemaDb, kernelDb } from "../../src/db/kernel-schema.js";
import { migrate } from "../../src/db/migrator.js";
import { createDb } from "../../src/db/pool.js";
import { ExtensionAdminOps } from "../../src/extensions/admin-ops.js";
import { ExtensionBlobs } from "../../src/extensions/blobs.js";
import { type DesiredExtension, ExtensionInstalls } from "../../src/extensions/installs.js";
import {
  installedExtensionTier,
  publisherProofMissing,
  REVIEWED_GRANTS,
  type ReviewedGrants,
} from "../../src/extensions/isolated/tier.js";
import {
  PUBLISHER_PROOF_RETRY_MS,
  PublisherProofRecheckJob,
} from "../../src/extensions/publisher-proof.job.js";
import { KernelConfigService } from "../../src/infra/config/kernel-config.service.js";
import { KernelDb } from "../../src/infra/database/kernel-db.js";
import { asPlatform } from "../../src/infra/database/org-scope.js";
import { LockService } from "../../src/infra/lock/lock.service.js";
import { LockedIntervalScheduler } from "../../src/infra/schedule/locked-interval.js";
import { KERNEL_MIGRATIONS_DIR } from "../../src/kernel.js";
import { createLogger } from "../../src/log.js";
import { KERNEL_VERSION } from "../../src/version.js";
import { importReviewConfirmation } from "../helpers/catalog-review.js";
import { truncateTables } from "../helpers/db.js";
import { accountsFor } from "../helpers/identity.js";
import { fixturePublisherProof, legacyTgz, pluginTgz } from "../helpers/plugin-packages.js";
import {
  buildKernel,
  PW,
  type Req,
  runConfig,
  session,
  startKernel,
  type TestKernel,
  waitFor,
} from "../helpers/runs.js";

const sri = (b: Uint8Array) => `sha512-${createHash("sha512").update(b).digest("base64")}`;
const sha256 = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
const MAX_INDEX_BYTES = 64 * 1024;

// Real npm attestations of an official release (also used by provenance.test.ts).
const signedAttestations = JSON.parse(
  readFileSync(
    new URL("./fixtures/unenrolled-but-provenanced-object-store-s3.json", import.meta.url),
    "utf8",
  ),
);
const SIGNED = {
  name: "@capybara-hq/plugin-object-store-s3",
  version: "0.1.0-rc.13",
  integrity:
    "sha512-J0bhmRafIoifcZsI6ESTTKClZMSN/cPLVFKfVBIjGTzhGcZobAuTY5+m+j3zMeZCQcEzirBhtF3t76KpslWTZg==",
};
const OTHER_INTEGRITY = `sha512-${Buffer.alloc(64, 1).toString("base64")}`;

let pgc: TestContainer;
let rd: TestContainer;
let db: KernelSchemaDb;
let destroyDb: () => Promise<void>;
let reg: FakeNpmRegistry;
let official: FakeMarketplace;
let cat: FakeMarketplace;
let mirror: FakeMarketplace;
let pluginsDir: string;
let k: TestKernel;
let admin: Req;
let member: Req;

const pkgs: Record<string, Uint8Array> = {};

const sri256 = (b: Uint8Array) => `sha256-${createHash("sha256").update(b).digest("base64")}`;

/** A marketplace.json entry with an npm source (`@acme/plugin-<name>` at `version`). */
const entry = (
  name: string,
  bytes: Uint8Array,
  over: Record<string, unknown> = {},
  version = "1.0.0",
) => ({
  name,
  summary: { en: `${name} plugin`, zh: name },
  // The running kernel itself (a prerelease such as 0.1.0-rc.0 does not satisfy ">= 0.1.0").
  minKernel: KERNEL_VERSION,
  permissions: { keys: [], sensitive: [] },
  source: { npm: { package: `@acme/plugin-${name}`, version, integrity: sri(bytes) } },
  ...over,
});
/** A marketplace.json entry with an archive source on the fake registry. */
const archiveEntry = (name: string, integrity: string, suffix = "") => ({
  name,
  summary: { en: `${name} plugin` },
  version: "1.0.0",
  source: {
    archive: {
      url: `${reg.url}/@acme/plugin-${name}/-/plugin-${name}-1.0.0.tgz${suffix}`,
      integrity,
    },
  },
});

let marketplaceManifest: () => Record<string, unknown>;

beforeAll(async () => {
  [pgc, rd] = await Promise.all([startTestPostgres(), startTestRedis()]);
  await migrate(pgc.url, { schema: "capybara", dir: KERNEL_MIGRATIONS_DIR });
  const raw = createDb(pgc.url, 3);
  db = kernelDb(raw);
  destroyDb = () => raw.destroy();
  // cat-p is never installed before the pin-only review test: an earlier test's enabled install
  // would hold an autoApprove grant (plan task 1.5a), and that test reviews it as a person would
  for (const n of ["cat-a", "cat-b", "cat-c", "cat-e", "cat-f", "cat-p"]) {
    pkgs[n] = await pluginTgz({
      manifest: { name: n, version: "1.0.0" },
      packageName: `@acme/plugin-${n}`,
      extension: {},
    });
  }
  // cat-b with other content at the same version (served as @acme/plugin-cat-b2)
  pkgs["cat-b2"] = await pluginTgz({
    manifest: { name: "cat-b", version: "1.0.0" },
    packageName: "@acme/plugin-cat-b",
    files: { "README.md": "changed\n" },
    extension: {},
  });
  pkgs["cat-l"] = await legacyTgz({ name: "cat-l", packageName: "@acme/plugin-cat-l" });
  pkgs["cat-a@2"] = await pluginTgz({
    manifest: { name: "cat-a", version: "2.0.0" },
    packageName: "@acme/plugin-cat-a",
    extension: {},
  });
  reg = await startFakeNpmRegistry({
    packages: [
      { name: "@acme/plugin-cat-a", version: "1.0.0", tgz: pkgs["cat-a"] as Uint8Array },
      { name: "@acme/plugin-cat-a", version: "2.0.0", tgz: pkgs["cat-a@2"] as Uint8Array },
      { name: "@acme/plugin-cat-b", version: "1.0.0", tgz: pkgs["cat-b"] as Uint8Array },
      // npm 元数据的 integrity 与 tgz 一致，但清单给的 sha512 是别的包的
      { name: "@acme/plugin-cat-c", version: "1.0.0", tgz: pkgs["cat-c"] as Uint8Array },
      // 请求 @acme/plugin-cat-d，包里却是 @acme/plugin-cat-a
      { name: "@acme/plugin-cat-d", version: "1.0.0", tgz: pkgs["cat-a"] as Uint8Array },
      { name: "@acme/plugin-cat-e", version: "1.0.0", tgz: pkgs["cat-e"] as Uint8Array },
      { name: "@acme/plugin-cat-f", version: "1.0.0", tgz: pkgs["cat-f"] as Uint8Array },
      { name: "@acme/plugin-cat-p", version: "1.0.0", tgz: pkgs["cat-p"] as Uint8Array },
      { name: "@acme/plugin-cat-l", version: "1.0.0", tgz: pkgs["cat-l"] as Uint8Array },
      { name: "@acme/plugin-cat-b2", version: "1.0.0", tgz: pkgs["cat-b2"] as Uint8Array },
      {
        name: SIGNED.name,
        version: SIGNED.version,
        tgz: new Uint8Array([1]),
        integrity: SIGNED.integrity,
        attestations: signedAttestations,
      },
      // Published with a token: no attestations (404).
      { name: "@capybara-hq/plugin-proof-none", version: "1.0.0", tgz: new Uint8Array([2]) },
    ],
  });
  marketplaceManifest = () => ({
    schemaVersion: 1,
    name: "Acme catalog",
    plugins: [
      entry("cat-a", pkgs["cat-a"] as Uint8Array, {
        permissions: { keys: ["permissions.secrets"], sensitive: ["permissions.secrets"] },
        displayName: { zh: "甲目录", en: "Catalog A" },
      }),
      // archive sources: sha512 and sha256 SRI
      archiveEntry("cat-b", sri(pkgs["cat-b"] as Uint8Array)),
      // A signed URL: the query string and fragment are not recorded
      archiveEntry("cat-f", sri256(pkgs["cat-f"] as Uint8Array), "?sig=s3cret#part"),
      entry("cat-c", pkgs["cat-a"] as Uint8Array),
      entry("cat-d", pkgs["cat-a"] as Uint8Array),
      entry("cat-e", pkgs["cat-e"] as Uint8Array, { minKernel: "99.0.0" }),
      // a path entry (read from a git marketplace's repo; this one is http) and a git entry
      { name: "cat-p", summary: { en: "path" }, source: { path: "./plugins/cat-p" } },
      {
        name: "cat-g",
        summary: { en: "git" },
        source: { git: { url: "https://git.example.com/acme/cat-g.git", ref: "main" } },
      },
    ],
  });
  official = await startFakeMarketplace({
    manifest: { schemaVersion: 1, name: "Official", plugins: [] },
  });
  cat = await startFakeMarketplace({ manifest: marketplaceManifest() });
  mirror = await startFakeMarketplace({ manifest: marketplaceManifest() });
  pluginsDir = await mkdtemp(join(tmpdir(), "kernel-catalogs-"));
  const config: KernelConfig = runConfig(
    { pg: pgc.url, redis: rd.url },
    {
      roles: ["api"],
      extensionHost: { dir: pluginsDir },
      packages: { npmRegistry: reg.url },
      marketplaces: {
        official: { enabled: true, url: official.url },
        maxIndexBytes: MAX_INDEX_BYTES,
        allowInsecureLoopback: true,
      },
    },
  );
  k = await startKernel(config, { env: {} });
  const accounts = accountsFor(db);
  await accounts.createLocal({
    login: "root",
    password: PW,
    displayName: "R",
    superAdmin: true,
  });
  await accounts.createLocal({ login: "mem", password: PW, displayName: "M" });
  admin = await session(k, "root");
  member = await session(k, "mem");
});

afterAll(async () => {
  await k?.close();
  await destroyDb?.();
  await Promise.all([reg?.stop(), official?.stop(), cat?.stop(), mirror?.stop()]);
  await rm(pluginsDir, { recursive: true, force: true });
  await Promise.all([pgc?.stop(), rd?.stop()]);
});

const marketplaceView = (id: string) =>
  asPlatform("deployment marketplace administration fixture", () =>
    k.app.get(MarketplacesService).get(id),
  );
const addMarketplace = (req: Req, body: Record<string, unknown>) =>
  req({ method: "POST", url: "/api/v1/admin/marketplaces", payload: body });
const refresh = (req: Req, id: string) =>
  req({ method: "POST", url: `/api/v1/admin/marketplaces/${id}/refresh` });
const importEntry = (req: Req, id: string, name: string, version?: string) =>
  req({
    method: "POST",
    url: `/api/v1/admin/marketplaces/${id}/entries/${name}/import`,
    payload: version === undefined ? {} : { version },
  });
/** Imports an entry and confirms the review; returns the confirm body. */
async function importAndConfirm(id: string, name: string, version?: string) {
  const res = await importEntry(admin, id, name, version);
  expect(res.statusCode, res.body).toBe(200);
  const c = await admin({
    method: "POST",
    url: `/api/v1/admin/catalog/imports/${res.json().stagingId}/confirm`,
    payload: importReviewConfirmation(res.json().review),
  });
  expect(c.statusCode, c.body).toBe(201);
  return { prepared: res.json(), confirmed: c.json() };
}

async function resetAll(): Promise<void> {
  await truncateTables(
    db,
    "capybara.plugin_import_staging, capybara.catalog_item_versions, capybara.catalog_items, capybara.extension_installs, capybara.extension_blobs, capybara.extension_packages, capybara.extension_name_owners, capybara.audit_events",
  );
  await db.deleteFrom("marketplaces").where("id", "<>", "official").execute();
  await db.deleteFrom("secrets").where("key", "like", "catalog-token:%").execute();
  cat.setManifest(marketplaceManifest());
  cat.setRedirect(null);
}

/** 手动刷新失败：502 + 错误码，状态已记好，返回来源视图。 */
async function failedRefresh(id: string, code: string, status = 502) {
  const res = await refresh(admin, id);
  expect(res.statusCode, res.body).toBe(status);
  expect(res.json().error.code).toBe(code);
  expect(res.json().error.message).toMatch(/previous entries are kept/);
  lastRefreshDetails = res.json().error.details;
  return marketplaceView(id);
}
/** The error details of the last {@link failedRefresh}. */
let lastRefreshDetails: unknown;

async function addAcme(extra: Record<string, unknown> = {}): Promise<string> {
  const res = await addMarketplace(admin, { name: "Acme", url: cat.url, ...extra });
  expect(res.statusCode, res.body).toBe(201);
  return res.json().id;
}

async function nothingImported(): Promise<void> {
  expect(await db.selectFrom("catalog_items").select("id").execute()).toEqual([]);
  expect(await db.selectFrom("catalog_item_versions").select("item_id").execute()).toEqual([]);
  expect(await db.selectFrom("extension_packages").select("sha256").execute()).toEqual([]);
  expect(await db.selectFrom("plugin_import_staging").select("id").execute()).toEqual([]);
}

describe("官方清单", () => {
  beforeEach(resetAll);

  it("启动时按配置建 official 来源（builtin），列表里能看到；不能删除，只能停用", async () => {
    const list = await admin({ method: "GET", url: "/api/v1/admin/marketplaces" });
    expect(list.statusCode, list.body).toBe(200);
    const off = list.json().items.find((s: { id: string }) => s.id === "official");
    expect(off).toMatchObject({
      id: "official",
      builtin: true,
      url: official.url,
      mirrors: [],
      enabled: true,
      disabledByConfig: false,
      hasToken: false,
      lastStatus: expect.stringMatching(/^(never|ok|error)$/),
    });
    const del = await admin({ method: "DELETE", url: "/api/v1/admin/marketplaces/official" });
    expect(del.statusCode).toBe(409);
    expect(del.json().error.code).toBe("marketplace.builtin");
    const rename = await admin({
      method: "PATCH",
      url: "/api/v1/admin/marketplaces/official",
      payload: { url: "https://example.com/marketplace.json" },
    });
    expect(rename.statusCode).toBe(409);
    expect(rename.json().error.code).toBe("marketplace.builtin");
    const disable = await admin({
      method: "PATCH",
      url: "/api/v1/admin/marketplaces/official",
      payload: { enabled: false },
    });
    expect(disable.statusCode, disable.body).toBe(200);
    expect(disable.json()).toMatchObject({ id: "official", enabled: false });
    const again = await admin({
      method: "PATCH",
      url: "/api/v1/admin/marketplaces/official",
      payload: { enabled: true },
    });
    expect(again.json()).toMatchObject({ enabled: true });
  });

  it("刷新官方清单（空清单）状态 ok", async () => {
    const res = await refresh(admin, "official");
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({ lastStatus: "ok", entryCount: 0, lastError: null });
    const etag = res.json().etag;
    expect(etag).toBeTruthy();
    // 再次按配置同步：地址没变保留 ETag；地址变了（这里模拟库里是旧地址）清掉 ETag
    await k.app.get(MarketplacesService).syncOfficialFromConfig();
    expect((await marketplaceView("official")).etag).toBe(etag);
    await db
      .updateTable("marketplaces")
      .set({ url: "https://old.example.com/marketplace.json" })
      .where("id", "=", "official")
      .execute();
    await k.app.get(MarketplacesService).syncOfficialFromConfig();
    expect(await marketplaceView("official")).toMatchObject({
      url: official.url,
      etag: null,
    });
  });

  it("sync stores the form of the configured URL and resets the read state when it changes", async () => {
    // The row was a git marketplace (an earlier config): syncing the http URL makes it http again
    // and drops the git read state, so the next refresh reads everything.
    await db
      .updateTable("marketplaces")
      .set({ form: "git", last_commit: "a".repeat(40), etag: "W/stale" })
      .where("id", "=", "official")
      .execute();
    await k.app.get(MarketplacesService).syncOfficialFromConfig();
    expect(await marketplaceView("official")).toMatchObject({
      url: official.url,
      form: "http",
      etag: null,
    });
    const row = await db
      .selectFrom("marketplaces")
      .select(["form", "last_commit"])
      .where("id", "=", "official")
      .executeTakeFirstOrThrow();
    expect(row).toEqual({ form: "http", last_commit: null });
  });
});

describe("企业清单：增删改与刷新", () => {
  beforeEach(resetAll);

  it("只认 https（回环 http 只在 allowInsecureLoopback 下）；镜像同样；不能带用户信息", async () => {
    for (const url of [
      "http://example.com/marketplace.json",
      "ftp://example.com/marketplace.json",
      "https://user:pw@example.com/marketplace.json",
      "not a url",
    ]) {
      const res = await addMarketplace(admin, { name: "X", url });
      expect(res.statusCode, url).toBe(400);
    }
    const badMirror = await addMarketplace(admin, {
      name: "X",
      url: cat.url,
      mirrors: ["http://example.com/m.json"],
    });
    expect(badMirror.statusCode).toBe(400);
  });

  it("刷新：条目进缓存；第二次带 If-None-Match 拿到 304；不合法的清单保留旧条目、状态 error；只在状态变化时审计", async () => {
    const id = await addAcme();
    const r1 = await refresh(admin, id);
    expect(r1.statusCode, r1.body).toBe(200);
    expect(r1.json()).toMatchObject({ lastStatus: "ok", entryCount: 8, lastError: null });
    const etag = r1.json().etag;
    expect(etag).toMatch(/^".+"$/);

    const r2 = await refresh(admin, id);
    expect(r2.json()).toMatchObject({ lastStatus: "ok", entryCount: 8 });
    expect(cat.requests.at(-1)).toEqual({ etag });

    cat.setManifest("{not json");
    const r3 = await failedRefresh(id, "marketplace.invalid");
    expect(r3).toMatchObject({ lastStatus: "error", entryCount: 8, etag });
    expect(r3.lastError).toMatch(/JSON/);

    cat.setManifest({ ...marketplaceManifest(), plugins: [{ name: "x" }] });
    const r4 = await failedRefresh(id, "marketplace.invalid");
    expect(r4).toMatchObject({ lastStatus: "error", entryCount: 8 });
    expect(r4.lastError).toMatch(/plugins\.0/);

    // An old index.json body (`entries`, no `plugins`) is not a marketplace.json
    cat.setManifest({
      schemaVersion: 1,
      name: "Old",
      updatedAt: "2026-10-22T00:00:00Z",
      entries: [{ kind: "plugin", name: "x", npm: "@x/y", versions: [] }],
    });
    const r5 = await failedRefresh(id, "marketplace.invalid");
    expect(r5).toMatchObject({ lastStatus: "error", entryCount: 8 });
    expect(r5.lastError).toMatch(/plugins/);

    const entries = await admin({
      method: "GET",
      url: `/api/v1/admin/marketplaces/entries?sourceId=${id}`,
    });
    expect(entries.json().items.map((e: { name: string }) => e.name)).toEqual([
      "cat-a",
      "cat-b",
      "cat-c",
      "cat-d",
      "cat-e",
      "cat-f",
      "cat-g",
      "cat-p",
    ]);
    // a path entry of an http marketplace has no repository to read; a git entry is importable
    const byName = new Map(entries.json().items.map((e: { name: string }) => [e.name, e] as const));
    expect(byName.get("cat-p")).toMatchObject({
      version: null,
      importable: false,
      reason: "path_needs_git_marketplace",
      source: { path: "./plugins/cat-p" },
    });
    expect(byName.get("cat-g")).toMatchObject({ importable: true });
    expect(byName.get("cat-g")).not.toHaveProperty("reason");
    expect(byName.get("cat-a")).toMatchObject({
      version: "1.0.0",
      importable: true,
      compatible: true,
    });
    expect(byName.get("cat-b")).toMatchObject({ importable: true });
    expect(byName.get("cat-e")).toMatchObject({ compatible: false, importable: true });
    // the entry's display name reaches the API (null without one) and is searchable
    expect(byName.get("cat-a")).toMatchObject({ displayName: { zh: "甲目录", en: "Catalog A" } });
    expect(byName.get("cat-b")).toMatchObject({ displayName: null });
    for (const q of ["甲目录", "Catalog A"]) {
      const found = await admin({
        method: "GET",
        url: `/api/v1/admin/marketplaces/entries?sourceId=${id}&q=${encodeURIComponent(q)}`,
      });
      expect(found.json().items.map((e: { name: string }) => e.name)).toEqual(["cat-a"]);
    }

    const audits = await db
      .selectFrom("audit_events")
      .select(["action", "detail"])
      .where("action", "=", "marketplace.refreshed")
      .orderBy("id")
      .execute();
    expect(audits.map((a) => (a.detail as { to: string }).to)).toEqual(["ok", "error"]);
  });

  it("拉取期间管理员改了地址：拉到的旧地址内容丢弃，不写条目、ETag 与状态（M-1）", async () => {
    const id = await addAcme();
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let locked: () => void = () => {};
    const isLocked = new Promise<void>((r) => {
      locked = r;
    });
    // 占住刷新写结果用的那把锁：拉取照常完成，写之前等着
    const holder = db.transaction().execute(async (trx) => {
      await sql`SELECT pg_advisory_xact_lock(hashtext(${`capybara.catalog-source:${id}`}))`.execute(
        trx,
      );
      locked();
      await gate;
    });
    await isLocked;
    const before = cat.requests.length;
    const pending = refresh(admin, id);
    await waitFor(async () => cat.requests.length > before, 10_000, "catalog fetched");
    await db
      .updateTable("marketplaces")
      .set({ url: mirror.url, etag: null })
      .where("id", "=", id)
      .execute();
    release();
    await holder;
    const r = await pending;
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json()).toMatchObject({ entryCount: 0, etag: null, lastStatus: "never" });
    expect(
      await db
        .selectFrom("marketplace_entries")
        .select("name")
        .where("source_id", "=", id)
        .execute(),
    ).toEqual([]);
  });

  it("重定向不跟随、超过 maxIndexBytes 被拒，都保留旧条目", async () => {
    const id = await addAcme();
    expect((await refresh(admin, id)).json().lastStatus).toBe("ok");
    cat.setRedirect(official.url);
    const r = await failedRefresh(id, "marketplace.redirect", 422);
    expect(r).toMatchObject({ lastStatus: "error", entryCount: 8 });
    expect(r.lastError).toMatch(/redirect/);
    cat.setRedirect(null);
    const pad = "x".repeat(280);
    cat.setManifest({
      ...marketplaceManifest(),
      plugins: Array.from({ length: 300 }, (_, i) =>
        entry(`big-${i}`, pkgs["cat-a"] as Uint8Array, { summary: { en: pad } }),
      ),
    });
    const big = await failedRefresh(id, "marketplace.fetch_failed");
    expect(big).toMatchObject({ lastStatus: "error", entryCount: 8 });
    expect(big.lastError).toMatch(/larger than/);
  });

  it("a marketplace on a private address is refused with 422 marketplace.private_address", async () => {
    const res = await addMarketplace(admin, {
      name: "Internal",
      url: "https://10.0.0.1/marketplace.json",
      mirrors: ["https://[::ffff:192.168.0.1]/marketplace.json"],
    });
    expect(res.statusCode, res.body).toBe(201);
    const r = await failedRefresh(res.json().id, "marketplace.private_address", 422);
    expect(r).toMatchObject({ lastStatus: "error" });
    expect(r.lastError).toMatch(/10\.0\.0\.1.*private or reserved address/);
    expect(r.lastError).toMatch(/::ffff:192\.168\.0\.1.*private or reserved address/);
    // The details name the refused host (the last URL tried: the mirror)
    expect(lastRefreshDetails).toEqual([{ host: "::ffff:c0a8:1" }]);
  });

  it("主地址失败时依次尝试镜像；令牌只发往清单地址的源，不发给别的源的镜像；列表不回显令牌", async () => {
    const id = await addAcme({ token: "s3cret-token", mirrors: [mirror.url] });
    const list = await admin({ method: "GET", url: "/api/v1/admin/marketplaces" });
    const view = list.json().items.find((s: { id: string }) => s.id === id);
    expect(view).toMatchObject({ hasToken: true, mirrors: [mirror.url] });
    expect(list.body).not.toContain("s3cret-token");

    const r1 = await refresh(admin, id);
    expect(r1.json().lastStatus).toBe("ok");
    expect(cat.requests.at(-1)?.authorization).toBe("Bearer s3cret-token");

    cat.setRedirect("https://example.com/");
    const before = mirror.requests.length;
    const r2 = await refresh(admin, id);
    expect(r2.json()).toMatchObject({ lastStatus: "ok", entryCount: 8 });
    expect(mirror.requests.length).toBe(before + 1);
    expect(mirror.requests.at(-1)?.authorization).toBeUndefined();

    // 清除令牌
    const patched = await admin({
      method: "PATCH",
      url: `/api/v1/admin/marketplaces/${id}`,
      payload: { token: null },
    });
    expect(patched.json()).toMatchObject({ hasToken: false });
  });

  it("删除企业清单：条目随之删除，已引入的目录条目保留；refreshAll 某个来源失败不影响其他来源", async () => {
    const id = await addAcme();
    const broken = await addMarketplace(admin, { name: "Broken", url: `${cat.url}?broken` });
    const brokenId = broken.json().id;
    // 主地址返回 404 的来源
    await db
      .updateTable("marketplaces")
      .set({ url: cat.url.replace("marketplace.json", "missing.json") })
      .where("id", "=", brokenId)
      .execute();
    await asPlatform("deployment marketplace administration fixture", () =>
      k.app.get(MarketplacesService).refreshAll(AbortSignal.timeout(10_000)),
    );
    const views = await asPlatform("deployment marketplace administration fixture", () =>
      k.app.get(MarketplacesService).list(),
    );
    expect(views.find((v) => v.id === id)).toMatchObject({ lastStatus: "ok", entryCount: 8 });
    expect(views.find((v) => v.id === brokenId)).toMatchObject({ lastStatus: "error" });

    await importAndConfirm(id, "cat-a");
    const del = await admin({ method: "DELETE", url: `/api/v1/admin/marketplaces/${id}` });
    expect(del.statusCode).toBe(204);
    expect(
      await db
        .selectFrom("marketplace_entries")
        .select("name")
        .where("source_id", "=", id)
        .execute(),
    ).toEqual([]);
    const item = await db.selectFrom("catalog_items").selectAll().executeTakeFirstOrThrow();
    expect(item).toMatchObject({ name: "cat-a", marketplace_id: null, deleted_at: null });
    const missing = await admin({ method: "DELETE", url: `/api/v1/admin/marketplaces/${id}` });
    expect(missing.statusCode).toBe(404);
    expect(missing.json().error.code).toBe("marketplace.not_found");
  });
});

describe("从清单引入", () => {
  let id: string;
  beforeEach(async () => {
    await resetAll();
    id = await addAcme();
    expect((await refresh(admin, id)).json().lastStatus).toBe("ok");
  });

  it.each([false, true])(
    "refuses official marketplace mirror admission without publisher proof (upgrade: %s)",
    async (upgrade) => {
      if (upgrade) await importAndConfirm(id, "cat-a");
      const version = upgrade ? "2.0.0" : "1.0.0";
      const name = "cat-a";
      const bytes = pkgs[upgrade ? "cat-a@2" : name] as Uint8Array;
      await db
        .insertInto("marketplace_entries")
        .values({
          source_id: "official",
          name,
          version,
          entry: JSON.stringify(entry(name, bytes, {}, version)),
        })
        .execute();
      try {
        const result = await importEntry(admin, "official", name);
        expect(result.statusCode, result.body).toBe(502);
        expect(result.json().error.code).toBe("marketplace.publisher_unverified");
        if (upgrade) {
          const installed = await db
            .selectFrom("extension_installs")
            .select("version")
            .where("name", "=", name)
            .executeTakeFirstOrThrow();
          expect(installed.version).toBe("1.0.0");
          expect(await db.selectFrom("catalog_item_versions").select("version").execute()).toEqual([
            { version: "1.0.0" },
          ]);
          expect(await db.selectFrom("plugin_import_staging").select("id").execute()).toEqual([]);
        } else {
          await nothingImported();
        }
      } finally {
        await db
          .deleteFrom("marketplace_entries")
          .where("source_id", "=", "official")
          .where("name", "=", name)
          .execute();
      }
    },
  );

  it("requires an audited pin-only choice to import from an official mirror without attestations", async () => {
    const name = "cat-a";
    await db
      .insertInto("marketplace_entries")
      .values({
        source_id: "official",
        name,
        version: "1.0.0",
        entry: JSON.stringify(entry(name, pkgs[name] as Uint8Array)),
      })
      .execute();
    const setMode = (officialPublisherProof: "require" | "pin-only") =>
      admin({ method: "PUT", url: "/api/v1/admin/settings", payload: { officialPublisherProof } });
    try {
      expect((await setMode("pin-only")).statusCode).toBe(200);
      const requested = reg.requests.length;
      const prepared = await importEntry(admin, "official", name);
      expect(prepared.statusCode, prepared.body).toBe(200);
      expect(prepared.json().review.provenance.checked).toBe(false);
      const confirm = () =>
        admin({
          method: "POST",
          url: `/api/v1/admin/catalog/imports/${prepared.json().stagingId}/confirm`,
          payload: importReviewConfirmation(prepared.json().review),
        });
      expect((await setMode("require")).statusCode).toBe(200);
      const refused = await confirm();
      expect(refused.statusCode, refused.body).toBe(409);
      expect(refused.json().error.code).toBe("plugin.review_stale");
      expect((await setMode("pin-only")).statusCode).toBe(200);
      const accepted = await confirm();
      expect(accepted.statusCode, accepted.body).toBe(201);
      expect(reg.requests.slice(requested).some((path) => path.includes("/attestations/"))).toBe(
        false,
      );
    } finally {
      await setMode("require");
      await db
        .deleteFrom("marketplace_entries")
        .where("source_id", "=", "official")
        .where("name", "=", name)
        .execute();
    }
  });

  it("reviews and grants a pin-only official revision, which the tier then admits (#1368)", async () => {
    const name = "cat-p";
    await db
      .insertInto("marketplace_entries")
      .values({
        source_id: "official",
        name,
        version: "1.0.0",
        entry: JSON.stringify(entry(name, pkgs[name] as Uint8Array)),
      })
      .execute();
    const setMode = (officialPublisherProof: "require" | "pin-only") =>
      admin({ method: "PUT", url: "/api/v1/admin/settings", payload: { officialPublisherProof } });
    try {
      expect((await setMode("pin-only")).statusCode).toBe(200);
      const prepared = await importEntry(admin, "official", name);
      expect(prepared.statusCode, prepared.body).toBe(200);
      const permission = prepared.json().review.extension.revision;
      // pin-only evidence: the same review, no publisher continuity
      expect(permission.display.publisher).toEqual({ evidence: "pin_only" });
      expect(permission.consent.kind).toBe("review");
      const confirmed = await admin({
        method: "POST",
        url: `/api/v1/admin/catalog/imports/${prepared.json().stagingId}/confirm`,
        payload: {
          reviewHash: prepared.json().review.reviewHash,
          fullAccessAcknowledgement: {
            reviewHash: permission.hash,
            realms: permission.acknowledge,
          },
        },
      });
      expect(confirmed.statusCode, confirmed.body).toBe(201);
      expect(confirmed.json().grant).toMatchObject({ status: "granted" });
      // the tier asks the provided ReviewedGrants (REVIEWED_GRANTS), as the lifecycle does
      const reviewed = k.app.get<ReviewedGrants>(REVIEWED_GRANTS);
      const install = (await k.app.get(ExtensionInstalls).desired()).find((d) => d.name === name);
      expect(install && publisherProofMissing(install)).toBe(true);
      expect(
        await installedExtensionTier(
          install as DesiredExtension,
          async () => {
            throw new Error("not a bootstrap plugin");
          },
          k.app.get(ExtensionBlobs),
          true,
          { mode: async () => "pin-only", reviewedGrant: (r) => reviewed.reviewedGrant(r) },
        ),
      ).toBe("trusted");
    } finally {
      await setMode("require");
      await db
        .deleteFrom("marketplace_entries")
        .where("source_id", "=", "official")
        .where("name", "=", name)
        .execute();
    }
  });

  it("refuses to switch to an already-imported official revision without proof", async () => {
    const { confirmed } = await importAndConfirm(id, "cat-a");
    const pkg = "@acme/plugin-cat-a";
    const actor = await db
      .selectFrom("accounts")
      .select("id")
      .where("is_super_admin", "=", true)
      .executeTakeFirstOrThrow();
    const itemId = confirmed.item.id as string;
    const v1 = await db
      .selectFrom("catalog_item_versions")
      .select("manifest")
      .where("item_id", "=", itemId)
      .where("version", "=", "1.0.0")
      .executeTakeFirstOrThrow();
    const v2Bytes = pkgs["cat-a@2"] as Uint8Array;
    const v2Ingested = await asPlatform("ingest v2 package fixture", () =>
      k.app.get(ExtensionInstalls).ingest(actor.id, v2Bytes, {
        source: "catalog",
        ref: `catalog:official:${pkg}@2.0.0`,
      }),
    );
    await db
      .insertInto("catalog_item_versions")
      .values({
        item_id: itemId,
        version: "2.0.0",
        manifest: JSON.stringify({ ...(v1.manifest as Record<string, unknown>), version: "2.0.0" }),
        source: "marketplace",
        source_ref: `official:${pkg}@2.0.0`,
        integrity: sri(v2Bytes),
        source_detail: JSON.stringify({ registry: reg.url }),
        object_prefix: null,
        extension_sha256: v2Ingested.sha256,
        files: JSON.stringify([]),
        size: v2Bytes.length,
        imported_by: actor.id,
      })
      .execute();
    const source = await db
      .selectFrom("marketplaces")
      .select(["url", "form"])
      .where("id", "=", "official")
      .executeTakeFirstOrThrow();
    await db
      .updateTable("marketplaces")
      .set({ url: MARKETPLACE_OFFICIAL_URL_DEFAULT, form: "git" })
      .where("id", "=", "official")
      .execute();
    try {
      const url = `/api/v1/admin/catalog/items/${itemId}/update`;
      const payload = { version: "2.0.0" };
      const preview = await admin({ method: "POST", url: `${url}/preview`, payload });
      expect(preview.statusCode, preview.body).toBe(200);
      const updated = await admin({
        method: "PUT",
        url,
        payload: { ...payload, diffHash: preview.json().diffHash },
      });
      expect(updated.statusCode, updated.body).toBe(502);
      expect(updated.json().error.code).toBe("marketplace.publisher_unverified");
      const installed = await db
        .selectFrom("extension_installs")
        .select("version")
        .where("name", "=", "cat-a")
        .executeTakeFirstOrThrow();
      expect(installed.version).toBe("1.0.0");
    } finally {
      await db.updateTable("marketplaces").set(source).where("id", "=", "official").execute();
    }
  });

  it("refuses direct npm, file, and cross-marketplace imports onto a marketplace-owned item (#1504)", async () => {
    const { confirmed } = await importAndConfirm(id, "cat-a");
    const itemId = confirmed.item.id as string;

    const viaNpm = await admin({
      method: "POST",
      url: "/api/v1/admin/catalog/import/npm",
      payload: { package: "@acme/plugin-cat-a", version: "2.0.0" },
    });
    expect(viaNpm.statusCode, viaNpm.body).toBe(409);
    expect(viaNpm.json().error).toMatchObject({
      code: "catalog.marketplace_item",
      details: [{ marketplaceId: id }],
    });
    expect(viaNpm.json().error.message).toContain(`belongs to marketplace ${id}`);

    const viaFile = await admin({
      method: "POST",
      url: "/api/v1/admin/catalog/import/file",
      headers: { "content-type": "application/octet-stream" },
      payload: Buffer.from(pkgs["cat-a@2"] as Uint8Array),
    });
    expect(viaFile.statusCode, viaFile.body).toBe(409);
    expect(viaFile.json().error).toMatchObject({
      code: "catalog.marketplace_item",
      details: [{ marketplaceId: id }],
    });

    // CLI-style operator npm import is refused at prepare before anything is staged.
    const pluginImport = k.app.get(PluginImport);
    await expect(
      asPlatform("cli operator direct npm import onto marketplace item", () =>
        pluginImport.prepareNpm(
          null,
          { package: "@acme/plugin-cat-a", version: "2.0.0" },
          { operator: true },
        ),
      ),
    ).rejects.toMatchObject({ code: "catalog.marketplace_item", status: 409 });

    // Cross-marketplace import onto an item owned by another marketplace is also refused.
    const other = await admin({
      method: "POST",
      url: "/api/v1/admin/marketplaces",
      payload: { name: "Other", url: mirror.url },
    });
    expect(other.statusCode, other.body).toBe(201);
    const otherId = other.json().id as string;
    expect((await refresh(admin, otherId)).json().lastStatus).toBe("ok");
    const cross = await importEntry(admin, otherId, "cat-a");
    expect(cross.statusCode, cross.body).toBe(409);
    expect(cross.json().error).toMatchObject({
      code: "catalog.marketplace_item",
      details: [{ marketplaceId: id }],
    });

    // Nothing was staged or written and the serving install stayed on 1.0.0.
    expect(await db.selectFrom("plugin_import_staging").select("id").execute()).toEqual([]);
    expect(
      await db
        .selectFrom("catalog_item_versions")
        .select("version")
        .where("item_id", "=", itemId)
        .execute(),
    ).toEqual([{ version: "1.0.0" }]);
    const installed = await db
      .selectFrom("extension_installs")
      .select("version")
      .where("name", "=", "cat-a")
      .executeTakeFirstOrThrow();
    expect(installed.version).toBe("1.0.0");

    // Once its owning marketplace is deleted (`marketplace_id` becomes null), direct npm import works.
    expect(
      (await admin({ method: "DELETE", url: `/api/v1/admin/marketplaces/${id}` })).statusCode,
    ).toBe(204);
    const afterDetach = await admin({
      method: "POST",
      url: "/api/v1/admin/catalog/import/npm",
      payload: { package: "@acme/plugin-cat-a", version: "2.0.0" },
    });
    expect(afterDetach.statusCode, afterDetach.body).toBe(200);
  });

  it("rechecks marketplace ownership at confirm when an item becomes marketplace-owned after prepare (#1504)", async () => {
    // First import v1 directly from npm (`marketplace_id` is null).
    const v1Prep = await admin({
      method: "POST",
      url: "/api/v1/admin/catalog/import/npm",
      payload: { package: "@acme/plugin-cat-a", version: "1.0.0" },
    });
    expect(v1Prep.statusCode, v1Prep.body).toBe(200);
    const v1Conf = await admin({
      method: "POST",
      url: `/api/v1/admin/catalog/imports/${v1Prep.json().stagingId}/confirm`,
      payload: importReviewConfirmation(v1Prep.json().review),
    });
    expect(v1Conf.statusCode, v1Conf.body).toBe(201);
    const itemId = v1Conf.json().item.id as string;

    // Stage direct npm v2 while `marketplace_id` is still null.
    const prepared = await admin({
      method: "POST",
      url: "/api/v1/admin/catalog/import/npm",
      payload: { package: "@acme/plugin-cat-a", version: "2.0.0" },
    });
    expect(prepared.statusCode, prepared.body).toBe(200);

    // Before confirm, another import adopts the item into the marketplace (without moving the install).
    await db
      .updateTable("catalog_items")
      .set({ marketplace_id: id })
      .where("id", "=", itemId)
      .execute();

    // Confirming the earlier direct npm staging must be refused under CatalogItemLock.
    const confirmed = await admin({
      method: "POST",
      url: `/api/v1/admin/catalog/imports/${prepared.json().stagingId}/confirm`,
      payload: importReviewConfirmation(prepared.json().review),
    });
    expect(confirmed.statusCode, confirmed.body).toBe(409);
    expect(confirmed.json().error).toMatchObject({
      code: "catalog.marketplace_item",
      details: [{ marketplaceId: id }],
    });
    const installed = await db
      .selectFrom("extension_installs")
      .select("version")
      .where("name", "=", "cat-a")
      .executeTakeFirstOrThrow();
    expect(installed.version).toBe("1.0.0");
  });

  it("refuses to advance an official-marketplace install to a revision installedExtensionTier refuses (#1504)", async () => {
    const name = "cat-adm";
    const npmName = `@capybara-hq/plugin-${name}`;
    const v1Bytes = await pluginTgz({
      packageName: npmName,
      manifest: { name, version: "1.0.0" },
      extension: { manifest: { provides: [] } },
    });
    const v2Bytes = await pluginTgz({
      packageName: npmName,
      manifest: { name, version: "2.0.0" },
      extension: { manifest: { provides: [] } },
    });
    const v3Bytes = await pluginTgz({
      packageName: npmName,
      manifest: { name, version: "3.0.0" },
      extension: { manifest: { provides: [] } },
    });
    const actor = await db
      .selectFrom("accounts")
      .select("id")
      .where("is_super_admin", "=", true)
      .executeTakeFirstOrThrow();
    const installs = k.app.get(ExtensionInstalls);
    const ops = k.app.get(ExtensionAdminOps);
    const [v1Pkg, v2Pkg, v3Pkg] = await asPlatform("ingest official admission fixtures", () =>
      Promise.all([
        installs.ingest(actor.id, v1Bytes, {
          source: "catalog",
          ref: `catalog:official:${npmName}@1.0.0`,
        }),
        installs.ingest(actor.id, v2Bytes, {
          source: "catalog",
          ref: `catalog:official:${npmName}@2.0.0`,
        }),
        installs.ingest(actor.id, v3Bytes, {
          source: "catalog",
          ref: `catalog:official:${npmName}@3.0.0`,
        }),
      ]),
    );
    const itemId = randomUUID();
    await db
      .insertInto("catalog_items")
      .values({
        id: itemId,
        name,
        package_name: npmName,
        publisher: "Capybara",
        description: name,
        latest_version: "1.0.0",
        marketplace_id: OFFICIAL_MARKETPLACE_ID,
      })
      .execute();
    const v1Integrity = sri(v1Bytes);
    const v2Integrity = sri(v2Bytes);
    const v3Integrity = sri(v3Bytes);
    await db
      .insertInto("catalog_item_versions")
      .values([
        {
          item_id: itemId,
          version: "1.0.0",
          manifest: JSON.stringify({ name, version: "1.0.0" }),
          source: "marketplace",
          source_ref: `official:${npmName}@1.0.0`,
          integrity: v1Integrity,
          source_detail: JSON.stringify({
            registry: reg.url,
            publisherProof: fixturePublisherProof({
              name: npmName,
              version: "1.0.0",
              integrity: v1Integrity,
            }),
          }),
          object_prefix: null,
          extension_sha256: v1Pkg.sha256,
          files: JSON.stringify([]),
          size: v1Bytes.length,
          imported_by: actor.id,
        },
        {
          // Proofless npm version (the #1504 failure state).
          item_id: itemId,
          version: "2.0.0",
          manifest: JSON.stringify({ name, version: "2.0.0" }),
          source: "npm",
          source_ref: `${npmName}@2.0.0`,
          integrity: v2Integrity,
          source_detail: JSON.stringify({ registry: reg.url }),
          object_prefix: null,
          extension_sha256: v2Pkg.sha256,
          files: JSON.stringify([]),
          size: v2Bytes.length,
          imported_by: actor.id,
        },
        {
          // Proofless marketplace version under `require` mode.
          item_id: itemId,
          version: "3.0.0",
          manifest: JSON.stringify({ name, version: "3.0.0" }),
          source: "marketplace",
          source_ref: `official:${npmName}@3.0.0`,
          integrity: v3Integrity,
          source_detail: JSON.stringify({ registry: reg.url }),
          object_prefix: null,
          extension_sha256: v3Pkg.sha256,
          files: JSON.stringify([]),
          size: v3Bytes.length,
          imported_by: actor.id,
        },
      ])
      .execute();

    // Verified official revision 1.0.0 installs cleanly.
    await asPlatform("install verified official revision", () =>
      ops.install(name, v1Pkg.sha256, actor.id, undefined, { catalogItemId: itemId }),
    );
    expect(
      await db
        .selectFrom("extension_installs")
        .select(["version", "sha256", "source"])
        .where("name", "=", name)
        .executeTakeFirstOrThrow(),
    ).toEqual({ version: "1.0.0", sha256: v1Pkg.sha256, source: "catalog" });

    // Proofless npm revision 2.0.0 is refused; serving revision 1.0.0 stays intact.
    await expect(
      asPlatform("refuse proofless npm revision on official item", () =>
        ops.install(name, v2Pkg.sha256, actor.id, undefined, { catalogItemId: itemId }),
      ),
    ).rejects.toMatchObject({ code: "extension.admission_refused", status: 409 });

    // Proofless marketplace revision 3.0.0 is refused under `require` mode; 1.0.0 stays intact.
    await expect(
      asPlatform("refuse proofless marketplace revision under require", () =>
        ops.install(name, v3Pkg.sha256, actor.id, undefined, { catalogItemId: itemId }),
      ),
    ).rejects.toMatchObject({ code: "extension.admission_refused", status: 409 });

    // Even under `pin-only`, a proofless `npm` revision or an ungranted `marketplace` revision is refused.
    const setMode = (officialPublisherProof: "require" | "pin-only") =>
      admin({ method: "PUT", url: "/api/v1/admin/settings", payload: { officialPublisherProof } });
    try {
      expect((await setMode("pin-only")).statusCode).toBe(200);
      await expect(
        asPlatform("refuse npm revision even under pin-only", () =>
          ops.install(name, v2Pkg.sha256, actor.id, undefined, { catalogItemId: itemId }),
        ),
      ).rejects.toMatchObject({ code: "extension.admission_refused", status: 409 });
      await expect(
        asPlatform("refuse ungranted marketplace revision under pin-only", () =>
          ops.install(name, v3Pkg.sha256, actor.id, undefined, { catalogItemId: itemId }),
        ),
      ).rejects.toMatchObject({ code: "extension.admission_refused", status: 409 });
    } finally {
      await setMode("require");
    }

    // Tampered integrity recorded on catalog_item_versions fails verifyBytes and is refused.
    await db
      .updateTable("catalog_item_versions")
      .set({
        integrity: OTHER_INTEGRITY,
        source_detail: JSON.stringify({
          registry: reg.url,
          publisherProof: fixturePublisherProof({
            name: npmName,
            version: "3.0.0",
            integrity: OTHER_INTEGRITY,
          }),
        }),
      })
      .where("item_id", "=", itemId)
      .where("version", "=", "3.0.0")
      .execute();
    await expect(
      asPlatform("refuse integrity mismatch at install time", () =>
        ops.install(name, v3Pkg.sha256, actor.id, undefined, { catalogItemId: itemId }),
      ),
    ).rejects.toMatchObject({ code: "extension.admission_refused", status: 409 });

    // Serving install stayed on 1.0.0 throughout every refusal.
    expect(
      await db
        .selectFrom("extension_installs")
        .select(["version", "sha256", "source"])
        .where("name", "=", name)
        .executeTakeFirstOrThrow(),
    ).toEqual({ version: "1.0.0", sha256: v1Pkg.sha256, source: "catalog" });

    // A freshly verified publisher proof passed via `verifiedEvidence.proof` (as PlatformPluginUpdater
    // does before commit writes `publisherProof`) is accepted only when its revision matches the row.
    await db
      .updateTable("catalog_item_versions")
      .set({
        integrity: v3Integrity,
        source_detail: JSON.stringify({ registry: reg.url }),
      })
      .where("item_id", "=", itemId)
      .where("version", "=", "3.0.0")
      .execute();
    const mismatchedProof = fixturePublisherProof({
      name: npmName,
      version: "1.0.0",
      integrity: v1Integrity,
    });
    await expect(
      asPlatform("refuse mismatched verifiedEvidence.proof", () =>
        ops.install(name, v3Pkg.sha256, actor.id, undefined, {
          catalogItemId: itemId,
          verifiedEvidence: { proof: mismatchedProof },
        }),
      ),
    ).rejects.toMatchObject({ code: "extension.admission_refused", status: 409 });

    const matchingProof = fixturePublisherProof({
      name: npmName,
      version: "3.0.0",
      integrity: v3Integrity,
    });
    await asPlatform("admit matching verifiedEvidence.proof before commit persists it", () =>
      ops.install(name, v3Pkg.sha256, actor.id, undefined, {
        catalogItemId: itemId,
        verifiedEvidence: { proof: matchingProof },
      }),
    );
    expect(
      await db
        .selectFrom("extension_installs")
        .select(["version", "sha256", "source"])
        .where("name", "=", name)
        .executeTakeFirstOrThrow(),
    ).toEqual({ version: "3.0.0", sha256: v3Pkg.sha256, source: "catalog" });
    // `ops.install` itself did not mutate `catalog_item_versions.source_detail`.
    const v3Row = await db
      .selectFrom("catalog_item_versions")
      .select("source_detail")
      .where("item_id", "=", itemId)
      .where("version", "=", "3.0.0")
      .executeTakeFirstOrThrow();
    expect((v3Row.source_detail as Record<string, unknown>)?.publisherProof).toBeUndefined();
  });

  it("refuses enable and enableUnlessOccupied for a proofless official revision without changing state, and enables a verified revision", async () => {
    const name = "cat-en-adm";
    const npmName = `@capybara-hq/plugin-${name}`;
    const bytes = await pluginTgz({
      packageName: npmName,
      manifest: { name, version: "1.0.0" },
      extension: { manifest: { provides: [] } },
    });
    const actor = await db
      .selectFrom("accounts")
      .select("id")
      .where("is_super_admin", "=", true)
      .executeTakeFirstOrThrow();
    const installs = k.app.get(ExtensionInstalls);
    const pkg = await asPlatform("ingest enable-admission fixture", () =>
      installs.ingest(actor.id, bytes, {
        source: "catalog",
        ref: `catalog:official:${npmName}@1.0.0`,
      }),
    );
    const itemId = randomUUID();
    const integrity = sri(bytes);
    await db
      .insertInto("catalog_items")
      .values({
        id: itemId,
        name,
        package_name: npmName,
        publisher: "Capybara",
        description: name,
        latest_version: "1.0.0",
        marketplace_id: OFFICIAL_MARKETPLACE_ID,
      })
      .execute();
    await db
      .insertInto("catalog_item_versions")
      .values({
        item_id: itemId,
        version: "1.0.0",
        manifest: JSON.stringify({
          name,
          version: "1.0.0",
          publisher: "Capybara",
          description: name,
        }),
        source: "marketplace",
        source_ref: `official:${npmName}@1.0.0`,
        integrity,
        source_detail: JSON.stringify({ registry: reg.url }),
        object_prefix: null,
        extension_sha256: pkg.sha256,
        files: JSON.stringify([]),
        size: bytes.length,
        imported_by: actor.id,
      })
      .execute();
    // Simulate a legacy disabled install row pointing at the proofless official revision.
    await db
      .insertInto("extension_installs")
      .values({
        name,
        sha256: pkg.sha256,
        version: "1.0.0",
        source: "catalog",
        desired_state: "disabled",
        catalog_item_id: itemId,
      })
      .execute();

    const ops = k.app.get(ExtensionAdminOps);
    await expect(
      asPlatform("refuse enable of proofless official revision", () => ops.enable(name, actor.id)),
    ).rejects.toMatchObject({ code: "extension.admission_refused", status: 409 });
    await expect(
      asPlatform("refuse enableUnlessOccupied of proofless official revision", () =>
        ops.enableUnlessOccupied(name, actor.id),
      ),
    ).rejects.toMatchObject({ code: "extension.admission_refused", status: 409 });
    expect(
      await db
        .selectFrom("extension_installs")
        .select(["desired_state", "enabled_at"])
        .where("name", "=", name)
        .executeTakeFirstOrThrow(),
    ).toEqual({ desired_state: "disabled", enabled_at: null });
    expect(
      await db
        .selectFrom("audit_events")
        .select("action")
        .where("action", "=", "extension.enabled")
        .where("target", "=", name)
        .execute(),
    ).toEqual([]);

    // Once the official revision carries a verified publisher proof, enableUnlessOccupied succeeds.
    await db
      .updateTable("catalog_item_versions")
      .set({
        source_detail: JSON.stringify({
          registry: reg.url,
          publisherProof: fixturePublisherProof({ name: npmName, version: "1.0.0", integrity }),
        }),
      })
      .where("item_id", "=", itemId)
      .where("version", "=", "1.0.0")
      .execute();
    const enabled = await asPlatform("enable verified official revision", () =>
      ops.enableUnlessOccupied(name, actor.id),
    );
    expect(enabled).toEqual({ enabled: true });
    expect(
      await db
        .selectFrom("extension_installs")
        .select("desired_state")
        .where("name", "=", name)
        .executeTakeFirstOrThrow(),
    ).toEqual({ desired_state: "enabled" });

    // Preload race: if the install row moves to a different revision between outside-transaction
    // preload and acquiring the install lock, enable fails with retryable 409 conflict without
    // reading blobs inside the transaction.
    await asPlatform("disable for preload race test", () => ops.disable(name, actor.id));
    const v2Bytes = await pluginTgz({
      packageName: npmName,
      manifest: { name, version: "2.0.0" },
      extension: { manifest: { provides: [] } },
    });
    const v2Pkg = await asPlatform("ingest v2 for preload race", () =>
      installs.ingest(actor.id, v2Bytes, {
        source: "catalog",
        ref: `catalog:official:${npmName}@2.0.0`,
      }),
    );
    const blobs = k.app.get(ExtensionBlobs);
    const origGet = blobs.get.bind(blobs);
    // Background convergence shares the blob store. Only the enable call may trigger the swap
    // or contribute to its read sequence, even if another caller reads the same revision.
    const inEnable = new AsyncLocalStorage<true>();
    const reads: string[] = [];
    const blobsSpy = vi.spyOn(blobs, "get").mockImplementation(async (sha) => {
      if (!inEnable.getStore()) return origGet(sha);
      reads.push(sha);
      const result = await origGet(sha);
      if (sha === pkg.sha256 && reads.length === 1) {
        await db
          .updateTable("extension_installs")
          .set({ sha256: v2Pkg.sha256, version: "2.0.0" })
          .where("name", "=", name)
          .execute();
        await inEnable.exit(() => blobs.get(v2Pkg.sha256));
      }
      return result;
    });
    try {
      await asPlatform("independent read before enable", () => blobs.get(pkg.sha256));
      await expect(
        asPlatform("enable during concurrent revision swap", () =>
          inEnable.run(true, () => ops.enable(name, actor.id)),
        ),
      ).rejects.toMatchObject({ code: "conflict", status: 409 });
      expect(reads).toEqual([pkg.sha256]);
    } finally {
      blobsSpy.mockRestore();
      inEnable.disable();
    }
  });

  it("admits a pin-only official platform update when the update passes its freshly reviewed grant (#1504)", async () => {
    const name = "cat-po-upd";
    const npmName = `@capybara-hq/plugin-${name}`;
    const v1Bytes = await pluginTgz({
      packageName: npmName,
      manifest: { name, version: "1.0.0" },
      extension: { manifest: { provides: [] } },
    });
    const v2Bytes = await pluginTgz({
      packageName: npmName,
      manifest: { name, version: "2.0.0" },
      extension: { manifest: { provides: [] } },
    });
    const actor = await db
      .selectFrom("accounts")
      .select("id")
      .where("is_super_admin", "=", true)
      .executeTakeFirstOrThrow();
    const installs = k.app.get(ExtensionInstalls);
    const [v1Pkg, v2Pkg] = await asPlatform("ingest pin-only update fixtures", () =>
      Promise.all([
        installs.ingest(actor.id, v1Bytes, {
          source: "catalog",
          ref: `catalog:official:${npmName}@1.0.0`,
        }),
        installs.ingest(actor.id, v2Bytes, {
          source: "catalog",
          ref: `catalog:official:${npmName}@2.0.0`,
        }),
      ]),
    );
    const itemId = randomUUID();
    const v1Integrity = sri(v1Bytes);
    const v2Integrity = sri(v2Bytes);
    const baseManifest = (version: string) => ({
      schemaVersion: 1,
      name,
      version,
      publisher: "Capybara",
      description: name,
      extension: { entry: "./dist/index.js", manifest: { name, version, provides: [] } },
    });
    await db
      .insertInto("catalog_items")
      .values({
        id: itemId,
        name,
        package_name: npmName,
        publisher: "Capybara",
        description: name,
        latest_version: "2.0.0",
        platform_synced_version: "1.0.0",
        marketplace_id: OFFICIAL_MARKETPLACE_ID,
      })
      .execute();
    await db
      .insertInto("catalog_item_versions")
      .values([
        {
          item_id: itemId,
          version: "1.0.0",
          manifest: JSON.stringify(baseManifest("1.0.0")),
          source: "marketplace",
          source_ref: `official:${npmName}@1.0.0`,
          integrity: v1Integrity,
          source_detail: JSON.stringify({
            registry: reg.url,
            publisherProof: fixturePublisherProof({
              name: npmName,
              version: "1.0.0",
              integrity: v1Integrity,
            }),
          }),
          object_prefix: null,
          extension_sha256: v1Pkg.sha256,
          files: JSON.stringify([]),
          size: v1Bytes.length,
          imported_by: actor.id,
        },
        {
          // Proofless official marketplace row (no grant yet; commit() records the pin_only grant).
          item_id: itemId,
          version: "2.0.0",
          manifest: JSON.stringify(baseManifest("2.0.0")),
          source: "marketplace",
          source_ref: `official:${npmName}@2.0.0`,
          integrity: v2Integrity,
          source_detail: JSON.stringify({ registry: reg.url }),
          object_prefix: null,
          extension_sha256: v2Pkg.sha256,
          files: JSON.stringify([]),
          size: v2Bytes.length,
          imported_by: actor.id,
        },
      ])
      .execute();
    await asPlatform("install v1 baseline", () =>
      k.app.get(ExtensionAdminOps).install(name, v1Pkg.sha256, actor.id, undefined, {
        catalogItemId: itemId,
      }),
    );

    const setMode = (officialPublisherProof: "require" | "pin-only") =>
      admin({ method: "PUT", url: "/api/v1/admin/settings", payload: { officialPublisherProof } });
    try {
      expect((await setMode("pin-only")).statusCode).toBe(200);
      const url = `/api/v1/admin/catalog/items/${itemId}/update`;
      const preview = await admin({
        method: "POST",
        url: `${url}/preview`,
        payload: { version: "2.0.0" },
      });
      expect(preview.statusCode, preview.body).toBe(200);
      const rev = preview.json().extension.review;
      const updated = await admin({
        method: "PUT",
        url,
        payload: {
          version: "2.0.0",
          diffHash: preview.json().diffHash,
          fullAccessAcknowledgement: { reviewHash: rev.hash, realms: rev.acknowledge },
        },
      });
      expect(updated.statusCode, updated.body).toBe(200);
      expect(
        await db
          .selectFrom("extension_installs")
          .select(["version", "sha256", "source"])
          .where("name", "=", name)
          .executeTakeFirstOrThrow(),
      ).toEqual({ version: "2.0.0", sha256: v2Pkg.sha256, source: "catalog" });
      expect(
        await db
          .selectFrom("extension_revision_grants")
          .select(["version", "state", "source", "publisher_evidence"])
          .where("plugin", "=", name)
          .where("version", "=", "2.0.0")
          .executeTakeFirstOrThrow(),
      ).toEqual({
        version: "2.0.0",
        state: "approved",
        source: "review",
        publisher_evidence: "pin_only",
      });
    } finally {
      await setMode("require");
    }
  });

  it("the staged review keeps the marketplace's permission mismatch: GET imports/:stagingId returns it", async () => {
    const res = await importEntry(admin, id, "cat-a");
    expect(res.statusCode, res.body).toBe(200);
    const mismatch = { missing: [], extra: ["permissions.secrets"] };
    expect(res.json().permissionsMismatch).toEqual(mismatch);
    const staged = await admin({
      method: "GET",
      url: `/api/v1/admin/catalog/imports/${res.json().stagingId}`,
    });
    expect(staged.statusCode, staged.body).toBe(200);
    expect(staged.json()).toEqual({
      stagingId: res.json().stagingId,
      review: res.json().review,
      permissionsMismatch: mismatch,
    });
  });

  it("an npm entry: verified against the marketplace's sha512, staged for review, the item records its marketplace", async () => {
    const { prepared, confirmed } = await importAndConfirm(id, "cat-a");
    expect(prepared.review).toMatchObject({
      name: "cat-a",
      version: "1.0.0",
      source: {
        kind: "marketplace",
        ref: `${id}:@acme/plugin-cat-a@1.0.0`,
        marketplaceId: id,
      },
    });
    // The marketplace's permission summary (permissions.secrets) differs from the package's (none):
    // only a warning
    expect(prepared.permissionsMismatch).toEqual({ missing: [], extra: ["permissions.secrets"] });
    const item = confirmed.item;
    expect(item).toMatchObject({ name: "cat-a", latestVersion: "1.0.0", source: "marketplace" });
    const v = await db
      .selectFrom("catalog_item_versions")
      .selectAll()
      .where("item_id", "=", item.id)
      .executeTakeFirstOrThrow();
    expect(v).toMatchObject({
      source: "marketplace",
      source_ref: `${id}:@acme/plugin-cat-a@1.0.0`,
      integrity: sri(pkgs["cat-a"] as Uint8Array),
      extension_sha256: sha256(pkgs["cat-a"] as Uint8Array),
    });
    const row = await db
      .selectFrom("catalog_items")
      .select("marketplace_id")
      .where("id", "=", item.id)
      .executeTakeFirstOrThrow();
    expect(row.marketplace_id).toBe(id);
    const pkg = await db
      .selectFrom("extension_packages")
      .select(["source", "source_ref"])
      .executeTakeFirstOrThrow();
    expect(pkg).toEqual({
      source: "catalog",
      source_ref: `catalog:${id}:@acme/plugin-cat-a@1.0.0`,
    });
    const audit = await db
      .selectFrom("audit_events")
      .select("detail")
      .where("action", "=", "catalog.imported")
      .executeTakeFirstOrThrow();
    expect(audit.detail).toMatchObject({
      source: "marketplace",
      marketplaceId: id,
      version: "1.0.0",
    });

    // Entry view: adopted (by name), compatible, nothing newer
    const entries = await admin({
      method: "GET",
      url: `/api/v1/admin/marketplaces/entries?sourceId=${id}&q=cat-a`,
    });
    expect(entries.statusCode, entries.body).toBe(200);
    expect(entries.json().items).toHaveLength(1);
    expect(entries.json().items[0]).toMatchObject({
      sourceId: id,
      sourceName: "Acme",
      name: "cat-a",
      version: "1.0.0",
      adopted: { itemId: item.id, versions: ["1.0.0"] },
      newerAvailable: false,
    });

    // The marketplace lists a newer version (one entry per version): "newer", never imported
    cat.setManifest({
      ...marketplaceManifest(),
      plugins: [
        entry("cat-a", pkgs["cat-a"] as Uint8Array),
        entry("cat-a", pkgs["cat-a@2"] as Uint8Array, {}, "2.0.0"),
      ],
    });
    await refresh(admin, id);
    const after = await admin({
      method: "GET",
      url: `/api/v1/admin/marketplaces/entries?sourceId=${id}`,
    });
    expect(
      after
        .json()
        .items.map((e: { version: string; newerAvailable: boolean }) => [
          e.version,
          e.newerAvailable,
        ]),
    ).toEqual([
      ["2.0.0", true],
      ["1.0.0", false],
    ]);
    const items = await admin({ method: "GET", url: "/api/v1/admin/catalog/items" });
    expect(items.json().items[0]).toMatchObject({
      name: "cat-a",
      marketplaceId: id,
      latestMarketplaceVersion: "2.0.0",
      newerInMarketplace: true,
    });
    expect(await db.selectFrom("catalog_item_versions").select("version").execute()).toHaveLength(
      1,
    );
    // Without a version: the newest compatible one
    const up = await importAndConfirm(id, "cat-a");
    expect(up.confirmed.item).toMatchObject({
      latestVersion: "2.0.0",
      versions: ["2.0.0", "1.0.0"],
    });
  });

  it("archive entries download from archive.url and verify sha512 or sha256", async () => {
    const before = reg.requests.length;
    const b = await importEntry(admin, id, "cat-b");
    expect(b.statusCode, b.body).toBe(200);
    expect(b.json().review.source).toMatchObject({
      kind: "marketplace",
      ref: `${id}:${reg.url}/@acme/plugin-cat-b/-/plugin-cat-b-1.0.0.tgz`,
      integrity: sri(pkgs["cat-b"] as Uint8Array),
    });
    expect(reg.requests.slice(before)).toEqual(["/@acme/plugin-cat-b/-/plugin-cat-b-1.0.0.tgz"]);
    const f = await importEntry(admin, id, "cat-f");
    expect(f.statusCode, f.body).toBe(200);
    expect(f.json().review.source.integrity).toBe(sri256(pkgs["cat-f"] as Uint8Array));
    expect(f.json().review.source.ref).toBe(
      `${id}:${reg.url}/@acme/plugin-cat-f/-/plugin-cat-f-1.0.0.tgz`,
    );
    const staged = await db
      .selectFrom("audit_events")
      .select("detail")
      .where("action", "=", "catalog.plugin_staged")
      .execute();
    expect(JSON.stringify(staged)).not.toContain("s3cret");
    expect(
      JSON.stringify(await db.selectFrom("extension_packages").select("source_ref").execute()),
    ).not.toContain("s3cret");
    // A wrong archive digest -> 502 marketplace.integrity_mismatch, nothing written
    await resetAll();
    cat.setManifest({
      ...marketplaceManifest(),
      plugins: [archiveEntry("cat-b", sri256(pkgs["cat-a"] as Uint8Array))],
    });
    const id2 = await addAcme();
    expect((await refresh(admin, id2)).json().lastStatus).toBe("ok");
    const bad = await importEntry(admin, id2, "cat-b");
    expect(bad.statusCode, bad.body).toBe(502);
    expect(bad.json().error.code).toBe("marketplace.integrity_mismatch");
    await nothingImported();
  });

  it("an archive whose content changed at an imported version shows contentChanged; re-importing records +sha256.<12>", async () => {
    const first = await importAndConfirm(id, "cat-b");
    expect(first.prepared.review.version).toBe("1.0.0");
    const view = async () => {
      const res = await admin({
        method: "GET",
        url: `/api/v1/admin/marketplaces/entries?sourceId=${id}&q=cat-b`,
      });
      expect(res.statusCode, res.body).toBe(200);
      return res.json().items[0];
    };
    expect(await view()).toMatchObject({ name: "cat-b", contentChanged: false });
    const changed = {
      ...archiveEntry("cat-b2", sri(pkgs["cat-b2"] as Uint8Array)),
      name: "cat-b",
    };
    cat.setManifest({ ...marketplaceManifest(), plugins: [changed] });
    expect((await refresh(admin, id)).json().lastStatus).toBe("ok");
    expect(await view()).toMatchObject({ contentChanged: true, newerAvailable: false });
    const items = await admin({ method: "GET", url: "/api/v1/admin/catalog/items" });
    expect(items.json().items[0]).toMatchObject({ name: "cat-b", contentChanged: true });

    const again = await importAndConfirm(id, "cat-b");
    const digest = again.prepared.review.contentDigest as string;
    expect(digest).not.toBe(first.prepared.review.contentDigest);
    expect(again.prepared.review.version).toBe(`1.0.0+sha256.${digest.slice(0, 12)}`);
    expect(again.confirmed.item).toMatchObject({
      latestVersion: `1.0.0+sha256.${digest.slice(0, 12)}`,
      versions: [`1.0.0+sha256.${digest.slice(0, 12)}`, "1.0.0"],
      contentChanged: false,
    });
    expect(await view()).toMatchObject({
      contentChanged: false,
      adopted: { versions: [`1.0.0+sha256.${digest.slice(0, 12)}`, "1.0.0"] },
    });
  });

  it("an archive on a private address or behind a redirect is refused (422), nothing written", async () => {
    await resetAll();
    const integrity = sri(pkgs["cat-b"] as Uint8Array);
    cat.setManifest({
      ...marketplaceManifest(),
      plugins: [
        {
          ...archiveEntry("cat-private", integrity),
          source: { archive: { url: "https://169.254.169.254/p.tgz", integrity } },
        },
        // the mirror's manifest URL, made to answer 302 below
        {
          ...archiveEntry("cat-redirect", integrity),
          source: { archive: { url: mirror.url, integrity } },
        },
      ],
    });
    const id2 = await addAcme();
    expect((await refresh(admin, id2)).json().lastStatus).toBe("ok");
    const priv = await importEntry(admin, id2, "cat-private");
    expect(priv.statusCode, priv.body).toBe(422);
    expect(priv.json().error.code).toBe("marketplace.private_address");
    expect(priv.json().error.details).toEqual([{ host: "169.254.169.254" }]);
    mirror.setRedirect("http://10.0.0.1/p.tgz");
    try {
      const red = await importEntry(admin, id2, "cat-redirect");
      expect(red.statusCode, red.body).toBe(422);
      expect(red.json().error.code).toBe("marketplace.redirect");
      expect(red.json().error.details).toEqual([{ host: new URL(mirror.url).hostname }]);
    } finally {
      mirror.setRedirect(null);
    }
    await nothingImported();
  });

  it("an npm or archive entry whose tgz is an old-format tgz is the ordinary 422 catalog.invalid_manifest", async () => {
    await resetAll();
    const legacy = pkgs["cat-l"] as Uint8Array;
    cat.setManifest({
      ...marketplaceManifest(),
      plugins: [entry("cat-l", legacy), { ...archiveEntry("cat-l", sri(legacy)), name: "cat-la" }],
    });
    const id2 = await addAcme();
    expect((await refresh(admin, id2)).json().lastStatus).toBe("ok");
    for (const name of ["cat-l", "cat-la"]) {
      const res = await importEntry(admin, id2, name);
      expect(res.statusCode, res.body).toBe(422);
      expect(res.json().error.code).toBe("catalog.invalid_manifest");
      expect(res.json().error.message).toMatch(
        /\.capybara-plugin\/plugin\.json not found in the package.*capybara-plugin pack/,
      );
    }
    await nothingImported();
  });

  it("a path entry of an http marketplace is 422 marketplace.path_unsupported", async () => {
    const res = await importEntry(admin, id, "cat-p");
    expect(res.statusCode, res.body).toBe(422);
    expect(res.json().error.code).toBe("marketplace.path_unsupported");
    expect(res.json().error.message).toMatch(/add the repository as a git marketplace/);
    expect(res.json().error.details).toEqual([{ entry: "cat-p", path: expect.any(String) }]);
    await nothingImported();
  });

  it("integrity mismatch: tgz matches the npm metadata but not the marketplace -> 502 marketplace.integrity_mismatch, nothing created", async () => {
    const res = await importEntry(admin, id, "cat-c");
    expect(res.statusCode, res.body).toBe(502);
    const err = res.json().error;
    expect(err.code).toBe("marketplace.integrity_mismatch");
    const want = sri(pkgs["cat-a"] as Uint8Array).slice(7, 19);
    const got = sri(pkgs["cat-c"] as Uint8Array).slice(7, 19);
    expect(err.message).toContain(want);
    expect(err.message).toContain(got);
    expect(err.message).toMatch(/does not match the marketplace/);
    await nothingImported();
  });

  it("minKernel too high 409 marketplace.incompatible; package name differs from the entry 409 marketplace.package_mismatch; nothing written", async () => {
    const inc = await importEntry(admin, id, "cat-e");
    expect(inc.statusCode, inc.body).toBe(409);
    expect(inc.json().error.code).toBe("marketplace.incompatible");
    const mis = await importEntry(admin, id, "cat-d");
    expect(mis.statusCode, mis.body).toBe(409);
    expect(mis.json().error.code).toBe("marketplace.package_mismatch");
    await nothingImported();
  });

  it("a deprecated version: shown with its reason, never newer, refused at import with 409 marketplace.entry_deprecated", async () => {
    cat.setManifest({
      ...marketplaceManifest(),
      plugins: [
        entry("cat-a", pkgs["cat-a"] as Uint8Array),
        entry(
          "cat-a",
          pkgs["cat-a@2"] as Uint8Array,
          { deprecated: { reason: "broken" } },
          "2.0.0",
        ),
        entry("cat-b", pkgs["cat-a"] as Uint8Array, { deprecated: true }),
      ],
    });
    expect((await refresh(admin, id)).json().lastStatus).toBe("ok");
    const refused = await importEntry(admin, id, "cat-a", "2.0.0");
    expect(refused.statusCode, refused.body).toBe(409);
    expect(refused.json().error.code).toBe("marketplace.entry_deprecated");
    expect(refused.json().error.message).toContain("broken");
    // without a version: the newest version that is not deprecated
    const only = await importEntry(admin, id, "cat-b");
    expect(only.statusCode, only.body).toBe(409);
    expect(only.json().error.code).toBe("marketplace.entry_deprecated");
    await nothingImported();
    const { prepared } = await importAndConfirm(id, "cat-a");
    expect(prepared.review.version).toBe("1.0.0");

    const entries = await admin({
      method: "GET",
      url: `/api/v1/admin/marketplaces/entries?sourceId=${id}`,
    });
    expect(
      entries
        .json()
        .items.map(
          (e: { name: string; version: string; deprecated: unknown; newerAvailable: boolean }) => [
            e.name,
            e.version,
            e.deprecated,
            e.newerAvailable,
          ],
        ),
    ).toEqual([
      ["cat-a", "2.0.0", { reason: "broken" }, false],
      ["cat-a", "1.0.0", null, false],
      ["cat-b", "1.0.0", { reason: null }, false],
    ]);
    const items = await admin({ method: "GET", url: "/api/v1/admin/catalog/items" });
    expect(items.json().items[0]).toMatchObject({
      name: "cat-a",
      latestMarketplaceVersion: "1.0.0",
      newerInMarketplace: false,
    });
  });

  it("the version to update to folds prereleases and skips what cannot be imported", async () => {
    const a1 = pkgs["cat-a"] as Uint8Array;
    const listing = (...plugins: unknown[]) => {
      cat.setManifest({ ...marketplaceManifest(), plugins });
      return refresh(admin, id);
    };
    // without a version: an unimportable stable (a path entry of an http marketplace) is passed by
    await listing(entry("cat-a", a1), {
      name: "cat-a",
      version: "3.0.0",
      summary: { en: "path" },
      source: { path: "./cat-a" },
    });
    const { prepared } = await importAndConfirm(id, "cat-a");
    expect(prepared.review.version).toBe("1.0.0");
    const latest = async () => {
      const items = await admin({ method: "GET", url: "/api/v1/admin/catalog/items" });
      const it = items.json().items[0];
      return [it.latestMarketplaceVersion, it.newerInMarketplace];
    };
    expect(await latest()).toEqual(["1.0.0", false]);
    // a newer stable and a newer prerelease: the stable
    await listing(
      entry("cat-a", a1),
      entry("cat-a", a1, {}, "1.1.0"),
      entry("cat-a", a1, {}, "2.0.0-rc.0"),
    );
    expect(await latest()).toEqual(["1.1.0", true]);
    // only a prerelease is newer: the imported stable stays the latest
    await listing(entry("cat-a", a1), entry("cat-a", a1, {}, "2.0.0-rc.0"));
    expect(await latest()).toEqual(["1.0.0", false]);
    // no stable listed: the prerelease
    await listing(entry("cat-a", a1, {}, "2.0.0-rc.0"));
    expect(await latest()).toEqual(["2.0.0-rc.0", true]);
  });

  it("条目 / 版本 / 来源不存在 404", async () => {
    const noEntry = await importEntry(admin, id, "nope");
    expect(noEntry.statusCode).toBe(404);
    expect(noEntry.json().error.code).toBe("marketplace.entry_not_found");
    const noVersion = await importEntry(admin, id, "cat-a", "9.9.9");
    expect(noVersion.statusCode).toBe(404);
    expect(noVersion.json().error.code).toBe("marketplace.entry_not_found");
    const noSource = await importEntry(admin, "00000000-0000-0000-0000-000000000000", "cat-a");
    expect(noSource.statusCode).toBe(404);
    expect(noSource.json().error.code).toBe("marketplace.not_found");
    // The old route with a kind segment is gone
    const oldRoute = await admin({
      method: "POST",
      url: `/api/v1/admin/marketplaces/${id}/entries/plugin/cat-a/import`,
      payload: { version: "1.0.0" },
    });
    expect(oldRoute.statusCode).toBe(404);
  });

  it("停用的来源不显示条目，也不能引入", async () => {
    await admin({
      method: "PATCH",
      url: `/api/v1/admin/marketplaces/${id}`,
      payload: { enabled: false },
    });
    const entries = await admin({ method: "GET", url: "/api/v1/admin/marketplaces/entries" });
    expect(entries.json().items.filter((e: { sourceId: string }) => e.sourceId === id)).toEqual([]);
    const res = await importEntry(admin, id, "cat-a");
    expect(res.statusCode).toBe(404);
  });

  it("非超级管理员 403", async () => {
    const calls = [
      member({ method: "GET", url: "/api/v1/admin/marketplaces" }),
      addMarketplace(member, { name: "X", url: cat.url }),
      member({ method: "PATCH", url: `/api/v1/admin/marketplaces/${id}`, payload: { name: "Y" } }),
      member({ method: "DELETE", url: `/api/v1/admin/marketplaces/${id}` }),
      refresh(member, id),
      member({ method: "GET", url: "/api/v1/admin/marketplaces/entries" }),
      importEntry(member, id, "cat-a"),
    ];
    for (const res of await Promise.all(calls)) expect(res.statusCode, res.body).toBe(403);
    await nothingImported();
  });
});

describe("定期刷新（@LockedInterval catalogs-refresh）", () => {
  it("the job is scheduled under its name (period refreshIntervalMinutes), its old repeatable scheduler is retired, and the first refresh runs right after the start", async () => {
    await resetAll();
    await db
      .updateTable("marketplaces")
      .set({ last_status: "never", etag: null })
      .where("id", "=", "official")
      .execute();
    const before = official.requests.length;
    // the start run's marker (replicas starting together run it once): another kernel of this
    // file may have started within its window
    const probe = new Redis(rd.url);
    await probe.del(`cron:${MARKETPLACES_REFRESH_JOB}:start`);
    probe.disconnect();
    const worker = await startKernel(
      runConfig(
        { pg: pgc.url, redis: rd.url },
        {
          roles: ["worker"],
          extensionHost: { dir: pluginsDir },
          packages: { npmRegistry: reg.url },
          marketplaces: {
            official: { enabled: true, url: official.url },
            refreshIntervalMinutes: 30,
            allowInsecureLoopback: true,
          },
        },
      ),
      { env: {} },
    );
    try {
      expect(MARKETPLACES_REFRESH_JOB).toBe("catalogs-refresh");
      const intervals = worker.app.get(LockedIntervalScheduler);
      expect(intervals.names()).toContain(MARKETPLACES_REFRESH_JOB);
      expect(intervals.periodOf(MARKETPLACES_REFRESH_JOB)).toBe(30 * 60_000);
      // Once across replicas (per tick and at start) is the infra's, tested by the @LockedInterval
      // tests in test/infra/schedule.test.ts. No tick is waited for: the start run refreshes.
      await waitFor(
        async () => (await marketplaceView("official")).lastStatus === "ok",
        15_000,
        "the official marketplace refreshed",
      );
      expect(official.requests.length).toBeGreaterThan(before);
    } finally {
      await worker.close();
    }
  });
});

describe("浏览条目的上限", () => {
  beforeEach(resetAll);

  it("more than MARKETPLACE_ENTRIES_MAX entries returns only the cap and sets truncated; false when under", async () => {
    const id = await addAcme();
    const small = await admin({
      method: "GET",
      url: `/api/v1/admin/marketplaces/entries?sourceId=${id}`,
    });
    expect(small.json()).toEqual({ items: [], truncated: false });
    const rows = Array.from({ length: MARKETPLACE_ENTRIES_MAX + 1 }, (_, i) => {
      const e = entry(`bulk-${String(i).padStart(5, "0")}`, pkgs["cat-a"] as Uint8Array);
      return {
        source_id: id,
        name: e.name,
        version: "1.0.0",
        npm: e.source.npm.package,
        entry: JSON.stringify(e),
      };
    });
    for (let i = 0; i < rows.length; i += 1000) {
      await db
        .insertInto("marketplace_entries")
        .values(rows.slice(i, i + 1000))
        .execute();
    }
    const big = await admin({
      method: "GET",
      url: `/api/v1/admin/marketplaces/entries?sourceId=${id}`,
    });
    expect(big.statusCode, big.body).toBe(200);
    expect(big.json().truncated).toBe(true);
    expect(big.json().items).toHaveLength(MARKETPLACE_ENTRIES_MAX);
  });
});

describe("official marketplace: on by default, offline mode when disabled", () => {
  /** A test config without `marketplaces.official` keys: runConfig keeps it off (offline). */
  const defaultsConfig = () =>
    runConfig(
      { pg: pgc.url, redis: rd.url },
      {
        roles: ["api", "worker"],
        extensionHost: { dir: pluginsDir },
        packages: { npmRegistry: reg.url },
        marketplaces: { allowInsecureLoopback: true },
      },
    );
  const baseRaw = () => ({
    db: { url: pgc.url },
    redis: { url: rd.url },
    masterKey: Buffer.alloc(32, 7).toString("base64"),
  });

  it("is on without config, and off when disabled through the environment (offline)", () => {
    const on = resolveConfig(baseRaw(), {});
    expect(on.marketplaces.official.enabled).toBe(true);
    expect(on.marketplaces.official.url).toBe(MARKETPLACE_OFFICIAL_URL_DEFAULT);
    expect(MARKETPLACE_OFFICIAL_URL_DEFAULT).toBe("https://github.com/capybara-hq/plugins.git");
    const off = resolveConfig(baseRaw(), { CAPYBARA_MARKETPLACES__OFFICIAL__ENABLED: "false" });
    expect(off.marketplaces.official.enabled).toBe(false);
  });

  it("refuses mirrors on a git official URL with a config error naming the field", () => {
    const withMirrors = (url: string) => ({
      ...baseRaw(),
      marketplaces: { official: { url, mirrors: ["https://mirror.example.com/plugins.git"] } },
    });
    for (const url of [
      MARKETPLACE_OFFICIAL_URL_DEFAULT,
      "https://git.example.com/acme/plugins.git/",
    ]) {
      let err: unknown;
      try {
        resolveConfig(withMirrors(url), {});
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(ConfigError);
      expect((err as Error).message).toMatch(
        /marketplaces\.official\.mirrors: a git marketplace has no mirrors/,
      );
    }
    // the default URL is git: mirrors alone (through the environment) are refused too
    expect(() =>
      resolveConfig(baseRaw(), {
        CAPYBARA_MARKETPLACES__OFFICIAL__MIRRORS: '["https://mirror.example.com/plugins.git"]',
      }),
    ).toThrow(/marketplaces\.official\.mirrors/);
    // an http marketplace.json URL keeps its mirrors
    const http = resolveConfig(withMirrors("https://example.com/marketplace.json"), {});
    expect(http.marketplaces.official.mirrors).toHaveLength(1);
  });

  it("shows offline mode, never fetches the official URL and logs no refresh failure", async () => {
    await resetAll();
    const lines: string[] = [];
    const urls: string[] = [];
    const realFetch = globalThis.fetch;
    const spy = vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      urls.push(String(input instanceof Request ? input.url : input));
      return realFetch(input, init);
    });
    const worker = await buildKernel(defaultsConfig(), {
      env: {},
      logger: createLogger("debug", { write: (l) => lines.push(l) }),
    });
    try {
      expect(worker.app.get(KernelConfigService).get().marketplaces.official.enabled).toBe(false);
      await worker.start();
      await worker.app.get(MarketplacesService).refreshAll(new AbortController().signal);
      const offline = await session(worker, "root");
      const list = await offline({ method: "GET", url: "/api/v1/admin/marketplaces" });
      const off = list.json().items.find((s: { id: string }) => s.id === "official");
      expect(off).toMatchObject({
        id: "official",
        enabled: false,
        disabledByConfig: true,
        url: MARKETPLACE_OFFICIAL_URL_DEFAULT,
        form: "git",
        ref: null,
        mirrors: [],
      });
      const manual = await refresh(offline, "official");
      expect(manual.statusCode).not.toBe(200);
      expect(urls.filter((u) => u === MARKETPLACE_OFFICIAL_URL_DEFAULT)).toEqual([]);
      expect(lines.filter((l) => l.includes("marketplace refresh failed"))).toEqual([]);
    } finally {
      spy.mockRestore();
      await worker.close();
    }
  });
});

describe("publisher proofs of official installs imported before they were recorded", () => {
  const publish = vi.fn(async () => {});
  let job: PublisherProofRecheckJob;
  /** An enabled install of an official marketplace revision recorded without a publisher proof. */
  async function preProofInstall(
    name: string,
    npm: { name: string; version: string; integrity: string },
  ): Promise<void> {
    const bytes = await pluginTgz({
      manifest: { name, version: npm.version },
      extension: { entry: "export default {}" },
    });
    const { sha256 } = await asPlatform("store a fixture package", () =>
      k.app.get(ExtensionInstalls).ingest(null, bytes, { source: "file", ref: name }),
    );
    const itemId = randomUUID();
    await db
      .insertInto("catalog_items")
      .values({
        id: itemId,
        name,
        package_name: npm.name,
        publisher: "capybara",
        description: name,
        latest_version: npm.version,
        updated_at: new Date(),
        marketplace_id: OFFICIAL_MARKETPLACE_ID,
      })
      .execute();
    await db
      .insertInto("catalog_item_versions")
      .values({
        item_id: itemId,
        version: npm.version,
        manifest: JSON.stringify({ name, version: npm.version }),
        source: "marketplace",
        source_ref: `${OFFICIAL_MARKETPLACE_ID}:${npm.name}@${npm.version}`,
        integrity: npm.integrity,
        source_detail: JSON.stringify({ registry: reg.url }),
        object_prefix: null,
        extension_sha256: sha256,
        files: JSON.stringify([]),
        size: 1,
        imported_by: null,
      })
      .execute();
    await db
      .insertInto("extension_installs")
      .values({
        name,
        sha256,
        version: npm.version,
        source: "catalog",
        desired_state: "enabled",
        migrated_sha: null,
        installed_by: null,
        installed_at: new Date(),
        updated_by: null,
        updated_at: new Date(),
        catalog_item_id: itemId,
        enabled_at: new Date(),
      })
      .execute();
  }

  const desired = async (name: string): Promise<DesiredExtension> => {
    const all = await k.app.get(ExtensionInstalls).desired();
    const found = all.find((d) => d.name === name);
    if (!found) throw new Error(`no install ${name}`);
    return found;
  };
  const noBootstrap = async (): Promise<never> => {
    throw new Error("not a bootstrap plugin");
  };
  const tier = async (name: string, verifyBytes = false) =>
    installedExtensionTier(
      await desired(name),
      noBootstrap,
      k.app.get(ExtensionBlobs),
      verifyBytes,
    );

  beforeEach(async () => {
    await resetAll();
    await db
      .deleteFrom("deployment_settings")
      .where("key", "=", "officialPublisherProof")
      .execute();
    publish.mockClear();
    job = new PublisherProofRecheckJob(
      k.app.get(KernelDb),
      { publish },
      k.app.get(KernelConfigService),
      k.app.get(LockService),
      createLogger("debug", { write: () => {} }),
    );
    await preProofInstall("proof-signed", SIGNED);
    await preProofInstall("proof-none", {
      name: "@capybara-hq/plugin-proof-none",
      version: "1.0.0",
      integrity: OTHER_INTEGRITY,
    });
    // The registry's attestations are for another digest than the one this install recorded.
    await preProofInstall("proof-mismatch", { ...SIGNED, integrity: OTHER_INTEGRITY });
  });

  it("records a verified proof once and leaves unverifiable revisions refused", async () => {
    for (const name of ["proof-signed", "proof-none", "proof-mismatch"]) {
      expect(await tier(name)).toBe("refused");
      expect(publisherProofMissing(await desired(name))).toBe(true);
    }

    expect(await job.run()).toEqual({ recorded: 1, failed: 2 });
    expect(publish).toHaveBeenCalledTimes(1);

    // The verified revision is trusted on the next convergence.
    expect(await tier("proof-signed")).toBe("trusted");
    expect(publisherProofMissing(await desired("proof-signed"))).toBe(false);
    expect((await desired("proof-signed")).catalogEvidence?.proof).toMatchObject({
      checked: true,
      revision: SIGNED,
    });
    // Its stored bytes are not the attested tarball: the load-time integrity check still refuses.
    expect(await tier("proof-signed", true)).toBe("refused");

    // No attestations, or attestations for another digest: still refused, with the named reason.
    for (const name of ["proof-none", "proof-mismatch"]) {
      expect(await tier(name)).toBe("refused");
      expect(publisherProofMissing(await desired(name))).toBe(true);
    }
    const failure = await db
      .selectFrom("catalog_item_versions")
      .innerJoin("catalog_items", "catalog_items.id", "catalog_item_versions.item_id")
      .select("catalog_item_versions.source_detail")
      .where("catalog_items.name", "=", "proof-none")
      .executeTakeFirstOrThrow();
    expect(failure.source_detail).toMatchObject({
      registry: reg.url,
      publisherProofCheck: { reason: expect.stringContaining("no provenance"), transient: false },
    });
    const mismatch = await db
      .selectFrom("catalog_item_versions")
      .innerJoin("catalog_items", "catalog_items.id", "catalog_item_versions.item_id")
      .select("catalog_item_versions.source_detail")
      .where("catalog_items.name", "=", "proof-mismatch")
      .executeTakeFirstOrThrow();
    expect(mismatch.source_detail).toMatchObject({ publisherProofCheck: { transient: false } });

    // A second pass fetches nothing: the proof is recorded, the failures wait for their retry.
    const fetched = reg.requests.length;
    expect(await job.run()).toEqual({ recorded: 0, failed: 0 });
    expect(reg.requests.length).toBe(fetched);
    expect(publish).toHaveBeenCalledTimes(1);

    // After the retry window the failures are checked again (and fail again).
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now + PUBLISHER_PROOF_RETRY_MS + 1000);
    try {
      expect(await job.run()).toEqual({ recorded: 0, failed: 2 });
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("retries a network failure on the next tick instead of after the definite-failure window", async () => {
    const live = k.app.get(KernelConfigService);
    // Nothing listens on the discard port: the connection is refused.
    const unreachable = {
      get: () => ({
        ...live.get(),
        packages: { ...live.get().packages, npmRegistry: "http://127.0.0.1:9" },
      }),
    } as KernelConfigService;
    const offline = new PublisherProofRecheckJob(
      k.app.get(KernelDb),
      { publish },
      unreachable,
      k.app.get(LockService),
      createLogger("debug", { write: () => {} }),
    );
    expect(await offline.run()).toEqual({ recorded: 0, failed: 3 });
    const checks = await db
      .selectFrom("catalog_item_versions")
      .select("source_detail")
      .where("source", "=", "marketplace")
      .execute();
    for (const { source_detail } of checks) {
      const check = (source_detail as { publisherProofCheck: Record<string, unknown> })
        .publisherProofCheck;
      expect(check).toMatchObject({ transient: true });
      expect(check.retryAt).toBe(check.failedAt);
    }
    // The next tick with the registry back records the proof right away.
    expect(await job.run()).toEqual({ recorded: 1, failed: 2 });
    expect(await tier("proof-signed")).toBe("trusted");
  });

  it("fetches nothing under the super admin's pin-only choice", async () => {
    await db
      .insertInto("deployment_settings")
      .values({
        key: "officialPublisherProof",
        value: JSON.stringify("pin-only"),
        updated_by: null,
        updated_at: new Date(),
      })
      .onConflict((oc) => oc.column("key").doUpdateSet({ value: JSON.stringify("pin-only") }))
      .execute();
    const fetched = reg.requests.length;
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 2 * PUBLISHER_PROOF_RETRY_MS);
    try {
      expect(await job.run()).toEqual({ recorded: 0, failed: 0 });
    } finally {
      vi.restoreAllMocks();
    }
    expect(reg.requests.length).toBe(fetched);
  });
});
