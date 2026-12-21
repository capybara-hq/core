import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  type ExtensionContext,
  type ExtensionManifest,
  staticManifestOf,
} from "@capybara-hq/plugin-sdk";
import { startTestPostgres, startTestRedis, type TestContainer } from "@capybara-hq/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { stringify } from "yaml";
import { type ZodTypeAny, z } from "zod";
import { loadConfigWithSources, resolveConfig } from "../../src/config/load.js";
import { extensionConfigSources } from "../../src/config/sources.js";
import { createKeyring, createSecrets } from "../../src/ctx/secrets.js";
import { type KernelSchemaDb, kernelDb } from "../../src/db/kernel-schema.js";
import { migrate } from "../../src/db/migrator.js";
import { createDb } from "../../src/db/pool.js";
import { openExtensionCli } from "../../src/extensions/cli.js";
import {
  DEPLOYMENT_SECRETS_ORG,
  type DeploymentSchemaInfo,
  ExtensionDeploymentConfigService,
} from "../../src/extensions/deployment-config.js";
import { ExtensionHost } from "../../src/extensions/host.js";
import { KERNEL_BUS } from "../../src/infra/tokens.js";
import { KERNEL_MIGRATIONS_DIR } from "../../src/kernel.js";
import { createLogger } from "../../src/log.js";
import { deploycfgProbe } from "../fixtures/plugins/deploycfg/index.js";
import { truncateTables } from "../helpers/db.js";
import { accountsFor } from "../helpers/identity.js";
import { MODEL_FAKE } from "../helpers/model-plugins.js";
import { bootstrapFixture, pluginTgz } from "../helpers/plugin-packages.js";
import {
  createOrgWithProviders,
  PW,
  type Req,
  session,
  startKernel,
  type TestKernel,
  waitFor,
} from "../helpers/runs.js";

const DEPLOYCFG = fileURLToPath(new URL("../fixtures/plugins/deploycfg/index.ts", import.meta.url));
const BADCONFIG = fileURLToPath(new URL("../fixtures/plugins/badconfig/index.ts", import.meta.url));
const ORGLEVELS = fileURLToPath(new URL("../fixtures/plugins/orglevels/index.ts", import.meta.url));
const TOKEN = "tok-Zq8vR3secret-value";
const TOKEN2 = "tok-second-Wm4kP9value";

interface Field {
  path: string;
  secret: boolean;
  hot: boolean;
  source: string;
  readonly: boolean;
  value?: unknown;
  set?: boolean;
  level: "platform" | "override";
}
interface ConfigView {
  plugin: string;
  version: string;
  configurable: boolean;
  fields: Field[];
  schema: Record<string, unknown> | null;
  valid: boolean;
  validated: boolean;
  issues: { path: string; message: string }[];
  orgMustConfigure: string[];
}

describe("配置来源标注（extensionConfigSources / loadConfigWithSources）", () => {
  it("文件里的叶子标 file、Nacos 来源标 nacos；环境变量（逐字段与整段 JSON）覆盖为 env", () => {
    const raw = {
      extensionConfig: {
        a: { x: 1, nested: { y: "f" }, list: [1, 2] },
        b: { z: true },
      },
    };
    const env = {
      CAPYBARA_EXTENSION_CONFIG__A__NESTED__Y: "e",
      CAPYBARA_EXTENSION_CONFIG__C_D__W: "3",
    };
    expect(extensionConfigSources(raw, env, "file")).toEqual({
      a: { x: "file", "nested.y": "env", list: "file" },
      b: { z: "file" },
      "c-d": { w: "env" },
    });
    expect(extensionConfigSources(raw, {}, "nacos").a).toEqual({
      x: "nacos",
      "nested.y": "nacos",
      list: "nacos",
    });
    expect(
      extensionConfigSources(
        {},
        { CAPYBARA_EXTENSION_CONFIG: JSON.stringify({ q: { k: 1 } }) },
        "file",
      ),
    ).toEqual({ q: { k: "env" } });
  });

  it("loadConfigWithSources reads the file, merges env vars and reports the extension config sources", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cap-cfg-src-"));
    try {
      const file = join(dir, "c.yaml");
      await writeFile(
        file,
        stringify({
          db: { url: "postgres://x/y" },
          redis: { url: "redis://x" },
          masterKey: Buffer.alloc(32, 1).toString("base64"),
          extensionConfig: { p: { a: 1, b: 2 } },
        }),
      );
      const { config, extensionConfigSources } = await loadConfigWithSources({
        CAPYBARA_CONFIG_FILE: file,
        CAPYBARA_EXTENSION_CONFIG__P__B: "5",
      });
      expect(config.extensionConfig).toEqual({ p: { a: 1, b: 5 } });
      expect(extensionConfigSources).toEqual({ p: { a: "file", b: "env" } });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("部署级插件配置入 PG（审查重点 5）", () => {
  let pgc: TestContainer;
  let rd: TestContainer;
  let db: KernelSchemaDb;
  let destroyDb: () => Promise<void>;
  let k: TestKernel | undefined;
  /** The kernel's service with a fixed extension schema description (no module for it on this replica). */
  const schemaOverride = (
    schemaOf: () => Promise<DeploymentSchemaInfo | undefined>,
  ): ExtensionDeploymentConfigService =>
    Object.assign(
      Object.create((k as NonNullable<typeof k>).app.get(ExtensionDeploymentConfigService)),
      {
        schemaOf,
      },
    );
  let admin: Req;
  let member: Req;
  const lines: string[] = [];
  /** badconfig as a bootstrap plugin (its required field `port` is not configured). */
  let bootstrap: Awaited<ReturnType<typeof bootstrapFixture>>;
  let extDir: string;

  /** 文件来源（region）与环境变量（poolSize）各占一个字段；endpoint 必填但没配。 */
  async function boot(
    fileCfg: Record<string, unknown>,
    files: NodeJS.ProcessEnv = {},
  ): Promise<TestKernel> {
    const env = {
      ...files,
      CAPYBARA_EXTENSION_CONFIG__DEPLOYCFG__POOL_SIZE: "3",
      CAPYBARA_EXTENSION_CONFIG__DEPLOYCFG__HEADERS__X: "v1",
    };
    const raw = {
      db: { url: pgc.url, poolMax: 5 },
      redis: { url: rd.url },
      masterKey: Buffer.alloc(32, 7).toString("base64"),
      marketplaces: { official: { enabled: false } },
      http: { port: 0 },
      roles: ["api", "worker"],
      extensions: [MODEL_FAKE, DEPLOYCFG, ORGLEVELS],
      extensionPermissions: { autoApprove: true },
      extensionHost: { dir: extDir },
      extensionConfig: { deploycfg: fileCfg },
    };
    const kernel = await startKernel(resolveConfig(raw, env), {
      env,
      logger: createLogger("info", { write: (l) => lines.push(l) }),
      extensionConfigSources: extensionConfigSources(raw, env, "file"),
      // A bootstrap plugin is configured in PG like any other: badconfig's required port is missing
      bootstrap: { dir: bootstrap.dir },
      bootstrapManifest: bootstrap.manifest,
    });
    return kernel;
  }

  const getView = async (req: Req = admin) => {
    const res = await req({ method: "GET", url: "/api/v1/admin/extensions/deploycfg/config" });
    expect(res.statusCode, res.body).toBe(200);
    // 只给插件配置视图：内核配置（masterKey、数据库 / Redis 地址）绝不出现在响应里
    expect(res.body).not.toContain("masterKey");
    expect(res.body).not.toContain(Buffer.alloc(32, 7).toString("base64"));
    expect(res.body).not.toContain(pgc.url);
    expect(res.body).not.toContain(rd.url);
    expect(Object.keys(res.json()).sort()).toEqual(
      [
        "configurable",
        "displayName",
        "fields",
        "issues",
        "orgMustConfigure",
        "plugin",
        "schema",
        "valid",
        "validated",
        "version",
      ].sort(),
    );
    return res.json() as ConfigView;
  };
  const put = (values: Record<string, unknown>, req: Req = admin) =>
    req({ method: "PUT", url: "/api/v1/admin/extensions/deploycfg/config", payload: { values } });
  const field = (v: ConfigView, path: string) => v.fields.find((f) => f.path === path) as Field;
  const live = () => deploycfgProbe().ctx?.config as Record<string, unknown> | undefined;

  beforeAll(async () => {
    [pgc, rd] = await Promise.all([startTestPostgres(), startTestRedis()]);
    await migrate(pgc.url, { schema: "capybara", dir: KERNEL_MIGRATIONS_DIR });
    const raw = createDb(pgc.url, 3);
    db = kernelDb(raw);
    destroyDb = () => raw.destroy();
    extDir = await mkdtemp(join(tmpdir(), "kernel-deploycfg-ext-"));
    const { stripTypeScriptTypes } = await import("node:module");
    const mod = (await import(BADCONFIG)) as { default: ExtensionManifest };
    bootstrap = await bootstrapFixture([
      {
        bytes: await pluginTgz({
          manifest: { name: "badconfig", version: "0.1.0" },
          packageName: "@test/plugin-badconfig",
          extension: {
            manifest: staticManifestOf(mod.default) as unknown as Record<string, unknown>,
            entry: stripTypeScriptTypes(await readFile(BADCONFIG, "utf8"), { mode: "strip" }),
          },
        }),
      },
    ]);
    await truncateTables(
      db,
      "capybara.extension_deployment_configs, capybara.secrets, capybara.audit_events, capybara.sessions, capybara.local_passwords, capybara.identities, capybara.accounts",
    );
    const accounts = accountsFor(db);
    await accounts.createLocal({
      login: "root",
      password: PW,
      displayName: "R",
      superAdmin: true,
    });
    await accounts.createLocal({ login: "mem", password: PW, displayName: "M" });
    k = await boot({ region: "eu-file", mode: "auto" });
    admin = await session(k, "root");
    member = await session(k, "mem");
  });

  afterAll(async () => {
    await k?.close();
    await destroyDb?.();
    await bootstrap?.cleanup();
    if (extDir) await rm(extDir, { recursive: true, force: true });
    await Promise.all([pgc?.stop(), rd?.stop()]);
  });

  it("必填字段缺失：内核照常启动，插件待配置（pending / config），没有 setup", async () => {
    expect(deploycfgProbe().setups).toBe(0);
    const res = await admin({ method: "GET", url: "/api/v1/admin/extensions/deploycfg" });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({ status: "pending_config", configValid: false });
    const rows = await db
      .selectFrom("extension_replica_status")
      .selectAll()
      .where("plugin", "=", "deploycfg")
      .execute();
    expect(rows.map((r) => [r.state, r.reason])).toEqual([["pending", "config"]]);
  });

  it("非超级管理员 GET / PUT 403", async () => {
    expect(
      (await member({ method: "GET", url: "/api/v1/admin/extensions/deploycfg/config" }))
        .statusCode,
    ).toBe(403);
    expect((await put({ endpoint: "x" }, member)).statusCode).toBe(403);
    expect(
      (await admin({ method: "GET", url: "/api/v1/admin/extensions/nope/config" })).statusCode,
    ).toBe(404);
    // 守卫之后被撤销的超级管理员：事务里锁内复核（直接调服务，绕过守卫）
    const mem = await db
      .selectFrom("accounts")
      .select("id")
      .where("display_name", "=", "M")
      .executeTakeFirstOrThrow();
    await expect(
      k?.app
        .get(ExtensionDeploymentConfigService)
        .put("deploycfg", { endpoint: "https://x" }, mem.id),
    ).rejects.toMatchObject({ code: "forbidden" });
    expect(await db.selectFrom("extension_deployment_configs").selectAll().execute()).toEqual([]);
  });

  it("来源标注：文件 / 环境变量只读并显示来源，其余为默认值或未设置", async () => {
    const v = await getView();
    expect(v).toMatchObject({
      plugin: "deploycfg",
      version: "0.1.0",
      configurable: true,
      valid: false,
    });
    expect(v.issues.map((i) => i.path)).toEqual(["endpoint"]);
    expect(v.schema).toMatchObject({ type: "object" });
    expect(field(v, "region")).toMatchObject({ source: "file", readonly: true, value: "eu-file" });
    expect(field(v, "poolSize")).toMatchObject({ source: "env", readonly: true, value: 3 });
    expect(field(v, "greeting")).toMatchObject({
      source: "default",
      readonly: false,
      hot: true,
      value: "hi",
    });
    expect(field(v, "limits.burst")).toMatchObject({ source: "default", hot: true, value: 5 });
    expect(field(v, "endpoint")).toMatchObject({ source: "unset", readonly: false, hot: false });
    expect(field(v, "endpoint").value).toBeUndefined();
    expect(field(v, "token")).toEqual({
      path: "token",
      secret: true,
      level: "platform",
      hot: false,
      source: "unset",
      readonly: false,
      set: false,
    });
  });

  it("PUT of a read-only field (file / env) -> 409 extension.config_readonly; unknown field or invalid value -> 400 without echoing values", async () => {
    for (const values of [
      { region: "us" },
      { poolSize: 9 },
      { endpoint: "https://a", region: null },
    ]) {
      const res = await put(values);
      expect(res.statusCode, res.body).toBe(409);
      expect(res.json().error.code).toBe("extension.config_readonly");
    }
    const unknown = await put({ nope: 1 });
    expect(unknown.statusCode, unknown.body).toBe(400);
    expect(unknown.json().error.code).toBe("extension.config_invalid");
    const bad = await put({ endpoint: "https://a", "limits.burst": "not-a-number-xyz" });
    expect(bad.statusCode, bad.body).toBe(400);
    expect(bad.json().error.code).toBe("extension.config_invalid");
    expect(bad.body).not.toContain("not-a-number-xyz");
    expect(bad.json().error.details).toEqual([
      { path: "limits.burst", segments: ["limits", "burst"], message: expect.any(String) },
    ]);
    // 什么都没写
    expect(await db.selectFrom("extension_deployment_configs").selectAll().execute()).toEqual([]);
  });

  it("a section save leaves a missing required field it did not touch: saved, the extension stays pending and is never set up", async () => {
    // endpoint (required) is unset; this save touches only limits.burst
    const res = await put({ "limits.burst": 7 });
    expect(res.statusCode, res.body).toBe(200);
    const v = res.json() as ConfigView;
    expect(v.valid).toBe(false);
    expect(v.issues.map((i) => i.path)).toEqual(["endpoint"]);
    expect(field(v, "limits.burst")).toMatchObject({ source: "db", value: 7 });
    const ext = await admin({ method: "GET", url: "/api/v1/admin/extensions/deploycfg" });
    expect(ext.json()).toMatchObject({ status: "pending_config", configValid: false });
    expect(deploycfgProbe().setups).toBe(0);
    // a sent value is still validated: an invalid one fails, and so does clearing a required one
    const bad = await put({ "limits.burst": "not-a-number-xyz" });
    expect(bad.statusCode, bad.body).toBe(400);
    expect(bad.json().error.details.map((d: { path: string }) => d.path)).toEqual(["limits.burst"]);
    const cleared = await put({ endpoint: null });
    expect(cleared.statusCode, cleared.body).toBe(400);
    expect(cleared.json().error.details.map((d: { path: string }) => d.path)).toEqual(["endpoint"]);
    // back to nothing stored, as the next test expects
    await db.deleteFrom("extension_deployment_configs").execute();
    await db
      .deleteFrom("audit_events")
      .where("action", "=", "extension.deployment_config_updated")
      .execute();
  });

  describe("section saves against a fixed schema (no module on this replica)", () => {
    const rootId = async () =>
      (
        await db
          .selectFrom("accounts")
          .select("id")
          .where("display_name", "=", "R")
          .executeTakeFirstOrThrow()
      ).id;
    const service = (schema: ZodTypeAny, fields: string[]) =>
      schemaOverride(async () => ({
        version: "1.0.0",
        schema,
        fields: fields.map((path) => ({ path, secret: false, hot: false })),
      }));
    const refused = async (p: Promise<unknown>): Promise<string[]> => {
      const err = (await p.then(
        () => undefined,
        (e: unknown) => e,
      )) as { code?: string; details?: { path: string }[] } | undefined;
      expect(err?.code).toBe("extension.config_invalid");
      return (err?.details ?? []).map((d) => d.path);
    };
    const cleanup = async (plugins: string[]) => {
      await db.deleteFrom("extension_deployment_configs").where("plugin", "in", plugins).execute();
      await db.deleteFrom("audit_events").where("target", "in", plugins).execute();
    };
    const stored = async (plugin: string) =>
      (
        await db
          .selectFrom("extension_deployment_configs")
          .select("config")
          .where("plugin", "=", plugin)
          .executeTakeFirst()
      )?.config;
    afterAll(() => cleanup(["loadedx", "pendingx", "refinex", "pipex"]));
    const OAUTH = z.object({
      endpoint: z.string(),
      oauth: z.object({ clientId: z.string(), clientSecret: z.string() }).optional(),
    });
    const OAUTH_FIELDS = ["endpoint", "oauth.clientId", "oauth.clientSecret"];

    it("a config that parses never becomes unparseable: a partial optional object is refused", async () => {
      const svc = service(OAUTH, OAUTH_FIELDS);
      const actor = await rootId();
      await svc.put("loadedx", { endpoint: "https://e.example" }, actor);
      expect(await stored("loadedx")).toEqual({ endpoint: "https://e.example" });
      expect(await refused(svc.put("loadedx", { "oauth.clientId": "c1" }, actor))).toEqual([
        "oauth.clientSecret",
      ]);
      await cleanup(["loadedx"]);
    });

    it("a pending extension's section save still succeeds while another value stays missing", async () => {
      const svc = service(OAUTH, OAUTH_FIELDS);
      const actor = await rootId();
      // endpoint was missing before and is still: the oauth section saves
      await svc.put("pendingx", { "oauth.clientId": "c1", "oauth.clientSecret": "s" }, actor);
      expect(await stored("pendingx")).toEqual({ oauth: { clientId: "c1", clientSecret: "s" } });
      // a value missing only because of this save is still its error
      await cleanup(["pendingx"]);
      expect(await refused(svc.put("pendingx", { "oauth.clientId": "c1" }, actor))).toEqual([
        "oauth.clientSecret",
      ]);
      await cleanup(["pendingx"]);
    });

    it("a refinement over an incomplete object is checked once the object is complete (zod 4)", async () => {
      const schema = z
        .object({ endpoint: z.string(), a: z.number(), b: z.number() })
        .refine((x) => x.a < x.b, { path: ["b"] });
      const svc = service(schema, ["endpoint", "a", "b"]);
      const actor = await rootId();
      // endpoint is missing: zod skips the object's refinement, so a >= b is not reported yet
      await svc.put("refinex", { a: 5, b: 1 }, actor);
      expect(await stored("refinex")).toEqual({ a: 5, b: 1 });
      // once complete, the refinement runs and refuses the save that completes it
      expect(await refused(svc.put("refinex", { endpoint: "https://e.example" }, actor))).toEqual([
        "b",
      ]);
      await cleanup(["refinex"]);
    });

    it("a pipe or transform root filters nothing: an invalid sent value is never read as missing", async () => {
      const schema = z
        .object({ a: z.string() })
        .transform((x) => ({ b: x.a }))
        .pipe(z.object({ b: z.string().url() }));
      const svc = service(schema, ["a"]);
      const actor = await rootId();
      expect(await refused(svc.put("pipex", { a: "not a url" }, actor))).toEqual(["b"]);
      expect(
        await db
          .selectFrom("extension_deployment_configs")
          .where("plugin", "=", "pipex")
          .selectAll()
          .execute(),
      ).toEqual([]);
      await cleanup(["pipex"]);
    });
  });

  it("补上必填字段后不重启即加载；密钥只存 secrets（_deployment），响应、审计与日志里都没有值", async () => {
    const res = await put({ endpoint: "https://one.example", token: TOKEN });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.body).not.toContain(TOKEN);
    const v = res.json() as ConfigView;
    expect(v.valid).toBe(true);
    expect(field(v, "endpoint")).toMatchObject({
      source: "db",
      readonly: false,
      value: "https://one.example",
    });
    expect(field(v, "token")).toEqual({
      path: "token",
      secret: true,
      level: "platform",
      hot: false,
      source: "db",
      readonly: false,
      set: true,
    });

    await waitFor(async () => deploycfgProbe().setups === 1, 10_000, "deploycfg loaded");
    expect(live()).toMatchObject({
      endpoint: "https://one.example",
      region: "eu-file",
      poolSize: 3,
      token: TOKEN,
    });
    await waitFor(async () => {
      const r = await admin({ method: "GET", url: "/api/v1/admin/extensions/deploycfg" });
      return r.json().status === "enabled";
    });

    const row = await db
      .selectFrom("extension_deployment_configs")
      .selectAll()
      .where("plugin", "=", "deploycfg")
      .executeTakeFirstOrThrow();
    expect(row.config).toEqual({ endpoint: "https://one.example" });
    const secretRows = await db
      .selectFrom("secrets")
      .select(["namespace", "org_id", "key"])
      .execute();
    expect(secretRows).toEqual([
      {
        namespace: "kernel",
        org_id: DEPLOYMENT_SECRETS_ORG,
        key: "plugin-deployment-config:deploycfg:token",
      },
    ]);
    expect(DEPLOYMENT_SECRETS_ORG).toBe("_deployment");
    const audits = await db
      .selectFrom("audit_events")
      .selectAll()
      .where("action", "=", "extension.deployment_config_updated")
      .execute();
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ target: "deploycfg" });
    expect(audits[0]?.detail).toEqual({ changedPaths: ["endpoint", "token"] });
    expect(JSON.stringify(audits)).not.toContain(TOKEN);

    // GET 同样不回显；插件 setup 时把密钥写进日志：日志已打码
    expect(JSON.stringify(await getView())).not.toContain(TOKEN);
    expect(lines.some((l) => l.includes("deploycfg setup"))).toBe(true);
    expect(lines.join("\n")).not.toContain(TOKEN);
  });

  it("hot 字段：就地替换，ctx.config 读到新值，不重新 setup", async () => {
    const before = deploycfgProbe().setups;
    const ctx = deploycfgProbe().ctx;
    const res = await put({ greeting: "hello", "limits.burst": 9 });
    expect(res.statusCode, res.body).toBe(200);
    await waitFor(async () => live()?.greeting === "hello", 10_000, "hot greeting");
    expect(live()).toMatchObject({ limits: { burst: 9 }, endpoint: "https://one.example" });
    expect(deploycfgProbe().setups).toBe(before);
    expect(deploycfgProbe().ctx).toBe(ctx);
  });

  it("非 hot 字段：重新加载实例（setup 次数 +1），新实例读到新值；密钥缺省保留、null 清除", async () => {
    const before = deploycfgProbe().setups;
    const res = await put({ endpoint: "https://two.example" });
    expect(res.statusCode, res.body).toBe(200);
    await waitFor(async () => deploycfgProbe().setups === before + 1, 10_000, "reload");
    expect(live()).toMatchObject({
      endpoint: "https://two.example",
      greeting: "hello",
      token: TOKEN,
    });

    const cleared = await put({ token: null, greeting: null });
    expect(cleared.statusCode, cleared.body).toBe(200);
    const v = cleared.json() as ConfigView;
    expect(field(v, "token")).toMatchObject({ source: "unset", set: false });
    expect(field(v, "greeting")).toMatchObject({ source: "default", value: "hi" });
    await waitFor(async () => live()?.token === undefined, 10_000, "token cleared");
    expect(await db.selectFrom("secrets").selectAll().execute()).toEqual([]);

    const again = await put({ token: TOKEN2 });
    expect(again.statusCode).toBe(200);
    expect(again.body).not.toContain(TOKEN2);
    await waitFor(async () => live()?.token === TOKEN2, 10_000, "token set again");
    expect(lines.join("\n")).not.toContain(TOKEN2);
  });

  it("非 hot 改动重新加载失败：旧实例与旧加载参数保留；PG 改回后 unchanged，reload 不用失败的配置", async () => {
    const ctx = deploycfgProbe().ctx;
    const before = deploycfgProbe().setups;
    const res = await put({ failSetup: true });
    expect(res.statusCode, res.body).toBe(200);
    expect(deploycfgProbe().ctx).toBe(ctx);
    expect(live()?.failSetup).toBe(false);
    const back = await put({ failSetup: null });
    expect(back.statusCode, back.body).toBe(200);
    expect(await k?.app.get(ExtensionHost).applyDeploymentConfig("deploycfg")).toBe("unchanged");
    // 加载参数若还是失败的那份，这里会抛 setup failed
    await k?.app.get(ExtensionHost).reload("deploycfg");
    expect(deploycfgProbe().setups).toBe(before + 1);
    expect(live()?.failSetup).toBe(false);
  });

  it("只读字段等于默认值仍标来源；数组 / record 字段：环境变量给了 record 的键 → 整个字段只读，数组可在后台改", async () => {
    let v = await getView();
    expect(field(v, "mode")).toMatchObject({ source: "file", readonly: true, value: "auto" });
    expect(field(v, "headers")).toMatchObject({
      source: "env",
      readonly: true,
      value: { x: "v1" },
    });
    expect(field(v, "tags")).toMatchObject({ source: "default", readonly: false, value: [] });
    expect((await put({ mode: "auto" })).statusCode).toBe(409);
    expect((await put({ headers: { y: "2" } })).statusCode).toBe(409);
    const res = await put({ tags: ["a", "b"] });
    expect(res.statusCode, res.body).toBe(200);
    v = res.json() as ConfigView;
    expect(field(v, "tags")).toMatchObject({ source: "db", value: ["a", "b"] });
    await waitFor(async () => (live()?.tags as string[] | undefined)?.length === 2, 10_000, "tags");
    expect(live()?.headers).toEqual({ x: "v1" });
  });

  it("本副本拿不到模块（静态清单）：validated false、schema null", async () => {
    const svc = schemaOverride(async () => ({
      version: "1.0.0",
      fields: [{ path: "a", secret: false, hot: false }],
    }));
    expect(await svc.view("static-only")).toMatchObject({
      validated: false,
      valid: true,
      schema: null,
    });
    expect((await getView()).validated).toBe(true);
  });

  it("secrets 里留着当前 schema 已不是密钥（或已删掉）的字段：不并入生效配置与视图", async () => {
    const { z } = await import("zod");
    const { secret } = await import("@capybara-hq/plugin-sdk");
    const keyring = createKeyring(Buffer.alloc(32, 7), []);
    // 旧版本里 a 是密钥、gone 也是；新版本 a 不再是密钥、gone 删掉了，b 仍是密钥
    const secrets = createSecrets(db, keyring, "kernel");
    for (const [path, v] of [
      ["a", "old-secret-a-value"],
      ["gone", "old-secret-gone"],
      ["b", "still-secret-b"],
    ] as const) {
      await secrets.set(
        DEPLOYMENT_SECRETS_ORG,
        `plugin-deployment-config:stale:${path}`,
        JSON.stringify(v),
      );
    }
    const schema = z.object({ a: z.string().optional(), b: secret(z.string()).optional() });
    const svc = schemaOverride(async () => ({
      version: "2.0.0",
      schema,
      fields: [
        { path: "a", secret: false, hot: false },
        { path: "b", secret: true, hot: false },
      ],
    }));
    expect(await svc.effective("stale", undefined, schema)).toEqual({ b: "still-secret-b" });
    const v = await svc.view("stale");
    expect(JSON.stringify(v)).not.toContain("old-secret");
    expect(v.fields.find((f) => f.path === "b")).toMatchObject({ set: true });
  });

  it("a secret field whose only value is its schema default reads as not set", async () => {
    // e.g. openai-compatible's `apiKeys: secret(record).default({})`: the default is no secret
    const { z } = await import("zod");
    const { secret } = await import("@capybara-hq/plugin-sdk");
    const schema = z.object({ keys: secret(z.record(z.string(), z.string())).default({}) });
    const svc = schemaOverride(async () => ({
      version: "1.0.0",
      schema,
      fields: [{ path: "keys", secret: true, hot: false }],
    }));
    const v = await svc.view("defaultsecret");
    expect(v.fields.find((f) => f.path === "keys")).toMatchObject({
      source: "default",
      set: false,
    });
  });

  it("引导插件同样可以在 PG 里配：待配置 → 保存后不重启即加载", async () => {
    const before = await admin({ method: "GET", url: "/api/v1/admin/extensions/badconfig" });
    expect(before.json()).toMatchObject({
      source: "install",
      installSource: "bootstrap",
      status: "pending_config",
    });
    expect(k?.app.get(ExtensionHost).current("badconfig")).toBeUndefined();
    const res = await admin({
      method: "PUT",
      url: "/api/v1/admin/extensions/badconfig/config",
      payload: { values: { port: 8080 } },
    });
    expect(res.statusCode, res.body).toBe(200);
    await waitFor(
      async () => k?.app.get(ExtensionHost).current("badconfig"),
      10_000,
      "bootstrap plugin loaded",
    );
    expect(k?.app.get(ExtensionHost).current("badconfig")?.config).toEqual({ port: 8080 });
    const after = await admin({ method: "GET", url: "/api/v1/admin/extensions/badconfig" });
    expect(after.json()).toMatchObject({ status: "enabled", configValid: true });
  });

  it("丢了 plugin-deployment-config 消息：周期 reconcile 兜底重读（hot 字段就地替换）", async () => {
    const before = deploycfgProbe().setups;
    // 直接改 PG、不发布 plugin-deployment-config
    await db
      .updateTable("extension_deployment_configs")
      .set({
        config: JSON.stringify({
          endpoint: "https://two.example",
          tags: ["a", "b"],
          greeting: "from-pg",
        }),
      })
      .where("plugin", "=", "deploycfg")
      .execute();
    await k?.app.get<ExtensionContext["bus"]>(KERNEL_BUS).publish("plugins.reconcile", {});
    await waitFor(async () => live()?.greeting === "from-pg", 10_000, "periodic picks it up");
    expect(deploycfgProbe().setups).toBe(before);
  });

  it("org levels: the platform may leave overridable fields empty; the extension loads and the view tags levels", async () => {
    const url = "/api/v1/admin/extensions/orglevels/config";
    const putOrg = (values: Record<string, unknown>) =>
      admin({ method: "PUT", url, payload: { values } });
    // platform-only fields stay required to load: a save that leaves host empty is stored, but
    // the extension stays pending configuration until host is given
    const missingHost = await putOrg({ limit: 7 });
    expect(missingHost.statusCode, missingHost.body).toBe(200);
    expect(missingHost.json()).toMatchObject({ valid: false });
    expect(missingHost.json().issues.map((d: { path: string }) => d.path)).toEqual(["host"]);
    expect(k?.app.get(ExtensionHost).current("orglevels")).toBeUndefined();
    const pending = await admin({ method: "GET", url: "/api/v1/admin/extensions/orglevels" });
    expect(pending.json()).toMatchObject({ status: "pending_config", configValid: false });

    const saved = await putOrg({ host: "h" });
    expect(saved.statusCode, saved.body).toBe(200);
    await waitFor(
      async () => k?.app.get(ExtensionHost).current("orglevels"),
      10_000,
      "orglevels loaded",
    );
    // ctx.config is the relaxed parse: the overridable fields are absent
    expect(k?.app.get(ExtensionHost).current("orglevels")?.config).toEqual({ host: "h", limit: 7 });
    await waitFor(async () => {
      const r = await admin({ method: "GET", url: "/api/v1/admin/extensions/orglevels" });
      return r.json().status === "enabled";
    });
    const status = await admin({ method: "GET", url: "/api/v1/admin/extensions/orglevels" });
    expect(status.json()).toMatchObject({ status: "enabled", configValid: true });
    // fed by EffectiveConfigs.countNeedingConfig (the count itself is Task 5's)
    expect(typeof status.json().orgsNeedingConfig).toBe("number");

    const res = await admin({ method: "GET", url });
    expect(res.statusCode, res.body).toBe(200);
    const v = res.json() as ConfigView;
    expect(v).toMatchObject({ valid: true, issues: [], orgMustConfigure: ["baseUrl", "apiKey"] });
    expect(Object.fromEntries(v.fields.map((f) => [f.path, f.level]))).toEqual({
      host: "platform",
      limit: "override",
      baseUrl: "override",
      apiKey: "override",
      "oauth.clientId": "override",
      "oauth.clientSecret": "override",
    });
    expect(field(v, "host")).toMatchObject({ level: "platform" });

    // with every overridable field set, orgs have nothing they must configure
    const full = await admin({
      method: "PUT",
      url,
      payload: { values: { baseUrl: "https://p.example", apiKey: "pk-orglevels" } },
    });
    expect(full.statusCode, full.body).toBe(200);
    expect(full.json()).toMatchObject({ valid: true, orgMustConfigure: [] });
    const after = await admin({ method: "GET", url: "/api/v1/admin/extensions/orglevels" });
    expect(after.json()).not.toHaveProperty("orgsNeedingConfig");
  });

  it("DELETE config: a non-super-admin gets 403; unknown extension 404", async () => {
    const del = (name: string, req: Req) =>
      req({ method: "DELETE", url: `/api/v1/admin/extensions/${name}/config` });
    expect((await del("deploycfg", member)).statusCode).toBe(403);
    expect((await del("nope", admin)).statusCode).toBe(404);
    expect(
      await db
        .selectFrom("extension_deployment_configs")
        .select("plugin")
        .where("plugin", "=", "deploycfg")
        .executeTakeFirst(),
    ).toBeDefined();
  });

  it("DELETE config clears stored values and secrets, audits, and a config-declared extension goes pending until configured again", async () => {
    const host = k?.app.get(ExtensionHost);
    expect(host?.current("deploycfg")).toBeDefined();
    expect(live()?.token).toBe(TOKEN2);
    const res = await admin({ method: "DELETE", url: "/api/v1/admin/extensions/deploycfg/config" });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.body).not.toContain(TOKEN2);
    const v = res.json() as ConfigView;
    expect(v.valid).toBe(false);
    expect(v.fields.filter((f) => f.source === "db")).toEqual([]);
    expect(field(v, "token")).toMatchObject({ source: "unset", set: false });
    expect(field(v, "endpoint")).toMatchObject({ source: "unset" });
    // startup-config fields stay in effect and read-only
    expect(field(v, "region")).toMatchObject({ source: "file", readonly: true, value: "eu-file" });
    expect(field(v, "poolSize")).toMatchObject({ source: "env", readonly: true, value: 3 });
    const got = await getView();
    expect(got.fields.filter((f) => f.source === "db")).toEqual([]);

    expect(
      await db
        .selectFrom("extension_deployment_configs")
        .selectAll()
        .where("plugin", "=", "deploycfg")
        .execute(),
    ).toEqual([]);
    const secretRows = await db
      .selectFrom("secrets")
      .select("key")
      .where("key", "like", "plugin-deployment-config:deploycfg:%")
      .execute();
    expect(secretRows).toEqual([]);
    const audits = await db
      .selectFrom("audit_events")
      .selectAll()
      .where("action", "=", "extension.config_cleared")
      .execute();
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ target: "deploycfg" });
    expect(audits[0]?.detail).toEqual({ clearedPaths: ["endpoint", "greeting", "tags", "token"] });
    expect(JSON.stringify(audits)).not.toContain(TOKEN2);

    // unloaded and pending configuration, without a restart
    expect(host?.current("deploycfg")).toBeUndefined();
    const status = await admin({ method: "GET", url: "/api/v1/admin/extensions/deploycfg" });
    expect(status.json()).toMatchObject({ status: "pending_config", configValid: false });

    // clearing again changes nothing (no second audit)
    const again = await admin({
      method: "DELETE",
      url: "/api/v1/admin/extensions/deploycfg/config",
    });
    expect(again.statusCode, again.body).toBe(200);
    expect(
      await db
        .selectFrom("audit_events")
        .selectAll()
        .where("action", "=", "extension.config_cleared")
        .execute(),
    ).toHaveLength(1);

    // configured again: it loads without a restart
    const before = deploycfgProbe().setups;
    const saved = await put({ endpoint: "https://two.example", token: TOKEN2 });
    expect(saved.statusCode, saved.body).toBe(200);
    await waitFor(async () => deploycfgProbe().setups === before + 1, 10_000, "loaded again");
    expect(host?.current("deploycfg")).toBeDefined();
    expect(live()).toMatchObject({ endpoint: "https://two.example", token: TOKEN2 });
  });

  it("DELETE config of an install record (bootstrap plugin) unloads it to pending configuration", async () => {
    const host = k?.app.get(ExtensionHost);
    expect(host?.current("badconfig")).toBeDefined();
    const res = await admin({ method: "DELETE", url: "/api/v1/admin/extensions/badconfig/config" });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({ valid: false });
    expect(host?.current("badconfig")).toBeUndefined();
    await waitFor(async () => {
      const r = await admin({ method: "GET", url: "/api/v1/admin/extensions/badconfig" });
      return r.json().status === "pending_config";
    });
    // a reconcile keeps it pending (the config is still missing)
    await k?.app.get<ExtensionContext["bus"]>(KERNEL_BUS).publish("plugins.reconcile", {});
    // nothing-happened window: a reconcile that reloaded the plugin would load it here
    await new Promise((r) => setTimeout(r, 300));
    expect(host?.current("badconfig")).toBeUndefined();
  });

  it("文件后来加了 PG 里已有的字段：以文件为准并显示为只读；PUT 该字段 409", async () => {
    await k?.close();
    k = undefined;
    k = await boot({ region: "eu-file", mode: "auto", endpoint: "https://file.example" });
    admin = await session(k, "root");
    const v = await getView();
    expect(field(v, "endpoint")).toMatchObject({
      source: "file",
      readonly: true,
      value: "https://file.example",
    });
    // PG 里那份仍在，只是被文件盖住
    const row = await db
      .selectFrom("extension_deployment_configs")
      .select("config")
      .where("plugin", "=", "deploycfg")
      .executeTakeFirstOrThrow();
    expect(row.config).toMatchObject({ endpoint: "https://two.example" });
    await waitFor(async () => live()?.endpoint === "https://file.example", 10_000, "file wins");
    expect(live()?.token).toBe(TOKEN2);
    const res = await put({ endpoint: "https://three.example" });
    expect(res.statusCode, res.body).toBe(409);
    expect(res.json().error.code).toBe("extension.config_readonly");
  });

  it("keeps the file restriction when the CLI receives only resolved config and no deployment schema", async () => {
    const dir = await mkdtemp(join(tmpdir(), "deployment-cli-"));
    try {
      const path = join(dir, "secret");
      await writeFile(path, "hidden-value");
      const config = resolveConfig(
        {
          db: { url: pgc.url },
          redis: { url: rd.url },
          masterKey: Buffer.alloc(32, 7).toString("base64"),
        },
        { CAPYBARA_EXTENSION_CONFIG__DEMO__TOKEN_FILE: path },
      );
      await rm(path);
      const cli = await openExtensionCli(config, createLogger("error", { write: () => {} }));
      try {
        expect(await cli.deploymentConfigOf("demo", undefined)).toMatchObject({
          ok: false,
          issues: [
            { path: "token", message: expect.stringContaining("extensionConfig.demo.token") },
          ],
        });
      } finally {
        await cli.close();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("passes file strings to the extension without echoing them in config, audit or logs", async () => {
    await k?.close();
    k = undefined;
    const token = "file-token-123456";
    const dir = await mkdtemp(join(tmpdir(), "deployment-files-"));
    try {
      await writeFile(join(dir, "token"), token + "\n");
      k = await boot(
        { endpoint: "https://file.example" },
        {
          CAPYBARA_EXTENSION_CONFIG__DEPLOYCFG__TOKEN_FILE: join(dir, "token"),
        },
      );
      admin = await session(k, "root");
      await waitFor(async () => live()?.token === token, 10_000, "extension file configuration");
      const view = await getView();
      const audits = await db
        .selectFrom("audit_events")
        .selectAll()
        .where("action", "=", "extension.deployment_config_updated")
        .execute();
      expect(JSON.stringify(view)).not.toContain(token);
      expect(JSON.stringify(audits)).not.toContain(token);
      expect(lines.join("\n")).not.toContain(token);
      expect(field(view, "token")).toMatchObject({ source: "env", readonly: true, set: true });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it.each(["region", "unknown"])(
    "refuses file input for %s before setup without echoing the value",
    async (path) => {
      await k?.close();
      k = undefined;
      const setups = deploycfgProbe().setups;
      const value = "file-not-for-public-field";
      const dir = await mkdtemp(join(tmpdir(), "deployment-files-"));
      try {
        const file = join(dir, "value");
        await writeFile(file, value);
        k = await boot(
          { endpoint: "https://file.example" },
          {
            [`CAPYBARA_EXTENSION_CONFIG__DEPLOYCFG__${path.toUpperCase()}_FILE`]: file,
          },
        );
        admin = await session(k, "root");
        expect(deploycfgProbe().setups).toBe(setups);
        expect(k.app.get(ExtensionHost).current("deploycfg")).toBeUndefined();
        const view = await getView();
        expect(JSON.stringify(view)).not.toContain(value);
        expect(lines.join("\n")).not.toContain(value);
        const message = `extensionConfig.deploycfg.${path} is supplied from a file but is not a secret field. Set it in configuration instead.`;
        expect(view).toMatchObject({ valid: false, issues: [{ path, message }] });
        const row = await db
          .selectFrom("extension_replica_status")
          .select(["state", "reason", "detail"])
          .where("plugin", "=", "deploycfg")
          .executeTakeFirstOrThrow();
        expect(row).toMatchObject({ state: "pending", reason: "config", detail: message });
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  );
});

const DEP_A = fileURLToPath(new URL("../fixtures/plugins/dep-a/index.ts", import.meta.url));
const CFG_DEPENDENT = fileURLToPath(
  new URL("../fixtures/plugins/cfg-dependent/index.ts", import.meta.url),
);
const BADHINTS = fileURLToPath(new URL("../fixtures/plugins/badhints/index.ts", import.meta.url));
const THROWHINTS = fileURLToPath(
  new URL("../fixtures/plugins/throwhints/index.ts", import.meta.url),
);
const CHAN_THROWHINTS = fileURLToPath(
  new URL("../fixtures/plugins/chan-throwhints/index.ts", import.meta.url),
);

type HintSchema = { properties: Record<string, Record<string, unknown>>; "x-ui"?: unknown };

/** One kernel for the dependency fixtures and the config UI hint fixtures; each inner block reads only its own. */
describe("deployment config on a kernel with dependency and config UI hint fixtures", () => {
  let pgc: TestContainer;
  let rd: TestContainer;
  let db: KernelSchemaDb;
  let destroyDb: () => Promise<void>;
  let k: TestKernel;
  let admin: Req;
  let extDir: string;
  const logs: Record<string, unknown>[] = [];

  beforeAll(async () => {
    [pgc, rd] = await Promise.all([startTestPostgres(), startTestRedis()]);
    await migrate(pgc.url, { schema: "capybara", dir: KERNEL_MIGRATIONS_DIR });
    const raw = createDb(pgc.url, 3);
    db = kernelDb(raw);
    destroyDb = () => raw.destroy();
    extDir = await mkdtemp(join(tmpdir(), "kernel-cfgdep-ext-"));
    await accountsFor(db).createLocal({
      login: "root",
      password: PW,
      displayName: "R",
      superAdmin: true,
    });
    k = await startKernel(
      resolveConfig(
        {
          db: { url: pgc.url, poolMax: 5 },
          redis: { url: rd.url },
          masterKey: Buffer.alloc(32, 7).toString("base64"),
          marketplaces: { official: { enabled: false } },
          http: { port: 0 },
          roles: ["api", "worker"],
          extensions: [MODEL_FAKE, DEP_A, CFG_DEPENDENT, BADHINTS, THROWHINTS, CHAN_THROWHINTS],
          extensionPermissions: { autoApprove: true },
          extensionHost: { dir: extDir },
        },
        {},
      ),
      {
        logger: createLogger("info", {
          write: (l) => {
            try {
              logs.push(JSON.parse(l) as Record<string, unknown>);
            } catch {}
          },
        }),
      },
    );
    admin = await session(k, "root");
  });

  afterAll(async () => {
    await k?.close();
    await destroyDb?.();
    if (extDir) await rm(extDir, { recursive: true, force: true });
    await Promise.all([pgc?.stop(), rd?.stop()]);
  });

  describe("an extension unloaded for a dependency comes back on the config stored now", () => {
    const url = "/api/v1/admin/extensions/cfg-dependent/config";
    const put = (values: Record<string, unknown>) =>
      admin({ method: "PUT", url, payload: { values } });
    const host = () => k.app.get(ExtensionHost);
    const status = async () =>
      (await admin({ method: "GET", url: "/api/v1/admin/extensions/cfg-dependent" })).json() as {
        status: string;
      };

    /** Configures cfg-dependent, then unloads dep-a: cfg-dependent goes with it (dependency). */
    async function loadThenLoseProvider(values: Record<string, unknown>): Promise<void> {
      const saved = await put(values);
      expect(saved.statusCode, saved.body).toBe(200);
      await waitFor(async () => host().current("cfg-dependent") !== undefined, 10_000, "loaded");
      expect(host().current("cfg-dependent")?.config).toEqual(values);
      expect(await host().unload("dep-a")).toEqual(["dep-a", "cfg-dependent"]);
      expect(host().current("cfg-dependent")?.config).toBeUndefined();
    }

    it("cleared while unloaded for a dependency: the provider's return leaves it pending configuration; a later save loads it", async () => {
      await loadThenLoseProvider({ endpoint: "https://one.example", token: TOKEN });
      const cleared = await admin({ method: "DELETE", url });
      expect(cleared.statusCode, cleared.body).toBe(200);
      await host().reload("dep-a");
      // not restored on the cleared config (and its revoked secret)
      expect(host().current("cfg-dependent")?.config).toBeUndefined();
      expect(await status()).toMatchObject({ status: "pending_config" });
      // configured again: it loads without a restart, on the new config
      const saved = await put({ endpoint: "https://two.example", token: TOKEN2 });
      expect(saved.statusCode, saved.body).toBe(200);
      await waitFor(async () => host().current("cfg-dependent") !== undefined, 10_000, "loaded");
      expect(host().current("cfg-dependent")?.config).toEqual({
        endpoint: "https://two.example",
        token: TOKEN2,
      });
    });

    it("saved while unloaded for a dependency: the provider's return restores it on the new config", async () => {
      if (!host().current("dep-a")) await host().reload("dep-a");
      await loadThenLoseProvider({ endpoint: "https://three.example", token: TOKEN });
      const saved = await put({ endpoint: "https://four.example", token: TOKEN2 });
      expect(saved.statusCode, saved.body).toBe(200);
      expect(host().current("cfg-dependent")?.config).toBeUndefined();
      await host().reload("dep-a");
      expect(host().current("cfg-dependent")?.config).toEqual({
        endpoint: "https://four.example",
        token: TOKEN2,
      });
    });
  });

  /** Config UI hints in the kernel (extension config forms spec §4.1, §4.4, §4.5). */
  describe("config UI hints: load-time validation, static schemas, issue message keys", () => {
    const configView = async (plugin: string) => {
      const res = await admin({ method: "GET", url: `/api/v1/admin/extensions/${plugin}/config` });
      expect(res.statusCode, res.body).toBe(200);
      return res.json() as { schema: HintSchema | null; validated: boolean; valid: boolean };
    };

    it("invalid deployment hints: the extension loads, its schema has no x-ui, one warning, a status detail", async () => {
      const rows = await db
        .selectFrom("extension_replica_status")
        .select(["state", "detail"])
        .where("plugin", "=", "badhints")
        .execute();
      expect(rows.map((r) => r.state)).toEqual(["loaded"]);
      expect(rows[0]?.detail).toMatch(/hints/);
      expect(rows[0]?.detail).toMatch(/mode/);
      const v = await configView("badhints");
      expect(v.validated).toBe(true);
      expect(JSON.stringify(v.schema)).not.toContain("x-ui");
      expect(v.schema?.properties.greeting?.["x-hot"]).toBe(true);
      const warnings = logs.filter(
        (l) => l.plugin === "badhints" && typeof l.msg === "string" && /hints/.test(l.msg),
      );
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toMatchObject({ level: "warn", version: "0.3.0" });
    });

    it("a hint check that throws: the extension still loads with a status row, a warning, a detail", async () => {
      const rows = await db
        .selectFrom("extension_replica_status")
        .select(["state", "detail"])
        .where("plugin", "=", "throwhints")
        .execute();
      expect(rows.map((r) => r.state)).toEqual(["loaded"]);
      expect(rows[0]?.detail).toMatch(/could not be checked/);
      const warnings = logs.filter(
        (l) => l.plugin === "throwhints" && typeof l.msg === "string" && /hints/.test(l.msg),
      );
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toMatchObject({ level: "warn" });
    });

    it("a hint conversion that throws: the deployment config view still renders, without a schema", async () => {
      const before = logs.length;
      for (let i = 0; i < 2; i++) {
        const v = await configView("throwhints");
        expect(v.schema).toBeNull();
        expect(v.validated).toBe(true);
        expect(v.valid).toBe(true);
      }
      // one warning per schema, not one per view
      const warnings = logs
        .slice(before)
        .filter((l) => l.plugin === "throwhints" && l.level === "warn");
      expect(warnings).toHaveLength(1);
      expect(warnings[0]?.msg).toMatch(/form schema/);
    });

    it("a hint conversion that throws: the org list and the channel schema still answer", async () => {
      const before = logs.length;
      const orgId = await createOrgWithProviders(k, admin, "Throw");
      for (let i = 0; i < 2; i++) {
        const list = await admin({ method: "GET", url: `/api/v1/orgs/${orgId}/extensions` });
        expect(list.statusCode, list.body).toBe(200);
        const exts = (list.json() as { extensions: { plugin: string; configurable: boolean }[] })
          .extensions;
        // the other extensions are still listed; this one has an overridable field
        expect(exts.some((e) => e.plugin === "badhints")).toBe(true);
        expect(exts.find((e) => e.plugin === "throwhints")).toMatchObject({ configurable: true });
      }
      // the channel connection schema: an empty object schema, never a 500
      for (let i = 0; i < 2; i++) {
        const res = await admin({
          method: "GET",
          url: `/api/v1/orgs/${orgId}/channels/schema/chan-throwhints`,
        });
        expect(res.statusCode, res.body).toBe(200);
        expect(res.json()).toEqual({
          plugin: "chan-throwhints",
          schema: { type: "object" },
          guide: null,
          inbound: { webhookSupported: false, webhookAvailable: false, webhookPublic: false },
        });
      }
      const on = await admin({
        method: "PUT",
        url: `/api/v1/orgs/${orgId}/extensions/chan-throwhints`,
        payload: { enabled: true },
      });
      expect(on.statusCode, on.body).toBe(200);
      const refused = await admin({
        method: "POST",
        url: `/api/v1/orgs/${orgId}/channels`,
        payload: { plugin: "chan-throwhints", name: "x", agentId: "none", config: {} },
      });
      expect(refused.statusCode, refused.body).toBe(400);
      expect(refused.json()).toMatchObject({ error: { code: "extension.config_invalid" } });
      // one warning per schema and level, not one per request
      const warned = logs.slice(before).filter((l) => l.level === "warn");
      // the org list builds no form schema of its own
      expect(warned.filter((l) => l.plugin === "throwhints")).toHaveLength(0);
      expect(warned.filter((l) => l.plugin === "chan-throwhints")).toHaveLength(1);
      expect(warned.filter((l) => l.plugin === "chan-throwhints")[0]?.msg).toMatch(/connection/);
    });

    it("an unloaded install record: the package's configSchemas.deployment as schema (validated false); without it, schema null", async () => {
      const hinted = {
        type: "object",
        properties: { mode: { type: "string", "x-ui": { label: { zh: "模式", en: "Mode" } } } },
      };
      for (const [name, sha, configSchemas] of [
        ["static-hints", "a".repeat(64), { deployment: hinted }],
        ["static-flat", "b".repeat(64), undefined],
      ] as const) {
        await db
          .insertInto("extension_packages")
          .values({
            sha256: sha,
            name,
            package_name: `@test/plugin-${name}`,
            version: "1.0.0",
            size: 1,
            section: JSON.stringify({
              entry: "./dist/index.mjs",
              manifest: {
                name,
                version: "1.0.0",
                sdk: "^0.1.0-rc.0",
                provides: [],
                requires: [],
                optional: [],
                permissions: {},
                config: { deployment: [{ path: "mode", secret: false, hot: false }] },
              },
              ...(configSchemas && { configSchemas }),
            }),
            blob_store: "pg",
            source: "file",
            source_ref: "upload",
          })
          .execute();
        await db
          .insertInto("extension_installs")
          .values({
            name,
            sha256: sha,
            version: "1.0.0",
            source: "file",
            desired_state: "disabled",
          })
          .execute();
      }
      expect(await configView("static-hints")).toMatchObject({
        schema: hinted,
        validated: false,
        valid: true,
      });
      const flat = await configView("static-flat");
      expect(flat).toMatchObject({ schema: null, validated: false });
    });
  });
});
