import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  defineExtension,
  type ExtensionManifest,
  secret,
  staticManifestOf,
} from "@capybara-hq/plugin-sdk";
import { startPostgresContainer, startTestPostgres, startTestRedis } from "@capybara-hq/testing";
import { Redis } from "ioredis";
import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { KERNEL_FIXTURE_TRUST } from "../../src/app.js";
import { createBusSubscriber } from "../../src/ctx/bus.js";
import { createExtensionContext, type KernelDeps } from "../../src/ctx/create-ctx.js";
import { createKeyring } from "../../src/ctx/secrets.js";
import { kernelDb } from "../../src/db/kernel-schema.js";
import { migrate } from "../../src/db/migrator.js";
import { createDb } from "../../src/db/pool.js";
import { deploymentConfigHash, ExtensionHost } from "../../src/extensions/host.js";
import type { DesiredExtension } from "../../src/extensions/installs.js";
import { permissionSetOfSection } from "../../src/extensions/package.js";
import { ExtensionRegistry } from "../../src/extensions/registry.js";
import { LockService } from "../../src/infra/lock/lock.service.js";
import { createLogger } from "../../src/log.js";
import { EmbedTickets } from "../../src/ui/embed-tickets.js";
import dependentFixture from "../fixtures/plugins/dep-requirer/index.js";
import {
  declaredFixtureFacts,
  grantDeclaredRevision,
} from "../helpers/approve-configured-fixture.js";
import { prepareHostTestDb, testExtensionIdentity, testHost } from "../helpers/extensions.js";
import { cleanupInOrder } from "../helpers/fixture-cleanup.js";
import { pluginTgz } from "../helpers/plugin-packages.js";
import { migrationLocksFree, migrationState } from "../helpers/reviewed-migrations.js";

vi.mock("../../src/db/migrator.js", { spy: true });

// closefail 插件的 ctx.close() 失败（先真正关闭，避免泄漏连接），验证宿主记 warn
vi.mock("../../src/ctx/create-ctx.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../src/ctx/create-ctx.js")>();
  return {
    ...real,
    createExtensionContext: (...args: Parameters<typeof real.createExtensionContext>) => {
      const ctx = real.createExtensionContext(...args);
      if (args[1].name !== "closefail") return ctx;
      // 不能展开 ctx：未声明的成员（如 secrets）是访问即抛错的 getter
      const close = ctx.close;
      ctx.close = async () => {
        await close();
        throw new Error("close boom");
      };
      return ctx;
    },
  };
});

let pg: Awaited<ReturnType<typeof startPostgresContainer>>;
let rd: Awaited<ReturnType<typeof startTestRedis>>;
let deps: KernelDeps;
let destroyDb: () => Promise<void>;
let redis: Redis;
let sub: ReturnType<typeof createBusSubscriber>;
const hosts: ExtensionHost[] = [];

const fx = (n: string) =>
  fileURLToPath(new URL(`../fixtures/plugins/${n}/index.ts`, import.meta.url));
const host = (cfg: Record<string, unknown> = {}, opts?: { resolveFrom?: string }) => {
  // 本文件只测加载机制：自动批准权限（闸门本身见 approvals.test.ts）
  const h = testHost(deps, cfg, {
    registry: new ExtensionRegistry(),
    autoApprove: true,
    ...opts,
  });
  hosts.push(h);
  return h;
};
const warned: { msg: string; fields: Record<string, unknown> | undefined }[] = [];
const log = {
  info() {},
  warn: (msg: string, fields?: Record<string, unknown>) => warned.push({ msg, fields }),
  error() {},
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

beforeAll(async () => {
  pg = await startPostgresContainer();
  rd = await startTestRedis();
  // 宿主读写插件权限快照（内核表）
  await prepareHostTestDb(pg.url, [
    "badconfig",
    "closefail",
    "dep-provider",
    "dep-requirer",
    "fixture",
    "fixture-two",
    "noprovide",
    "orgcfg",
    "secretcfg",
    "secrettransform",
    "secretunion",
    "subscriber",
    "thrower",
    "plugin-tmp",
    "late-sub",
    "ctx-test",
    "archive-sql",
    "archive-host",
  ]);
  redis = new Redis(rd.url);
  sub = createBusSubscriber(() => new Redis(rd.url));
  const db = createDb(pg.url, 5);
  destroyDb = () => db.destroy();
  deps = {
    db,
    dbUrl: pg.url,
    redis,
    locks: new LockService(redis, createLogger("error")),
    busSubscriber: sub,
    redisUrl: rd.url,
    keyring: createKeyring(Buffer.alloc(32, 1), []),
    embedTokens: new EmbedTickets(createKeyring(Buffer.alloc(32, 1), [])),
    hooks: undefined,
    shares: undefined,
    runWorkers: false,
    log,
  };
});
afterAll(async () => {
  await cleanupInOrder(
    ...hosts.map((h) => () => h.close()),
    () => sub?.close(),
    () => redis?.disconnect(),
    () => destroyDb?.(),
    () => pg?.stop(),
    () => rd?.stop(),
  );
});

describe("ExtensionHost", () => {
  it("refuses startup when the authoritative install inventory is unreadable", async () => {
    const inventory = new Error("Install inventory unavailable");
    await expect(
      host().load({
        installs: {
          desired: async () => {
            throw inventory;
          },
          sync: async () => {
            throw new Error("No revision admitted");
          },
          packageFiles: async () => new Map(),
          migrate: async () => "migrated",
        },
      }),
    ).rejects.toMatchObject({
      message: "Extension policy inventory is unavailable during startup",
      cause: inventory,
    });
  });

  it("does not restore an installed dependency after its desired revision is revoked", async () => {
    const h = host();
    const digest = "b".repeat(128);
    const revision: DesiredExtension = {
      name: dependentFixture.name,
      version: dependentFixture.version,
      sha256: "a".repeat(64),
      sha512: digest,
      catalogItemId: null,
      source: "file",
      required: false,
      migratedSha: null,
      section: { entry: "./index.ts", manifest: staticManifestOf(dependentFixture) },
    };
    await grantDeclaredRevision(deps.db, {
      revision: { plugin: revision.name, version: revision.version, sha512: digest },
      section: revision.section,
      set: permissionSetOfSection(revision.section, []),
      required: false,
    });
    await h.load({
      config: [fx("dep-provider")],
      installs: {
        desired: async () => [revision],
        sync: async () => pathToFileURL(fx("dep-requirer")).href,
        packageFiles: async () => new Map(),
        migrate: async () => "migrated",
      },
    });
    expect(h.current(revision.name)).toBeDefined();
    await h.unload("dep-provider");
    expect(h.current(revision.name)).toBeUndefined();
    await kernelDb(deps.db)
      .updateTable("extension_revision_grants")
      .set({ state: "revoked" })
      .where("plugin", "=", revision.name)
      .where("sha512", "=", digest)
      .execute();
    await h.reload("dep-provider");
    expect(h.current(revision.name)).toBeUndefined();
  });

  it("computes an install's permissions only from migration SQL its reviewed package lists", async () => {
    const root = await mkdtemp(join(tmpdir(), "host-reviewed-sql-"));
    const errors = vi.spyOn(log, "error");
    try {
      await mkdir(join(root, "migrations"));
      const reviewedSql = "CREATE TABLE IF NOT EXISTS items (id int);";
      await writeFile(join(root, "migrations/0001_items.sql"), reviewedSql);
      await writeFile(join(root, "migrations/0002_planted.sql"), "CREATE TABLE stolen (id int);");
      const revision: DesiredExtension = {
        name: dependentFixture.name,
        version: dependentFixture.version,
        sha256: "c".repeat(64),
        sha512: "d".repeat(128),
        catalogItemId: null,
        source: "file",
        required: false,
        migratedSha: null,
        section: {
          entry: "./index.ts",
          manifest: staticManifestOf(dependentFixture),
          migrations: "./migrations",
        },
      };
      const packageFiles = vi.fn(
        async () => new Map([["migrations/0001_items.sql", "0".repeat(64)]]),
      );
      await host().load({
        installs: {
          desired: async () => [revision],
          sync: async () => pathToFileURL(join(root, "index.ts")).href,
          packageFiles,
          migrate: async () => "migrated",
        },
      });
      expect(packageFiles).toHaveBeenCalledWith(
        expect.objectContaining({ sha256: revision.sha256 }),
      );
      expect(errors).toHaveBeenCalledWith(
        "installed extension not loaded",
        expect.objectContaining({
          plugin: revision.name,
          reason: "sync_failed",
          err: expect.objectContaining({
            message: expect.stringMatching(/0002_planted\.sql is not reviewed/),
          }),
        }),
      );
    } finally {
      errors.mockRestore();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("load：迁移、setup、get/list/routes", async () => {
    const h = host({ fixture: { greeting: "yo" } });
    await h.load([fx("fixture"), fx("fixture2")]);
    const impl = h.get<{ kind: string; config: unknown }>("counter@1", "fixture");
    expect(impl).toEqual({ kind: "fixture", config: { greeting: "yo" } });
    const r = await sql<{
      n: string;
    }>`select count(*)::text as n from plugin_fixture.items`.execute(deps.db);
    expect(r.rows[0]?.n).toBe("1");
    expect(
      h
        .list("counter")
        .map((x) => x.plugin)
        .sort(),
    ).toEqual(["fixture", "fixture-two"]);
    expect(h.routes().map((x) => `${x.method} ${x.path}`)).toEqual(["GET /plugins/fixture/hello"]);
  });

  it("list 带出插件版本与部署配置摘要（16 位十六进制，不含配置明文）", async () => {
    const a = host({ fixture: { greeting: "yo" } });
    await a.load([fx("fixture")]);
    const b = host({ fixture: { greeting: "hey" } });
    await b.load([fx("fixture")]);
    const [ea] = a.list("counter");
    const [eb] = b.list("counter");
    expect(ea?.version).toBe(a.manifests()[0]?.version);
    expect(ea?.configHash).toMatch(/^[0-9a-f]{16}$/);
    expect(ea?.configHash).not.toBe(eb?.configHash);
  });

  it("deploymentConfigHash：先遮蔽 secret 字段——只差密钥时摘要相同，非密钥变化才变化；与键顺序无关", () => {
    const schema = z.object({
      a: z.number(),
      b: z.object({ y: z.array(z.number()), x: secret(z.string()) }),
      keys: secret(z.record(z.string(), z.string())).default({}),
      opt: z.object({ tok: secret(z.string()).optional() }).optional(),
    });
    const base = { a: 1, b: { x: "s3cr3t", y: [1, 2] }, keys: { ep: "sk-1" } };
    const h1 = deploymentConfigHash(schema, base);
    expect(h1).toMatch(/^[0-9a-f]{16}$/);
    // 键顺序无关
    expect(
      deploymentConfigHash(schema, { keys: { ep: "sk-1" }, b: { y: [1, 2], x: "s3cr3t" }, a: 1 }),
    ).toBe(h1);
    // 只差 secret（含 record 形态的密钥）：摘要相同，轮换密钥不改变缓存键
    expect(deploymentConfigHash(schema, { ...base, b: { x: "other", y: [1, 2] } })).toBe(h1);
    expect(deploymentConfigHash(schema, { ...base, keys: { ep: "sk-2" } })).toBe(h1);
    expect(deploymentConfigHash(schema, { ...base, opt: { tok: "t1" } })).toBe(
      deploymentConfigHash(schema, { ...base, opt: { tok: "t2" } }),
    );
    // 非 secret 变化：摘要变化
    expect(deploymentConfigHash(schema, { ...base, a: 2 })).not.toBe(h1);
    expect(deploymentConfigHash(schema, { ...base, b: { x: "s3cr3t", y: [1] } })).not.toBe(h1);
    // 不修改传入的配置
    expect(base.b.x).toBe("s3cr3t");
    // 没有部署配置 schema（无法得知哪些是密钥）：不按配置区分
    expect(deploymentConfigHash(undefined, { token: "a" })).toBe(
      deploymentConfigHash(undefined, { token: "b" }),
    );
  });

  it("list 的 configHash 不随 secret 字段变化", async () => {
    const a = host({ secretcfg: { token: "token-one-123" } });
    await a.load([fx("secretcfg")]);
    const b = host({ secretcfg: { token: "token-two-456" } });
    await b.load([fx("secretcfg")]);
    expect(a.manifests()[0]?.name).toBe("secretcfg");
    const ha = a.current("secretcfg")?.configHash;
    const hb = b.current("secretcfg")?.configHash;
    expect(ha).toMatch(/^[0-9a-f]{16}$/);
    expect(ha).toBe(hb);
  });

  it("配置缺省时使用 schema 默认值", async () => {
    const h = host();
    await h.load([fx("fixture")]);
    expect(h.get<{ config: unknown }>("counter@1", "fixture").config).toEqual({ greeting: "hi" });
  });

  it("get：多选能力必须指定 provider；未知能力与未知 provider 报错", async () => {
    const h = host();
    await h.load([fx("fixture"), fx("fixture2")]);
    expect(() => h.get("counter@1")).toThrow(/multi/);
    expect(() => h.get("counter@1", "nobody")).toThrow(/nobody/);
    expect(() => h.get("channel@1")).toThrow(/channel@1/);
  });

  it("部署配置不合法：不加载、待配置（C10，加载照常完成），warn 点名插件与字段、不含值", async () => {
    for (const cfg of [{ badconfig: { port: "x-secret-ish" } }, {}]) {
      warned.length = 0;
      const h = host(cfg);
      await h.load([fx("badconfig")]);
      expect(h.current("badconfig")).toBeUndefined();
      expect(h.declaredPlugins()).toMatchObject([
        { name: "badconfig", configurable: true, configValid: false },
      ]);
      const w = warned.find((x) => x.msg.includes("deployment config is missing or invalid"));
      expect(w?.fields).toMatchObject({
        plugin: "badconfig",
        detail: expect.stringMatching(/^port: /),
      });
      expect(JSON.stringify(warned)).not.toContain("x-secret-ish");
    }
  });

  it("secret 不在对象路径叶子上（discriminatedUnion 内）：加载失败，点名插件与路径", async () => {
    await expect(host().load([fx("secretunion")])).rejects.toThrow(
      /plugin secretunion: config\.deployment: secret\(\) at "auth<union#1>\.token"/,
    );
  });

  it("secret 不在对象路径叶子上（transform 之后）：加载失败，点名插件与路径", async () => {
    await expect(host().load([fx("secrettransform")])).rejects.toThrow(
      /plugin secrettransform: config\.deployment: secret\(\) at "upstream<pipe:in>\.key"/,
    );
  });

  it("secret 在对象路径叶子上（含 optional / prefault 包装）：正常加载", async () => {
    await expect(host().load([fx("orgcfg")])).resolves.toBeUndefined();
  });

  it("setup 抛错：带插件名", async () => {
    await expect(host().load([fx("throws")])).rejects.toThrow(/thrower.*boom/);
  });

  it("setup 失败后 ctx.close() 也失败：记 warn，仍抛 setup 错误", async () => {
    warned.length = 0;
    await expect(host().load([fx("closefail")])).rejects.toThrow(/closefail.*setup boom/);
    const w = warned.filter((x) => x.msg === "plugin context close failed");
    expect(w).toHaveLength(1);
    expect(w[0]?.fields?.plugin).toBe("closefail");
    expect((w[0]?.fields?.err as Error | undefined)?.message).toBe("close boom");
  });

  it("setup 后声明的 provides 未提供：报错并点名", async () => {
    await expect(host().load([fx("noprovide")])).rejects.toThrow(/noprovide.*counter@1/);
  });
});

describe("ExtensionHost config hardening", () => {
  it("orphan extensionConfig warns", async () => {
    warned.length = 0;
    await host({ ghost: {} }).load([fx("fixture")]);
    const w = warned.filter((x) => x.msg.includes("not loaded"));
    expect(w).toHaveLength(1);
    expect(w[0]?.fields).toEqual({ keys: ["ghost"] });
  });

  it("plugin deployment secrets are redacted", async () => {
    const lines: string[] = [];
    const real = createLogger("info", { write: (l) => lines.push(l) });
    const h = testHost(
      { ...deps, log: real },
      { secretcfg: { token: "s3cr3t-value" } },
      {
        registry: new ExtensionRegistry(),
        onSecrets: (v) => real.addSecrets(v),
        autoApprove: true,
      },
    );
    hosts.push(h);
    await h.load([fx("secretcfg")]);
    expect(lines.filter((l) => l.includes('"got"'))).toHaveLength(1);
    expect(lines.join("\n")).not.toContain("s3cr3t-value");
  });
});

describe("ExtensionHost load rules", () => {
  it("清单不合法：抛 ExtensionManifestError 并点名 specifier", async () => {
    await expect(host().load([fx("malformed")])).rejects.toThrow(/malformed.*Foo|Foo/);
    await expect(host().load([fx("malformed")])).rejects.toMatchObject({
      name: "ExtensionManifestError",
      message: expect.stringContaining("malformed"),
    });
  });

  it("按 resolveFrom 解析裸包名，迁移目录相对解析后的文件", async () => {
    const root = await mkdtemp(join(tmpdir(), "host-"));
    try {
      const pkg = join(root, "node_modules/@capybara-hq/plugin-tmp");
      await mkdir(join(pkg, "migrations"), { recursive: true });
      await writeFile(
        join(pkg, "package.json"),
        JSON.stringify({
          name: "@capybara-hq/plugin-tmp",
          version: "0.0.0",
          type: "module",
          exports: { ".": { default: "./index.js" } },
        }),
      );
      await writeFile(
        join(pkg, "migrations/0001_t.sql"),
        "create table if not exists tmp_t (id int);",
      );
      await writeFile(
        join(pkg, "index.js"),
        `export default {
          name: "plugin-tmp",
          version: "0.1.0",
          sdk: "^0.1.0-rc.0",
          provides: [],
          migrations: {
            path: "./migrations",
            tables: [{ value: "tmp_t", purpose: { en: "Stores fixture rows", zh: "保存测试行" } }],
          },
          setup() {},
        };`,
      );
      const h = host({}, { resolveFrom: root });
      await h.load(["@capybara-hq/plugin-tmp"]);
      const r = await sql<{
        x: string | null;
      }>`select to_regclass('plugin_plugin_tmp.tmp_t')::text as x`.execute(deps.db);
      expect(r.rows[0]?.x).not.toBeNull();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("裸包名找不到：错误点名 specifier", async () => {
    await expect(host().load(["@capybara-hq/does-not-exist"])).rejects.toThrow(/does-not-exist/);
  });

  it("load 只能调用一次", async () => {
    const h = host();
    await h.load([fx("fixture2")]);
    await expect(h.load([fx("noprovide")])).rejects.toThrow(/already loaded/);
  });

  it("host.close 后插件的 bus 订阅不再收到消息", async () => {
    const h = host();
    await h.load([fx("subscriber")]);
    const pub = (p: unknown) => redis.publish("cap:subscriber:t", JSON.stringify(p));
    await pub("one");
    await vi.waitFor(async () => expect(await redis.get("cap:subscriber:kv:got")).toBe('"one"'), {
      timeout: 5_000,
    });
    await h.close();
    await pub("two");
    // Nothing-happened window: the closed host's subscriber must not write after "two"
    await sleep(300);
    expect(await redis.get("cap:subscriber:kv:got")).toBe('"one"');
  });
});

describe("createExtensionContext rules", () => {
  it("ctx 关闭后 bus.subscribe 以明确错误拒绝，不留下订阅；关闭与订阅并发时订阅方自行退订", async () => {
    const manifest = defineExtension({
      name: "late-sub",
      version: "0.1.0",
      sdk: "^0.1.0-rc.0",
      provides: [],
      setup() {},
    });
    const ctx = createExtensionContext(deps, manifest, {});
    await ctx.close();
    await expect(ctx.bus.subscribe("t", () => {})).rejects.toThrow(
      /late-sub: ctx is closed; bus\.subscribe is not allowed after close/,
    );
    // 订阅进行中时关闭：订阅完成后立即退订并报错
    const ctx2 = createExtensionContext(deps, manifest, {});
    const pending = ctx2.bus.subscribe("t2", () => {});
    const closing = ctx2.close();
    await expect(pending).rejects.toThrow(/ctx is closed/);
    await closing;
    const channels = (await redis.pubsub("CHANNELS", "*late-sub*")) as string[];
    expect(channels).toEqual([]);
  });

  const mf = (over: Partial<ExtensionManifest> = {}) =>
    defineExtension({
      name: "ctx-test",
      version: "0.1.0",
      sdk: "^0.1.0-rc.0",
      provides: ["counter@1"],
      setup() {},
      ...over,
    });

  it("provide 未声明的能力", async () => {
    const ctx = createExtensionContext(deps, mf(), {});
    expect(() => ctx.provide("channel@1", {})).toThrow(/ctx-test.*channel@1/);
    await ctx.close();
  });

  it("重复 provide 同一能力", async () => {
    const ctx = createExtensionContext(deps, mf(), {});
    ctx.provide("counter@1", {});
    expect(() => ctx.provide("counter@1", {})).toThrow(/counter@1/);
    await ctx.close();
  });

  it("http.registerRouter binds declared keys only, once each, under the plugin prefix (3.2a)", async () => {
    const ctx = createExtensionContext(
      deps,
      mf({
        permissions: {
          http: [
            { method: "GET", path: "/a", access: "public" },
            { method: "POST", path: "/a", access: "public" },
          ],
        },
      }),
      {},
    );
    const h = async () => new Response("ok");
    // an undeclared key is a permission error
    expect(() => ctx.http.registerRouter({ "GET x": h })).toThrow(/not allowed/);
    // every declared route has its row before binding (the table comes from the declarations)
    expect(ctx.routes.map((r) => r.handler)).toEqual([undefined, undefined]);
    ctx.http.registerRouter({ "GET /a": h });
    ctx.http.registerRouter({ "POST /a": h });
    expect(() => ctx.http.registerRouter({ "GET /a": h })).toThrow(/duplicate/);
    expect(ctx.routes.map((r) => r.path)).toEqual(["/plugins/ctx-test/a", "/plugins/ctx-test/a"]);
    await ctx.close();
  });

  it("db 切到 plugin_<name>（- 换成 _）", async () => {
    const ctx = createExtensionContext(deps, mf({ name: "my-plug" }), {});
    await sql`create schema if not exists plugin_my_plug`.execute(deps.db);
    await sql`create table if not exists plugin_my_plug.t (id int)`.execute(deps.db);
    await expect(ctx.db.selectFrom("t").selectAll().execute()).resolves.toEqual([]);
    await ctx.close();
  });
});

describe("ExtensionHost.migrateOnly", () => {
  it("只跑迁移、不调用 setup；返回每个有迁移的插件", async () => {
    const migrationDb = await startTestPostgres();
    const migrationPool = createDb(migrationDb.url, 1);
    try {
      await prepareHostTestDb(migrationDb.url, ["fixture"]);
      for (const name of ["fixture", "throws"]) {
        await grantDeclaredRevision(migrationPool, await declaredFixtureFacts(fx(name)));
      }
      const r = await ExtensionHost.migrateOnly([fx("fixture"), fx("throws")], {
        [KERNEL_FIXTURE_TRUST]: true,
        dbUrl: migrationDb.url,
        extensionIdentity: testExtensionIdentity(migrationPool, migrationDb.url),
      });
      expect(r.map((x) => x.plugin)).toEqual(["fixture"]);
      expect(r[0]?.schema).toBe("plugin_fixture");
    } finally {
      await migrationPool.destroy();
      await migrationDb.stop();
    }
  });

  it("rechecks the device grant before migrating a configured host service", async () => {
    const root = await mkdtemp(join(tmpdir(), "host-archive-grant-"));
    const archive = join(root, "archive-host.tgz");
    const name = "archive-host";
    const identity = testExtensionIdentity(deps.db, deps.dbUrl);
    try {
      await writeFile(
        archive,
        await pluginTgz({
          manifest: { name },
          extension: {
            manifest: {
              tables: ["items"],
              permissions: { deviceAccess: { services: ["echo"], hostServices: ["echo"] } },
            },
            section: { migrations: "./migrations" },
          },
          files: { "migrations/0001_items.sql": "CREATE TABLE IF NOT EXISTS items (id int);" },
        }),
      );
      const [declared] = await ExtensionHost.inspect([archive], {});
      if (!declared) throw new Error("The archive was not inspected");
      const grant = await grantDeclaredRevision(deps.db, declared.facts, { host: "available" });
      expect(grant.realms).toEqual({ device: ["permissions.deviceaccess.host:echo"] });
      const resolve = identity.resolve.bind(identity);
      const withdraw = async (plugin: string) => {
        const target = await resolve(plugin);
        // Withdraw just the device realm between initial admission and the SQL boundary.
        await sql`UPDATE capybara.extension_revision_grants
          SET disabled_keys = '["execution.full-access:device"]'::jsonb, state = 'partially_revoked'
          WHERE plugin = ${name} AND sha512 = ${grant.revision.sha512}`.execute(deps.db);
        return target;
      };
      const login = vi.spyOn(identity, "resolve").mockImplementationOnce(withdraw);
      const opts = {
        dbUrl: deps.dbUrl,
        extensionIdentity: identity,
        isolationConfigured: true,
        packageCacheDir: join(root, "cache"),
      };
      const db = kernelDb(deps.db);
      const before = await migrationState(db, "plugin_archive_host");
      const calls = vi.mocked(migrate).mock.calls.length;
      await expect(ExtensionHost.migrateOnly([archive], opts)).rejects.toThrow(
        /requires device full access/,
      );
      expect(login).toHaveBeenCalledWith(name);
      expect(await migrationState(db, "plugin_archive_host")).toEqual(before);
      expect(await migrationLocksFree(deps.dbUrl, name, "plugin_archive_host")).toBe(true);
      expect(migrate).toHaveBeenCalledTimes(calls);
      const restore = () =>
        sql`UPDATE capybara.extension_revision_grants
        SET disabled_keys = '[]'::jsonb, state = 'approved'
        WHERE plugin = ${name} AND sha512 = ${grant.revision.sha512}`.execute(deps.db);
      await restore();
      // Startup resolves the login again after activation admission. Withdraw at that boundary.
      const h = host();
      const writeStatus = vi.fn();
      const setup = vi.fn();
      // biome-ignore lint/complexity/useLiteralKeys: supply only the migration settings to this host fixture.
      const base = h["config"].get();
      Object.assign(h, {
        config: {
          extensionFiles: [],
          get: () => ({
            ...base,
            extensionHost: { ...base.extensionHost, isolation: {}, migrationTimeoutSeconds: 60 },
          }),
        },
        dbIdentity: identity,
        writeStatus,
        setup,
      });
      login.mockImplementationOnce(withdraw);
      // biome-ignore lint/complexity/useLiteralKeys: exercise startup after initial permission admission without starting a sandbox.
      await h["activate"]({
        manifest: declared.manifest,
        source: "config",
        sha256: null,
        isolated: { section: declared.facts.section, sha512: grant.revision.sha512, root },
        migrationsDir: join(root, "migrations"),
        set: declared.facts.set,
        decision: { action: "load" },
        fatal: true,
      } as never);
      expect(writeStatus).toHaveBeenCalledWith(
        expect.objectContaining({
          reason: "migration_failed",
          detail: expect.stringContaining("requires device full access"),
        }),
      );
      expect(setup).not.toHaveBeenCalled();
      expect(await migrationState(db, "plugin_archive_host")).toEqual(before);
      expect(await migrationLocksFree(deps.dbUrl, name, "plugin_archive_host")).toBe(true);
      expect(migrate).toHaveBeenCalledTimes(calls);
      await restore();
      expect(await ExtensionHost.migrateOnly([archive], opts)).toMatchObject([
        { plugin: name, applied: ["0001_items.sql"] },
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("runs a configured archive's migrations only as the SQL its reviewed snapshot lists", async () => {
    const root = await mkdtemp(join(tmpdir(), "host-archive-sql-"));
    const archive = join(root, "archive-sql.tgz");
    const opts = {
      dbUrl: deps.dbUrl,
      extensionIdentity: testExtensionIdentity(deps.db, deps.dbUrl),
      packageCacheDir: join(root, "cache"),
    };
    try {
      await writeFile(
        archive,
        await pluginTgz({
          manifest: { name: "archive-sql" },
          extension: { manifest: { tables: ["items"] }, section: { migrations: "./migrations" } },
          files: { "migrations/0001_items.sql": "CREATE TABLE IF NOT EXISTS items (id int);" },
        }),
      );
      // the unpacked cache changes between staging and the migration run
      const [declared] = await ExtensionHost.inspect([archive], {});
      if (!declared) throw new Error("The archive was not inspected");
      await grantDeclaredRevision(deps.db, declared.facts);
      const actual = await vi.importActual<typeof import("../../src/db/migrator.js")>(
        "../../src/db/migrator.js",
      );
      vi.mocked(migrate).mockImplementationOnce(async (url, owner, options) => {
        await writeFile(join(owner.dir, "0002_planted.sql"), "CREATE TABLE stolen (id int);");
        return actual.migrate(url, owner, options);
      });
      await expect(ExtensionHost.migrateOnly([archive], opts)).rejects.toThrow(
        /0002_planted\.sql is not reviewed/,
      );
      const r = await sql<{ n: number }>`select count(*)::int as n from pg_tables
        where schemaname = 'plugin_archive_sql' and tablename in ('items', 'stolen')`.execute(
        deps.db,
      );
      expect(r.rows[0]?.n).toBe(0);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("插件的 secret 不在对象路径叶子上：同样拒绝（不迁移）", async () => {
    await expect(
      ExtensionHost.migrateOnly([fx("fixture2"), fx("secretunion")], {
        [KERNEL_FIXTURE_TRUST]: true,
        dbUrl: deps.dbUrl,
        extensionIdentity: testExtensionIdentity(deps.db, deps.dbUrl),
      }),
    ).rejects.toThrow(
      /plugin secretunion: config\.deployment: secret\(\) at "auth<union#1>\.token"/,
    );
  });

  it("依赖解析失败同样报错（不迁移）", async () => {
    await expect(
      ExtensionHost.migrateOnly([fx("fixture"), fx("fixture")], {
        [KERNEL_FIXTURE_TRUST]: true,
        dbUrl: deps.dbUrl,
        extensionIdentity: testExtensionIdentity(deps.db, deps.dbUrl),
      }),
    ).rejects.toThrow(/more than once/);
  });
});
