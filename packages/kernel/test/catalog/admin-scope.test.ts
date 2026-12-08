import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { sql } from "kysely";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { CatalogService } from "../../src/catalog/catalog.service.js";
import { orgUsable } from "../../src/catalog/org-intent.js";
import { GitGateway } from "../../src/git/gateway.js";
import { GitIdentities } from "../../src/git/identity.js";
import { ConnectorEgress } from "../../src/tools/connector-egress.js";
import { ConnectorsService } from "../../src/tools/connectors.service.js";
import { Credentials } from "../../src/tools/credentials.js";
import { OAuthFlow } from "../../src/tools/oauth/flow.js";
import { barrier } from "../helpers/managed-background.js";
import { createOrg, enableConnectorExtensions, waitFor } from "../helpers/runs.js";
import {
  configureConnector,
  importSkill,
  MCP_TOKEN,
  type OrgEnv,
  resetOrgCatalog,
  scopeQueueIdle,
  seedPlugin,
  setBuiltin,
  startOrgEnv,
} from "./org-env.js";
import { mcpTemplate, skillPlugin, templatePlugin } from "./packages.js";

/**
 * The super admin's plugin scope and disable (plugin and component management spec §5 rules
 * 2-4 and 8): `POST items/:id/scope/preview` lists the orgs that lose the plugin and their agents
 * using it, `PUT items/:id/scope` and `PUT items/:id/disabled` check the preview's `scopeHash`, bump
 * the scope version, audit `catalog.scope_changed` and let the scope sync converge the orgs.
 */

let env: OrgEnv;
let orgB: string;

beforeAll(async () => {
  env = await startOrgEnv();
  orgB = await createOrg(env.root, "Scope B");
  await enableConnectorExtensions(env.k, orgB);
});

afterAll(async () => {
  await env?.stop();
});

beforeEach(async () => {
  await resetOrgCatalog(env);
});

const base = "/api/v1/admin/catalog/items";

/** Waits until the scope queue has nothing owed, waiting, delayed or running. */
async function idle(): Promise<void> {
  await waitFor(() => scopeQueueIdle(env), 30_000, "scope queue idle");
}

type Preview = {
  affected: {
    orgId: string;
    orgName: string;
    agents: { id: string; name: string }[];
    connectorsKept: number;
  }[];
  needsConfig: string[];
  scopeHash: string;
};

async function preview(itemId: string, body: Record<string, unknown>): Promise<Preview> {
  const r = await env.root({
    method: "POST",
    url: `${base}/${itemId}/scope/preview`,
    payload: body,
  });
  expect(r.statusCode, r.body).toBe(200);
  return r.json() as Preview;
}

const putScope = (itemId: string, body: Record<string, unknown>) =>
  env.root({ method: "PUT", url: `${base}/${itemId}/scope`, payload: body });
const putDisabled = (itemId: string, body: Record<string, unknown>) =>
  env.root({ method: "PUT", url: `${base}/${itemId}/disabled`, payload: body });

/** Changes the scope through preview + PUT and waits for the sync. */
async function changeScope(itemId: string, scope: string, orgs?: string[]) {
  const body = { scope, ...(orgs !== undefined && { orgs }) };
  const p = await preview(itemId, body);
  const r = await putScope(itemId, { ...body, scopeHash: p.scopeHash });
  expect(r.statusCode, r.body).toBe(200);
  await idle();
  return r.json();
}

async function usableOrgs(itemId: string): Promise<string[]> {
  const rows = await env.db
    .selectFrom("orgs")
    .select("id")
    .where("deleted_at", "is", null)
    .where(({ ref }) => orgUsable(env.db, ref("orgs.id"), itemId))
    .orderBy("id")
    .execute();
  return rows.map((row) => row.id);
}

async function itemOf(itemId: string) {
  const r = await env.root({ method: "GET", url: `${base}/${itemId}` });
  expect(r.statusCode, r.body).toBe(200);
  return r.json().item;
}

/** An agent of the org whose current definition selects the item's (platform) skill. */
async function agentUsingSkill(orgId: string, itemId: string, name: string): Promise<string> {
  const skill = await env.db
    .selectFrom("platform_skills")
    .select("id")
    .where("catalog_item_id", "=", itemId)
    .where("deleted_at", "is", null)
    .executeTakeFirstOrThrow();
  const agentId = randomUUID();
  await env.db
    .insertInto("agents")
    .values({
      id: agentId,
      org_id: orgId,
      owner_account_id: env.rootId,
      visibility: "private",
      current_version: 1,
    })
    .execute();
  await env.db
    .insertInto("agent_versions")
    .values({
      agent_id: agentId,
      version: 1,
      definition: JSON.stringify({
        name,
        subagents: {
          inline: [
            { name: "helper", description: "Helps.", instructions: "Help.", skills: [skill.id] },
          ],
        },
      }),
      created_by: env.rootId,
    })
    .execute();
  return agentId;
}

describe("plugin scope", () => {
  it("the item view counts the latest version's components and names its format (list and detail)", async () => {
    const itemId = await importSkill(env);
    const counts = { extension: 0, skills: 1, connectorTemplates: 0, agentTemplates: 0 };
    expect(await itemOf(itemId)).toMatchObject({
      componentCounts: counts,
      sourceFormat: "capybara",
    });
    const list = await env.root({ method: "GET", url: base });
    expect(list.statusCode, list.body).toBe(200);
    const row = (list.json() as { items: { id: string }[] }).items.find((i) => i.id === itemId);
    expect(row).toMatchObject({ componentCounts: counts, sourceFormat: "capybara" });
  });

  it("counts committed intent before any organization setup effects run", async () => {
    const itemId = await importSkill(env);
    await env.db
      .updateTable("catalog_items")
      .set({ scope: "all" })
      .where("id", "=", itemId)
      .execute();
    const orgs = await env.db
      .selectFrom("orgs")
      .select("id")
      .where("deleted_at", "is", null)
      .execute();
    expect(await itemOf(itemId)).toMatchObject({ enabledOrgs: orgs.length, installs: 0 });
  });

  it("all -> optional: the preview lists the orgs with access and the agent using the skill", async () => {
    const itemId = await importSkill(env);
    expect(await itemOf(itemId)).toMatchObject({
      scope: "optional",
      scopeOrgs: [],
      builtin: false,
      disabled: false,
      enabledOrgs: 0,
      pending: false,
    });
    const all = await changeScope(itemId, "all");
    expect(all).toMatchObject({ scope: "all" });
    await waitFor(async () => (await usableOrgs(itemId)).length >= 2, 30_000, "installed by scope");
    expect(await usableOrgs(itemId)).toEqual(expect.arrayContaining([env.orgId, orgB].sort()));
    const agentId = await agentUsingSkill(env.orgId, itemId, "Helper");
    const p = await preview(itemId, { scope: "optional" });
    expect(p.needsConfig).toEqual([]);
    expect(p.scopeHash).toMatch(/^[0-9a-f]{64}$/);
    const a = p.affected.find((x) => x.orgId === env.orgId);
    const b = p.affected.find((x) => x.orgId === orgB);
    expect(a).toEqual({
      orgId: env.orgId,
      orgName: expect.any(String),
      agents: [{ id: agentId, name: "Helper" }],
      connectorsKept: 0,
    });
    expect(b).toEqual({ orgId: orgB, orgName: "Scope B", agents: [], connectorsKept: 0 });
  });

  it("PUT scope with a wrong hash is 409 plugin.scope_stale; the right one audits and updates access", async () => {
    const itemId = await importSkill(env);
    await changeScope(itemId, "all");
    await waitFor(async () => (await usableOrgs(itemId)).length >= 2, 30_000, "installed by scope");
    const stale = await putScope(itemId, {
      scope: "named",
      orgs: [orgB],
      scopeHash: "0".repeat(64),
    });
    expect(stale.statusCode, stale.body).toBe(409);
    expect(stale.json().error.code).toBe("plugin.scope_stale");
    const p = await preview(itemId, { scope: "named", orgs: [orgB] });
    expect(p.affected.map((x) => x.orgId)).toContain(env.orgId);
    expect(p.affected.map((x) => x.orgId)).not.toContain(orgB);
    // A hash of another target is stale too
    const other = await putScope(itemId, { scope: "optional", scopeHash: p.scopeHash });
    expect(other.statusCode).toBe(409);
    const ok = await putScope(itemId, { scope: "named", orgs: [orgB], scopeHash: p.scopeHash });
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ok.json()).toMatchObject({ scope: "named", scopeOrgs: [orgB] });
    const audits = await env.db
      .selectFrom("audit_events")
      .select(["target", "detail"])
      .where("action", "=", "catalog.scope_changed")
      .where("target", "=", itemId)
      .orderBy("id")
      .execute();
    expect(audits.at(-1)?.detail).toMatchObject({
      from: { scope: "all", orgs: [] },
      to: { scope: "named", orgs: [orgB] },
    });
    await idle();
    await waitFor(
      async () => (await usableOrgs(itemId)).join() === orgB,
      30_000,
      "uninstalled outside the list",
    );
    expect((await itemOf(itemId)).enabledOrgs).toBe(1);
  });

  it("an import confirmed with scope named grants access only to the listed orgs", async () => {
    const prep = await env.root({
      method: "POST",
      url: "/api/v1/admin/catalog/import/file",
      headers: { "content-type": "application/octet-stream" },
      payload: Buffer.from(await skillPlugin("named-at-import")),
    });
    expect(prep.statusCode, prep.body).toBe(200);
    const c = await env.root({
      method: "POST",
      url: `/api/v1/admin/catalog/imports/${prep.json().stagingId}/confirm`,
      payload: { reviewHash: prep.json().review.reviewHash, scope: "named", orgs: [orgB] },
    });
    expect(c.statusCode, c.body).toBe(201);
    const itemId = c.json().item.id as string;
    await idle();
    await waitFor(async () => (await usableOrgs(itemId)).join() === orgB, 30_000, "named install");
  });

  it("point, list and preview agree for an opted-in plugin narrowed to the same org", async () => {
    const itemId = await importSkill(env, { name: "scope-projections" });
    const enabled = await env.boss({
      method: "PUT",
      url: `/api/v1/orgs/${env.orgId}/catalog/${itemId}/switch`,
      payload: { enabled: true },
    });
    expect(enabled.statusCode, enabled.body).toBe(200);

    const adminViews = async () => {
      const list = await env.root({ method: "GET", url: base });
      expect(list.statusCode, list.body).toBe(200);
      return [
        await itemOf(itemId),
        (list.json() as { items: { id: string }[] }).items.find((item) => item.id === itemId),
      ];
    };
    for (const item of await adminViews()) {
      expect(item).toMatchObject({ id: itemId, scope: "optional", enabledOrgs: 1 });
    }
    expect((await preview(itemId, { scope: "named", orgs: [orgB] })).affected).toEqual([
      expect.objectContaining({ orgId: env.orgId }),
    ]);
    expect((await preview(itemId, { scope: "named", orgs: [env.orgId] })).affected).toEqual([]);

    await changeScope(itemId, "named", [env.orgId]);
    for (const item of await adminViews()) {
      expect(item).toMatchObject({ id: itemId, scope: "named", enabledOrgs: 1 });
    }
    expect(await usableOrgs(itemId)).toEqual([env.orgId]);
  });

  it("a new version of a named or an all item keeps its scope, org list and scope version", async () => {
    const named = await importSkill(env, { name: "named-v" });
    await changeScope(named, "named", [orgB]);
    const all = await importSkill(env, { name: "all-v" });
    await changeScope(all, "all");
    const state = async (id: string) => ({
      row: await env.db
        .selectFrom("catalog_items")
        .select(["scope"])
        .where("id", "=", id)
        .executeTakeFirstOrThrow(),
      orgs: (
        await env.db
          .selectFrom("catalog_item_scope_orgs")
          .select("org_id")
          .where("item_id", "=", id)
          .execute()
      ).map((r) => r.org_id),
    });
    const before = { named: await state(named), all: await state(all) };
    expect(await importSkill(env, { name: "named-v", version: "2.0.0" })).toBe(named);
    expect(await importSkill(env, { name: "all-v", version: "2.0.0" })).toBe(all);
    expect(await state(named)).toEqual(before.named);
    expect(await state(all)).toEqual(before.all);
    expect(before.named).toMatchObject({ row: { scope: "named" }, orgs: [orgB] });
    expect(before.all).toMatchObject({ row: { scope: "all" }, orgs: [] });
    // the import audits record the scope the item has, not the confirm's unused default
    const audits = await env.db
      .selectFrom("audit_events")
      .select(["target", "detail"])
      .where("action", "=", "catalog.imported")
      .where("target", "in", [named, all])
      .orderBy("id")
      .execute();
    const v2 = audits.filter((a) => (a.detail as { version?: string }).version === "2.0.0");
    expect(v2.map((a) => [a.target, (a.detail as { scope: unknown }).scope])).toEqual([
      [named, "named"],
      [all, "all"],
    ]);
    expect((v2[0]?.detail as { orgs?: string[] } | undefined)?.orgs).toEqual([orgB]);
  });

  it("orgs only with named, unknown orgs refused (400 validation_failed)", async () => {
    const itemId = await importSkill(env);
    for (const body of [
      { scope: "optional", orgs: [orgB] },
      { scope: "named", orgs: ["org-nowhere"] },
    ]) {
      const r = await env.root({
        method: "POST",
        url: `${base}/${itemId}/scope/preview`,
        payload: body,
      });
      expect(r.statusCode, r.body).toBe(400);
      expect(r.json().error.code).toBe("validation_failed");
    }
  });

  it("a builtin plugin: preview, scope and disabled are 409 plugin.builtin", async () => {
    const itemId = await importSkill(env);
    await setBuiltin(env, itemId);
    const r1 = await env.root({
      method: "POST",
      url: `${base}/${itemId}/scope/preview`,
      payload: { scope: "optional" },
    });
    const r2 = await putScope(itemId, { scope: "optional", scopeHash: "0".repeat(64) });
    const r3 = await putDisabled(itemId, { disabled: true, scopeHash: "0".repeat(64) });
    for (const r of [r1, r2, r3]) {
      expect(r.statusCode, r.body).toBe(409);
      expect(r.json().error.code).toBe("plugin.builtin");
    }
  });
});

describe("disable", () => {
  it("disabled: true needs the preview's hash; disabling cuts access and re-enabling restores it", async () => {
    const itemId = await importSkill(env);
    const on = await env.boss({
      method: "PUT",
      url: `/api/v1/orgs/${env.orgId}/catalog/${itemId}/switch`,
      payload: { enabled: true },
    });
    expect(on.statusCode, on.body).toBe(200);
    expect((await itemOf(itemId)).enabledOrgs).toBe(1);
    const missing = await putDisabled(itemId, { disabled: true });
    expect(missing.statusCode, missing.body).toBe(400);
    expect(missing.json().error.code).toBe("validation_failed");
    const p = await preview(itemId, { disabled: true });
    expect(p.affected.map((a) => a.orgId)).toEqual([env.orgId]);
    const stale = await putDisabled(itemId, { disabled: true, scopeHash: "0".repeat(64) });
    expect(stale.statusCode).toBe(409);
    expect(stale.json().error.code).toBe("plugin.scope_stale");
    const off = await putDisabled(itemId, { disabled: true, scopeHash: p.scopeHash });
    expect(off.statusCode, off.body).toBe(200);
    expect(off.json()).toMatchObject({ disabled: true, scope: "optional" });
    await idle();
    await waitFor(async () => (await usableOrgs(itemId)).length === 0, 30_000, "uninstalled");
    expect((await itemOf(itemId)).enabledOrgs).toBe(0);
    // The switch row is kept: re-enabling reinstalls (no hash needed)
    const back = await putDisabled(itemId, { disabled: false });
    expect(back.statusCode, back.body).toBe(200);
    expect(back.json()).toMatchObject({ disabled: false });
    await idle();
    await waitFor(async () => (await usableOrgs(itemId)).length === 1, 30_000, "reinstalled");
  });

  it("disabling keeps the connectors an org's install created, with their credentials; re-enabling reuses them, no second one", async () => {
    const itemId = await seedPlugin(env, { name: "with-gh", skills: ["with-gh-skill"] });
    const on = await env.boss({
      method: "PUT",
      url: `/api/v1/orgs/${env.orgId}/catalog/${itemId}/switch`,
      payload: { enabled: true },
    });
    expect(on.statusCode, on.body).toBe(200);
    const connectors = () =>
      env.db
        .selectFrom("connectors")
        .select(["id", "status", "disabled_by_plugin_id"])
        .where("org_id", "=", env.orgId)
        .where("catalog_item_id", "=", itemId)
        .where("deleted_at", "is", null)
        .execute();
    const [connector] = await connectors();
    if (connector === undefined) throw new Error("no connector installed");
    await configureConnector(env, connector.id);
    const secrets = () =>
      env.db
        .selectFrom("secrets")
        .select("key")
        .where("org_id", "=", env.orgId)
        .where("key", "like", `%${connector.id}%`)
        .execute();
    expect((await secrets()).length).toBeGreaterThan(0);
    const p = await preview(itemId, { disabled: true });
    expect(p.affected).toEqual([expect.objectContaining({ orgId: env.orgId, connectorsKept: 1 })]);
    const off = await putDisabled(itemId, { disabled: true, scopeHash: p.scopeHash });
    expect(off.statusCode, off.body).toBe(200);
    await idle();
    await waitFor(async () => (await usableOrgs(itemId)).length === 0, 30_000, "uninstalled");
    // the connector is kept with its credentials but switched off with the plugin (spec §5 rule 8)
    expect(await connectors()).toEqual([
      { id: connector.id, status: "disabled", disabled_by_plugin_id: itemId },
    ]);
    expect((await secrets()).length).toBeGreaterThan(0);
    const removed = await env.db
      .selectFrom("audit_events")
      .select("detail")
      .where("action", "=", "plugin.org_uninstalled")
      .where("org_id", "=", env.orgId)
      .execute();
    expect(removed).toHaveLength(1);
    expect(removed[0]?.detail).toMatchObject({
      via: "scope",
      kept: [{ kind: "connector", ref: connector.id, reason: "disabled_with_plugin" }],
    });
    // re-enabling: the switch is still on, so the sync installs it again (no install asks for
    // input), reusing the kept connector and switching it back on with its credentials
    const back = await putDisabled(itemId, { disabled: false });
    expect(back.statusCode, back.body).toBe(200);
    // The live install row first appears as installing, before it reactivates the connector.
    await waitFor(
      () =>
        env.db
          .selectFrom("plugin_installs")
          .select("id")
          .where("org_id", "=", env.orgId)
          .where("item_id", "=", itemId)
          .where("version", "is not", null)
          .executeTakeFirst(),
      30_000,
      "connector's plugin reinstall committed",
    );
    expect(await connectors()).toEqual([
      { id: connector.id, status: "active", disabled_by_plugin_id: null },
    ]);
    expect((await secrets()).length).toBeGreaterThan(0);
    const list = await env.boss({ method: "GET", url: `/api/v1/orgs/${env.orgId}/catalog` });
    const item = (list.json() as { items: { id: string; state: string }[] }).items.find(
      (i) => i.id === itemId,
    );
    expect(item?.state).toBe("on");
  });
});

describe("delete", () => {
  /** Imports the tgz as the super admin with scope named [the test org]; returns the item id. */
  async function importNamed(bytes: Uint8Array): Promise<string> {
    const prep = await env.root({
      method: "POST",
      url: "/api/v1/admin/catalog/import/file",
      headers: { "content-type": "application/octet-stream" },
      payload: Buffer.from(bytes),
    });
    expect(prep.statusCode, prep.body).toBe(200);
    const c = await env.root({
      method: "POST",
      url: `/api/v1/admin/catalog/imports/${prep.json().stagingId}/confirm`,
      payload: { reviewHash: prep.json().review.reviewHash, scope: "named", orgs: [env.orgId] },
    });
    expect(c.statusCode, c.body).toBe(201);
    const itemId = c.json().item.id as string;
    await idle();
    await waitFor(async () => (await usableOrgs(itemId)).join() === env.orgId, 30_000, "installed");
    return itemId;
  }

  it("injects the same connector egress into every serving owner and the catalog", () => {
    const egress = env.k.app.get(ConnectorEgress);
    const services = [
      env.k.app.get(CatalogService),
      env.k.app.get(ConnectorsService),
      env.k.app.get(Credentials),
      env.k.app.get(GitGateway),
      env.k.app.get(GitIdentities),
      env.k.app.get(OAuthFlow),
    ];
    for (const service of services) expect(Reflect.get(service, "egress")).toBe(egress);
  });

  it("fences in-flight requests and idle sockets in every org when a catalog item is deleted", async () => {
    const tgz = await templatePlugin("gh", mcpTemplate({ endpoint: { url: env.mcp.url } }), {
      name: "fence-gh",
    });
    const itemId = await importNamed(tgz);
    const template = await env.db
      .selectFrom("platform_connector_templates")
      .select("id")
      .where("catalog_item_id", "=", itemId)
      .executeTakeFirstOrThrow();
    await env.db
      .insertInto("connectors")
      .values({
        id: randomUUID(),
        org_id: orgB,
        slug: "fence-gh-copy",
        name: "Second org connector",
        connector: "fake",
        endpoint: JSON.stringify({ url: env.mcp.url }),
        auth: JSON.stringify({ type: "none" }),
        status: "active",
        created_by: env.rootId,
        platform_template_id: template.id,
        catalog_item_id: itemId,
      })
      .execute();
    const connectors = await env.db
      .selectFrom("connectors")
      .select(["id", "org_id"])
      .where("catalog_item_id", "=", itemId)
      .where("deleted_at", "is", null)
      .execute();
    expect(connectors.map((row) => row.org_id).sort()).toEqual([env.orgId, orgB].sort());

    const started = barrier();
    let streaming = 0;
    const sockets = new Set<Socket>();
    const server = createServer((req, res) => {
      sockets.add(req.socket);
      if (req.url === "/held") {
        res.write("partial");
        if (++streaming === connectors.length) started.resolve();
      } else res.end("ready");
    });
    server.keepAliveTimeout = 120_000;
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const policy = { allowInsecureLoopback: true, allowPrivateHosts: [], trustedOrigins: [] };
    const egress = env.k.app.get(ConnectorEgress);
    const request = (
      connector: (typeof connectors)[number],
      owner: "git-gateway" | "git-identity",
      path: string,
    ) =>
      egress.run(owner, { orgId: connector.org_id, connectorId: connector.id }, async (fetch) =>
        (await fetch(origin + path, { signal: new AbortController().signal }, policy)).text(),
      );
    try {
      for (const connector of connectors) {
        expect(await request(connector, "git-identity", "/warm")).toBe("ready");
      }
      const inFlight = connectors.map((connector) => request(connector, "git-gateway", "/held"));
      for (const pending of inFlight) void pending.catch(() => {});
      await started.promise;
      expect(sockets.size).toBe(4);
      const del = await env.root({ method: "DELETE", url: `${base}/${itemId}` });
      expect(del.statusCode, del.body).toBe(204);
      for (const pending of inFlight)
        await expect(pending).rejects.toMatchObject({ name: "AbortError" });
      await waitFor(
        async () => [...sockets].every((socket) => socket.destroyed),
        5_000,
        "catalog deletion closes every affected socket",
      );
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("deleting a plugin switches its connectors off; importing it again relinks them and switches them back on", async () => {
    const tgz = await templatePlugin("gh", mcpTemplate({ endpoint: { url: env.mcp.url } }), {
      name: "relink-gh",
    });
    const first = await importNamed(tgz);
    const connectors = () =>
      env.db
        .selectFrom("connectors as c")
        .leftJoin("platform_connector_templates as p", "p.id", "c.platform_template_id")
        .select([
          "c.id",
          "c.status",
          "c.disabled_by_plugin_id",
          "c.catalog_item_id",
          "p.catalog_item_id as template_item_id",
        ])
        .where("c.org_id", "=", env.orgId)
        .where("c.deleted_at", "is", null)
        .orderBy("c.created_at")
        .execute();
    const [made] = await connectors();
    if (made === undefined) throw new Error("no connector installed");
    await configureConnector(env, made.id);
    // A second connector from the template, which an org admin then disabled by hand: deleting the
    // plugin leaves it off and unmarked, and re-importing relinks it without switching it on
    const tpl = await env.db
      .selectFrom("platform_connector_templates")
      .select("id")
      .where("catalog_item_id", "=", first)
      .executeTakeFirstOrThrow();
    const more = await env.boss({
      method: "POST",
      url: `/api/v1/orgs/${env.orgId}/connector-templates/${tpl.id}/connectors`,
      payload: { name: "relink-gh-2", config: { credential: { token: MCP_TOKEN } } },
    });
    expect(more.statusCode, more.body).toBe(201);
    const second = (more.json() as { connector: { id: string } }).connector.id;
    const off = await env.boss({
      method: "PATCH",
      url: `/api/v1/orgs/${env.orgId}/connectors/${second}`,
      payload: { status: "disabled" },
    });
    expect(off.statusCode, off.body).toBe(200);

    const del = await env.root({ method: "DELETE", url: `${base}/${first}` });
    expect(del.statusCode, del.body).toBe(204);
    // switched off with the plugin (spec §5 rule 8), as an uninstall does; the admin's disable
    // keeps no marker
    expect(await connectors()).toEqual([
      {
        id: made.id,
        status: "disabled",
        disabled_by_plugin_id: first,
        catalog_item_id: first,
        template_item_id: first,
      },
      {
        id: second,
        status: "disabled",
        disabled_by_plugin_id: null,
        catalog_item_id: first,
        template_item_id: first,
      },
    ]);

    // The same plugin imported again is a new item: the connectors move to it and its install
    // takes them back as re-enabling does (the one the delete switched off comes back on)
    const again = await importNamed(tgz);
    expect(again).not.toBe(first);
    expect(await connectors()).toEqual([
      {
        id: made.id,
        status: "active",
        disabled_by_plugin_id: null,
        catalog_item_id: again,
        template_item_id: again,
      },
      {
        id: second,
        status: "disabled",
        disabled_by_plugin_id: null,
        catalog_item_id: again,
        template_item_id: again,
      },
    ]);
    // the connectors API shows the template's icon and description again
    const list = await env.boss({ method: "GET", url: `/api/v1/orgs/${env.orgId}/connectors` });
    expect(list.statusCode, list.body).toBe(200);
    const shown = (
      list.json() as {
        connectors: { id: string; icon: string | null; templateDescription: string | null }[];
      }
    ).connectors.filter((c) => c.id === made.id || c.id === second);
    expect(shown).toHaveLength(2);
    for (const c of shown) {
      expect(c.icon).toMatch(/\/icon\?v=t-/);
      expect(c.templateDescription).toBe("GitHub over MCP");
    }
    // no second connector was created for the template
    expect(await connectors()).toHaveLength(2);
  });

  // Issue #1428: an admin re-importing a plugin right after its delete must not get a 500. The
  // delete's owed uninstall (the scope sync) switches the deleted item's connectors off while the
  // re-import's confirm relinks the same rows to the new item. The uninstall pauses inside its
  // transaction after switching one connector off, and the confirm runs until its relink waits
  // on that row. Before the fix the two locked the plugin's connector rows in opposite orders and
  // PostgreSQL broke the cycle with 40P01 on one side.
  it("re-importing while the delete's uninstall holds a connector it switched off forms no lock cycle and returns 201", async () => {
    const tgz = await templatePlugin("gh", mcpTemplate({ endpoint: { url: env.mcp.url } }), {
      name: "race-gh",
    });
    const itemId = await importNamed(tgz);
    const made = await env.db
      .selectFrom("connectors")
      .select("id")
      .where("org_id", "=", env.orgId)
      .where("catalog_item_id", "=", itemId)
      .executeTakeFirstOrThrow();
    // a second connector from the template, so the uninstall writes two rows
    const tpl = await env.db
      .selectFrom("platform_connector_templates")
      .select("id")
      .where("catalog_item_id", "=", itemId)
      .executeTakeFirstOrThrow();
    const more = await env.boss({
      method: "POST",
      url: `/api/v1/orgs/${env.orgId}/connector-templates/${tpl.id}/connectors`,
      payload: { name: "race-gh-2", config: { credential: { token: MCP_TOKEN } } },
    });
    expect(more.statusCode, more.body).toBe(201);
    await configureConnector(env, made.id);
    // The uninstall switches its connectors off in id order and pauses after the first; that
    // connector's newest row version goes last, so the relink's update reaches the other row
    // first and then waits on the paused one: without a shared lock order, a cycle
    const second = (more.json() as { connector: { id: string } }).connector.id;
    const [heldFirst] = [made.id, second].sort();
    await env.db
      .updateTable("connectors")
      .set({ updated_at: new Date() })
      .where("id", "=", heldFirst as string)
      .execute();

    const connectors = env.k.app.get(ConnectorsService);
    const original = connectors.disableWithPluginIn.bind(connectors);
    let inside!: () => void;
    const reached = new Promise<void>((resolve) => {
      inside = resolve;
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const spy = vi.spyOn(connectors, "disableWithPluginIn").mockImplementation(async (...args) => {
      await original(...args);
      inside();
      await gate;
    });
    try {
      const del = await env.root({ method: "DELETE", url: `${base}/${itemId}` });
      expect(del.statusCode, del.body).toBe(204);
      await reached;
      const prep = await env.root({
        method: "POST",
        url: "/api/v1/admin/catalog/import/file",
        headers: { "content-type": "application/octet-stream" },
        payload: Buffer.from(tgz),
      });
      expect(prep.statusCode, prep.body).toBe(200);
      const pending = env.root({
        method: "POST",
        url: `/api/v1/admin/catalog/imports/${prep.json().stagingId}/confirm`,
        payload: { reviewHash: prep.json().review.reviewHash, scope: "named", orgs: [env.orgId] },
      });
      // the relink waits on the connector row the paused uninstall holds (released on an earlier,
      // momentary lock instead, the two would never form a cycle)
      await waitFor(
        async () =>
          (
            await sql<{ n: number }>`SELECT count(*)::int AS n FROM pg_stat_activity
              WHERE datname = current_database() AND wait_event_type = 'Lock'
                AND query ILIKE '%"capybara"."connectors"%'`.execute(env.db)
          ).rows[0]?.n === 1,
        10_000,
        "confirm waits on the connector row",
      );
      release();
      const again = await pending;
      expect(again.statusCode, again.body).toBe(201);
      const newItem = again.json().item.id as string;
      await idle();
      await waitFor(
        async () => (await usableOrgs(newItem)).join() === env.orgId,
        30_000,
        "installed again",
      );
      // the uninstall completed too (before the fix it could be the deadlock's victim instead,
      // leaving the deleted item installed in the org)
      const leftover = await env.db
        .selectFrom("plugin_installs")
        .select("id")
        .where("org_id", "=", env.orgId)
        .where("item_id", "=", itemId)
        .execute();
      expect(leftover).toEqual([]);
    } finally {
      release();
      spy.mockRestore();
    }
  });
});
