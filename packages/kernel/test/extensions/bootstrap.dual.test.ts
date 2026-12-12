import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BootstrapExtraManifest } from "@capybara-hq/plugin-sdk";
import {
  createDualReplicaHarness,
  type FakeNpmRegistry,
  type Harness,
  startFakeNpmRegistry,
} from "@capybara-hq/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type KernelSchemaDb, kernelDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import { MODEL_FAKE } from "../helpers/model-plugins.js";
import { bootstrapFixture, lifePkg, packFake, pluginTgz } from "../helpers/plugin-packages.js";
import { waitFor } from "../helpers/runs.js";

const ICON = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"/>';

/**
 * Phase A2 Review Focus 1: two replicas start together on a fresh database with an empty bootstrap
 * directory and one npm registry. The advisory lock lets one run the bootstrap step (downloading
 * each package once); the other waits, finds it done and neither downloads nor installs anything;
 * both end up loading the bootstrap plugins (permission approval is off, so loading proves the
 * bootstrap snapshot).
 */
describe("bootstrap with two replicas starting together", () => {
  let h: Harness;
  let raw: ReturnType<typeof createDb>;
  let db: KernelSchemaDb;
  let fx: Awaited<ReturnType<typeof bootstrapFixture>>;
  let extensionsDir: string;
  let reg: FakeNpmRegistry;

  beforeAll(async () => {
    fx = await bootstrapFixture(
      [
        { bytes: await lifePkg({ name: "alpha", version: "1.0.0" }) },
        // with an icon: kept in PG, so no object store is needed
        { bytes: await lifePkg({ name: "beta", version: "1.0.0", icon: ICON }), required: false },
      ],
      { source: "npm" },
    );
    reg = await startFakeNpmRegistry({ packages: fx.packages });
    extensionsDir = await mkdtemp(join(tmpdir(), "cap-bootstrap-dual-"));
    h = await createDualReplicaHarness({
      extensions: [MODEL_FAKE],
      bootstrap: fx,
      config: {
        packages: { npmRegistry: reg.url },
        extensionHost: { dir: extensionsDir, reconcileIntervalSeconds: 2 },
      },
    });
    raw = createDb(h.dbUrl, 2);
    db = kernelDb(raw);
  });

  afterAll(async () => {
    await h?.stop();
    await raw?.destroy();
    await fx?.cleanup();
    await reg?.stop();
    if (extensionsDir) await rm(extensionsDir, { recursive: true, force: true });
  });

  it("runs once, downloads each package once, and both replicas load the plugins", async () => {
    expect(reg.requests.filter((r) => r.includes("/-/")).sort()).toEqual([
      "/@test/plugin-alpha/-/plugin-alpha-1.0.0.tgz",
      "/@test/plugin-beta/-/plugin-beta-1.0.0.tgz",
    ]);
    expect(await db.selectFrom("bootstrap_runs").select("manifest_sha256").execute()).toHaveLength(
      1,
    );
    const actions = async (action: string) =>
      (
        await db
          .selectFrom("audit_events")
          .select("target")
          .where("action", "=", action)
          .orderBy("target")
          .execute()
      ).map((r) => r.target);
    expect(await actions("bootstrap.completed")).toHaveLength(1);
    expect(await actions("extension.installed")).toEqual(["alpha", "beta"]);
    expect(await actions("catalog.imported")).toHaveLength(2);
    // beta's icon was stored once, in PG (no replica has an object store)
    const beta = await db
      .selectFrom("catalog_item_versions as v")
      .innerJoin("catalog_items as i", "i.id", "v.item_id")
      .select(["v.files", "v.object_prefix"])
      .where("i.name", "=", "beta")
      .executeTakeFirstOrThrow();
    expect(beta.object_prefix).toBeNull();
    const [icon] = beta.files as { path: string; sha256: string }[];
    expect(icon?.path).toBe("icon.svg");
    const stored = await db
      .selectFrom("catalog_files")
      .select("data")
      .where("sha256", "=", icon?.sha256 as string)
      .execute();
    expect(stored.map((r) => r.data.toString("utf8"))).toEqual([ICON]);
    expect(
      await db
        .selectFrom("extension_installs")
        .select(["name", "source", "required", "desired_state"])
        .orderBy("name")
        .execute(),
    ).toEqual([
      { name: "alpha", source: "bootstrap", required: true, desired_state: "enabled" },
      { name: "beta", source: "bootstrap", required: false, desired_state: "enabled" },
    ]);
    // Both replicas report both plugins loaded (each replica writes its own status rows)
    await waitFor(
      async () => {
        const rows = await db
          .selectFrom("extension_replica_status")
          .select(["replica_id", "plugin", "state", "source"])
          .where("plugin", "in", ["alpha", "beta"])
          .execute();
        const loaded = rows.filter((r) => r.state === "loaded" && r.source === "install");
        return new Set(loaded.map((r) => r.replica_id)).size === 2 && loaded.length === 4;
      },
      30_000,
      "both replicas load alpha and beta",
    );
  });
});

/**
 * Bootstrap extra manifest Review Focus 4: two replicas start together with an extra manifest whose
 * `defaultTheme` names a builtin theme plugin. Each start applies the default once the theme is
 * imported; the super admin lock and the `uiTheme` row lock serialize them, so the setting is
 * written once and audited once.
 */
describe("the extra manifest's default theme with two replicas starting together", () => {
  let h: Harness;
  let raw: ReturnType<typeof createDb>;
  let db: KernelSchemaDb;
  let fx: Awaited<ReturnType<typeof bootstrapFixture>>;
  let extensionsDir: string;
  let extraDir: string;

  beforeAll(async () => {
    // The object store (themes are kept there) in the built-in manifest, offline
    fx = await bootstrapFixture([{ bytes: await packFake("fake-bootstrap-b") }]);
    const brand = await pluginTgz({
      manifest: { name: "brand", version: "1.0.0" },
      files: {
        "themes/neon.json": JSON.stringify({
          name: { en: "Neon", zh: "Neon" },
          schemes: { dark: { radius: { sm: 2 } }, light: { radius: { md: 4 } } },
        }),
      },
    });
    await writeFile(join(fx.dir, "brand-1.0.0.tgz"), brand);
    const extra: BootstrapExtraManifest = {
      schemaVersion: 1,
      marketplaces: [],
      plugins: [
        {
          name: "brand",
          source: "npm",
          npm: "@test/plugin-brand",
          version: "1.0.0",
          integrity: `sha512-${createHash("sha512").update(brand).digest("base64")}`,
          builtin: true,
        },
      ],
      defaultTheme: { plugin: "brand", theme: "neon" },
    };
    extraDir = await mkdtemp(join(tmpdir(), "cap-bootstrap-dual-extra-"));
    const extraManifest = join(extraDir, "bootstrap.extra.json");
    await writeFile(extraManifest, JSON.stringify(extra));
    extensionsDir = await mkdtemp(join(tmpdir(), "cap-bootstrap-dual-theme-"));
    h = await createDualReplicaHarness({
      extensions: [MODEL_FAKE],
      bootstrap: { ...fx, extraManifest },
      extensionConfig: { "fake-bootstrap-b": { bucket: "bootstrap", secretKey: "s3cret" } },
      config: { extensionHost: { dir: extensionsDir, reconcileIntervalSeconds: 2 } },
    });
    raw = createDb(h.dbUrl, 2);
    db = kernelDb(raw);
  });

  afterAll(async () => {
    await h?.stop();
    await raw?.destroy();
    await fx?.cleanup();
    if (extensionsDir) await rm(extensionsDir, { recursive: true, force: true });
    if (extraDir) await rm(extraDir, { recursive: true, force: true });
  });

  it("two replicas starting together write once", async () => {
    const neon = await db
      .selectFrom("platform_themes")
      .select("id")
      .where("plugin_name", "=", "brand")
      .where("name", "=", "neon")
      .executeTakeFirstOrThrow();
    expect(
      await db
        .selectFrom("deployment_settings")
        .select(["value", "updated_by"])
        .where("key", "=", "uiTheme")
        .executeTakeFirstOrThrow(),
    ).toEqual({ value: { id: neon.id }, updated_by: null });
    const writes = await db
      .selectFrom("audit_events")
      .select("detail")
      .where("action", "=", "deployment.settings.updated")
      .execute();
    expect(writes.map((r) => r.detail)).toEqual([
      {
        source: "bootstrap",
        uiTheme: { id: neon.id },
        defaultTheme: { plugin: "brand", theme: "neon" },
      },
    ]);
    // Both replicas serve it
    for (const i of [0, 1]) {
      const res = await h.requestTo(i, "/api/v1/platform/theme");
      expect(((await res.json()) as { id: string } | null)?.id).toBe(neon.id);
    }
  });
});

/**
 * A rolling upgrade whose bootstrap pin moves (rc.199 on prod): replicas of the old kernel (pin
 * 1.0.0) and of the new one (pin 1.1.0) run side by side while the install moves from one pin to
 * the other. Each kernel trusts the pins the deployment recorded besides its own, so no replica
 * unloads the plugin on either pin: first a new-kernel replica joins while the install is still on
 * the old pin, then a new-kernel replica runs the bootstrap step and moves it to the new one.
 */
describe("a bootstrap pin that moves during a rolling upgrade", () => {
  let h: Harness;
  let raw: ReturnType<typeof createDb>;
  let db: KernelSchemaDb;
  let oldPins: Awaited<ReturnType<typeof bootstrapFixture>>;
  let newPins: Awaited<ReturnType<typeof bootstrapFixture>>;
  let extensionsDir: string;
  let reg: FakeNpmRegistry;

  beforeAll(async () => {
    oldPins = await bootstrapFixture(
      [{ bytes: await lifePkg({ name: "alpha", version: "1.0.0" }), required: false }],
      { source: "npm" },
    );
    newPins = await bootstrapFixture(
      [{ bytes: await lifePkg({ name: "alpha", version: "1.1.0" }), required: false }],
      { source: "npm" },
    );
    reg = await startFakeNpmRegistry({ packages: [...oldPins.packages, ...newPins.packages] });
    extensionsDir = await mkdtemp(join(tmpdir(), "cap-bootstrap-roll-"));
    h = await createDualReplicaHarness({
      // the kernel's own trust admission, as in a deployment (a bootstrap pin's trust is the
      // rule under test); no config-declared fixture needs the test trust
      extensions: [],
      fixtureTrust: false,
      bootstrap: oldPins,
      config: {
        packages: { npmRegistry: reg.url },
        extensionHost: { dir: extensionsDir, reconcileIntervalSeconds: 2 },
      },
    });
    raw = createDb(h.dbUrl, 2);
    db = kernelDb(raw);
  });

  afterAll(async () => {
    await h?.stop();
    await raw?.destroy();
    await oldPins?.cleanup();
    await newPins?.cleanup();
    await reg?.stop();
    if (extensionsDir) await rm(extensionsDir, { recursive: true, force: true });
  });

  /** alpha's status rows of every replica: the version and state each reports. */
  const alphaRows = () =>
    db
      .selectFrom("extension_replica_status")
      .select(["replica_id", "version", "state", "reason"])
      .where("plugin", "=", "alpha")
      .execute();
  /** Waits until `n` replicas report alpha loaded at `version`; no replica may report it failed. */
  const allLoaded = (n: number, version: string, what: string) =>
    waitFor(
      async () => {
        const rows = await alphaRows();
        const refused = rows.filter((r) => r.state !== "loaded" && r.state !== "unloaded");
        if (refused.some((r) => r.state === "failed" || r.reason === "bootstrap_pin_moved")) {
          throw new Error(`a replica refused alpha: ${JSON.stringify(refused)}`);
        }
        const loaded = rows.filter((r) => r.state === "loaded" && r.version === version);
        return new Set(loaded.map((r) => r.replica_id)).size === n;
      },
      60_000,
      what,
    );

  it("serves the install on either pin from replicas of both kernels", async () => {
    await allLoaded(2, "1.0.0", "the old kernel's replicas load alpha 1.0.0");
    // a new-kernel replica joins before any bootstrap step of its manifest ran
    await h.startExtraReplica(["api"], { bootstrapManifest: newPins.manifest });
    await allLoaded(3, "1.0.0", "the new kernel's replica serves the old pin too");
    // a new-kernel replica runs the step: the install moves to the new pin
    await h.startExtraReplica(["api"], { bootstrap: newPins });
    expect(
      await db
        .selectFrom("extension_installs")
        .select("version")
        .where("name", "=", "alpha")
        .execute(),
    ).toEqual([{ version: "1.1.0" }]);
    await allLoaded(4, "1.1.0", "the old kernel's replicas serve the new pin too");
  });
});
