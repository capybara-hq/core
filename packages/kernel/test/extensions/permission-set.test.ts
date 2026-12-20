import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  defineExtension,
  EXTENSION_POINTS,
  type ExtensionManifest,
  HOOK_MOUNT_POINTS,
  HTTP_ACCESS,
  type HttpPermission,
  lintPermissionPurposes,
  PERMISSION_DECLARATION_KEYS,
  PERMISSION_FAMILIES,
  type PermissionPurpose,
  PLUGIN_MANIFEST_FILE,
  PRIVATE_ENDPOINT_KEY_PREFIX,
  PROVIDER_CONTRACTS,
  parseMarketplaceManifest,
  parsePluginManifest,
  permissionCatalogMatches,
  RAW_EGRESS_PERMISSION_KEY,
  permissionKeys as sdkPermissionKeys,
  secret,
  staticManifestOf,
  staticPermissionDeclarations,
  validatePermissions,
} from "@capybara-hq/plugin-sdk";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  CONFIG_SCHEMA_UNSUPPORTED_KEY,
  DIAL_IN_SHAPE_UNSUPPORTED_KEY,
  executionDecision,
  HOST_NO_ISOLATION_KEY,
  IDENTITY_SHAPE_UNSUPPORTED_KEY,
  SECRET_UNBROKERED_KEY_PREFIX,
} from "../../src/extensions/execution-realm.js";
import {
  blockingKeys,
  buildPermissionSet,
  computePermissionSet,
  diffPermissions,
  parseCreatedTables,
  permissionKeys,
} from "../../src/extensions/permission-set.js";
import {
  isSensitivePermissionKey,
  permissionGroups,
  permissionKeyItems,
  reviewPermissionRows,
} from "../../src/extensions/permission-view.js";

let dir: string;
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "perm-set-"));
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

const mf = (over: Partial<ExtensionManifest> = {}) =>
  defineExtension({
    name: "perm-demo",
    version: "1.0.0",
    sdk: "^0.1.0-rc.0",
    provides: [],
    setup() {},
    ...over,
  });

describe("parseCreatedTables", () => {
  it("识别 CREATE TABLE [IF NOT EXISTS] [schema.]name：大小写、引号、注释、其他语句忽略", () => {
    const sql = `
      -- create table commented_out (id int);
      /* CREATE TABLE also_commented (id int); */
      create table if not exists items (id int);
      CREATE TABLE "Mixed""Case" (id int);
      Create Unlogged Table  IF  NOT  EXISTS plugin_perm_demo.own_schema (id int);
      CREATE TEMP TABLE scratch (id int);
      CREATE TABLE other_schema.foreign_one (id int);
      CREATE INDEX IF NOT EXISTS items_idx ON items (id);
      ALTER TABLE items ADD COLUMN IF NOT EXISTS label text;
      create table items (id int);
    `;
    expect(parseCreatedTables(sql, "plugin_perm_demo")).toEqual([
      "items",
      'Mixed"Case',
      "own_schema",
      "scratch",
      "other_schema.foreign_one",
      "items",
    ]);
  });
});

describe("computePermissionSet", () => {
  it("汇总 provides / requires / optional / 配置字段 / 数据表 / permissions，并规范化排序", async () => {
    const mig = join(dir, "m1");
    await mkdir(mig);
    await writeFile(join(mig, "0002_more.sql"), "CREATE TABLE IF NOT EXISTS zeta (id int);");
    await writeFile(join(mig, "0001_init.sql"), "create table if not exists alpha (id int);");
    await writeFile(join(mig, "README.md"), "CREATE TABLE not_a_migration (id int);");
    const set = await computePermissionSet(
      mf({
        provides: ["counter@1"],
        requires: ["directory@1"],
        optional: ["channel@1"],
        config: {
          deployment: z.object({
            region: z.string(),
            nested: z.object({ key: secret(z.string()) }),
          }),
        },
        migrations: "./m1",
        permissions: {
          tools: ["write", "read"],
          secrets: true,
          http: [
            { method: "POST", path: "/hook", access: "public" },
            { method: "GET", path: "/a", access: "member" },
          ],
          network: ["b.example.com", "a.example.com"],
          models: [{ purpose: "perm-demo.sum", kind: "chat", label: { zh: "摘要", en: "Sum" } }],
        },
      }),
      dir,
    );
    expect(set).toEqual({
      provides: ["counter@1"],
      requires: ["directory@1"],
      optional: ["channel@1"],
      config: {
        deployment: [
          { path: "nested.key", secret: true },
          { path: "region", secret: false },
        ],
      },
      tables: ["alpha", "zeta"],
      permissions: {
        secrets: true,
        storage: false,
        http: [
          { method: "GET", path: "/a", access: "member" },
          { method: "POST", path: "/hook", access: "public" },
        ],
        tools: ["read", "write"],
        hooks: [],
        models: [{ purpose: "perm-demo.sum", kind: "chat" }],
        network: ["a.example.com", "b.example.com"],
        client: false,
        ui: { views: [], embeds: [], components: [] },
      },
    });
    expect(permissionKeys(set)).toEqual(
      [
        "config.deployment.secret:nested.key",
        "config.deployment:region",
        "optional:channel@1",
        "permissions.http.member:GET /a",
        "permissions.http.public:POST /hook",
        "permissions.models:perm-demo.sum (chat)",
        "permissions.network:a.example.com",
        "permissions.network:b.example.com",
        "permissions.secrets",
        "permissions.tools:read",
        "permissions.tools:write",
        "provides:counter@1",
        "requires:directory@1",
        "table:alpha",
        "table:zeta",
      ].sort(),
    );
  });

  it("没有迁移、配置与 permissions 时为空集合", async () => {
    const set = await computePermissionSet(mf(), dir);
    expect(permissionKeys(set)).toEqual([]);
  });

  it("迁移目录不存在 → 抛错点名插件", async () => {
    await expect(computePermissionSet(mf({ migrations: "./nope" }), dir)).rejects.toThrow(
      /perm-demo/,
    );
  });
});

describe("diffPermissions", () => {
  it("按稳定键给出新增与减少；prev 为空表示全部新增", async () => {
    const a = await computePermissionSet(mf({ permissions: { tools: ["a", "b"] } }), dir);
    const b = await computePermissionSet(
      mf({ permissions: { tools: ["b", "c"], secrets: true } }),
      dir,
    );
    expect(diffPermissions(a, b)).toEqual({
      added: ["permissions.secrets", "permissions.tools:c"],
      removed: ["permissions.tools:a"],
    });
    expect(diffPermissions(undefined, a)).toEqual({
      added: ["permissions.tools:a", "permissions.tools:b"],
      removed: [],
    });
  });

  it("changing a route's access is a new item: the old key goes, the new key needs approval", async () => {
    // an embed page `page` whose data route `/ui/data` changes access
    const withPage = (data: HttpPermission) =>
      mf({
        ui: [
          {
            id: "page",
            title: { zh: "页", en: "Page" },
            slot: "org.page",
            kind: "embed",
            path: "/ui/page",
          },
        ],
        permissions: {
          http: [{ method: "GET", path: "/ui/page", access: "public" }, data],
          ui: { embeds: ["page"] },
        },
      });
    const pub = await computePermissionSet(
      withPage({ method: "GET", path: "/ui/data", access: "public" }),
      dir,
    );
    const emb = await computePermissionSet(
      withPage({ method: "GET", path: "/ui/data", access: "embed", surfaces: ["page"] }),
      dir,
    );
    expect(diffPermissions(pub, emb)).toEqual({
      added: ["permissions.http.embed:GET /ui/data"],
      removed: ["permissions.http.public:GET /ui/data"],
    });
  });

  it("旧快照缺字段（格式演进）按空处理，不抛错", async () => {
    const b = await computePermissionSet(mf({ permissions: { tools: ["x"] } }), dir);
    expect(diffPermissions({ provides: [] } as never, b)).toEqual({
      added: ["permissions.tools:x"],
      removed: [],
    });
  });
});

describe("permissionKeys and marketplace manifests", () => {
  it("every key category, policy hooks included, is a valid marketplace permission key (N-1)", () => {
    const set = buildPermissionSet({
      provides: ["channel@1"],
      requires: ["model-provider@2"],
      optional: ["directory@1"],
      config: {
        deployment: [
          { path: "apiKey", secret: true },
          { path: "team", secret: false },
        ],
      },
      tables: ["todos"],
      permissions: {
        secrets: true,
        storage: true,
        http: [
          { method: "GET", path: "/x", access: "admin" },
          { method: "POST", path: "/events", access: "public" },
        ],
        tools: ["write"],
        hooks: ["model.request", "tool.preExecute", "usage.report"],
        policyHooks: ["model.request", "tool.preExecute"],
        network: ["api.example.com"],
        ui: { views: ["tasks"], embeds: ["board"] },
        dialIn: { protocol: "capybara-device/5" },
      },
      warningsDigest: "abc123",
    });
    const keys = permissionKeys(set);
    expect(keys).toContain("permissions.hooks.policy:model.request");
    expect(keys).toContain("permissions.dialin:capybara-device/5");
    expect(keys).toContain("permissions.hooks.policy:tool.preExecute");
    const r = parseMarketplaceManifest({
      schemaVersion: 1,
      name: "Enterprise",
      plugins: [
        {
          name: "guard",
          summary: { en: "Guard" },
          permissions: { keys, sensitive: keys.filter((k) => k.startsWith("permissions.hooks")) },
          source: {
            npm: {
              package: "@acme/plugin-guard",
              version: "1.0.0",
              integrity: `sha512-${"A".repeat(86)}==`,
            },
          },
        },
      ],
    });
    expect("errors" in r ? r.errors : []).toEqual([]);
  });
});

describe("permissions.dialIn", () => {
  it("a declared dial-in protocol is a blocking key; a changed protocol is a new item", () => {
    const set = (protocol?: string) =>
      buildPermissionSet({
        provides: ["device-provider@2"],
        config: { deployment: [] },
        tables: [],
        permissions: protocol ? { dialIn: { protocol } } : {},
      });
    expect(set("fake-dial-in/1").permissions.dialIn).toEqual({ protocol: "fake-dial-in/1" });
    expect(permissionKeys(set("fake-dial-in/1"))).toContain("permissions.dialin:fake-dial-in/1");
    // a set without one stays as it was (older snapshots compare equal)
    expect(set().permissions).not.toHaveProperty("dialIn");
    expect(diffPermissions(set("fake-dial-in/1"), set("fake-dial-in/2"))).toEqual({
      added: ["permissions.dialin:fake-dial-in/2"],
      removed: ["permissions.dialin:fake-dial-in/1"],
    });
    expect(blockingKeys(["permissions.dialin:fake-dial-in/2"])).toEqual([
      "permissions.dialin:fake-dial-in/2",
    ]);
  });

  it("the approval display lists the protocol in its own group", () => {
    const groups = permissionGroups(
      buildPermissionSet({
        provides: ["device-provider@2"],
        config: { deployment: [] },
        tables: [],
        permissions: { dialIn: { protocol: "fake-dial-in/1" } },
      }),
    );
    expect(groups.find((g) => g.category === "dialIn")).toMatchObject({
      items: ["fake-dial-in/1"],
    });
    expect(permissionKeyItems(["permissions.dialin:fake-dial-in/1"])).toEqual([
      { value: "permissions.dialin:fake-dial-in/1", sensitive: false },
    ]);
  });
});

describe("permissions.deviceAccess", () => {
  const set = (services?: string[]) =>
    buildPermissionSet({
      provides: [],
      config: { deployment: [] },
      tables: [],
      permissions: services ? { deviceAccess: { services } } : {},
    });

  it("each declared service is a blocking key; a set without it stays as it was", () => {
    expect(set(["b", "a", "a"]).permissions.deviceAccess).toEqual({ services: ["a", "b"] });
    expect(permissionKeys(set(["browser"]))).toContain("permissions.deviceaccess:browser");
    expect(set().permissions).not.toHaveProperty("deviceAccess");
    expect(blockingKeys(["permissions.deviceaccess:browser"])).toEqual([
      "permissions.deviceaccess:browser",
    ]);
  });

  it("an upgrade adding deviceAccess or a service adds blocking keys (re-approval)", () => {
    expect(diffPermissions(set(), set(["browser"]))).toEqual({
      added: ["permissions.deviceaccess:browser"],
      removed: [],
    });
    const d = diffPermissions(set(["browser"]), set(["browser", "recorder"]));
    expect(d).toEqual({ added: ["permissions.deviceaccess:recorder"], removed: [] });
    expect(blockingKeys(d.added)).toEqual(["permissions.deviceaccess:recorder"]);
  });

  it("the keys are valid marketplace permission keys", () => {
    const keys = permissionKeys(set(["browser"]));
    const r = parseMarketplaceManifest({
      schemaVersion: 1,
      name: "Enterprise",
      plugins: [
        {
          name: "browser",
          summary: { en: "Browser" },
          permissions: { keys, sensitive: keys },
          source: {
            npm: {
              package: "@acme/plugin-browser",
              version: "1.0.0",
              integrity: `sha512-${"A".repeat(86)}==`,
            },
          },
        },
      ],
    });
    expect("errors" in r ? r.errors : []).toEqual([]);
  });

  it("the approval display lists the services in a sensitive group of their own", () => {
    const groups = permissionGroups(set(["browser"]));
    expect(groups.find((g) => g.category === "deviceAccess")).toMatchObject({
      items: ["browser"],
      sensitive: true,
      entries: [{ value: "browser", sensitive: true, reason: "device_access" }],
    });
    expect(permissionKeyItems(["permissions.deviceaccess:browser"])).toEqual([
      { value: "permissions.deviceaccess:browser", sensitive: true, reason: "device_access" },
    ]);
    expect(isSensitivePermissionKey("permissions.deviceaccess:browser")).toBe(true);
  });

  it("a host service adds its own blocking key", () => {
    const s = buildPermissionSet({
      provides: [],
      config: { deployment: [] },
      tables: [],
      permissions: { deviceAccess: { services: ["agents"], hostServices: ["agents"] } },
    });
    expect(permissionKeys(s).filter((k) => k.startsWith("permissions.deviceaccess"))).toEqual([
      "permissions.deviceaccess.host:agents",
      "permissions.deviceaccess:agents",
    ]);
    expect(s.permissions.deviceAccess).toEqual({ services: ["agents"], hostServices: ["agents"] });
  });

  const withLoopback = (loopbackPorts?: boolean) =>
    buildPermissionSet({
      provides: [],
      config: { deployment: [] },
      tables: [],
      permissions: {
        deviceAccess: {
          services: ["browser"],
          ...(loopbackPorts !== undefined && { loopbackPorts }),
        },
      },
    });

  it("loopbackPorts is a blocking key recorded only when declared", () => {
    expect(withLoopback(true).permissions.deviceAccess).toEqual({
      services: ["browser"],
      loopbackPorts: true,
    });
    expect(permissionKeys(withLoopback(true))).toContain("permissions.deviceaccess.loopbackports");
    // false or absent: the set (and its keys) stay as they were
    expect(withLoopback(false).permissions.deviceAccess).toEqual({ services: ["browser"] });
    expect(permissionKeys(withLoopback(false))).toEqual(permissionKeys(set(["browser"])));
    expect(permissionKeys(withLoopback())).not.toContain("permissions.deviceaccess.loopbackports");
  });

  it("an upgrade adding loopbackPorts needs approval again", () => {
    const d = diffPermissions(withLoopback(), withLoopback(true));
    expect(d).toEqual({ added: ["permissions.deviceaccess.loopbackports"], removed: [] });
    expect(blockingKeys(d.added)).toEqual(["permissions.deviceaccess.loopbackports"]);
    // the key is a valid marketplace permission key
    const keys = permissionKeys(withLoopback(true));
    const r = parseMarketplaceManifest({
      schemaVersion: 1,
      name: "Enterprise",
      plugins: [
        {
          name: "browser",
          summary: { en: "Browser" },
          permissions: { keys, sensitive: keys },
          source: {
            npm: {
              package: "@acme/plugin-browser",
              version: "1.0.0",
              integrity: `sha512-${"A".repeat(86)}==`,
            },
          },
        },
      ],
    });
    expect("errors" in r ? r.errors : []).toEqual([]);
  });

  it("the approval display shows loopbackPorts declared at install as a sensitive item", () => {
    const groups = permissionGroups(withLoopback(true));
    expect(groups.find((g) => g.category === "deviceAccess")).toMatchObject({
      items: ["browser", "local ports on the device (loopback)"],
      sensitive: true,
      entries: [
        { value: "browser", sensitive: true, reason: "device_access" },
        {
          value: "local ports on the device (loopback)",
          sensitive: true,
          reason: "device_loopback_ports",
        },
      ],
    });
    expect(permissionKeyItems(["permissions.deviceaccess.loopbackports"])).toEqual([
      {
        value: "permissions.deviceaccess.loopbackports",
        sensitive: true,
        reason: "device_loopback_ports",
      },
    ]);
    expect(isSensitivePermissionKey("permissions.deviceaccess.loopbackports")).toBe(true);
  });
});

describe("permissions.triggers", () => {
  const set = (emit?: string[]) =>
    buildPermissionSet({
      provides: [],
      config: { deployment: [] },
      tables: [],
      permissions: emit ? { triggers: { emit } } : {},
    });

  it("each declared event type is a blocking key; a set without it stays as it was", () => {
    expect(set(["item.updated", "item.created", "item.created"]).permissions.triggers).toEqual({
      emit: ["item.created", "item.updated"],
    });
    expect(permissionKeys(set(["item.created"]))).toContain("permissions.triggers:item.created");
    expect(set().permissions).not.toHaveProperty("triggers");
    expect(blockingKeys(["permissions.triggers:item.created"])).toEqual([
      "permissions.triggers:item.created",
    ]);
  });

  it("an upgrade adding an event type adds a blocking key (re-approval)", () => {
    const d = diffPermissions(set(["item.created"]), set(["item.created", "item.assigned"]));
    expect(d).toEqual({ added: ["permissions.triggers:item.assigned"], removed: [] });
    expect(blockingKeys(d.added)).toEqual(["permissions.triggers:item.assigned"]);
  });

  it("the keys are valid marketplace permission keys", () => {
    const keys = permissionKeys(set(["item.created"]));
    const r = parseMarketplaceManifest({
      schemaVersion: 1,
      name: "Enterprise",
      plugins: [
        {
          name: "tracker",
          summary: { en: "Tracker" },
          permissions: { keys, sensitive: [] },
          source: {
            npm: {
              package: "@acme/plugin-tracker",
              version: "1.0.0",
              integrity: `sha512-${"A".repeat(86)}==`,
            },
          },
        },
      ],
    });
    expect("errors" in r ? r.errors : []).toEqual([]);
  });

  it("the approval display lists the event types in a group of their own, not sensitive", () => {
    const groups = permissionGroups(set(["item.created"]));
    expect(groups.find((g) => g.category === "triggers")).toMatchObject({
      items: ["item.created"],
      sensitive: false,
      entries: [{ value: "item.created", sensitive: false }],
    });
    expect(permissionKeyItems(["permissions.triggers:item.created"])).toEqual([
      { value: "permissions.triggers:item.created", sensitive: false },
    ]);
    expect(isSensitivePermissionKey("permissions.triggers:item.created")).toBe(false);
  });
});

describe("permissions.inbox", () => {
  const set = (inbox?: boolean) =>
    buildPermissionSet({
      provides: [],
      config: { deployment: [] },
      tables: [],
      permissions: inbox === undefined ? {} : { inbox },
    });

  it("is one blocking key when declared; a set without it stays as it was", () => {
    expect(set(true).permissions.inbox).toBe(true);
    expect(permissionKeys(set(true))).toContain("permissions.inbox");
    expect(set().permissions).not.toHaveProperty("inbox");
    expect(set(false).permissions).not.toHaveProperty("inbox");
    expect(blockingKeys(["permissions.inbox"])).toEqual(["permissions.inbox"]);
  });

  it("an upgrade declaring it adds a blocking key (re-approval)", () => {
    const d = diffPermissions(set(), set(true));
    expect(d).toEqual({ added: ["permissions.inbox"], removed: [] });
    expect(blockingKeys(d.added)).toEqual(["permissions.inbox"]);
  });

  it("the approval display lists it in a group of its own, not sensitive", () => {
    expect(permissionGroups(set(true)).find((g) => g.category === "inbox")).toEqual({
      category: "inbox",
      items: ["personal inbox items"],
      sensitive: false,
      entries: [{ value: "personal inbox items", sensitive: false }],
    });
    expect(permissionKeyItems(["permissions.inbox"])).toEqual([
      { value: "permissions.inbox", sensitive: false },
    ]);
    expect(isSensitivePermissionKey("permissions.inbox")).toBe(false);
  });
});

describe("permissions.agents / conversations / people", () => {
  const set = (permissions: Record<string, unknown>) =>
    buildPermissionSet({
      provides: [],
      config: { deployment: [] },
      tables: [],
      permissions: permissions as never,
    });
  const all = {
    agents: { read: true },
    conversations: { subjects: true },
    people: { read: true },
  };
  const KEYS = ["permissions.agents", "permissions.conversations", "permissions.people"];

  it("are one blocking, non-sensitive key each when declared", () => {
    const s = set(all);
    expect(permissionKeys(s)).toEqual(expect.arrayContaining(KEYS));
    expect(blockingKeys(KEYS)).toEqual(KEYS);
    for (const k of KEYS) expect(isSensitivePermissionKey(k)).toBe(false);
    expect(permissionKeyItems(KEYS).map((i) => i.sensitive)).toEqual([false, false, false]);
  });

  it("a set without them, or with them switched off, stays as it was", () => {
    for (const s of [set({}), set({ agents: { read: false }, people: {} })]) {
      expect(s.permissions).not.toHaveProperty("agents");
      expect(s.permissions).not.toHaveProperty("conversations");
      expect(s.permissions).not.toHaveProperty("people");
    }
  });

  it("an upgrade declaring them adds blocking keys (re-approval)", () => {
    const d = diffPermissions(set({}), set(all));
    expect([...d.added].sort()).toEqual([...KEYS].sort());
    expect(blockingKeys(d.added).sort()).toEqual([...KEYS].sort());
  });
});

describe("versioned permission catalog", () => {
  const purpose: PermissionPurpose = { zh: "展示测试数据", en: "Display test data" };

  it("maps every emitted key to exactly one risk family", () => {
    const points = Object.entries(EXTENSION_POINTS).flatMap(([name, point]) =>
      point.majors.map((major) => `${name}@${major}`),
    );
    const permissions = {
      secrets: true,
      identityPolicy: {
        label: purpose,
        authorizeUrl: "https://identity.example/authorize",
        tokenUrl: "https://identity.example/token",
        body: "form",
        clientIdField: "clientId",
        clientSecretField: "clientSecret",
        publicFields: [],
        pkce: true,
        purpose,
        verification: {
          kind: "oidc",
          issuers: ["https://identity.example"],
          jwksUrl: "https://identity.example/jwks",
          algorithms: ["RS256"],
          requiredClaims: [],
        },
        mapping: { subject: "sub", tenant: { kind: "claim", field: "hd" } },
      },
      secretReferences: [
        { name: "token", origin: "https://vendor.example", use: "bearer", purpose },
      ],
      secretsRawRead: [{ name: "token", scope: "org", purpose }],
      storage: true,
      kv: true,
      lock: true,
      bus: true,
      queue: true,
      outbox: true,
      http: HTTP_ACCESS.map((access) => ({ method: "GET", path: `/${access}`, access })),
      tools: ["read"],
      silentTools: ["read"],
      hooks: [...HOOK_MOUNT_POINTS],
      policyHooks: ["model.request", "tool.preExecute"],
      models: [{ purpose: "perm-demo.summary", kind: "chat", label: purpose }],
      network: ["api.example.com"],
      client: true,
      ui: {
        views: ["board"],
        embeds: ["embedded"],
        components: ["panel"],
        queries: ["read"],
        actions: ["write"],
      },
      setupChecks: ["probe"],
      dialIn: { protocol: "example/1" },
      deviceAccess: {
        services: ["service"],
        hostServices: ["service"],
        loopbackPorts: true,
        siteAccess: true,
      },
      triggers: { emit: ["item.created"] },
      inbox: true,
      agents: { read: true },
      conversations: { subjects: true },
      people: { read: true, fields: ["name", "avatar", "active"] },
      personalCredentials: true,
      fullAccess: { rawEgress: { purpose } },
      channelCredentials: [{ scheme: "slack-bot", operation: "channel.verify", purpose }],
      credentialPlacements: [
        {
          id: "configure-search",
          scheme: "bearer",
          operation: "web-search.search",
          destination: { kind: "config-url", field: "url" },
          method: "GET",
          pathPrefix: "/",
          placement: { kind: "bearer" },
          field: "key",
          purpose,
        },
        {
          id: "directory-exchange",
          scheme: "credential-exchange",
          operation: "directory.listMembers",
          destination: { kind: "config-url", field: "url" },
          method: "GET",
          pathPrefix: "/",
          placement: { kind: "bearer" },
          purpose,
          exchange: {
            destination: { kind: "config-url", field: "url" },
            path: "/token",
            fields: [{ name: "token", configField: "key" }],
            tokenPath: ["token"],
            expiresInPath: ["expires"],
          },
        },
      ],
      pushDelivery: [
        {
          id: "basic",
          origin: "https://push.example.com",
          method: "POST",
          path: "/send",
          token: { kind: "body-field", pointer: "/token" },
          credential: { scheme: "basic", userField: "user", passwordField: "password" },
          purpose,
        },
        {
          id: "apns",
          origin: "https://push.example.com",
          method: "POST",
          path: "/send",
          token: { kind: "body-field", pointer: "/token" },
          credential: {
            scheme: "apns-provider-token",
            privateKeyField: "key",
            teamIdField: "team",
            keyIdField: "keyId",
          },
          purpose,
        },
        {
          id: "google",
          origin: "https://push.example.com",
          method: "POST",
          path: "/send/__CAPYBARA_PUSH_PROJECT__",
          token: { kind: "body-field", pointer: "/token" },
          credential: {
            scheme: "google-service-account",
            accountField: "account",
            exchange: {
              origin: "https://auth.example.com",
              path: "/token",
              scope: "https://push.example.com/send",
            },
          },
          purpose,
        },
      ],
      arkDiscovery: {
        profile: "ark-v1",
        action: "ListEndpoints",
        accessKeyId: "management.accessKeyId",
        secretAccessKey: "management.secretAccessKey",
        purpose,
      },
      net: {
        deviceEngine: [{ name: "docker", purpose }],
        privateEndpoints: [{ alias: "object-store", purpose }],
      },
    } satisfies Required<NonNullable<ExtensionManifest["permissions"]>>;
    expect(Object.keys(permissions).sort()).toEqual([...PERMISSION_DECLARATION_KEYS].sort());
    const set = {
      provides: points,
      requires: ["directory@1", "counter@1"],
      optional: ["channel@1", "counter@1"],
      config: {
        deployment: [
          { path: "url", secret: false },
          { path: "key", secret: true },
        ],
      },
      tables: ["records"],
      warningsDigest: "warnings",
      permissions,
    };
    const covered = new Set<string>();
    for (const key of [
      ...sdkPermissionKeys(set),
      "execution.full-access",
      HOST_NO_ISOLATION_KEY,
      CONFIG_SCHEMA_UNSUPPORTED_KEY,
      DIAL_IN_SHAPE_UNSUPPORTED_KEY,
      IDENTITY_SHAPE_UNSUPPORTED_KEY,
      `${SECRET_UNBROKERED_KEY_PREFIX}key`,
      ...Object.values(PROVIDER_CONTRACTS).map(({ forcingKey }) => forcingKey),
    ]) {
      const matches = permissionCatalogMatches(key);
      expect(matches, key).toHaveLength(1);
      for (const { family } of matches) covered.add(family);
    }
    expect(covered).toEqual(new Set(PERMISSION_FAMILIES));
    expect(permissionCatalogMatches("permissions.people")[0]?.risk).toBe("standard");
    expect(permissionCatalogMatches("permissions.dialin:example/1")[0]?.risk).toBe("custodian");
    const mounts = ["model.request", "model.response", "tool.preExecute", "tool.postExecute"];
    for (const mount of mounts) {
      expect(permissionCatalogMatches(`permissions.hooks:${mount}`)).toMatchObject([
        { family: "permissions.hooks.sensitive", declaration: mount, risk: "sensitive" },
      ]);
    }
    expect(permissionCatalogMatches("permissions.hooks.policy:model.request")).toMatchObject([
      { family: "permissions.hooks.policy", risk: "sensitive" },
    ]);
    expect(sdkPermissionKeys(set)).toContain(RAW_EGRESS_PERMISSION_KEY);
    expect(Object.keys(PROVIDER_CONTRACTS).sort()).toEqual(points.sort());
    for (const ref of points) {
      expect(PROVIDER_CONTRACTS[ref]?.forcingKey).toBe(`execution.provider.unsupported:${ref}`);
    }
  });

  it("binds family purposes only to covered members and warns about a new route", () => {
    const extension = mf();
    const runtime = defineExtension({
      ...extension,
      provides: [{ covers: ["channel@1", "identity-source@1"], purpose }, "directory@1"],
      permissions: {
        http: [
          { method: "POST", path: "/events", access: "public" },
          { method: "GET", path: "/a/:b", access: "member", purpose },
        ],
      },
    });
    const authored = staticManifestOf(runtime);
    const declarations = staticPermissionDeclarations(authored);
    const result = lintPermissionPurposes(declarations, declarations.purposes);
    expect(runtime.provides).toEqual(["channel@1", "identity-source@1", "directory@1"]);
    expect(result.errors).toEqual([]);
    expect(result.warnings).toEqual([
      "Missing permission purpose: permissions.http.public:POST /events",
      "Missing permission purpose: provides:directory@1",
    ]);
    expect(result.purposes).toEqual(
      new Map([
        ["permissions.http.member:GET /a/:b", purpose],
        ["provides:channel@1", purpose],
        ["provides:identity-source@1", purpose],
      ]),
    );
    expect(permissionCatalogMatches("requires:directory@1")[0]?.risk).toBe("sensitive");
    expect(permissionCatalogMatches("optional:counter@1")[0]?.risk).toBe("informational");
  });

  it("rejects overlapping purposes and the removed manifest sidecar", () => {
    const overlaps = {
      tools: [
        { covers: ["read", "write"], purpose },
        { value: "read", purpose },
      ],
    };
    expect(validatePermissions("demo", overlaps)).toContain(
      'permissions.tools has duplicate entry "read"',
    );
    expect(validatePermissions("demo", { tools: [{ covers: [], purpose }] })).not.toEqual([]);
    const source = {
      schemaVersion: 1,
      name: "demo",
      version: "1.0.0",
      description: "Demo",
      publisher: "Test",
    };
    expect(parsePluginManifest(source)).not.toHaveProperty("errors");
    expect(parsePluginManifest({ ...source, permissionPurposes: [] })).toHaveProperty("errors");
  });

  it("returns purpose text unchanged for rendering", async () => {
    expect(validatePermissions("demo", { fullAccess: { rawEgress: true } })).toEqual([
      "permissions.fullAccess.rawEgress needs a purpose with nonempty zh/en text",
    ]);
    const text = { zh: "<测试>", en: `<script>&"' ` };
    const source = mf();
    const annotated = defineExtension({
      ...source,
      permissions: { tools: [{ value: "read", purpose: text }] },
    });
    const { rows } = reviewPermissionRows(await computePermissionSet(annotated, dir));
    expect(rows[0]?.purpose).toEqual(text);
  });

  it("legacy approval takes raw egress as a sensitive, blocking key with its purpose", async () => {
    const purpose = { zh: "Docker Engine 走 node:http", en: "Docker Engine over node:http" };
    const fullAccess = { rawEgress: { purpose } };
    expect(validatePermissions("demo", { fullAccess })).toEqual([]);
    const set = await computePermissionSet(
      defineExtension({ ...mf(), permissions: { kv: true, fullAccess } }),
      dir,
    );
    expect(set.permissions.fullAccess).toEqual({ rawEgress: { purpose } });
    expect(permissionKeys(set)).toContain(RAW_EGRESS_PERMISSION_KEY);
    // an approved snapshot without it leaves the upgrade pending on exactly that key
    const before = await computePermissionSet(
      defineExtension({ ...mf(), permissions: { kv: true } }),
      dir,
    );
    const { added } = diffPermissions(before, set);
    expect(blockingKeys(added)).toEqual([RAW_EGRESS_PERMISSION_KEY]);
    expect(diffPermissions(set, set)).toEqual({ added: [], removed: [] });
    expect(isSensitivePermissionKey(RAW_EGRESS_PERMISSION_KEY)).toBe(true);
    expect(permissionKeyItems([RAW_EGRESS_PERMISSION_KEY])).toEqual([
      { value: RAW_EGRESS_PERMISSION_KEY, sensitive: true, reason: "raw_egress" },
    ]);
    expect(permissionGroups(set).find((g) => g.category === "fullAccess")).toEqual({
      category: "fullAccess",
      sensitive: true,
      items: ["raw network egress"],
      entries: [{ value: "raw network egress", sensitive: true, reason: "raw_egress", purpose }],
    });
    // the review row carries the full-access risk and the declared purpose
    const { rows, errors, warnings } = reviewPermissionRows(set);
    expect(errors).toEqual([]);
    expect(warnings.filter((w) => w.includes("rawegress"))).toEqual([]);
    expect(rows.find((r) => r.key === RAW_EGRESS_PERMISSION_KEY)).toMatchObject({
      risk: "fullAccess",
      purpose,
    });
    // the execution decision forces the server realm with it
    const decision = executionDecision({
      keys: permissionKeys(set),
      server: true,
      host: "available",
    });
    expect(decision.fullAccess).toEqual({ server: [RAW_EGRESS_PERMISSION_KEY] });
    expect(decision.confirmable).toBe(true);
  });

  it("reviews device Engines separately from aliases with the same name", async () => {
    const purpose = { zh: "运行命令", en: "Run commands" };
    const net = {
      deviceEngine: [{ name: "docker", purpose }],
      privateEndpoints: [{ alias: "docker", purpose }],
    };
    const set = await computePermissionSet(defineExtension({ ...mf(), permissions: { net } }), dir);
    const key = "permissions.net.deviceengine:docker";
    expect(set.permissions.net).toEqual(net);
    expect(blockingKeys(permissionKeys(set))).toContain(key);
    expect(reviewPermissionRows(set).rows.find((r) => r.key === key)).toMatchObject({
      risk: "sensitive",
      purpose,
    });
    expect(permissionGroups(set).find((g) => g.category === "deviceEngine")).toMatchObject({
      sensitive: true,
      entries: [{ value: "docker", reason: "device_engine", purpose }],
    });
    expect(isSensitivePermissionKey(key)).toBe(true);
    const keys = [
      "provides:identity-source@1",
      "permissions.net.credential-exchange:body-field:identity-source:test",
      key,
    ];
    expect(executionDecision({ keys, server: true, host: "available" }).server.mode).toBe(
      "isolated",
    );
  });

  it("takes each private endpoint alias as a sensitive, isolatable, blocking key with its purpose", async () => {
    const purpose = { zh: "访问内部对象存储", en: "Reach the internal object store" };
    const other = { zh: "访问内部模型网关", en: "Reach the internal model gateway" };
    const net = {
      privateEndpoints: [
        { alias: "object-store", purpose },
        { alias: "llm-gateway", purpose: other },
      ],
    };
    expect(validatePermissions("demo", { net })).toEqual([]);
    const set = await computePermissionSet(
      defineExtension({ ...mf(), permissions: { kv: true, net } }),
      dir,
    );
    // sorted by alias, purposes kept for the review
    expect(set.permissions.net).toEqual({
      privateEndpoints: [
        { alias: "llm-gateway", purpose: other },
        { alias: "object-store", purpose },
      ],
    });
    const key = `${PRIVATE_ENDPOINT_KEY_PREFIX}object-store`;
    expect(permissionKeys(set)).toEqual(
      expect.arrayContaining([key, `${PRIVATE_ENDPOINT_KEY_PREFIX}llm-gateway`]),
    );
    // an approval without the alias leaves the upgrade pending on exactly its key
    const before = await computePermissionSet(
      defineExtension({
        ...mf(),
        permissions: {
          kv: true,
          net: { privateEndpoints: [{ alias: "llm-gateway", purpose: other }] },
        },
      }),
      dir,
    );
    expect(blockingKeys(diffPermissions(before, set).added)).toEqual([key]);
    const { rows, errors, warnings } = reviewPermissionRows(set);
    expect(errors).toEqual([]);
    expect(warnings.filter((w) => w.includes("privateendpoints"))).toEqual([]);
    expect(rows.find((r) => r.key === key)).toMatchObject({
      family: "permissions.net.privateendpoints",
      risk: "sensitive",
      purpose,
    });
    // sensitive in the legacy view too: the import page asks for the sensitive confirmation and
    // the CLI marks it
    expect(permissionGroups(set).find((g) => g.category === "privateEndpoints")).toEqual({
      category: "privateEndpoints",
      sensitive: true,
      items: ["llm-gateway", "object-store"],
      entries: [
        { value: "llm-gateway", sensitive: true, reason: "private_endpoint", purpose: other },
        { value: "object-store", sensitive: true, reason: "private_endpoint", purpose },
      ],
    });
    expect(isSensitivePermissionKey(key)).toBe(true);
    expect(permissionKeyItems([key])).toEqual([
      { value: key, sensitive: true, reason: "private_endpoint" },
    ]);
    // it runs isolated: no full access for it
    const decision = executionDecision({
      keys: permissionKeys(set),
      server: true,
      host: "available",
    });
    expect(decision.fullAccess).toEqual({});
    expect(decision.confirmable).toBe(true);
  });

  it("refuses malformed private endpoint declarations", () => {
    const purpose = { zh: "用途", en: "Purpose" };
    expect(validatePermissions("demo", { net: { other: [] } })).toEqual([
      "permissions.net accepts only privateEndpoints and deviceEngine",
    ]);
    expect(validatePermissions("demo", { net: {} })).toEqual([
      "permissions.net needs privateEndpoints or deviceEngine",
    ]);
    for (const alias of ["a-", "a--b", "-a", "1a", "a".repeat(64)]) {
      expect(
        validatePermissions("demo", { net: { privateEndpoints: [{ alias, purpose }] } }),
      ).toHaveLength(1);
    }
    expect(
      validatePermissions("demo", {
        net: { privateEndpoints: [{ alias: `a${"-b".repeat(31)}`, purpose }] },
      }),
    ).toEqual([]);
    expect(validatePermissions("demo", { net: { privateEndpoints: [] } })).toEqual([
      "permissions.net.privateEndpoints must be a nonempty array",
    ]);
    expect(
      validatePermissions("demo", {
        net: {
          privateEndpoints: [
            { alias: "Object_Store", purpose },
            { alias: "s3", purpose: { zh: "", en: "x" } },
            { alias: "s3", purpose },
            { alias: "x", purpose, origin: "http://a" },
          ],
        },
      }),
    ).toEqual([
      'permissions.net.privateEndpoints alias "Object_Store" must be lower-case words of letters and digits joined by single hyphens, starting with a letter (at most 63 characters)',
      'permissions.net.privateEndpoints alias "s3" needs a purpose with nonempty zh/en text',
      'permissions.net.privateEndpoints has duplicate alias "s3"',
      "permissions.net.privateEndpoints entries must be { alias, purpose: { zh, en } }",
    ]);
  });

  it("validates every checked-in fixture manifest and model-fake against its actual declarations", async () => {
    const root = fileURLToPath(new URL("../../../../", import.meta.url));
    const fixtureRoot = resolve(root, "packages/testing/fixtures/extensions");
    const names = await readdir(fixtureRoot, { withFileTypes: true });
    const directories = [
      resolve(root, "plugins/model-fake"),
      ...names
        .filter((entry) => entry.isDirectory())
        .map((entry) => resolve(fixtureRoot, entry.name)),
    ];
    const manifests = directories.filter((directory) =>
      existsSync(resolve(directory, PLUGIN_MANIFEST_FILE)),
    );
    for (const directory of manifests) {
      const source = JSON.parse(await readFile(resolve(directory, PLUGIN_MANIFEST_FILE), "utf8"));
      // The packer validates these against the compiled extension, client entry and bundled themes.
      delete source.suggestedAppearance;
      delete source.client;
      const parsed = parsePluginManifest(source);
      if ("errors" in parsed) throw new Error(`${directory}: ${parsed.errors.join("; ")}`);
      const { default: manifest } = await import(resolve(directory, "src/index.ts"));
      const set = await computePermissionSet(manifest, resolve(directory, "src"));
      const { errors, warnings } = lintPermissionPurposes(
        set,
        new Map(Object.entries(set.purposes ?? {})),
      );
      expect([...errors, ...warnings], directory).toEqual([]);
    }
    expect(manifests).toContain(resolve(root, "plugins/model-fake"));
    expect(manifests).toHaveLength(44);
  });
});
