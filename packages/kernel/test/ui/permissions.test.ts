import { fileURLToPath } from "node:url";
import { defineExtension, type ExtensionManifest } from "@capybara-hq/plugin-sdk";
import { startTestPostgres, startTestRedis } from "@capybara-hq/testing";
import { Redis } from "ioredis";
import { sql } from "kysely";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createBusSubscriber } from "../../src/ctx/bus.js";
import type { KernelDeps } from "../../src/ctx/create-ctx.js";
import { createKeyring } from "../../src/ctx/secrets.js";
import { migrate } from "../../src/db/migrator.js";
import { createDb } from "../../src/db/pool.js";
import type { ExtensionHost } from "../../src/extensions/host.js";
import {
  computePermissionSet,
  type PermissionSet,
  permissionKeys,
} from "../../src/extensions/permission-set.js";
import {
  isSensitivePermissionKey,
  permissionGroups,
  permissionKeyItems,
} from "../../src/extensions/permission-view.js";
import { ExtensionRegistry } from "../../src/extensions/registry.js";
import { LockService } from "../../src/infra/lock/lock.service.js";
import { createLogger } from "../../src/log.js";
import { EmbedTickets } from "../../src/ui/embed-tickets.js";
import {
  declaredFixtureFacts,
  grantDeclaredRevision,
} from "../helpers/approve-configured-fixture.js";
import { testHost } from "../helpers/extensions.js";

/**
 * UI permissions (spec §4.1, review focus 5): `ui.view:*` and `ui.embed:*` are keys of the
 * revision's permission set; the `ui` group of the permission list is sensitive when it has an
 * embed. Every revision, an upgrade adding only a view included, is admitted by its own grant.
 */

const fx = (n: string) =>
  fileURLToPath(new URL(`../fixtures/plugins/${n}/index.ts`, import.meta.url));

const manifest = (ui: ExtensionManifest["permissions"]) =>
  defineExtension({
    name: "ui-demo",
    version: "0.1.0",
    sdk: "^0.1.0-rc.0",
    provides: [],
    ui: [
      ...(ui?.ui?.views ?? []).map((id) => ({
        id,
        title: { zh: id, en: id },
        slot: "conversation.panel" as const,
        kind: "view" as const,
      })),
      ...(ui?.ui?.embeds ?? []).map((id) => ({
        id,
        title: { zh: id, en: id },
        slot: "org.page" as const,
        kind: "embed" as const,
        path: "/ui/x",
      })),
    ],
    permissions: ui ?? {},
    setup() {},
  });

describe("permissionKeys / permissionGroups 的 ui 项", () => {
  it("views → ui.view:<id>，embeds → ui.embed:<id>；旧快照缺 ui 时按空处理", async () => {
    const set = await computePermissionSet(
      manifest({
        http: [{ method: "GET", path: "/ui/x", access: "public" }],
        ui: { views: ["tasks", "notes"], embeds: ["board"] },
      }),
      "/tmp",
    );
    expect(set.permissions.ui).toEqual({
      views: ["notes", "tasks"],
      embeds: ["board"],
      components: [],
    });
    expect(permissionKeys(set)).toEqual([
      "permissions.http.public:GET /ui/x",
      "ui.embed:board",
      "ui.view:notes",
      "ui.view:tasks",
    ]);
    const old = structuredClone(set) as PermissionSet;
    delete (old.permissions as Partial<PermissionSet["permissions"]>).ui;
    expect(permissionKeys(old)).toEqual(["permissions.http.public:GET /ui/x"]);
  });

  it("ui 分组：只有 view 时不敏感；含 embed 时敏感", async () => {
    const views = await computePermissionSet(manifest({ ui: { views: ["tasks"] } }), "/tmp");
    expect(permissionGroups(views).find((g) => g.category === "ui")).toEqual({
      category: "ui",
      sensitive: false,
      items: ["view:tasks"],
      entries: [{ value: "view:tasks", sensitive: false }],
    });
    const both = await computePermissionSet(
      manifest({
        http: [{ method: "GET", path: "/ui/x", access: "public" }],
        ui: { views: ["tasks"], embeds: ["board"] },
      }),
      "/tmp",
    );
    expect(permissionGroups(both).find((g) => g.category === "ui")).toEqual({
      category: "ui",
      sensitive: true,
      items: ["view:tasks", "embed:board"],
      entries: [
        { value: "view:tasks", sensitive: false },
        { value: "embed:board", sensitive: true, reason: "ui_embed" },
      ],
    });
  });
});

describe("permissionKeyItems：权限键逐项的敏感标记与原因码", () => {
  it("与 isSensitivePermissionKey 一致，并给出原因码", () => {
    expect(
      permissionKeyItems([
        "permissions.secrets",
        "config.deployment.secret:token",
        "permissions.http.public:GET /hook",
        "permissions.tools:echo",
        "permissions.hooks:run.start",
        "provides:device-provider@1",
        "provides:object-store@1",
        "provides:identity-source@1",
        "ui.embed:board",
        "ui.view:tasks",
        "provides:counter@1",
        "permissions.network:api.example.com",
      ]),
    ).toEqual([
      { value: "permissions.secrets", sensitive: true, reason: "secrets" },
      { value: "config.deployment.secret:token", sensitive: true, reason: "secrets" },
      { value: "permissions.http.public:GET /hook", sensitive: true, reason: "public_routes" },
      { value: "permissions.tools:echo", sensitive: true, reason: "tools" },
      { value: "permissions.hooks:run.start", sensitive: true, reason: "hooks" },
      { value: "provides:device-provider@1", sensitive: true, reason: "device_provider" },
      { value: "provides:object-store@1", sensitive: true, reason: "object_store" },
      { value: "provides:identity-source@1", sensitive: true, reason: "identity_source" },
      { value: "ui.embed:board", sensitive: true, reason: "ui_embed" },
      { value: "ui.view:tasks", sensitive: false },
      { value: "provides:counter@1", sensitive: false },
      { value: "permissions.network:api.example.com", sensitive: false },
    ]);
  });
});

describe("isSensitivePermissionKey：与 permissionGroups 同一套敏感类别", () => {
  it("密钥、公开路由、工具、hook、敏感能力、embed 为敏感；其余不是", () => {
    const sensitive = [
      "permissions.secrets",
      "config.deployment.secret:apiKey",
      "config.deployment.secret:<root>",
      "permissions.http.public:POST /events",
      "permissions.http.embed:GET /ui/data",
      "permissions.tools:write",
      "permissions.hooks:run.completed",
      "provides:channel@1",
      "provides:directory@1",
      "provides:identity-source@1",
      "ui.embed:board",
    ];
    const plain = [
      "provides:counter@1",
      "requires:channel@1",
      "config.deployment:region",
      "table:todos",
      "permissions.http.member:GET /a",
      "permissions.http.admin:GET /a",
      "permissions.network:a.example.com",
      "permissions.models:x (chat)",
      "permissions.storage",
      "ui.view:tasks",
    ];
    for (const k of sensitive) expect(isSensitivePermissionKey(k), k).toBe(true);
    for (const k of plain) expect(isSensitivePermissionKey(k), k).toBe(false);
  });

  it("与 permissionGroups 一致：敏感分组里的每一项对应的键都敏感", async () => {
    const set = await computePermissionSet(
      manifest({
        secrets: true,
        tools: ["write"],
        http: [
          { method: "GET", path: "/ui/x", access: "public" },
          { method: "POST", path: "/hook", access: "public" },
        ],
        network: ["a.example.com"],
        ui: { views: ["tasks"], embeds: ["board"] },
      }),
      "/tmp",
    );
    const keys = permissionKeys(set);
    const flagged = keys.filter(isSensitivePermissionKey).sort();
    expect(flagged).toEqual([
      "permissions.http.public:GET /ui/x",
      "permissions.http.public:POST /hook",
      "permissions.secrets",
      "permissions.tools:write",
      "ui.embed:board",
    ]);
  });
});

describe("ExtensionHost.load: an upgrade adding a view or an embed, and a rollback, by their own grants", () => {
  let pg: Awaited<ReturnType<typeof startTestPostgres>>;
  let rd: Awaited<ReturnType<typeof startTestRedis>>;
  let deps: KernelDeps;
  let redis: Redis;
  let sub: ReturnType<typeof createBusSubscriber>;
  const hosts: ExtensionHost[] = [];
  const noop = (): void => {};

  const host = () => {
    const h = testHost(deps, {}, { registry: new ExtensionRegistry() });
    hosts.push(h);
    return h;
  };
  const grant = async (fixture: string) =>
    grantDeclaredRevision(deps.db, await declaredFixtureFacts(fx(fixture)));

  beforeAll(async () => {
    [pg, rd] = await Promise.all([startTestPostgres(), startTestRedis()]);
    await migrate(pg.url, {
      schema: "capybara",
      dir: fileURLToPath(new URL("../../src/migrations", import.meta.url)),
    });
    redis = new Redis(rd.url);
    sub = createBusSubscriber(() => new Redis(rd.url));
    deps = {
      db: createDb(pg.url, 5),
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
      log: { info: noop, warn: noop, error: noop },
    };
  });
  afterAll(async () => {
    await sub?.close();
    redis?.disconnect();
    await deps?.db.destroy();
    await Promise.all([pg?.stop(), rd?.stop()]);
  });
  beforeEach(async () => {
    await sql`TRUNCATE capybara.extension_revision_grants CASCADE`.execute(deps.db);
    // 0.1.0 approved (as `capybara bootstrap approve` would)
    await grant("ui-a");
  });
  afterEach(async () => {
    await Promise.all(hosts.splice(0).map((h) => h.close()));
  });

  it("does not load an upgrade that only adds a view until its own revision is granted", async () => {
    const h = host();
    await h.load([fx("ui-a-view")]);
    expect(h.manifests()).toEqual([]);
    expect(h.pending()).toEqual([
      expect.objectContaining({
        plugin: "ui-a",
        version: "0.2.0",
        reason: "grant",
        status: "missing_grant",
      }),
    ]);
    await grant("ui-a-view");
    expect(await h.activatePending()).toEqual(["ui-a"]);
    expect(h.manifests().map((m) => `${m.name}@${m.version}`)).toEqual(["ui-a@0.2.0"]);
  });

  it("serves a rollback only under its own grant, never under the newer revision's", async () => {
    await sql`TRUNCATE capybara.extension_revision_grants CASCADE`.execute(deps.db);
    await grant("ui-a-view");
    await host().load([fx("ui-a-view")]);
    expect(hosts[0]?.manifests().map((m) => m.version)).toEqual(["0.2.0"]);
    await Promise.all(hosts.splice(0).map((h) => h.close()));
    const old = host();
    await old.load([fx("ui-a")]);
    expect(old.manifests()).toEqual([]);
    expect(old.pending()).toEqual([
      expect.objectContaining({ plugin: "ui-a", version: "0.1.0", reason: "grant" }),
    ]);
    await grant("ui-a");
    expect(await old.activatePending()).toEqual(["ui-a"]);
  });

  it("does not load an upgrade that adds an embed without its own grant", async () => {
    const h = host();
    await h.load([fx("ui-a-embed")]);
    expect(h.manifests()).toEqual([]);
    expect(h.pending()).toEqual([
      expect.objectContaining({ plugin: "ui-a", version: "0.3.0", reason: "grant" }),
    ]);
  });
});
