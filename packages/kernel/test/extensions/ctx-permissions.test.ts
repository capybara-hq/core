import { getEventListeners } from "node:events";
import { fileURLToPath } from "node:url";
import {
  defineExtension,
  type ExtensionManifest,
  ExtensionPermissionError,
  type ToolSpec,
} from "@capybara-hq/plugin-sdk";
import { startTestPostgres, startTestRedis } from "@capybara-hq/testing";
import { Redis } from "ioredis";
import { sql } from "kysely";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createBusSubscriber } from "../../src/ctx/bus.js";
import { createExtensionContext, type KernelDeps } from "../../src/ctx/create-ctx.js";
import { createKeyring } from "../../src/ctx/secrets.js";
import { kernelDb } from "../../src/db/kernel-schema.js";
import { migrate } from "../../src/db/migrator.js";
import { createDb } from "../../src/db/pool.js";
import { setupInstance } from "../../src/extensions/instance.js";
import { computePermissionSet } from "../../src/extensions/permission-set.js";
import { type LeaseState, RevisionLeases } from "../../src/extensions/revocation-leases.js";
import { currentScope } from "../../src/infra/database/org-scope.js";
import { LockService } from "../../src/infra/lock/lock.service.js";
import { createLogger } from "../../src/log.js";
import { EmbedTickets } from "../../src/ui/embed-tickets.js";
import { gate } from "../helpers/runs.js";

let pg: Awaited<ReturnType<typeof startTestPostgres>>;
let rd: Awaited<ReturnType<typeof startTestRedis>>;
let deps: KernelDeps;
let redis: Redis;
let sub: ReturnType<typeof createBusSubscriber>;
const quiet = { info() {}, warn() {}, error() {} };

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
    log: quiet,
  };
});
afterAll(async () => {
  await sub?.close();
  redis?.disconnect();
  await deps?.db.destroy();
  await Promise.all([pg?.stop(), rd?.stop()]);
});
beforeEach(async () => {
  await sql`TRUNCATE capybara.audit_events`.execute(deps.db);
  await redis.flushdb();
});

const mf = (over: Partial<ExtensionManifest> = {}) =>
  defineExtension({
    name: "perm-test",
    version: "0.1.0",
    sdk: "^0.1.0-rc.0",
    provides: [],
    setup() {},
    ...over,
  });

const denials = async () =>
  kernelDb(deps.db)
    .selectFrom("audit_events")
    .select(["action", "target", "detail"])
    .where("action", "=", "extension.permission_denied")
    .execute();

const spec = (name: string): ToolSpec => ({ name, description: "Probe.", inputSchema: {} });
const handler = async () => ({ content: [] });

describe("ctx.models (permissions.models)", () => {
  it("without permissions.models (or with an empty list) ctx.models throws and audits", async () => {
    for (const permissions of [{}, { models: [] }]) {
      const ctx = createExtensionContext(deps, mf({ permissions }), {});
      expect(() => ctx.models).toThrow(ExtensionPermissionError);
      expect(Object.keys(ctx)).not.toContain("models");
      await ctx.close();
    }
    expect((await denials())[0]?.detail).toMatchObject({ item: "permissions.models" });
  });

  it("calls the broker with a frozen copy of the declared purposes and the instance signal", async () => {
    const seen: { plugin: string; declared: unknown; signal: AbortSignal }[] = [];
    const models = {
      embeddings: {
        embed: async (plugin: string, declared: unknown, _req: unknown, signal: AbortSignal) => {
          seen.push({ plugin, declared, signal });
          return { vectors: [], model: { provider: "p", id: "m" }, dimensions: 8 };
        },
        describe: async () => null,
      },
      images: {
        generateForExtension: async () => {
          throw new Error("not called");
        },
        describeForExtension: async () => null,
      },
    };
    const declared = [
      { purpose: "perm-test.memory", kind: "embedding" as const, label: { zh: "记", en: "M" } },
    ];
    const manifest = mf({ permissions: { models: declared } });
    const ctx = createExtensionContext({ ...deps, models }, manifest, {});
    // the extension changes its manifest object after approval: the ctx keeps the approved copy
    declared.push({ purpose: "other.x", kind: "embedding", label: { zh: "x", en: "x" } });
    await ctx.models.embed({ orgId: "o", purpose: "perm-test.memory", input: [] });
    expect(seen[0]?.plugin).toBe("perm-test");
    expect(seen[0]?.declared).toEqual([declared[0]]);
    expect(Object.isFrozen(seen[0]?.declared)).toBe(true);
    expect(seen[0]?.signal).toBe(ctx.signal);
    await ctx.close();
  });

  it("generateImage goes to the image broker; describe dispatches on the declared kind", async () => {
    const calls: string[] = [];
    let imageSignal: AbortSignal | undefined;
    const models = {
      embeddings: {
        embed: async () => {
          throw new Error("not called");
        },
        describe: async (_plugin: string, _declared: unknown, req: { purpose: string }) => {
          calls.push(`embeddings.describe ${req.purpose}`);
          return null;
        },
      },
      images: {
        generateForExtension: async (
          plugin: string,
          _declared: unknown,
          req: { purpose: string },
          signal: AbortSignal,
        ) => {
          calls.push(`images.generate ${plugin} ${req.purpose}`);
          imageSignal = signal;
          return {
            images: [],
            model: { provider: "p", id: "i" },
            size: { width: 1, height: 1 },
          };
        },
        describeForExtension: async (
          _plugin: string,
          _declared: unknown,
          req: { purpose: string },
        ) => {
          calls.push(`images.describe ${req.purpose}`);
          return null;
        },
      },
    };
    const manifest = mf({
      permissions: {
        models: [
          { purpose: "perm-test.memory", kind: "embedding", label: { zh: "记", en: "M" } },
          { purpose: "perm-test.art", kind: "image_generation", label: { zh: "图", en: "A" } },
        ],
      },
    });
    const ctx = createExtensionContext({ ...deps, models }, manifest, {});
    await ctx.models.generateImage({ orgId: "o", purpose: "perm-test.art", prompt: "x" });
    await ctx.models.describe({ orgId: "o", purpose: "perm-test.art" });
    await ctx.models.describe({ orgId: "o", purpose: "perm-test.memory" });
    // an undeclared purpose reaches no broker: refused with a text that names no kind
    await expect(
      ctx.models.describe({ orgId: "o", purpose: "perm-test.other" }),
    ).rejects.toMatchObject({
      code: "model.purpose_unknown",
      message:
        'Extension perm-test declared no model purpose "perm-test.other" in permissions.models',
    });
    expect(calls).toEqual([
      "images.generate perm-test perm-test.art",
      "images.describe perm-test.art",
      "embeddings.describe perm-test.memory",
    ]);
    expect(imageSignal).toBe(ctx.signal);
    await ctx.close();
  });

  it("without a broker (a ctx built alone) ctx.models calls reject", async () => {
    const ctx = createExtensionContext(
      deps,
      mf({
        permissions: {
          models: [{ purpose: "perm-test.m", kind: "embedding", label: { zh: "m", en: "m" } }],
        },
      }),
      {},
    );
    await expect(ctx.models.describe({ orgId: "o", purpose: "perm-test.m" })).rejects.toThrow(
      /not available/,
    );
    await ctx.close();
  });
});

describe("ctx.triggers (permissions.triggers)", () => {
  const event = {
    orgId: "o1",
    type: "item.created",
    subject: { kind: "item", id: "1", title: "One" },
    facts: {},
    summary: "Item one was created.",
    dedupeKey: "k",
  };

  it("without permissions.triggers ctx.triggers throws and audits", async () => {
    const ctx = createExtensionContext(deps, mf(), {});
    expect(() => ctx.triggers).toThrow(ExtensionPermissionError);
    expect(Object.keys(ctx)).not.toContain("triggers");
    await ctx.close();
    expect((await denials())[0]?.detail).toMatchObject({ item: "permissions.triggers" });
  });

  it("emits through the backend as this extension, with a frozen copy of the declared types, in the event's org scope", async () => {
    const seen: { plugin: string; declared: readonly string[]; scope: unknown }[] = [];
    const triggers = () => ({
      emit: async (plugin: string, declared: readonly string[], _event: unknown) => {
        seen.push({ plugin, declared, scope: currentScope() });
        return { eventId: "e1", duplicate: false };
      },
      causeOf: async () => "h1",
    });
    const emit = ["item.created"];
    const ctx = createExtensionContext(
      {
        ...deps,
        triggers,
        durableEffects: () => ({
          prepare: async () => {
            throw new Error("Unexpected staged effect");
          },
          commit: async (plugin, _org, _key, effect) => {
            if (effect.kind !== "trigger") throw new Error("Unexpected effect");
            return triggers().emit(plugin, Object.freeze(["item.created"]), effect.data);
          },
        }),
      },
      mf({ permissions: { triggers: { emit } } }),
      {},
    );
    // the extension changes its manifest object after approval: the ctx keeps the approved copy
    emit.push("item.secret");
    expect(await ctx.triggers.emit(event, { idempotencyKey: "test-key" })).toEqual({
      eventId: "e1",
      duplicate: false,
    });
    expect(seen).toEqual([
      { plugin: "perm-test", declared: ["item.created"], scope: { kind: "org", orgId: "o1" } },
    ]);
    expect(Object.isFrozen(seen[0]?.declared)).toBe(true);
    await expect(
      ctx.triggers.emit({ ...event, orgId: "" }, { idempotencyKey: "test-key" }),
    ).rejects.toMatchObject({
      code: "invalid_event",
    });
    await ctx.close();
  });

  it("the backend gets one plain snapshot: getters read once, cause.call kept by reference", async () => {
    const got: unknown[] = [];
    const triggers = () => ({
      emit: async (_plugin: string, _declared: readonly string[], e: unknown) => {
        got.push(e);
        return { eventId: "e1", duplicate: false };
      },
      causeOf: async () => "h1",
    });
    const ctx = createExtensionContext(
      {
        ...deps,
        triggers,
        durableEffects: () => ({
          prepare: async () => {
            throw new Error("Unexpected staged effect");
          },
          commit: async (plugin, _org, _key, effect) => {
            if (effect.kind !== "trigger") throw new Error("Unexpected effect");
            return triggers().emit(plugin, Object.freeze(["item.created"]), effect.data);
          },
        }),
      },
      mf({ permissions: { triggers: { emit: ["item.created"] } } }),
      {},
    );
    let reads = 0;
    const call = { orgId: "o1", signal: new AbortController().signal } as never;
    const e = { ...event, cause: { call } };
    Object.defineProperty(e, "type", {
      enumerable: true,
      get: () => (reads++ === 0 ? "item.created" : "item.secret"),
    });
    await ctx.triggers.emit(e, { idempotencyKey: "test-key" });
    expect(reads).toBe(1);
    const snap = got[0] as typeof e;
    expect(snap).not.toBe(e);
    expect(Object.getOwnPropertyDescriptor(snap, "type")?.value).toBe("item.created");
    expect(snap.cause.call).toBe(call);
    // data that cannot be cloned is refused, never passed on
    await expect(
      ctx.triggers.emit(
        { ...event, facts: { f: (() => 1) as never } },
        { idempotencyKey: "test-key" },
      ),
    ).rejects.toMatchObject({ code: "invalid_event" });
    expect(got).toHaveLength(1);
    await ctx.close();
  });

  it("causeOf asks the backend as this extension, in the call's org scope", async () => {
    const seen: { plugin: string; orgId: string; call: unknown; scope: unknown }[] = [];
    const triggers = () => ({
      emit: async () => ({ eventId: "e1", duplicate: false }),
      causeOf: async (plugin: string, orgId: string, call: unknown) => {
        seen.push({ plugin, orgId, call, scope: currentScope() });
        return "h1";
      },
    });
    const ctx = createExtensionContext(
      { ...deps, triggers },
      mf({ permissions: { triggers: { emit: ["item.created"] } } }),
      {},
    );
    const call = { orgId: "o1" } as never;
    expect(await ctx.triggers.causeOf(call)).toBe("h1");
    expect(seen).toEqual([
      { plugin: "perm-test", orgId: "o1", call, scope: { kind: "org", orgId: "o1" } },
    ]);
    // the call is passed by reference: the pipeline's call scope is a symbol-keyed field
    expect(seen[0]?.call).toBe(call);
    for (const bad of [{ orgId: "" }, null, "o1"])
      await expect(ctx.triggers.causeOf(bad as never)).rejects.toMatchObject({
        code: "invalid_event",
      });
    expect(seen).toHaveLength(1);
    await ctx.close();
  });

  it("without a backend (a ctx built alone, the CLI) emit rejects", async () => {
    const ctx = createExtensionContext(
      deps,
      mf({ permissions: { triggers: { emit: ["item.created"] } } }),
      {},
    );
    await expect(ctx.triggers.emit(event, { idempotencyKey: "test-key" })).rejects.toThrow(
      "not available",
    );
    await ctx.close();
  });
});

describe("ctx.inbox (permissions.inbox)", () => {
  const item = { orgId: "o1", accountId: "a1", kind: "item.assigned", title: "Assigned" };

  it("without permissions.inbox ctx.inbox throws ExtensionPermissionError and audits", async () => {
    const ctx = createExtensionContext(deps, mf(), {});
    expect(() => ctx.inbox).toThrow(ExtensionPermissionError);
    expect(Object.keys(ctx)).not.toContain("inbox");
    await ctx.close();
    expect((await denials())[0]?.detail).toMatchObject({ item: "permissions.inbox" });
  });

  it("posts and resolves as this extension, from a plain copy, in the item's org scope", async () => {
    const seen: { op: string; source?: unknown; args: unknown; scope: unknown }[] = [];
    const inbox = () => ({
      post: async (source: unknown, p: unknown) => {
        seen.push({ op: "post", source, args: p, scope: currentScope() });
        return { itemId: "i1" };
      },
      resolveForPlugin: async (plugin: string, orgId: string, itemId: string) => {
        seen.push({ op: "resolve", args: { plugin, orgId, itemId }, scope: currentScope() });
      },
    });
    const ctx = createExtensionContext(
      {
        ...deps,
        inbox,
        durableEffects: () => ({
          prepare: async () => {
            throw new Error("Unexpected staged effect");
          },
          commit: async (plugin, _org, _key, effect) => {
            if (effect.kind !== "inbox.post") throw new Error("Unexpected effect");
            return inbox().post({ kind: "plugin", plugin }, effect.data);
          },
        }),
      },
      mf({ permissions: { inbox: true } }),
      {},
    );
    expect(await ctx.inbox.post(item, { idempotencyKey: "test-key" })).toEqual({ itemId: "i1" });
    await ctx.inbox.resolve({ orgId: "o1", itemId: "i1" });
    expect(seen).toEqual([
      {
        op: "post",
        source: { kind: "plugin", plugin: "perm-test" },
        args: item,
        scope: { kind: "org", orgId: "o1" },
      },
      {
        op: "resolve",
        args: { plugin: "perm-test", orgId: "o1", itemId: "i1" },
        scope: { kind: "org", orgId: "o1" },
      },
    ]);
    expect(seen[0]?.args).not.toBe(item);
    await expect(
      ctx.inbox.post({ ...item, orgId: "" }, { idempotencyKey: "test-key" }),
    ).rejects.toMatchObject({
      code: "invalid_item",
    });
    await ctx.close();
  });

  it("without a backend (a ctx built alone, the CLI) post rejects", async () => {
    const ctx = createExtensionContext(deps, mf({ permissions: { inbox: true } }), {});
    await expect(ctx.inbox.post(item, { idempotencyKey: "test-key" })).rejects.toThrow(
      "not available",
    );
    await ctx.close();
  });
});

describe("ctx 按权限清单构造", () => {
  it("未声明 secrets：访问抛 ExtensionPermissionError 并写审计（每个插件每项只记一次）", async () => {
    const ctx = createExtensionContext(deps, mf(), {});
    expect(() => ctx.secrets).toThrow(ExtensionPermissionError);
    expect(() => ctx.secrets.get("o", "k")).toThrow(/permissions\.secrets/);
    await ctx.close();
    const rows = await denials();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.target).toBe("perm-test");
    expect(rows[0]?.detail).toMatchObject({ item: "permissions.secrets" });
    // 另一个 ctx（如另一副本）再次越权同一项：仍只记一次
    const again = createExtensionContext(deps, mf(), {});
    expect(() => again.secrets).toThrow(ExtensionPermissionError);
    await again.close();
    expect(await denials()).toHaveLength(1);
    // 去重键带 TTL
    const keys = await redis.keys("capk:*");
    expect(keys).toHaveLength(1);
    expect(await redis.ttl(keys[0] as string)).toBeGreaterThan(0);
  });

  it("未声明 secrets：展开 / 列举 / 打印 ctx 不触发越权（getter 不可枚举）", async () => {
    const ctx = createExtensionContext(deps, mf(), {});
    expect(() => ({ ...ctx })).not.toThrow();
    expect(Object.keys(ctx)).not.toContain("secrets");
    expect(() => JSON.stringify(Object.fromEntries(Object.entries(ctx)))).not.toThrow();
    expect("secrets" in ctx).toBe(true);
    await ctx.close();
    expect(await denials()).toEqual([]);
  });

  it("exposes the secret store for writes without granting plaintext reads", async () => {
    const ctx = createExtensionContext(deps, mf({ permissions: { secrets: true } }), {});
    expect(Object.keys(ctx)).toContain("secrets");
    expect(typeof { ...ctx }.secrets.set).toBe("function");
    await expect(ctx.secrets.get("o", "k")).rejects.toBeInstanceOf(ExtensionPermissionError);
    await ctx.close();
  });

  it("未声明 storage：访问抛 ExtensionPermissionError 并写审计；getter 不可枚举", async () => {
    const ctx = createExtensionContext(deps, mf(), {});
    expect(() => ctx.storage).toThrow(ExtensionPermissionError);
    expect(() => ctx.storage.head("o", "k")).toThrow(/permissions\.storage/);
    expect(Object.keys(ctx)).not.toContain("storage");
    expect(() => ({ ...ctx })).not.toThrow();
    await ctx.close();
    const rows = await denials();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.detail).toMatchObject({ item: "permissions.storage" });
  });

  it("声明了 storage：可取到 ctx.storage；没有对象存储提供方时每个方法 reject storage.unavailable", async () => {
    const ctx = createExtensionContext(deps, mf({ permissions: { storage: true } }), {});
    expect(Object.keys(ctx)).toContain("storage");
    const s = ctx.storage;
    const calls = [
      s.put("o", "k", new Uint8Array(1), { contentType: "text/plain" }),
      s.get("o", "k"),
      s.head("o", "k"),
      s.delete("o", "k"),
      s.deletePrefix("o", ""),
      s.list("o", ""),
      s.presignGet("o", "k", { ttlSeconds: 60 }),
      s.presignPut("o", "k", { contentType: "text/plain", maxSize: 1, ttlSeconds: 60 }),
    ];
    for (const c of calls) await expect(c).rejects.toThrow(/storage\.unavailable/);
    await ctx.close();
    expect(await denials()).toEqual([]);
  });

  it("http.route: only a declared method + path; the record carries access and its mount", async () => {
    const ctx = createExtensionContext(
      deps,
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
          http: [
            { method: "GET", path: "/items", access: "member" },
            { method: "PUT", path: "/settings", access: "admin" },
            { method: "POST", path: "/hook", access: "public" },
            { method: "GET", path: "/ui/page", access: "public" },
            { method: "GET", path: "/ui/data", access: "embed", surfaces: ["page"] },
          ],
          ui: { embeds: ["page"] },
        },
      }),
      {},
    );
    const h = async () => new Response("ok");
    ctx.http.registerRouter({ "GET /items": h });
    ctx.http.registerRouter({ "PUT /settings": h });
    ctx.http.registerRouter({ "POST /hook": h });
    ctx.http.registerRouter({ "GET /ui/page": h });
    ctx.http.registerRouter({ "GET /ui/data": h });
    // declared only as GET: POST is refused; undeclared paths too
    expect(() => ctx.http.registerRouter({ "POST /items": h })).toThrow(ExtensionPermissionError);
    expect(() => ctx.http.registerRouter({ "GET /b": h })).toThrow(/permissions\.http.*GET \/b/);
    expect(() => ctx.http.registerRouter({ "GET /items": h })).toThrow(
      /duplicate route GET \/items/,
    );
    expect(ctx.routes.map((r) => [r.plugin, r.method, r.path, r.access])).toEqual([
      ["perm-test", "GET", "/plugins/perm-test/orgs/:orgId/items", "member"],
      ["perm-test", "PUT", "/plugins/perm-test/orgs/:orgId/settings", "admin"],
      ["perm-test", "POST", "/plugins/perm-test/hook", "public"],
      ["perm-test", "GET", "/plugins/perm-test/ui/page", "public"],
      ["perm-test", "GET", "/plugins/perm-test/ui/data", "embed"],
    ]);
    // the record's embed verifier is the extension's own ctx.ui.verifyEmbedToken
    for (const r of ctx.routes) {
      expect(r.verifyEmbed).toBe(ctx.ui.verifyEmbedToken);
      expect(r.handler).toBe(h);
    }
    expect(await ctx.routes[4]?.verifyEmbed("not-a-token")).toBeNull();
    await ctx.close();
    expect(ctx.routes).toEqual([]);
    const items = (await denials()).map((r) => (r.detail as { item: string }).item).sort();
    expect(items).toEqual(["permissions.http GET /b", "permissions.http POST /items"]);
  });

  it("没有 permissions.http：任何路由都被拒绝", async () => {
    const ctx = createExtensionContext(deps, mf(), {});
    expect(() => ctx.http.registerRouter({ "GET /a": async () => new Response() })).toThrow(
      ExtensionPermissionError,
    );
    await ctx.close();
  });

  it("tools.register：只允许清单中声明的工具名", async () => {
    const ctx = createExtensionContext(deps, mf({ permissions: { tools: ["echo"] } }), {});
    ctx.tools.register(spec("echo"), handler);
    expect(() => ctx.tools.register(spec("other"), handler)).toThrow(ExtensionPermissionError);
    expect(() => ctx.tools.register(spec("other"), handler)).toThrow(/permissions\.tools.*other/);
    expect(ctx.registeredTools.map((t) => t.spec.name)).toEqual(["echo"]);
    await ctx.close();
    expect(await denials()).toHaveLength(1);
  });

  it.each([true, false])(
    "denies external writes without a revision lease or isolated binding (inProcess=%s)",
    async (inProcess) => {
      const backend = {
        appendExternal: vi.fn(),
        setExternalState: vi.fn(),
        authorizeDraft: vi.fn(),
      };
      const ctx = createExtensionContext(
        { ...deps, externalConversations: () => backend },
        mf({ provides: ["conversation-target@1"] }),
        {},
        undefined,
        { sha256: inProcess ? "a".repeat(64) : null, inProcess },
      );
      const args = { orgId: "org", conversationId: "conversation" };
      const refusal = inProcess ? "ExtensionPermissionError" : "CtxReadError";
      try {
        await expect(
          ctx.conversations.appendExternal({ ...args, events: [] }),
        ).rejects.toMatchObject({ name: refusal });
        await expect(
          ctx.conversations.setExternalState({ ...args, state: "idle" }),
        ).rejects.toMatchObject({ name: refusal });
        await expect(
          ctx.conversations.streamExternalText({ ...args, messageId: "d", text: "x" }),
        ).rejects.toMatchObject({ name: refusal });
        for (const fn of Object.values(backend)) expect(fn).not.toHaveBeenCalled();
      } finally {
        await ctx.close();
      }
    },
  );

  it.each(["partially_revoked", "revoked", "unavailable"] as const)(
    "checks the target lease on every external write (%s)",
    async (status) => {
      const key = "provides:conversation-target@1";
      let epoch = "1";
      const leases = new RevisionLeases({
        epochs: { start: () => {}, fresh: () => epoch, ensureFresh: async () => epoch },
        read: async (sha256s) => {
          const allowed = epoch === "1";
          if (!allowed && status === "unavailable") throw new Error("grant read failed");
          const state: LeaseState = {
            status: allowed || status === "unavailable" ? "approved" : status,
            generation: 1,
            refused: new Set(allowed ? [] : [key]),
            serving: new Set(allowed ? [key] : []),
            realmsRevoked: [],
          };
          return new Map(sha256s.map((sha256) => [sha256, state]));
        },
        onUnload: () => {},
        onRestored: () => {},
        now: () => 0,
      });
      const backend = {
        appendExternal: vi.fn(),
        setExternalState: vi.fn(),
        authorizeDraft: vi.fn(),
      };
      const ctx = createExtensionContext(
        { ...deps, leases, externalConversations: () => backend },
        mf({ provides: ["conversation-target@1"] }),
        {},
        undefined,
        { sha256: "a".repeat(64) },
      );
      const args = { orgId: "org", conversationId: "conversation" };
      const append = () => ctx.conversations.appendExternal({ ...args, events: [] });
      const update = () => ctx.conversations.setExternalState({ ...args, state: "idle" });
      const stream = () =>
        ctx.conversations.streamExternalText({ ...args, messageId: "draft", text: "partial" });
      await append();
      await update();
      await stream();
      epoch = "2";
      await expect(stream()).rejects.toThrow(ExtensionPermissionError);
      expect(backend.authorizeDraft).toHaveBeenCalledTimes(1);
      await expect(append()).rejects.toThrow(ExtensionPermissionError);
      await expect(update()).rejects.toThrow(ExtensionPermissionError);
      expect(backend.appendExternal).toHaveBeenCalledTimes(1);
      expect(backend.setExternalState).toHaveBeenCalledTimes(1);
      await ctx.close();
    },
  );

  it("refuses an undeclared capability with what to declare, and a revoked one as the platform's", async () => {
    // the revision's grant: it serves kv and had lock, which the platform revoked; it never
    // reviewed bus (the manifest does not declare it)
    const state: LeaseState = {
      status: "partially_revoked",
      generation: 1,
      refused: new Set(["permissions.lock"]),
      serving: new Set(["permissions.kv"]),
      realmsRevoked: [],
    };
    const leases = new RevisionLeases({
      epochs: { start: () => {}, fresh: () => "1", ensureFresh: async () => "1" },
      read: async (sha256s) => new Map(sha256s.map((sha256) => [sha256, state])),
      onUnload: () => {},
      onRestored: () => {},
      now: () => 0,
    });
    const ctx = createExtensionContext(
      { ...deps, leases },
      mf({ permissions: { kv: true, lock: true } }),
      {},
      undefined,
      { sha256: "a".repeat(64) },
    );
    await expect(ctx.kv.get("k")).resolves.toBeNull();
    const undeclared = await ctx.bus.publish("t", {}).catch((err: unknown) => err);
    expect(undeclared).toBeInstanceOf(ExtensionPermissionError);
    expect((undeclared as Error).message).toBe(
      'extension perm-test: not allowed; declare "bus" in the permissions of the extension manifest, then republish and review it',
    );
    const revoked = await ctx.lock.acquire("x", { ttlMs: 1_000 }).catch((err: unknown) => err);
    expect(revoked).toBeInstanceOf(ExtensionPermissionError);
    expect((revoked as Error).message).toBe(
      "extension perm-test: the platform revoked permissions.lock for this revision; ask the super admin to restore it",
    );
    // a queue worker needs the declaration too
    expect(() => ctx.queue.define("jobs", async () => {})).toThrow(/declare "queue"/);
    await ctx.close();
  });

  describe("a provided implementation passes the dispatch gate", () => {
    const granted: LeaseState = {
      status: "approved",
      generation: 1,
      refused: new Set(),
      serving: new Set([
        "provides:web-search@1",
        "provides:connector@1",
        "provides:counter@1",
        "provides:identity-source@1",
        "provides:object-store@1",
        "provides:trigger-source@1",
        "provides:model-provider@2",
      ]),
      realmsRevoked: [],
    };
    /** Leases over a controllable clock, epoch and read (`hang`: the read never settles). */
    const setup = (beforeRead?: () => Promise<void>) => {
      const world = { now: 0, epoch: "1", fail: false, hang: false };
      const leases = new RevisionLeases({
        epochs: { start: () => {}, fresh: () => world.epoch, ensureFresh: async () => world.epoch },
        read: async (sha256s) => {
          if (world.hang) return new Promise(() => {});
          await beforeRead?.();
          if (world.fail) throw new Error("the grant read failed");
          return new Map(sha256s.map((sha256) => [sha256, granted]));
        },
        onUnload: () => {},
        onRestored: () => {},
        now: () => world.now,
      });
      return { world, leases };
    };
    class Provider {
      #secret = "hidden";
      calls = 0;
      get secret(): string {
        return this.#secret;
      }
      set secret(value: string) {
        this.#secret = value;
      }
      get lookup(): () => string {
        return () => this.#secret;
      }
      events(): string {
        this.calls += 1;
        return this.#secret;
      }
      later(): Promise<string> {
        return Promise.resolve(this.#secret);
      }
      async search(): Promise<{ results: unknown[] }> {
        return { results: [] };
      }
      nested = {
        ping: async (): Promise<string> => "pong",
        deeper: { sync: (): string => "deep" },
      };
    }
    const provide = async (leases: RevisionLeases) => {
      const impl = new Provider();
      const ctx = createExtensionContext(
        { ...deps, leases },
        mf({ provides: ["trigger-source@1"] }),
        {},
        undefined,
        { sha256: "b".repeat(64) },
      );
      ctx.provide("trigger-source@1", impl);
      const served = (ctx as unknown as { provided: Map<string, unknown> }).provided.get(
        "trigger-source@1",
      ) as Provider;
      return { ctx, impl, served };
    };

    it.each([
      { point: "object-store@1", method: "uri", fail: false },
      { point: "object-store@1", method: "uri", fail: true },
      { point: "connector@1", method: "open", fail: false },
      { point: "connector@1", method: "open", fail: true },
      { point: "identity-source@1", method: "authorizeUrl", fail: false },
      { point: "identity-source@1", method: "authorizeUrl", fail: true },
    ] as const)(
      "awaits initial confirmation for $point.$method (read fails: $fail)",
      async ({ point, method, fail }) => {
        const started = gate();
        const release = gate();
        const { leases, world } = setup(() => {
          started.open();
          return release.promise;
        });
        world.fail = fail;
        const ctx = createExtensionContext(
          { ...deps, leases },
          mf({ provides: [point] }),
          {},
          undefined,
          { sha256: "c".repeat(64) },
        );
        // A trusted identity source may still return its URL synchronously.
        const resultValue = method === "authorizeUrl" ? "https://example.com/authorize" : {};
        const invoke = vi.fn(() =>
          method === "open" ? Promise.resolve(resultValue) : resultValue,
        );
        // an object store also carries the ObjectStore members ctx.provide checks
        const members =
          point === "object-store@1"
            ? Object.fromEntries(
                [
                  "put",
                  "get",
                  "head",
                  "delete",
                  "deletePrefix",
                  "list",
                  "presignGet",
                  "presignPut",
                ].map((m) => [m, vi.fn()]),
              )
            : {};
        ctx.provide(point, { ...members, [method]: invoke });
        const served = ctx.provided.get(point) as Record<typeof method, () => Promise<unknown>>;
        try {
          await started.promise;
          const result = served[method]();
          expect(result).toBeInstanceOf(Promise);
          expect(invoke).not.toHaveBeenCalled();
          release.open();
          if (fail) {
            await expect(result).rejects.toBeInstanceOf(ExtensionPermissionError);
            expect(invoke).not.toHaveBeenCalled();
          } else {
            await expect(result).resolves.toEqual(resultValue);
            expect(invoke).toHaveBeenCalledOnce();
          }
        } finally {
          release.open();
          await ctx.close();
        }
      },
    );

    it("waits for confirmation before starting a model method that returns an async iterable", async () => {
      const release = gate();
      const { leases } = setup(() => release.promise);
      const ctx = createExtensionContext(
        { ...deps, leases },
        mf({ provides: ["model-provider@2"] }),
        {},
        undefined,
        { sha256: "c".repeat(64) },
      );
      const stream = vi.fn(() =>
        (async function* () {
          yield "event";
        })(),
      );
      ctx.provide("model-provider@2", { stream });
      const served = (ctx as unknown as { provided: Map<string, unknown> }).provided.get(
        "model-provider@2",
      ) as { stream: typeof stream };
      try {
        const iter = served.stream()[Symbol.asyncIterator]();
        const first = iter.next();
        expect(stream).not.toHaveBeenCalled();
        release.open();
        await expect(first).resolves.toEqual({ done: false, value: "event" });
        await iter.return(undefined);
      } finally {
        release.open();
        await ctx.close();
      }
    });

    it("keeps a class provider working: #private through accessors, setters, every kind of method", async () => {
      const { leases } = setup();
      const { ctx, impl, served } = await provide(leases);
      await expect(served.search()).resolves.toEqual({ results: [] });
      // confirmed now: the synchronous paths answer at once
      expect(served.secret).toBe("hidden");
      served.secret = "changed";
      expect(impl.secret).toBe("changed");
      await expect(served.lookup()).resolves.toBe("changed");
      expect(served.events()).toBe("changed");
      expect(impl.calls).toBe(1);
      await expect(served.later()).resolves.toBe("changed");
      await expect(served.nested.ping()).resolves.toBe("pong");
      await expect(served.nested.deeper.sync()).resolves.toBe("deep");
      await ctx.close();
    });

    it("refuses every way in while the grant cannot be read, nested members included", async () => {
      const { world, leases } = setup();
      const { ctx, served } = await provide(leases);
      await expect(served.search()).resolves.toEqual({ results: [] });
      await expect(served.later()).resolves.toBe("hidden");
      world.fail = true;
      await leases.fence();
      const unconfirmed = { name: "ExtensionPermissionError" };
      await expect(served.search()).rejects.toMatchObject(unconfirmed);
      expect(() => served.events()).toThrow(/cannot be confirmed right now/);
      // a method that answers with a promise is refused with a rejected promise
      const later = served.later();
      expect(later).toBeInstanceOf(Promise);
      await expect(later).rejects.toThrow(/cannot be confirmed right now/);
      await expect(served.lookup()).rejects.toThrow(/cannot be confirmed right now/);
      await expect(served.nested.ping()).rejects.toMatchObject(unconfirmed);
      await expect(served.nested.deeper.sync()).rejects.toThrow(/cannot be confirmed right now/);
      world.fail = false;
      await leases.fence();
      expect(served.events()).toBe("hidden");
      await ctx.close();
    });

    it("refuses a synchronous dispatch once a hanging read leaves the confirmation older than 5 s", async () => {
      const { world, leases } = setup();
      const { ctx, served } = await provide(leases);
      await expect(served.search()).resolves.toEqual({ results: [] });
      // the epoch moves (a revocation may have committed) and the grant read hangs
      world.hang = true;
      world.epoch = "2";
      world.now = 1_000;
      expect(served.events()).toBe("hidden");
      world.now = 6_000;
      expect(() => served.events()).toThrow(/cannot be confirmed right now/);
      await ctx.close();
    });

    it("keeps deciding a synchronous dispatch by the last state for 5 s after an invalidation", async () => {
      const { world, leases } = setup();
      const { ctx, served } = await provide(leases);
      await expect(served.search()).resolves.toEqual({ results: [] });
      // a hint invalidates the lease; its read is slow: nothing is refused meanwhile
      world.hang = true;
      void leases.fence();
      world.now = 4_000;
      expect(served.events()).toBe("hidden");
      world.now = 5_500;
      expect(() => served.events()).toThrow(/cannot be confirmed right now/);
      await ctx.close();
    });

    it("gates every previewer of a file-preview provider (an array member)", async () => {
      const { world } = setup();
      const previewGrant: LeaseState = {
        ...granted,
        serving: new Set(["provides:file-preview@1"]),
      };
      const fileLeases = new RevisionLeases({
        epochs: { start: () => {}, fresh: () => world.epoch, ensureFresh: async () => world.epoch },
        read: (sha256s) =>
          world.fail
            ? Promise.reject(new Error("the grant read failed"))
            : Promise.resolve(new Map(sha256s.map((sha256) => [sha256, previewGrant]))),
        onUnload: () => {},
        onRestored: () => {},
        now: () => world.now,
      });
      class CsvPreviewer {
        id = "csv";
        title = { zh: "表格", en: "Table" };
        accepts = { extensions: ["csv"] };
        maxBytes = 1_000;
        async render(): Promise<{ html: string }> {
          return { html: "<table></table>" };
        }
      }
      const plain = {
        id: "txt",
        title: { zh: "文本", en: "Text" },
        accepts: { extensions: ["txt"] },
        maxBytes: 1_000,
        render: (): Promise<{ html: string }> => Promise.resolve({ html: "<pre></pre>" }),
      };
      const ctx = createExtensionContext(
        { ...deps, leases: fileLeases },
        mf({ provides: ["file-preview@1"] }),
        {},
        undefined,
        { sha256: "c".repeat(64) },
      );
      ctx.provide("file-preview@1", { previewers: [new CsvPreviewer(), plain] });
      type Previewer = { id: string; render: () => Promise<{ html: string }> };
      const served = (ctx as unknown as { provided: Map<string, unknown> }).provided.get(
        "file-preview@1",
      ) as { previewers: Previewer[] };
      // as the kernel calls them: previewers[i].render
      await expect(served.previewers[0]?.render()).resolves.toEqual({ html: "<table></table>" });
      await expect(served.previewers[1]?.render()).resolves.toEqual({ html: "<pre></pre>" });
      expect(served.previewers.map((p) => p.id)).toEqual(["csv", "txt"]);
      world.fail = true;
      await fileLeases.fence();
      await expect(served.previewers[0]?.render()).rejects.toThrow(/cannot be confirmed right now/);
      await expect(served.previewers[1]?.render()).rejects.toThrow(/cannot be confirmed right now/);
      await ctx.close();
    });

    it.each([
      { now: 0, admissionKey: "a".repeat(64), allows: true },
      { now: 4_999, admissionKey: "a".repeat(64), allows: true },
      { now: 5_000, admissionKey: "a".repeat(64), allows: false },
      { now: 0, admissionKey: "b".repeat(64), allows: false },
    ])(
      "checks a custom synchronous contract against its own recent admission (%j)",
      async ({ now, admissionKey, allows }) => {
        const { leases, world } = setup();
        world.hang = true;
        const ctx = createExtensionContext(
          { ...deps, leases },
          mf({ provides: ["counter@1"] }),
          {},
          undefined,
          {
            sha256: "a".repeat(64),
            admission: {
              key: admissionKey,
              state: { ...granted, serving: new Set(["provides:counter@1"]) },
              checkedAt: 0,
            },
          },
        );
        const ping = vi.fn(() => "pong");
        ctx.provide("counter@1", { ping });
        const served = (ctx as unknown as { provided: Map<string, unknown> }).provided.get(
          "counter@1",
        ) as { ping: typeof ping };
        world.now = now;
        try {
          if (allows) {
            expect(served.ping()).toBe("pong");
            expect(ping).toHaveBeenCalledOnce();
          } else {
            expect(() => served.ping()).toThrow(ExtensionPermissionError);
            expect(ping).not.toHaveBeenCalled();
          }
        } finally {
          await ctx.close();
        }
      },
    );

    it("awaits the grant for a counter reporting method that returns a promise", async () => {
      const { leases } = setup();
      const ctx = createExtensionContext(
        { ...deps, leases },
        mf({ provides: ["counter@1"] }),
        {},
        undefined,
        { sha256: "a".repeat(64) },
      );
      const readUsageCounters = vi.fn(() => Promise.resolve([]));
      ctx.provide("counter@1", { readUsageCounters });
      const served = ctx.provided.get("counter@1") as {
        readUsageCounters: typeof readUsageCounters;
      };
      try {
        await expect(served.readUsageCounters()).resolves.toEqual([]);
        expect(readUsageCounters).toHaveBeenCalledOnce();
      } finally {
        await ctx.close();
      }
    });

    it("refuses the withdrawn key in a partially revoked admission before revalidation", async () => {
      const { leases, world } = setup();
      world.hang = true;
      const ctx = createExtensionContext(
        { ...deps, leases },
        mf({ provides: ["counter@1", "trigger-source@1"] }),
        {},
        undefined,
        {
          sha256: "a".repeat(64),
          admission: {
            key: "a".repeat(64),
            state: {
              ...granted,
              status: "partially_revoked",
              refused: new Set(["provides:counter@1"]),
              serving: new Set(["provides:trigger-source@1"]),
            },
            checkedAt: world.now,
          },
        },
      );
      const ping = vi.fn(() => "pong");
      ctx.provide("counter@1", { ping });
      ctx.provide("trigger-source@1", { events: () => [] });
      try {
        const counter = ctx.provided.get("counter@1") as { ping: typeof ping };
        const source = ctx.provided.get("trigger-source@1") as { events(): unknown[] };
        expect(() => counter.ping()).toThrow(/not served by this revision's grant/);
        expect(ping).not.toHaveBeenCalled();
        expect(source.events()).toEqual([]);
      } finally {
        await ctx.close();
      }
    });

    it.each([
      { stage: "migration", fails: false },
      { stage: "setup", fails: false },
      { stage: "setup", fails: true },
    ])("refreshes an aged lease before exposing a provider (%j)", async ({ stage, fails }) => {
      const started = gate();
      const release = gate();
      let reads = 0;
      const { leases, world } = setup(async () => {
        reads += 1;
        if (reads === 1) {
          started.open();
          await release.promise;
        }
      });
      if (stage === "migration") world.now = 5_001;
      const ping = vi.fn(() => "pong");
      const manifest = mf({
        provides: ["counter@1"],
        async setup(ctx) {
          ctx.provide("counter@1", { ping });
          await started.promise;
          world.now = 5_001;
          world.fail = fails;
        },
      });
      try {
        const instance = await setupInstance(
          { kernel: { ...deps, leases }, objectStore: () => undefined, nextGeneration: () => 1 },
          manifest,
          {
            entryUrl: "file:///test-extension.mjs",
            source: "install",
            sha256: "a".repeat(64),
            config: {},
            configHash: "",
            permissions: await computePermissionSet(manifest, "."),
            admission: { key: "a".repeat(64), state: granted, checkedAt: 0 },
          },
        );
        try {
          const counter = instance.provided.get("counter@1") as { ping(): string };
          if (fails) {
            expect(() => counter.ping()).toThrow(ExtensionPermissionError);
            expect(ping).not.toHaveBeenCalled();
          } else {
            expect(counter.ping()).toBe("pong");
          }
          expect(reads).toBe(2);
        } finally {
          await instance.dispose({ drainMs: 0 });
        }
      } finally {
        release.open();
      }
    });

    it("refuses a closed provider even when its initial lease read is still pending", async () => {
      const { world, leases } = setup();
      world.hang = true;
      const { ctx, served } = await provide(leases);
      await ctx.close();
      await expect(served.search()).rejects.toBeInstanceOf(ExtensionPermissionError);
    });

    it("refuses a synchronous dispatch of a lease never confirmed", async () => {
      const { world, leases } = setup();
      world.hang = true;
      const { ctx, served } = await provide(leases);
      expect(() => served.events()).toThrow(/cannot be confirmed right now/);
      await ctx.close();
    });
  });

  it("自动授予的基础能力无需声明", async () => {
    const ctx = createExtensionContext(deps, mf({ provides: ["counter@1"] }), { a: 1 });
    expect(ctx.kv).toBeDefined();
    expect(ctx.lock).toBeDefined();
    expect(ctx.bus).toBeDefined();
    expect(ctx.queue).toBeDefined();
    expect(ctx.log).toBeDefined();
    expect(ctx.db).toBeDefined();
    expect(ctx.config).toEqual({ a: 1 });
    ctx.provide("counter@1", {});
    await ctx.close();
    expect(await denials()).toEqual([]);
  });

  it("审计写入失败只记 warn，不影响抛出的 ExtensionPermissionError", async () => {
    const warn = vi.fn();
    const broken = {
      ...deps,
      log: { ...quiet, warn },
      db: createDb("postgres://x@127.0.0.1:1/x", 1),
    };
    const ctx = createExtensionContext(broken, mf({ name: "perm-broken" }), {});
    expect(() => ctx.secrets).toThrow(ExtensionPermissionError);
    await ctx.close();
    await broken.db.destroy();
    expect(warn).toHaveBeenCalledWith(
      "plugin permission denial audit failed",
      expect.objectContaining({ plugin: "perm-broken" }),
    );
    // 写审计失败时去重键被撤销，下次仍会尝试记录
    expect(await redis.keys("capk:*")).toEqual([]);
  });

  describe("ctx.dialIn", () => {
    const dialInManifest = (over: Partial<ExtensionManifest> = {}) =>
      mf({
        name: "perm-dial-in",
        provides: ["device-provider@2"],
        permissions: { dialIn: { protocol: "perm-dial-in/1" } },
        ...over,
      });
    /** A dial-in relay double: `own` is the only device the extension serves. */
    const access = (own: string) => {
      const calls: { method: string; deviceId: string; opts?: unknown }[] = [];
      return {
        calls,
        api: {
          servedOrg: async (plugin: string, deviceId: string) =>
            plugin === "perm-dial-in" && deviceId === own ? "dial-in-org" : undefined,
          request: async (deviceId: string, body: unknown, opts: unknown) => {
            calls.push({ method: "request", deviceId, opts });
            const { signal } = opts as { signal: AbortSignal };
            if ((body as { hold?: true } | null)?.hold) {
              // a wait that only the signal ends
              await new Promise((_, reject) =>
                signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
              );
            }
            return { echoed: body };
          },
          online: async (deviceId: string) => {
            calls.push({ method: "online", deviceId });
            return true;
          },
          capacity: async (deviceId: string) => {
            calls.push({ method: "capacity", deviceId });
            return { maxFrameBytes: 4096 };
          },
          stop: async (deviceId: string) => {
            calls.push({ method: "stop", deviceId });
          },
          openStream: async (deviceId: string, _body: unknown, signal: AbortSignal) => {
            calls.push({ method: "openStream", deviceId, opts: { signal } });
            let resolveClosed!: (v: { reason: string }) => void;
            const closed = new Promise<{ reason: string }>((r) => {
              resolveClosed = r;
            });
            return {
              send: async () => {},
              messages: (async function* () {})(),
              close: (reason?: string) => resolveClosed({ reason: reason ?? "closed" }),
              closed,
            };
          },
        },
      };
    };

    it("ctx.dialIn without permissions.dialIn throws ExtensionPermissionError", async () => {
      const ctx = createExtensionContext(
        { ...deps, dialIn: access("d-1").api },
        mf({ provides: ["device-provider@2"] }),
        {},
      );
      expect(() => ctx.dialIn).toThrow(ExtensionPermissionError);
      expect(Object.keys(ctx)).not.toContain("dialIn");
      await ctx.close();
      expect((await denials())[0]?.detail).toMatchObject({ item: "permissions.dialIn" });
    });

    /** A device reports double: `own` is the only device bound to `perm-dial-in`. */
    const reports = (own: string) => {
      const calls: { plugin: string; deviceId: string; signal?: AbortSignal }[] = [];
      return {
        calls,
        api: {
          changed: async (plugin: string, deviceId: string, signal?: AbortSignal) => {
            calls.push({ plugin, deviceId, ...(signal && { signal }) });
            return plugin === "perm-dial-in" && deviceId === own ? "bumped" : "not-served";
          },
        } as NonNullable<KernelDeps["devices"]>,
      };
    };

    it("ctx.devices for an extension that provides no device provider throws ExtensionPermissionError", async () => {
      const ctx = createExtensionContext({ ...deps, devices: reports("d-1").api }, mf(), {});
      expect(() => ctx.devices).toThrow(ExtensionPermissionError);
      expect(Object.keys(ctx)).not.toContain("devices");
      await ctx.close();
      expect((await denials())[0]?.detail).toMatchObject({
        item: "provides device-provider@2",
      });
    });

    it("ctx.devices.reportChanged reads its own device's report again, under the instance's signal", async () => {
      const r = reports("d-1");
      const ctx = createExtensionContext({ ...deps, devices: r.api }, dialInManifest(), {});
      await ctx.devices.reportChanged("d-1");
      expect(r.calls.map((c) => [c.plugin, c.deviceId])).toEqual([["perm-dial-in", "d-1"]]);
      expect(r.calls[0]?.signal?.aborted).toBe(false);
      await ctx.close();
      expect(r.calls[0]?.signal?.aborted).toBe(true);
      expect(await denials()).toEqual([]);
    });

    it("ctx.devices.reportChanged for a device of another provider throws ExtensionPermissionError and audits", async () => {
      const ctx = createExtensionContext(
        { ...deps, devices: reports("d-1").api },
        dialInManifest(),
        {},
      );
      for (const id of ["d-other", 42 as unknown as string]) {
        const e = await ctx.devices.reportChanged(id).then(
          () => null,
          (x: unknown) => x,
        );
        expect(e).toBeInstanceOf(ExtensionPermissionError);
        expect((e as Error).message).toBe(`device ${id} is not served by perm-dial-in`);
      }
      await ctx.close();
      expect((await denials()).map((d) => d.detail)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ item: "devices:device d-other" }),
          expect.objectContaining({ item: "devices:device 42" }),
        ]),
      );
    });

    it("ctx.dialIn for a device of another provider throws ExtensionPermissionError and audits", async () => {
      const a = access("d-1");
      const ctx = createExtensionContext({ ...deps, dialIn: a.api }, dialInManifest(), {});
      for (const call of [
        () => ctx.dialIn.request("d-other", { x: 1 }, { timeoutMs: 1000 }),
        () => ctx.dialIn.online("d-other"),
        () => ctx.dialIn.capacity("d-other"),
        () => ctx.dialIn.stop("d-other", "stop"),
        () => ctx.dialIn.openStream("d-other", {}, { signal: new AbortController().signal }),
      ]) {
        const e = await call().then(
          () => null,
          (x: unknown) => x,
        );
        expect(e).toBeInstanceOf(ExtensionPermissionError);
        expect((e as Error).message).toBe("device d-other is not served by perm-dial-in");
      }
      expect(a.calls).toEqual([]);
      await ctx.close();
      expect((await denials())[0]?.detail).toMatchObject({ item: "dialIn:device d-other" });
    });

    it("ctx.dialIn for its own device relays with only the options an extension may pass", async () => {
      const a = access("d-1");
      const ctx = createExtensionContext({ ...deps, dialIn: a.api }, dialInManifest(), {});
      const own = new AbortController();
      expect(
        await ctx.dialIn.request("d-1", { x: 1 }, {
          timeoutMs: 1000,
          signal: own.signal,
          // a kernel fence smuggled in by the extension never reaches the relay
          connection: { connectionId: "c", maxFrameBytes: 1 },
        } as never),
      ).toEqual({ echoed: { x: 1 } });
      expect(await ctx.dialIn.online("d-1")).toBe(true);
      expect(await ctx.dialIn.capacity("d-1")).toEqual({ maxFrameBytes: 4096 });
      await ctx.dialIn.stop("d-1", "drain");
      // the signal is required: an open nobody can abort is refused before the access is asked
      await expect(ctx.dialIn.openStream("d-1", { t: 1 }, {} as never)).rejects.toThrow(TypeError);
      const stream = await ctx.dialIn.openStream("d-1", { t: 1 }, { signal: own.signal });
      expect(a.calls.map((c) => c.method)).toEqual([
        "request",
        "online",
        "capacity",
        "stop",
        "openStream",
      ]);
      const opts = a.calls[0]?.opts as { timeoutMs: number; signal: AbortSignal };
      expect(Object.keys(opts).sort()).toEqual(["signal", "timeoutMs"]);
      // a finished request lets go of the extension's signal; the open stream still follows it
      // until it closes (plan 2.7a-4)
      expect(getEventListeners(own.signal, "abort")).toHaveLength(1);
      // the instance's signal joins the extension's: an unload aborts a wait in flight
      const sent = a.calls.length;
      const waiting = ctx.dialIn.request("d-1", { hold: true }, { timeoutMs: 1000 });
      await vi.waitFor(() => expect(a.calls).toHaveLength(sent + 1));
      const last = a.calls.at(-1);
      if (!last) throw new Error("the request did not reach the relay");
      const held = (last.opts as { signal: AbortSignal }).signal;
      expect(held.aborted).toBe(false);
      const ended = expect(waiting).rejects.toBeDefined();
      await ctx.close();
      expect(held.aborted).toBe(true);
      await ended;
      // the extension's end closes its open streams
      expect(await stream.closed).toEqual({ reason: "extension stopped" });
      // a closed stream lets go of the extension's signal (plan 2.7a-4)
      await new Promise((resolve) => setImmediate(resolve));
      expect(getEventListeners(own.signal, "abort")).toHaveLength(0);
      expect(await denials()).toEqual([]);
    });
  });
});

describe("the isolated tier's ctx.queue.add (oweQueueJob, #1519)", () => {
  // the revision's grant serves exactly what the manifest declares: queue, never outbox
  const grant = (serving: string[]): RevisionLeases => {
    const state: LeaseState = {
      status: "approved",
      generation: 1,
      refused: new Set(),
      serving: new Set(serving),
      realmsRevoked: [],
    };
    return new RevisionLeases({
      epochs: { start: () => {}, fresh: () => "1", ensureFresh: async () => "1" },
      read: async (sha256s) => new Map(sha256s.map((sha256) => [sha256, state])),
      onUnload: () => {},
      onRestored: () => {},
      now: () => 0,
    });
  };

  it("owes a job on the extension's own queue under permissions.queue alone, and the job runs", async () => {
    const committed: unknown[] = [];
    let jobRan: (data: unknown) => void = () => {};
    const ran = new Promise<unknown>((resolve) => {
      jobRan = resolve;
    });
    let ctx: ReturnType<typeof createExtensionContext> | undefined;
    ctx = createExtensionContext(
      {
        ...deps,
        runWorkers: true,
        leases: grant(["permissions.queue"]),
        // the outbox relay's part, in short: the owed effect reaches the extension's queue
        durableEffects: () => ({
          prepare: async () => {
            throw new Error("Unexpected staged effect");
          },
          commit: async (_plugin, _org, key, effect) => {
            committed.push(effect);
            if (effect.kind !== "queue" || !ctx) throw new Error("Unexpected effect");
            await ctx.dispatchEffectQueue(effect.queue, effect.data, String(key));
          },
        }),
      },
      mf({ permissions: { queue: true } }),
      {},
      undefined,
      { sha256: "b".repeat(64) },
    );
    ctx.queue.define("jobs", async (data) => {
      jobRan(data);
    });
    await ctx.oweQueueJob(
      { kind: "queue", orgId: "o1", queue: "jobs", data: { step: 3 } },
      { idempotencyKey: "job-1" },
    );
    expect(await ran).toEqual({ step: 3 });
    expect(committed).toEqual([{ kind: "queue", orgId: "o1", queue: "jobs", data: { step: 3 } }]);

    // a queue the extension did not define is not its own
    await expect(
      ctx.oweQueueJob(
        { kind: "queue", orgId: "o1", queue: "elsewhere", data: {} },
        { idempotencyKey: "job-2" },
      ),
    ).rejects.toThrow("not one this extension defined");

    // every other outbox effect still needs permissions.outbox, staged or direct
    for (const effect of [
      { kind: "queue" as const, orgId: "o1", queue: "jobs", data: {} },
      { kind: "inbox.resolve" as const, orgId: "o1", accountId: "a1", postKey: "p1" },
    ]) {
      const refused = await ctx.outbox
        .add(effect, { idempotencyKey: "explicit" })
        .catch((err: unknown) => err);
      expect(refused).toBeInstanceOf(ExtensionPermissionError);
      expect((refused as Error).message).toMatch(/declare "outbox"/);
    }
    await expect(
      ctx.admitStagedEffect({ kind: "queue", orgId: "o1", queue: "jobs", data: {} }),
    ).rejects.toThrow(/declare "outbox"/);
    expect(committed).toHaveLength(1);
    await ctx.close();
  });

  it("refuses without permissions.queue", async () => {
    const ctx = createExtensionContext({ ...deps, leases: grant([]) }, mf(), {}, undefined, {
      sha256: "c".repeat(64),
    });
    await expect(
      ctx.oweQueueJob(
        { kind: "queue", orgId: "o1", queue: "jobs", data: {} },
        { idempotencyKey: "job-1" },
      ),
    ).rejects.toThrow(/declare "queue"/);
    await ctx.close();
  });

  describe("admitStagedEffect: a staged effect passes its direct form's checks", () => {
    const TYPE = "item.created";
    const TRIGGER = `permissions.triggers:${TYPE}`;
    const queue = { kind: "queue" as const, orgId: "o1", queue: "jobs", data: {} };
    const resolve = { kind: "inbox.resolve" as const, orgId: "o1", accountId: "a1", postKey: "p" };
    const post = {
      kind: "inbox.post" as const,
      data: { orgId: "o1", accountId: "a1", kind: "item.assigned", title: "Assigned" },
    };
    const trigger = (type = TYPE) => ({
      kind: "trigger" as const,
      data: {
        orgId: "o1",
        type,
        subject: { kind: "item", id: "1", title: "One" },
        facts: {},
        summary: "Item one was created.",
        dedupeKey: "k",
      },
    });
    const manifest = mf({
      permissions: { outbox: true, inbox: true, triggers: { emit: [TYPE] } },
    });
    /** A grant serving `keys`; `revoke` takes keys away, effective at the next fence. */
    const grantOf = (keys: string[]) => {
      const state: LeaseState = {
        status: "approved",
        generation: 1,
        refused: new Set(),
        serving: new Set(keys),
        realmsRevoked: [],
      };
      const leases = new RevisionLeases({
        epochs: { start: () => {}, fresh: () => "1", ensureFresh: async () => "1" },
        read: async (sha256s) => new Map(sha256s.map((sha256) => [sha256, { ...state }])),
        onUnload: () => {},
        onRestored: () => {},
        now: () => 0,
      });
      const revoke = async (...revoked: string[]) => {
        state.status = "partially_revoked";
        state.serving = new Set([...state.serving].filter((k) => !revoked.includes(k)));
        state.refused = new Set([...state.refused, ...revoked]);
        await leases.fence();
      };
      return { leases, revoke };
    };
    const open = (leases: RevisionLeases | undefined, m = manifest) =>
      createExtensionContext({ ...deps, ...(leases && { leases }) }, m, {}, undefined, {
        sha256: "d".repeat(64),
      });

    it("admits each kind under its keys, then refuses a revoked trigger type or inbox at once", async () => {
      const { leases, revoke } = grantOf(["permissions.outbox", "permissions.inbox", TRIGGER]);
      const ctx = open(leases);
      for (const effect of [queue, resolve, post, trigger()]) {
        await expect(ctx.admitStagedEffect(effect)).resolves.toBeUndefined();
      }
      // an undeclared type is the event's error, as ctx.triggers.emit says it
      await expect(ctx.admitStagedEffect(trigger("item.secret"))).rejects.toMatchObject({
        code: "type_not_declared",
      });

      await revoke(TRIGGER);
      await expect(ctx.admitStagedEffect(trigger())).rejects.toThrow(
        /the platform revoked permissions\.triggers:item\.created/,
      );
      await expect(ctx.admitStagedEffect(post)).resolves.toBeUndefined();

      await revoke("permissions.inbox");
      for (const effect of [post, resolve]) {
        const refused = await ctx.admitStagedEffect(effect).catch((err: unknown) => err);
        expect(refused).toBeInstanceOf(ExtensionPermissionError);
        expect((refused as Error).message).toMatch(/the platform revoked permissions\.inbox/);
      }
      // the queue effect needs only the outbox, which still serves
      await expect(ctx.admitStagedEffect(queue)).resolves.toBeUndefined();
      await revoke("permissions.outbox");
      await expect(ctx.admitStagedEffect(queue)).rejects.toThrow(
        /the platform revoked permissions\.outbox/,
      );
      await ctx.close();
    });

    it("checks the declaration first, then the grant, and refuses without a grant", async () => {
      // declared nothing: refused as undeclared, though the grant would serve every key
      const { leases } = grantOf(["permissions.outbox", "permissions.inbox", TRIGGER]);
      const bare = open(leases, mf());
      await expect(bare.admitStagedEffect(queue)).rejects.toThrow(/declare "outbox"/);
      await expect(bare.admitStagedEffect(post)).rejects.toThrow(/declare "inbox"/);
      await expect(bare.admitStagedEffect(trigger())).rejects.toMatchObject({
        code: "type_not_declared",
      });
      await bare.close();
      // inbox.resolve needs the inbox declaration on top of the outbox
      const outboxOnly = open(leases, mf({ permissions: { outbox: true } }));
      await expect(outboxOnly.admitStagedEffect(resolve)).rejects.toThrow(/declare "inbox"/);
      await outboxOnly.close();
      // no lease at all: fail closed
      const unleased = open(undefined);
      for (const effect of [queue, resolve, post, trigger()]) {
        await expect(unleased.admitStagedEffect(effect)).rejects.toThrow(
          /cannot be confirmed right now/,
        );
      }
      await expect(unleased.admitStagedEffect({ kind: "other" } as never)).rejects.toThrow(
        "Unknown extension effect kind",
      );
      await unleased.close();
    });
  });
});
