import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BootstrapExtraManifest, BootstrapGitEntry } from "@capybara-hq/plugin-sdk";
import {
  type FakeGitServer,
  fakeExtensionEntry,
  startFakeGitServer,
  startTestPostgres,
  startTestRedis,
  startTestS3,
  type TestContainer,
  type TestS3,
} from "@capybara-hq/testing";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { readGitTreeAndOids } from "../../src/catalog/git-source.js";
import { MarketplacesService } from "../../src/catalog/marketplaces.service.js";
import { PluginImport } from "../../src/catalog/plugin-import.js";
import { PlatformPluginUpdater } from "../../src/catalog/plugin-upgrade.js";
import type { KernelConfig } from "../../src/config/schema.js";
import { type KernelSchemaDb, kernelDb } from "../../src/db/kernel-schema.js";
import { migrate } from "../../src/db/migrator.js";
import { createDb } from "../../src/db/pool.js";
import { BootstrapService } from "../../src/extensions/bootstrap.js";
import {
  type MergedBootstrapManifest,
  mergeBootstrapManifests,
} from "../../src/extensions/bootstrap-extra.js";
import {
  readBootstrapGitPlugin,
  resolveBootstrapPackages,
} from "../../src/extensions/bootstrap-packages.js";
import { BootstrapReviewService } from "../../src/extensions/bootstrap-review.js";
import { asPlatform } from "../../src/infra/database/org-scope.js";
import { KERNEL_MIGRATIONS_DIR } from "../../src/kernel.js";
import { packPackageTgz, unpackPackageTgz } from "../../src/packages/tgz.js";
import { importReviewConfirmation } from "../helpers/catalog-review.js";
import { truncateTables } from "../helpers/db.js";
import { accountsFor } from "../helpers/identity.js";
import { pluginTgz } from "../helpers/plugin-packages.js";
import { PW, type Req, runConfig, session, startKernel, type TestKernel } from "../helpers/runs.js";
import { runBootstrap } from "./bootstrap-run.js";

// Git entries of the extra bootstrap manifest (spec 2026-11-20-bootstrap-extra-manifest §4): the
// tree at the pinned commit, verified against the kernel's pack, credentials only to the
// marketplace's origin, and recorded as the managed marketplace's source.

const OBJECT_STORE = fakeExtensionEntry("fake-object-store");
const TOKEN = "bootstrap-git-s3cret-token";
const WRONG = "bootstrap-git-wrong-token";
const USER = "x-token-auth";

let pgc: TestContainer;
let rd: TestContainer;
let s3: TestS3;
let db: KernelSchemaDb;
let destroyDb: () => Promise<void>;
/** The public distribution repo `dist` (also a git marketplace listing theme-x). */
let srv: FakeGitServer;
/** A private repo (Basic auth with TOKEN), another origin. */
let priv: FakeGitServer;
let pluginsDir: string;
let offlineDir: string;
let config: KernelConfig;
let k: TestKernel;
let admin: Req;

const enc = (s: string) => new TextEncoder().encode(s);
const sri = (b: Uint8Array) => `sha512-${createHash("sha512").update(b).digest("base64")}`;
/** The kernel's canonical pack of a tree (what an entry's integrity is defined on). */
const packOf = (files: Record<string, string>) =>
  packPackageTgz(new Map(Object.entries(files).map(([p, d]) => [p, enc(d)])));
const under = (dir: string, files: Record<string, string>) =>
  Object.fromEntries(Object.entries(files).map(([p, d]) => [`${dir}/${p}`, d]));

const THEME = JSON.stringify({
  name: { en: "Acme", zh: "Acme" },
  schemes: { dark: { color: { bg: "#05070D", panel: "#0A0E18", accent: "#FCE300" } } },
});
/** A declarative theme plugin without package.json (identified by its git source). */
const themeFiles = (name: string, version: string): Record<string, string> => ({
  ".capybara-plugin/plugin.json": JSON.stringify({
    schemaVersion: 1,
    name,
    version,
    publisher: "Acme",
    description: `Theme ${name}`,
  }),
  "themes/acme.json": THEME,
});
/** An extension plugin with its build output committed. */
async function extFiles(name: string, version: string): Promise<Record<string, string>> {
  const files = await unpackPackageTgz(
    await pluginTgz({
      manifest: { name, version },
      packageName: `@acme/plugin-${name}`,
      extension: {},
    }),
    { maxBytes: 10 * 1024 * 1024 },
  );
  return Object.fromEntries(files.map((f) => [f.path, f.data.toString("utf8")]));
}

/** The distribution's marketplace listing theme-x at `version`. */
const marketplaceJson = (version = "1.0.0") =>
  JSON.stringify({
    schemaVersion: 1,
    name: "Acme distribution",
    owner: { name: "Acme Corp" },
    plugins: [
      {
        name: "theme-x",
        version,
        summary: { en: "theme" },
        source: { path: "./plugins/theme-x" },
      },
    ],
  });

/** Repo `dist` at `theme-x@<themeVersion>` and `ext-x@1.0.0`; returns the commit and the trees. */
async function distCommit(themeVersion = "1.0.0") {
  const theme = themeFiles("theme-x", themeVersion);
  const ext = await extFiles("ext-x", "1.0.0");
  const commit = await srv.commit("dist", {
    ".capybara-plugin/marketplace.json": marketplaceJson(themeVersion),
    "README.md": "# dist\n",
    ...under("plugins/theme-x", theme),
    ...under("plugins/ext-x", ext),
  });
  return { commit, theme, ext };
}

const gitEntry = async (
  name: string,
  marketplace: string,
  commit: string,
  files: Record<string, string>,
  over: Partial<BootstrapGitEntry> = {},
): Promise<BootstrapGitEntry> => ({
  name,
  source: "git",
  marketplace,
  commit,
  path: `./plugins/${name}`,
  version: "1.0.0",
  integrity: sri(await packOf(files)),
  ...over,
});

/** The merged manifest of an empty built-in one and these git entries. */
const manifestOf = (
  plugins: BootstrapGitEntry[],
  marketplaces: BootstrapExtraManifest["marketplaces"] = [
    { name: "dist", url: srv.url("dist") },
    { name: "priv", url: priv.url("private"), username: USER },
  ],
): MergedBootstrapManifest =>
  mergeBootstrapManifests(
    { schemaVersion: 1, plugins: [] },
    {
      schemaVersion: 1,
      marketplaces,
      plugins,
    },
  );

const syncMarketplaces = (marketplaces: BootstrapExtraManifest["marketplaces"]) =>
  asPlatform("sync the deployment's managed marketplace fixture", () =>
    k.app.get(MarketplacesService).syncExtraFromConfig(marketplaces),
  );

/** As a kernel start does: the managed marketplace rows, then the bootstrap step. */
async function run(manifest: MergedBootstrapManifest, dir?: string, sync = true) {
  if (sync) {
    await syncMarketplaces(manifest.extra?.marketplaces ?? []);
  }
  return runBootstrap(k.app.get(BootstrapService), {
    manifest,
    imports: k.app.get(PluginImport),
    updater: k.app.get(PlatformPluginUpdater),
    ...(dir !== undefined && { dir }),
  });
}

const versions = () =>
  db
    .selectFrom("catalog_item_versions as v")
    .innerJoin("catalog_items as i", "i.id", "v.item_id")
    .select([
      "i.name",
      "i.marketplace_id",
      "v.version",
      "v.source",
      "v.source_ref",
      "v.integrity",
      "v.source_detail",
    ])
    .orderBy("i.name")
    .orderBy("v.version")
    .execute();

beforeAll(async () => {
  [pgc, rd, s3] = await Promise.all([startTestPostgres(), startTestRedis(), startTestS3()]);
  await migrate(pgc.url, { schema: "capybara", dir: KERNEL_MIGRATIONS_DIR });
  const raw = createDb(pgc.url, 3);
  db = kernelDb(raw);
  destroyDb = () => raw.destroy();
  srv = await startFakeGitServer();
  priv = await startFakeGitServer({
    requireBasic: { username: USER, password: TOKEN },
    recordAuthorization: false,
  });
  pluginsDir = await mkdtemp(join(tmpdir(), "kernel-bootstrap-git-"));
  offlineDir = await mkdtemp(join(tmpdir(), "kernel-bootstrap-git-offline-"));
  config = runConfig(
    { pg: pgc.url, redis: rd.url },
    {
      roles: ["api", "worker"],
      extensionHost: { dir: pluginsDir },
      marketplaces: { allowInsecureLoopback: true, tokens: { priv: TOKEN } },
      extensions: [OBJECT_STORE],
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
  await accountsFor(db).createLocal({
    login: "root",
    password: PW,
    displayName: "R",
    superAdmin: true,
  });
  admin = await session(k, "root");
});

afterAll(async () => {
  await k?.close();
  await destroyDb?.();
  await srv?.stop();
  await priv?.stop();
  for (const d of [pluginsDir, offlineDir]) if (d) await rm(d, { recursive: true, force: true });
  await Promise.all([pgc?.stop(), rd?.stop(), s3?.stop()]);
});

beforeEach(async () => {
  // Every case installs other plugins (ext-x only in the first), so catalog rows are enough
  await truncateTables(
    db,
    "capybara.bootstrap_runs, capybara.bootstrap_run_started, capybara.plugin_import_staging, capybara.platform_themes, capybara.catalog_files, capybara.catalog_item_versions, capybara.catalog_items",
  );
  await db.deleteFrom("marketplaces").where("id", "<>", "official").execute();
  srv.requests.length = 0;
  priv.requests.length = 0;
});

describe("git entries of the extra bootstrap manifest", () => {
  it("rejects missing build output even on an incompatible Git pin", async () => {
    const files = await extFiles("broken-provider", "1.0.0");
    const path = ".capybara-plugin/plugin.json";
    const meta = JSON.parse(files[path] as string);
    meta.extension.manifest.provides = ["device-provider@1"];
    files[path] = JSON.stringify(meta);
    delete files["dist/index.mjs"];
    const commit = await srv.commit("dist", under("plugins/broken-provider", files));
    const entry = await gitEntry("broken-provider", "dist", commit, files);
    await expect(run(manifestOf([entry]))).rejects.toMatchObject({
      failures: [{ name: "broken-provider", code: "extension.package_invalid" }],
    });
  });

  it("a git entry is installed from the fake git server at its commit", async () => {
    const { commit, theme, ext } = await distCommit();
    // the branch moves on: the entry still reads its pinned commit
    await srv.commit("dist", { "README.md": "# moved\n" });
    const extension = await gitEntry("ext-x", "dist", commit, ext);
    const manifest = manifestOf([await gitEntry("theme-x", "dist", commit, theme), extension]);
    await syncMarketplaces(manifest.extra?.marketplaces ?? []);
    await asPlatform("approve the pinned git extension", async () => {
      const service = k.app.get(BootstrapReviewService);
      const inputs = await service.collect({
        manifest: manifestOf([extension]),
        network: true,
        declared: false,
      });
      const review = await service.review(inputs);
      await service.approve(inputs, review.hash, "cli");
    });
    const r = await run(manifest, undefined, false);
    expect(r.results).toEqual([
      { name: "theme-x", action: "imported", version: "1.0.0", extra: true },
      { name: "ext-x", action: "installed", version: "1.0.0", extra: true },
    ]);
    const themes = await db.selectFrom("platform_themes").select("plugin_name").execute();
    expect(themes).toEqual([{ plugin_name: "theme-x" }]);
    expect(
      await db
        .selectFrom("extension_installs")
        .select(["name", "version", "source", "desired_state"])
        .execute(),
    ).toEqual([{ name: "ext-x", version: "1.0.0", source: "bootstrap", desired_state: "enabled" }]);
    expect(
      await db
        .selectFrom("extension_revision_grants")
        .select(["version", "state"])
        .where("plugin", "=", "ext-x")
        .where("state", "in", ["approved", "partially_revoked"])
        .executeTakeFirstOrThrow(),
    ).toEqual({ version: "1.0.0", state: "approved" });
    // the extension package is the verified pack, kept in PG
    const pkg = await db
      .selectFrom("extension_packages")
      .select(["blob_store", "sha256"])
      .where("name", "=", "ext-x")
      .executeTakeFirstOrThrow();
    expect(pkg.blob_store).toBe("pg");
    expect(pkg.sha256).toBe(
      createHash("sha256")
        .update(await packOf(ext))
        .digest("hex"),
    );
    // no credentials to a public marketplace
    expect(srv.requests.length).toBeGreaterThan(0);
    expect(srv.requests.every((q) => q.authorization === undefined)).toBe(true);
  });

  it("a git entry at the repository root (path . or ./) is read from the root", async () => {
    // A single-plugin repository: the plugin is the whole tree
    const theme = themeFiles("theme-root", "1.0.0");
    const commit = await srv.commit("single", theme);
    for (const path of [".", "./"]) {
      await truncateTables(
        db,
        "capybara.bootstrap_runs, capybara.platform_themes, capybara.catalog_files, capybara.catalog_item_versions, capybara.catalog_items",
      );
      const manifest = manifestOf(
        [await gitEntry("theme-root", "single", commit, theme, { path })],
        [{ name: "single", url: srv.url("single") }],
      );
      const r = await run(manifest);
      expect(r.results).toEqual([
        { name: "theme-root", action: "imported", version: "1.0.0", extra: true },
      ]);
      const u = new URL(srv.url("single"));
      expect(await versions()).toEqual([
        expect.objectContaining({
          name: "theme-root",
          marketplace_id: "config:single",
          // the same source as an admin import of the repository root
          source_ref: `config:single:${u.origin}${u.pathname}@${commit}`,
          source_detail: expect.objectContaining({ path: ".", commit }),
        }),
      ]);
    }
  });

  it("Claude Code and skills-only trees are imported at the version readBootstrapGitPlugin reads (the reader capybara-plugin bootstrap --write pins with)", async () => {
    const skill = (n: string) => `---\nname: ${n}\ndescription: Says ${n}\n---\n${n}\n`;
    const claude = {
      ".claude-plugin/plugin.json": JSON.stringify({ name: "claude-x", version: "2.1.0" }),
      "skills/hello/SKILL.md": skill("hello"),
    };
    const claudeBare = { "commands/ping.md": "Ping\n", "skills/bare/SKILL.md": skill("bare") };
    const skillsOnly = { "skills/hi/SKILL.md": skill("hi") };
    const commit = await srv.commit("trees", {
      ...under("plugins/claude-x", claude),
      ...under("plugins/claude-bare", claudeBare),
      ...under("plugins/skills-x", skillsOnly),
    });
    const files = (t: Record<string, string>) =>
      new Map(Object.entries(t).map(([p, d]) => [p, enc(d)]));
    // What --write pins: the Claude manifest's version, else (no version, skills only) the entry's
    const read = (name: string, t: Record<string, string>) =>
      readBootstrapGitPlugin(files(t), { name, version: "0.3.0" });
    expect(read("claude-x", claude)).toEqual({
      kind: "claude",
      name: "claude-x",
      version: "2.1.0",
      extension: false,
    });
    expect(read("claude-bare", claudeBare)).toMatchObject({ kind: "claude", version: "0.3.0" });
    expect(read("skills-x", skillsOnly)).toMatchObject({ kind: "skills", version: "0.3.0" });
    const entries = [
      await gitEntry("claude-x", "trees", commit, claude, { version: "2.1.0" }),
      await gitEntry("claude-bare", "trees", commit, claudeBare, { version: "0.3.0" }),
      await gitEntry("skills-x", "trees", commit, skillsOnly, { version: "0.3.0" }),
    ];
    const r = await run(manifestOf(entries, [{ name: "trees", url: srv.url("trees") }]));
    expect(r.results).toEqual([
      { name: "claude-x", action: "imported", version: "2.1.0", extra: true },
      { name: "claude-bare", action: "imported", version: "0.3.0", extra: true },
      { name: "skills-x", action: "imported", version: "0.3.0", extra: true },
    ]);
    // Another version than the tree's own is refused by the import
    const wrong = await gitEntry("claude-x", "trees", commit, claude, { version: "2.0.0" });
    await expect(
      run(manifestOf([wrong], [{ name: "trees", url: srv.url("trees") }])),
    ).rejects.toMatchObject({
      failures: [expect.objectContaining({ name: "claude-x", code: "catalog.invalid_manifest" })],
    });
  });

  it("the catalog version records the managed marketplace source, and importFromMarketplace of the same entry is the same source", async () => {
    const { commit, theme } = await distCommit();
    const entry = await gitEntry("theme-x", "dist", commit, theme);
    const manifest = manifestOf([entry]);
    await run(manifest);
    const u = new URL(srv.url("dist"));
    expect(await versions()).toEqual([
      {
        name: "theme-x",
        marketplace_id: "config:dist",
        version: "1.0.0",
        source: "bootstrap",
        source_ref: `config:dist:${u.origin}${u.pathname}@${commit}:plugins/theme-x`,
        integrity: entry.integrity,
        source_detail: expect.objectContaining({
          host: u.host,
          repo: u.pathname.slice(1),
          path: "plugins/theme-x",
          commit,
          followsBranch: true,
          tree: expect.stringMatching(/^[0-9a-f]{40}$/),
        }),
      },
    ]);
    // a later version comes from the managed marketplace
    await distCommit("1.1.0");
    const refresh = await admin({
      method: "POST",
      url: "/api/v1/admin/marketplaces/config:dist/refresh",
    });
    expect(refresh.statusCode, refresh.body).toBe(200);
    const imp = await admin({
      method: "POST",
      url: "/api/v1/admin/marketplaces/config:dist/entries/theme-x/import",
      payload: {},
    });
    expect(imp.statusCode, imp.body).toBe(200);
    const ok = await admin({
      method: "POST",
      url: `/api/v1/admin/catalog/imports/${imp.json().stagingId}/confirm`,
      payload: { ...importReviewConfirmation(imp.json().review) },
    });
    expect(ok.statusCode, ok.body).toBe(201);
    // the same item gets the version (another source would be catalog.name_conflict)
    expect(ok.json()).toMatchObject({ created: false, item: { marketplaceId: "config:dist" } });
    expect((await versions()).map((v) => [v.version, v.source])).toEqual([
      ["1.0.0", "bootstrap"],
      ["1.1.0", "git"],
    ]);
  });

  it("a commit the host will not send by its sha fails with the bootstrap hint, not a ref tip", async () => {
    const { theme } = await distCommit();
    const bad = "2".repeat(40);
    const manifest = manifestOf([await gitEntry("theme-x", "dist", bad, theme)]);
    const err = await resolveBootstrapPackages(manifest, { config, dir: offlineDir }).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err).toMatchObject({ code: "bootstrap.git_read_failed" });
    const message = String((err as Error).message);
    expect(message).toContain(`commit ${bad}`);
    expect(message).toContain("uploadpack.allowReachableSHA1InWant");
    expect(message).toContain("pin the commit of a tag and keep the tag");
    expect(message).toContain(
      `capybara-plugin bootstrap --write --out <dir>) in the offline directory, ${offlineDir}`,
    );
    expect(message).not.toContain("branch or tag tip");
  });

  it("a private repo needs the token; the token is absent from the error when wrong", async () => {
    const files = themeFiles("priv-x", "1.0.0");
    const commit = await priv.commit("private", under("plugins/priv-x", files));
    const manifest = manifestOf([await gitEntry("priv-x", "priv", commit, files)]);
    // wrong token: bootstrap.git_read_failed, without the token
    const wrong = { ...config, marketplaces: { ...config.marketplaces, tokens: { priv: WRONG } } };
    const err = await resolveBootstrapPackages(manifest, { config: wrong }).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err).toMatchObject({ code: "bootstrap.git_read_failed" });
    expect(String((err as Error).message)).toContain("priv-x");
    expect(JSON.stringify(err)).not.toContain(WRONG);
    expect(String((err as Error).message)).not.toContain(WRONG);
    // the configured token and username are sent, and only to the private origin
    priv.requests.length = 0;
    const r = await run(manifest);
    expect(r.results).toEqual([
      { name: "priv-x", action: "imported", version: "1.0.0", extra: true },
    ]);
    expect(priv.requests.length).toBeGreaterThan(0);
    expect(priv.requests.every((q) => q.authorized)).toBe(true);
    expect(srv.requests).toEqual([]);
    expect(await versions()).toEqual([
      expect.objectContaining({ name: "priv-x", marketplace_id: "config:priv" }),
    ]);
  });

  it("items capybara bootstrap imported before any start get the managed marketplace at the next sync", async () => {
    const { commit, theme } = await distCommit();
    const privFiles = themeFiles("priv-x", "1.0.0");
    const privCommit = await priv.commit("private", under("plugins/priv-x", privFiles));
    const manifest = manifestOf([
      await gitEntry("theme-x", "dist", commit, theme),
      await gitEntry("priv-x", "priv", privCommit, privFiles),
    ]);
    // as `capybara bootstrap` in compose init: no marketplace rows yet
    await run(manifest, undefined, false);
    const itemIds = async () =>
      Object.fromEntries(
        (await db.selectFrom("catalog_items").select(["name", "marketplace_id"]).execute()).map(
          (r) => [r.name, r.marketplace_id],
        ),
      );
    expect(await itemIds()).toEqual({ "theme-x": null, "priv-x": null });
    const dist = manifest.extra?.marketplaces.filter((m) => m.name === "dist") ?? [];
    // the kernel start: only the item whose source_ref names config:dist is backfilled
    await syncMarketplaces(dist);
    expect(await itemIds()).toEqual({ "theme-x": "config:dist", "priv-x": null });
    await syncMarketplaces(dist);
    expect(await itemIds()).toEqual({ "theme-x": "config:dist", "priv-x": null });
    // an item that already names another marketplace is left alone
    await db
      .updateTable("catalog_items")
      .set({ marketplace_id: "official" })
      .where("name", "=", "priv-x")
      .execute();
    await syncMarketplaces(manifest.extra?.marketplaces ?? []);
    expect(await itemIds()).toEqual({ "theme-x": "config:dist", "priv-x": "official" });
    // the managed marketplace lists a newer version: the catalog says so
    await distCommit("1.1.0");
    const refresh = await admin({
      method: "POST",
      url: "/api/v1/admin/marketplaces/config:dist/refresh",
    });
    expect(refresh.statusCode, refresh.body).toBe(200);
    const items = await admin({ method: "GET", url: "/api/v1/admin/catalog/items" });
    expect(items.statusCode, items.body).toBe(200);
    expect(
      (items.json().items as { name: string }[]).find((i) => i.name === "theme-x"),
    ).toMatchObject({
      marketplaceId: "config:dist",
      latestMarketplaceVersion: "1.1.0",
      newerInMarketplace: true,
    });
  });

  it("a tree that packs to another sha512 fails bootstrap.integrity_mismatch", async () => {
    const { theme } = await distCommit();
    const pinned = await gitEntry("theme-x", "dist", "0".repeat(40), theme);
    // the plugin changed under the same entry: a new commit, the old integrity
    const changed = await srv.commit("dist", {
      ".capybara-plugin/marketplace.json": marketplaceJson(),
      ...under("plugins/theme-x", { ...theme, "README.md": "# changed\n" }),
    });
    const manifest = manifestOf([{ ...pinned, commit: changed }]);
    // an optional entry: its failure only, and nothing of it is imported
    await expect(run(manifest)).rejects.toMatchObject({
      failures: [{ name: "theme-x", code: "bootstrap.integrity_mismatch" }],
    });
    expect(await versions()).toEqual([]);
    expect(await db.selectFrom("bootstrap_runs").select("manifest_sha256").execute()).toEqual([]);
  });

  it("a tgz in the offline dir with the pinned sha512 is used without network", async () => {
    // a repo on a server that is gone by the time the bootstrap runs
    const gone = await startFakeGitServer();
    const files = themeFiles("theme-off", "1.0.0");
    const commit = await gone.commit("off", under("plugins/theme-off", files));
    const url = gone.url("off");
    const { trees } = await readGitTreeAndOids(
      { url, commit, path: "plugins/theme-off" },
      {
        net: { allowInsecureLoopback: true, allowPrivateHosts: [], trustedOrigins: [] },
        maxBytes: 10 * 1024 * 1024,
        signal: new AbortController().signal,
        trees: () => ["plugins/theme-off"],
      },
    );
    await gone.stop();
    const entry = await gitEntry("theme-off", "off", commit, files);
    await writeFile(join(offlineDir, "any-name.tgz"), await packOf(files));
    const manifest = manifestOf([entry], [{ name: "off", url }]);
    const r = await run(manifest, offlineDir);
    expect(r.results).toEqual([
      { name: "theme-off", action: "imported", version: "1.0.0", extra: true },
    ]);
    // recorded as the managed marketplace's source all the same, with the tree oid of the verified
    // files (what a git read records), so a later commit elsewhere in the repo is no content change
    const u = new URL(url);
    expect(await versions()).toEqual([
      expect.objectContaining({
        name: "theme-off",
        marketplace_id: "config:off",
        integrity: entry.integrity,
        source_detail: expect.objectContaining({
          host: u.host,
          path: "plugins/theme-off",
          commit,
          tree: trees.get("plugins/theme-off"),
        }),
      }),
    ]);
  });

  it("installed offline, a later commit elsewhere in the repo is no content change of the plugin", async () => {
    const { commit, theme, ext } = await distCommit();
    const entry = await gitEntry("theme-x", "dist", commit, theme);
    await writeFile(join(offlineDir, "theme-x.tgz"), await packOf(theme));
    await run(manifestOf([entry]), offlineDir);
    // the next commit touches only the README
    await srv.commit("dist", {
      ".capybara-plugin/marketplace.json": marketplaceJson("1.0.0"),
      "README.md": "# dist, edited\n",
      ...under("plugins/theme-x", theme),
      ...under("plugins/ext-x", ext),
    });
    const refresh = await admin({
      method: "POST",
      url: "/api/v1/admin/marketplaces/config:dist/refresh",
    });
    expect(refresh.statusCode, refresh.body).toBe(200);
    const res = await admin({
      method: "GET",
      url: "/api/v1/admin/marketplaces/entries?sourceId=config:dist",
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: "theme-x",
          adopted: expect.anything(),
          contentChanged: false,
        }),
      ]),
    );
  });
});
