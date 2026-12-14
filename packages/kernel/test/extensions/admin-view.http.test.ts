import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { SDK_VERSION } from "@capybara-hq/plugin-sdk";
import {
  startTestPostgres,
  startTestRedis,
  TEST_MASTER_KEY,
  type TestContainer,
} from "@capybara-hq/testing";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { type KernelSchemaDb, kernelDb } from "../../src/db/kernel-schema.js";
import { migrate } from "../../src/db/migrator.js";
import { createDb } from "../../src/db/pool.js";
import { permissionSetOfPackage, readExtensionPackage } from "../../src/extensions/package.js";
import { reviewHash } from "../../src/extensions/permission-view.js";
import { ExtensionRevisionApprovals } from "../../src/extensions/revision-approvals.js";
import { ReplicaStatusStore, replicaReportId } from "../../src/extensions/sources.js";
import { KERNEL_MIGRATIONS_DIR } from "../../src/kernel.js";
import { truncateTables } from "../helpers/db.js";
import { blobsFor } from "../helpers/extensions.js";
import { accountsFor } from "../helpers/identity.js";
import { MODEL_FAKE } from "../helpers/model-plugins.js";
import { bootstrapFixture, packFake, pluginTgz } from "../helpers/plugin-packages.js";
import { PW, type Req, runConfig, session, startKernel, type TestKernel } from "../helpers/runs.js";

/** The bootstrap packages: the fake fake-bootstrap-b (object-store@1), required and not configured, as the image carries its object store. */
let bootstrap: Awaited<ReturnType<typeof bootstrapFixture>>;
const fixture = (n: string) =>
  fileURLToPath(new URL(`../fixtures/plugins/${n}/index.ts`, import.meta.url));
const PERM_A = fixture("perm-a");
const PERM_DEP = fixture("perm-dep");
const SANDBOX_FAKE = fixture("device-fake");

const MAX_BYTES = 4 * 1024 * 1024;
const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

let pgc: TestContainer;
let rd: TestContainer;
let db: KernelSchemaDb;
let destroyDb: () => Promise<void>;
let pluginsDir: string;
let k: TestKernel;
let admin: Req;
let member: Req;
let demo: Uint8Array;
let demoHash: string;

interface View {
  name: string;
  version: string;
  source: string;
  sha256: string | null;
  status: string;
  desired: { version: string; sha256: string; state: string } | null;
  replicas: { replicaId: string; state: string; reason: string | null }[];
  permissions: { category: string; sensitive: boolean; items: string[] }[];
  added: string[];
  removed: string[];
  reviewHash: string;
  sensitive: boolean;
  configurable: boolean;
  configValid: boolean;
  removable: boolean;
}

async function installPkg(
  name: string,
  bytes: Uint8Array,
  state: "enabled" | "disabled",
): Promise<void> {
  const pkg = await readExtensionPackage(bytes, {
    maxBytes: MAX_BYTES,
    hostSdkVersion: SDK_VERSION,
  });
  await blobsFor(db, { maxBytes: MAX_BYTES }).put(pkg, bytes, {
    source: "file",
    ref: "upload",
    actor: null,
    store: "pg",
  });
  await db
    .insertInto("extension_installs")
    .values({ name, sha256: sha(bytes), version: "1.0.0", source: "file", desired_state: state })
    .execute();
}

const list = async (req: Req = admin) => {
  const res = await req({ method: "GET", url: "/api/v1/admin/extensions" });
  expect(res.statusCode, res.body).toBe(200);
  return new Map((res.json().extensions as View[]).map((p) => [p.name, p]));
};
beforeAll(async () => {
  [pgc, rd] = await Promise.all([startTestPostgres(), startTestRedis()]);
  await migrate(pgc.url, { schema: "capybara", dir: KERNEL_MIGRATIONS_DIR });
  const raw = createDb(pgc.url, 3);
  db = kernelDb(raw);
  destroyDb = () => raw.destroy();
  pluginsDir = await mkdtemp(join(tmpdir(), "kernel-plugins-"));
  bootstrap = await bootstrapFixture([{ bytes: await packFake("fake-bootstrap-b") }]);
  await truncateTables(
    db,
    "capybara.extension_replica_status, capybara.extension_installs, capybara.extension_blobs, capybara.extension_packages, capybara.audit_events, capybara.sessions, capybara.local_passwords, capybara.identities, capybara.accounts",
  );
  // An enabled install record waits for a person: automatic approval (on in this test deployment,
  // which grants the config-declared extensions and the required pin) refuses a revision with a
  // permission that has no purpose.
  const waiting = (name: string) =>
    pluginTgz({
      manifest: { name },
      extension: {
        purposes: false,
        manifest: { permissions: { kv: true } },
        entry: [
          'import { defineExtension } from "@capybara-hq/plugin-sdk";',
          `export default defineExtension({ name: "${name}", version: "1.0.0", sdk: "^0.1.0-rc.0", provides: [], permissions: { kv: true }, setup() {} });`,
        ].join("\n"),
      },
    });
  demo = await waiting("demo-pkg");
  demoHash = sha(demo);
  await installPkg("demo-pkg", demo, "enabled");
  await installPkg(
    "demo-off",
    await pluginTgz({ manifest: { name: "demo-off" }, extension: {} }),
    "disabled",
  );
  await installPkg("demo-late", await waiting("demo-late"), "enabled");
  await installPkg(
    "demo-device",
    await pluginTgz({
      manifest: { name: "demo-device" },
      extension: {
        manifest: { provides: ["device-provider@2"] },
        entry: [
          'import { defineExtension } from "@capybara-hq/plugin-sdk";',
          'export default defineExtension({ name: "demo-device", version: "1.0.0", sdk: "^0.1.0-rc.0", provides: ["device-provider@2"], permissions: {}, setup() {} });',
        ].join("\n"),
      },
    }),
    "disabled",
  );
  k = await startKernel(
    runConfig(
      { pg: pgc.url, redis: rd.url },
      {
        roles: ["api", "worker"],
        extensions: [MODEL_FAKE, PERM_A, PERM_DEP, SANDBOX_FAKE],
        extensionHost: { dir: pluginsDir },
        packages: { maxBytes: MAX_BYTES },
      },
    ),
    { bootstrap: { dir: bootstrap.dir }, bootstrapManifest: bootstrap.manifest },
  );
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
  await rm(pluginsDir, { recursive: true, force: true });
  await bootstrap?.cleanup();
  await Promise.all([pgc?.stop(), rd?.stop()]);
});

describe("Deployment extension views", () => {
  it("reads unchanged bootstrap installs and refused pins, preferring an enabled compatible revision", async () => {
    const current = await db
      .selectFrom("bootstrap_runs")
      .selectAll()
      .orderBy("completed_at", "desc")
      .executeTakeFirstOrThrow();
    const pkg = await db
      .selectFrom("extension_packages")
      .selectAll()
      .where("name", "=", "demo-device")
      .executeTakeFirstOrThrow();
    const reason = {
      code: "incompatible_extension_point",
      offered: "device-provider@1",
      accepted: "device-provider@2",
      message: "Update the device plugin.",
    };
    const pin = {
      name: "absent-plugin",
      version: "1.0.0",
      action: "refused",
      leftDisabled: reason,
    };
    const read = async () => {
      const res = await admin({ method: "GET", url: "/api/v1/admin/extensions" });
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json().extensions.some((e: View) => e.name === "demo-device")).toBe(true);
      return res.json().bootstrapRefusals;
    };
    const results = async (entries: unknown) =>
      db
        .updateTable("bootstrap_runs")
        .set({ results: JSON.stringify(entries) })
        .where("manifest_sha256", "=", current.manifest_sha256)
        .execute();
    const section = async (value: unknown) =>
      db
        .updateTable("extension_packages")
        .set({ section: JSON.stringify(value) })
        .where("sha256", "=", pkg.sha256)
        .execute();
    try {
      await results([{ name: "demo-device", version: "1.0.0", action: "installed" }]);
      await section({ manifest: { provides: ["device-provider@1"] } });
      expect(await read()).toMatchObject([
        {
          name: "demo-device",
          version: "1.0.0",
          action: "refused",
          leftDisabled: { ...reason, message: expect.stringContaining("device-provider@2") },
        },
      ]);
      await section(pkg.section);
      await results([pin, { ...pin, name: "demo-device" }]);
      await db
        .updateTable("extension_installs")
        .set({ desired_state: "enabled" })
        .where("name", "=", "demo-device")
        .execute();
      expect(await read()).toEqual([pin]);
    } finally {
      await db
        .updateTable("extension_installs")
        .set({ desired_state: "disabled" })
        .where("name", "=", "demo-device")
        .execute();
      await section(pkg.section);
      await results(current.results);
    }
  });

  it("requires a super administrator to read the list or detail", async () => {
    for (const res of [
      await member({ method: "GET", url: "/api/v1/admin/extensions" }),
      await member({ method: "GET", url: "/api/v1/admin/extensions/demo-pkg" }),
    ]) {
      expect(res.statusCode, res.body).toBe(403);
    }
  });

  it("列表带 drainSeconds（停用 / 升级时界面提示在途调用最多等多久）", async () => {
    const res = await admin({ method: "GET", url: "/api/v1/admin/extensions" });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().drainSeconds).toBe(30);
  });

  it("list: config declarations / install records / bootstrap installs; providers of device-provider@2 / object-store@1 marked sensitive", async () => {
    const decisions = vi.spyOn(k.app.get(ExtensionRevisionApprovals), "decideRevisions");
    const all = await list()
      .then((result) => {
        expect(decisions).toHaveBeenCalledTimes(1);
        return result;
      })
      .finally(() => decisions.mockRestore());
    expect([...all.keys()].sort()).toEqual(
      [
        "demo-device",
        "demo-late",
        "demo-off",
        "demo-pkg",
        "model-fake",
        "fake-bootstrap-b",
        "perm-a",
        "perm-dep",
        "device-fake",
      ].sort(),
    );

    // 顶层 sensitive 与分组标记一致（界面据此高亮）
    for (const v of all.values()) {
      expect(v.sensitive, v.name).toBe(v.permissions.some((g) => g.sensitive));
    }
    const store = all.get("fake-bootstrap-b") as View;
    expect(store).toMatchObject({
      source: "install",
      installSource: "bootstrap",
      required: true,
      desired: { version: "0.1.0", state: "enabled" },
      status: "pending_config",
      sensitive: true,
      added: [],
      removed: [],
      configurable: true,
      configValid: false,
      removable: false,
    });
    expect(store.permissions.find((g) => g.category === "provides")).toEqual({
      category: "provides",
      sensitive: true,
      items: ["object-store@1"],
      entries: [{ value: "object-store@1", sensitive: true, reason: "object_store" }],
    });
    expect((store as View & { warnings: unknown[] }).warnings).toEqual([]);

    const sandbox = all.get("device-fake") as View;
    // granted automatically at the start; it waits only for its deployment config
    expect(sandbox).toMatchObject({
      source: "config",
      status: "pending_config",
      sensitive: true,
      removable: false,
    });
    expect(sandbox.permissions.find((g) => g.category === "provides")?.sensitive).toBe(true);
    // its grant covers it: nothing is added
    expect(sandbox.added).toEqual([]);
    // Each added item carries its sensitivity and reason code: the UI only renders them. A
    // pending install record that provides device-provider@2 has it added.
    const device = all.get("demo-device") as View;
    expect(device).toMatchObject({
      source: "install",
      status: "pending_approval",
      sensitive: true,
    });
    expect(device.added).toContain("provides:device-provider@2");
    const addedItems = (device as View & { addedItems: unknown[] }).addedItems;
    expect(addedItems).toHaveLength(device.added.length);
    expect(addedItems).toContainEqual({
      value: "provides:device-provider@2",
      sensitive: true,
      reason: "device_provider",
    });

    expect(all.get("model-fake")).toMatchObject({
      source: "config",
      status: "enabled",
      sensitive: false,
    });

    const pkg = await readExtensionPackage(demo, {
      maxBytes: MAX_BYTES,
      hostSdkVersion: SDK_VERSION,
    });
    const d = all.get("demo-pkg") as View;
    expect(d).toMatchObject({
      source: "install",
      version: "1.0.0",
      sha256: demoHash,
      desired: { version: "1.0.0", sha256: demoHash, state: "enabled" },
      status: "pending_approval",
      sensitive: false,
      reviewHash: reviewHash(permissionSetOfPackage(pkg)),
      configurable: false,
      configValid: true,
      removable: true,
    });
    expect(d.replicas).toEqual([
      expect.objectContaining({
        replicaId: replicaReportId(k.app.get(ReplicaStatusStore).replicaId, TEST_MASTER_KEY),
        state: "pending",
        reason: "approval",
      }),
    ]);
    // 待批准与期望状态无关（F-N）：停用的安装记录同样待批准
    expect(all.get("demo-off")).toMatchObject({
      status: "pending_approval",
      desired: expect.objectContaining({ state: "disabled" }),
    });
  });

  it("lists extension metadata, reads org counts separately, and returns 404 for unknown details", async () => {
    const res = await admin({ method: "GET", url: "/api/v1/admin/extensions/demo-pkg" });
    expect(res.statusCode, res.body).toBe(200);
    const detail = res.json<View & { enabledOrgs: number }>();
    const row = (await list()).get("demo-pkg");
    // The replica heartbeat can tick between requests.
    const withoutHeartbeat = (v: View) => ({
      ...v,
      replicas: v.replicas.map((r) => ({ ...r, heartbeatAt: null })),
    });
    expect(row).toBeDefined();
    if (!row) throw new Error("The extension is missing from the list");
    expect(withoutHeartbeat(row)).not.toHaveProperty("enabledOrgs");
    expect(withoutHeartbeat(detail)).toEqual({ ...withoutHeartbeat(row), enabledOrgs: 0 });
    const counts = await admin({
      method: "GET",
      url: "/api/v1/admin/extensions/counts/orgs?names=demo-pkg",
    });
    expect(counts.statusCode, counts.body).toBe(200);
    expect(counts.json().counts).toEqual([{ name: "demo-pkg", enabledOrgs: detail.enabledOrgs }]);
    const nope = await admin({ method: "GET", url: "/api/v1/admin/extensions/nope" });
    expect(nope.statusCode).toBe(404);
    expect(nope.json().error.code).toBe("extension.not_found");
  });

  it("安装记录的迁移警告随视图返回（详情页批准前同样高亮）；内置 / 配置声明为空", async () => {
    const bytes = await pluginTgz({
      manifest: { name: "demo-warn" },
      files: {
        "migrations/0001_init.sql":
          "CREATE TABLE IF NOT EXISTS plugin_demo_warn.notes (id int);\nDROP TABLE IF EXISTS plugin_demo_warn.old;\n",
      },
      extension: { section: { migrations: "./migrations" } },
    });
    await installPkg("demo-warn", bytes, "disabled");
    const all = await list();
    const w = all.get("demo-warn") as View & { warnings: Record<string, unknown>[] };
    expect(w.warnings).toEqual([
      expect.objectContaining({
        kind: "destructive_migration",
        sensitive: true,
        file: "0001_init.sql",
        line: 2,
      }),
    ]);
    expect((all.get("model-fake") as View & { warnings: unknown[] }).warnings).toEqual([]);
    const one = await admin({ method: "GET", url: "/api/v1/admin/extensions/demo-warn" });
    expect(one.json().warnings).toEqual(w.warnings);
  });

  it("unreadable package (bytes missing): the list degrades to a failed item (no permissions, error names name, version and sha, uninstallable); details return 409 extension.package_unavailable", async () => {
    const bytes = await pluginTgz({ manifest: { name: "demo-broken" }, extension: {} });
    await installPkg("demo-broken", bytes, "enabled");
    await db.deleteFrom("extension_blobs").where("sha256", "=", sha(bytes)).execute();
    const all = await list();
    const b = all.get("demo-broken") as View & { error?: string };
    expect(b).toMatchObject({
      source: "install",
      status: "failed",
      permissions: [],
      added: [],
      removed: [],
      sensitive: false,
      removable: true,
    });
    expect(b.error).toContain(`demo-broken 1.0.0 (${sha(bytes)})`);
    // 其余项不受影响
    expect(all.get("demo-pkg")?.status).toBe("pending_approval");
    const got = await admin({ method: "GET", url: "/api/v1/admin/extensions/demo-broken" });
    expect(got.statusCode).toBe(409);
    expect(got.json().error.code).toBe("extension.package_unavailable");
  });
});
