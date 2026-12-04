import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  currentEnableDecision,
  withEnableDecision,
  withoutEnableDecision,
} from "../../src/catalog/enable-decision.js";
import { writeScope } from "../../src/catalog/scope-writer.js";
import { ApiError } from "../../src/errors.js";
import { runJob } from "../../src/infra/queue/run-job.js";
import type { ActorFacts } from "../../src/platform/actor.js";
import { availability } from "../../src/platform/availability.js";
import type { OperationContext } from "../../src/platform/operation.js";
import { PlatformOperations } from "../../src/platform/registry.js";
import { ConnectorsService } from "../../src/tools/connectors.service.js";
import { accountsFor } from "../helpers/identity.js";
import { PW, type Req, session, waitFor } from "../helpers/runs.js";
import { inTestOperationScope } from "../platform/operation-scope.js";
import {
  importSkill,
  importTemplate,
  install,
  type OrgEnv,
  resetOrgCatalog,
  seedPlugin,
  seedPluginItem,
  startOrgEnv,
  templateConnectors,
} from "./org-env.js";

/** These direct calls publish no invalidation hints. */
const NO_HINTS = { publishAfterCommit: () => undefined };

// Point-of-use enable requests, decisions and their boundaries (org-usable spec 2026-12-02):
// atomic approval against concurrent decisions, an extension target, guests, followers of a
// duplicate ask, the member error oracles, and cancellation when the platform changes a plugin.

let env: OrgEnv;
/** A second member of the org (the follower of a duplicate ask). */
let mem2: Req;
let mem2Id: string;
/** A guest of the org. */
let guest: Req;
let guestId: string;

beforeAll(async () => {
  env = await startOrgEnv();
  const accounts = accountsFor(env.db);
  mem2Id = (await accounts.createLocal({ login: "mem2", password: PW, displayName: "M2" })).id;
  guestId = (await accounts.createLocal({ login: "guest", password: PW, displayName: "G" })).id;
  await env.db
    .insertInto("memberships")
    .values([
      { org_id: env.orgId, account_id: mem2Id, role: "member" },
      { org_id: env.orgId, account_id: guestId, role: "guest" },
    ])
    .execute();
  mem2 = await session(env.k, "mem2");
  guest = await session(env.k, "guest");
});

afterAll(async () => {
  await env?.stop();
});

afterEach(() => {
  vi.restoreAllMocks();
});

beforeEach(async () => {
  await resetOrgCatalog(env);
  await env.db.deleteFrom("model_disabled").execute();
  await env.db.deleteFrom("extension_org_overrides").execute();
});

type Subject = { kind: string; id: string };

const askToEnable = (req: Req, subject: Subject, note?: string) =>
  req({
    method: "POST",
    url: `/api/v1/orgs/${env.orgId}/catalog-requests/enable`,
    payload: { subject, ...(note !== undefined && { note }) },
  });

const decide = (req: Req, id: string, approve: boolean) =>
  req({
    method: "POST",
    url: `/api/v1/orgs/${env.orgId}/catalog-requests/${id}/decide`,
    payload: { approve },
  });

const requestRow = (id: string) =>
  env.db
    .selectFrom("catalog_requests")
    .select(["status", "decided_by", "detail"])
    .where("id", "=", id)
    .executeTakeFirstOrThrow();

async function inbox(req: Req, type: string) {
  const r = await req({ method: "GET", url: `/api/v1/orgs/${env.orgId}/inbox` });
  expect(r.statusCode, r.body).toBe(200);
  return (
    r.json() as {
      items: { type: string; id: string; request: Record<string, unknown> }[];
    }
  ).items.filter((i) => i.type === type);
}

async function skillId(name: string): Promise<string> {
  const r = await env.boss({
    method: "GET",
    url: `/api/v1/orgs/${env.orgId}/components?kind=skill`,
  });
  const row = (r.json() as { components: { id: string; name: string }[] }).components.find(
    (c) => c.name === name,
  );
  expect(row).toBeDefined();
  return (row as { id: string }).id;
}

/** An installed skill plugin whose skill the org admin switched off: a skill target. */
async function offSkill(): Promise<{ itemId: string; skill: string }> {
  const itemId = await importSkill(env);
  expect((await install(env.boss, env, itemId)).statusCode).toBe(201);
  const skill = await skillId("pdf-tools");
  const url = `/api/v1/orgs/${env.orgId}/components/skill/${skill}/switch`;
  let r = await env.boss({ method: "PUT", url, payload: { enabled: false } });
  const confirm = (r.json() as { confirm?: string }).confirm;
  if (confirm !== undefined) {
    r = await env.boss({ method: "PUT", url, payload: { enabled: false, confirm } });
  }
  expect(r.statusCode, r.body).toBe(200);
  return { itemId, skill };
}

const skillSwitch = async (id: string) =>
  (
    await env.db
      .selectFrom("component_org_switches")
      .select("enabled")
      .where("kind", "=", "skill")
      .where("component_id", "=", id)
      .where("org_id", "=", env.orgId)
      .executeTakeFirst()
  )?.enabled ?? null;

describe("decisions", () => {
  it("approve and reject at once: one wins, and the switch matches the recorded outcome", async () => {
    const { skill } = await offSkill();
    const id = (await askToEnable(env.mem, { kind: "skill", id: skill })).json().request
      .id as string;
    const [approve, reject] = await Promise.all([
      decide(env.boss, id, true),
      decide(env.root, id, false),
    ]);
    const codes = [approve.statusCode, reject.statusCode].sort();
    expect(codes).toEqual([200, 409]);
    const row = await requestRow(id);
    if (row.status === "approved") {
      expect(approve.statusCode).toBe(200);
      expect(await skillSwitch(skill)).toBe(true);
    } else {
      expect(row.status).toBe("rejected");
      expect(reject.statusCode).toBe(200);
      expect(await skillSwitch(skill)).toBe(false);
    }
    for (const r of [approve, reject].filter((x) => x.statusCode === 409)) {
      expect(r.json().error.code).toBe("catalog.request_decided");
    }
  });

  it("two approvals at once: exactly one records the decision", async () => {
    const { skill } = await offSkill();
    const id = (await askToEnable(env.mem, { kind: "skill", id: skill })).json().request
      .id as string;
    const results = await Promise.all([decide(env.boss, id, true), decide(env.root, id, true)]);
    expect(results.map((r) => r.statusCode).sort()).toEqual([200, 409]);
    expect(results.find((r) => r.statusCode === 409)?.json().error.code).toBe(
      "catalog.request_decided",
    );
    expect(await requestRow(id)).toMatchObject({ status: "approved" });
    expect(await skillSwitch(skill)).toBe(true);
    const decided = await env.db
      .selectFrom("audit_events")
      .select("id")
      .where("action", "=", "catalog.request_decided")
      .where("target", "=", id)
      .execute();
    expect(decided).toHaveLength(1);
  });

  it("a rejection of a non-plugin target leaves its switch alone", async () => {
    const { skill } = await offSkill();
    const id = (await askToEnable(env.mem, { kind: "skill", id: skill })).json().request
      .id as string;
    const r = await env.boss({
      method: "POST",
      url: `/api/v1/orgs/${env.orgId}/catalog-requests/${id}/decide`,
      payload: { approve: false, reason: "not now" },
    });
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json().request).toMatchObject({ status: "rejected", reason: "not now" });
    expect(await skillSwitch(skill)).toBe(false);
    const notices = await inbox(env.mem, "catalog_request_decided");
    expect(notices.map((i) => [i.id, i.request.status])).toEqual([[id, "rejected"]]);
  });

  it("an extension target: approval switches on the extension and keeps the org's config", async () => {
    const itemId = await seedPluginItem(env, "fake-tools-ui");
    await env.db
      .insertInto("extension_catalog_sources")
      .values({ plugin: "fake-tools-ui", item_id: itemId })
      .onConflict((oc) => oc.doNothing())
      .execute();
    expect((await install(env.boss, env, itemId)).statusCode).toBe(201);
    const url = `/api/v1/orgs/${env.orgId}/extensions/fake-tools-ui`;
    const off = await env.boss({ method: "PUT", url, payload: { enabled: false } });
    expect(off.statusCode, off.body).toBe(200);
    await env.db
      .insertInto("extension_org_overrides")
      .values({ plugin: "fake-tools-ui", org_id: env.orgId, config: JSON.stringify({ x: 1 }) })
      .execute();
    const overrides = () =>
      env.db
        .selectFrom("extension_org_overrides")
        .select(["config", "updated_at"])
        .where("plugin", "=", "fake-tools-ui")
        .where("org_id", "=", env.orgId)
        .execute();
    const before = await overrides();
    const r = await askToEnable(env.mem, { kind: "extension", id: "fake-tools-ui" });
    expect(r.statusCode, r.body).toBe(201);
    expect(r.json().request.enable).toMatchObject({
      target: { kind: "extension", id: "fake-tools-ui" },
      name: "fake-tools-ui",
    });
    const ok = await decide(env.boss, r.json().request.id, true);
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ok.json().request.status).toBe("approved");
    const ext = await env.boss({ method: "GET", url: `/api/v1/orgs/${env.orgId}/extensions` });
    expect(
      (ext.json() as { extensions: { plugin: string; enabled: boolean }[] }).extensions.find(
        (e) => e.plugin === "fake-tools-ui",
      )?.enabled,
    ).toBe(true);
    expect(await overrides()).toEqual(before);
  });
});

describe("followers and guests", () => {
  it("a duplicate ask by another member is redacted and makes them a follower who gets the notice", async () => {
    const { skill } = await offSkill();
    const first = await askToEnable(env.mem, { kind: "skill", id: skill }, "for the report");
    expect(first.statusCode, first.body).toBe(201);
    const id = first.json().request.id as string;
    const dup = await askToEnable(mem2, { kind: "skill", id: skill });
    expect(dup.statusCode, dup.body).toBe(200);
    expect(dup.json().request).toMatchObject({
      id,
      status: "pending",
      requestedBy: null,
      requestedByName: null,
      requestedByAvatarUrl: null,
      note: "",
      enable: { target: { kind: "skill", id: skill } },
    });
    // asking twice records the follower once; the requester asking again is no follower
    await askToEnable(mem2, { kind: "skill", id: skill });
    await askToEnable(env.mem, { kind: "skill", id: skill });
    expect((await requestRow(id)).detail).toMatchObject({
      followers: [{ accountId: mem2Id, subject: { kind: "skill", id: skill } }],
    });
    expect((await decide(env.boss, id, true)).statusCode).toBe(200);
    const theirs = await inbox(mem2, "catalog_request_decided");
    expect(
      theirs.map((i) => [i.id, i.request.status, i.request.requestedBy, i.request.note]),
    ).toEqual([[id, "approved", null, ""]]);
    const mine = await inbox(env.mem, "catalog_request_decided");
    expect(mine.map((i) => [i.id, i.request.note])).toEqual([[id, "for the report"]]);
    // each dismisses their own copy
    const d2 = await mem2({
      method: "POST",
      url: `/api/v1/orgs/${env.orgId}/catalog-requests/${id}/dismiss`,
    });
    expect(d2.statusCode, d2.body).toBe(204);
    expect(await inbox(mem2, "catalog_request_decided")).toEqual([]);
    expect((await inbox(env.mem, "catalog_request_decided")).map((i) => i.id)).toEqual([id]);
  });

  it("guests cannot ask, through the route or the operation, and their pickers carry no request fields", async () => {
    const { skill } = await offSkill();
    const r = await askToEnable(guest, { kind: "skill", id: skill });
    expect(r.statusCode, r.body).toBe(403);
    const ops = env.k.app.get(PlatformOperations);
    const op = ops.get("plugins.request-enable");
    expect(op).not.toBeNull();
    if (op === null) return;
    const facts = (role: ActorFacts["role"]): ActorFacts => ({
      role,
      isSuperAdmin: false,
      personPresent: true,
      agentPrivateToActor: true,
      setting: "on",
    });
    expect(availability(op, facts("guest")).ok).toBe(false);
    expect(availability(op, facts("member")).ok).toBe(true);
    const ctx: OperationContext = {
      orgId: env.orgId,
      actorAccountId: guestId,
      agentId: randomUUID(),
      conversationId: randomUUID(),
      runId: randomUUID(),
      signal: new AbortController().signal,
    };
    await expect(
      inTestOperationScope(op, ctx, () =>
        op.run(op.input.parse({ subject: { kind: "skill", id: skill } }), ctx),
      ),
    ).rejects.toMatchObject({ code: "forbidden" });
    // the projections: guests do not read the component list at all; the member's carries the entry
    const components = await guest({
      method: "GET",
      url: `/api/v1/orgs/${env.orgId}/components?kind=skill`,
    });
    expect(components.statusCode).toBe(403);
    const memberComponents = (
      (
        await env.mem({ method: "GET", url: `/api/v1/orgs/${env.orgId}/components?kind=skill` })
      ).json() as { components: { id: string; requestable?: true }[] }
    ).components.find((c) => c.id === skill);
    expect(memberComponents).toMatchObject({ requestable: true });
    // a disabled connector: no request fields in a guest's connector list
    const tpl = await importTemplate(env);
    expect((await install(env.boss, env, tpl)).statusCode).toBe(201);
    const [conn] = await templateConnectors(env, { itemId: tpl });
    const connectorId = (conn as { id: string }).id;
    await env.boss({
      method: "PATCH",
      url: `/api/v1/orgs/${env.orgId}/connectors/${connectorId}`,
      payload: { status: "disabled" },
    });
    const connector = async (req: Req) =>
      (
        (await req({ method: "GET", url: `/api/v1/orgs/${env.orgId}/connectors` })).json() as {
          connectors: { id: string; requestable?: true }[];
        }
      ).connectors.find((c) => c.id === connectorId);
    expect(await connector(guest)).not.toHaveProperty("requestable");
    expect(await connector(env.mem)).toMatchObject({ requestable: true });
    await env.boss({
      method: "PATCH",
      url: `/api/v1/orgs/${env.orgId}/models/model-fake/disabled`,
      payload: { disable: ["fake-1"] },
    });
    const models = async (req: Req) =>
      (
        (await req({ method: "GET", url: `/api/v1/orgs/${env.orgId}/models` })).json() as {
          providers: { provider: string; requestableModels: { id: string }[] }[];
        }
      ).providers.find((p) => p.provider === "model-fake")?.requestableModels;
    expect(await models(guest)).toEqual([]);
    expect((await models(env.mem))?.map((m) => m.id)).toEqual(["fake-1"]);
  });
});

describe("error oracles", () => {
  it("a member gets not-found for an extension whose plugin the super admin disabled; an admin hears why", async () => {
    const itemId = await seedPluginItem(env, "fake-tools-ui", "disabled");
    await env.db
      .insertInto("extension_catalog_sources")
      .values({ plugin: "fake-tools-ui", item_id: itemId })
      .onConflict((oc) => oc.doNothing())
      .execute();
    const m = await askToEnable(env.mem, { kind: "extension", id: "fake-tools-ui" });
    expect(m.statusCode, m.body).toBe(404);
    expect(m.json().error.code).toBe("extension.not_found");
    const unknown = await askToEnable(env.mem, { kind: "extension", id: "no-such-extension" });
    expect(unknown.json().error).toEqual(expect.objectContaining({ code: "extension.not_found" }));
    const a = await askToEnable(env.boss, { kind: "extension", id: "fake-tools-ui" });
    expect(a.statusCode, a.body).toBe(403);
    expect(a.json().error.code).toBe("catalog.item_disabled");
  });

  it("an unknown model name and a platform-disabled model answer alike", async () => {
    await env.db
      .insertInto("model_disabled")
      .values({ org_id: null, provider: "model-fake", model: "fake-1", disabled_by: env.rootId })
      .execute();
    const off = await askToEnable(env.mem, { kind: "model", id: '["model-fake","fake-1"]' });
    const unknown = await askToEnable(env.mem, { kind: "model", id: '["model-fake","nope"]' });
    expect([off.statusCode, off.json().error]).toEqual([unknown.statusCode, unknown.json().error]);
    expect(off.statusCode).toBe(404);
  });
});

describe("cancellation on other paths", () => {
  it("a connector a plugin switch-off disabled comes on with the plugin, and its request is approved", async () => {
    const itemId = await importTemplate(env);
    expect((await install(env.boss, env, itemId)).statusCode).toBe(201);
    const [conn] = await templateConnectors(env, { itemId });
    const connectorId = (conn as { id: string }).id;
    const url = `/api/v1/orgs/${env.orgId}/catalog/${itemId}/switch`;
    let off = await env.boss({ method: "PUT", url, payload: { enabled: false } });
    const confirm = (off.json() as { confirm?: string }).confirm;
    if (confirm !== undefined) {
      off = await env.boss({ method: "PUT", url, payload: { enabled: false, confirm } });
    }
    expect(off.statusCode, off.body).toBe(200);
    const status = async () =>
      env.db
        .selectFrom("connectors")
        .select(["status", "disabled_by_plugin_id"])
        .where("id", "=", connectorId)
        .executeTakeFirstOrThrow();
    await waitFor(async () => (await status()).status === "disabled", 30_000, "connector off");
    const r = await askToEnable(env.mem, { kind: "connector", id: connectorId });
    expect(r.statusCode, r.body).toBe(201);
    expect(r.json().request.enable.target).toEqual({ kind: "plugin", id: itemId });
    const id = r.json().request.id as string;
    // the org admin switches the plugin on from its page
    expect((await install(env.boss, env, itemId)).statusCode).toBe(201);
    expect(await requestRow(id)).toMatchObject({ status: "approved" });
    await waitFor(async () => (await status()).status === "active", 30_000, "connector on");
  });

  it("the platform's scope change, disable and removal settle the requests of the plugin", async () => {
    const base = "/api/v1/admin/catalog/items";
    const change = async (itemId: string, body: Record<string, unknown>, path: string) => {
      const p = await env.root({
        method: "POST",
        url: `${base}/${itemId}/scope/preview`,
        payload: body,
      });
      expect(p.statusCode, p.body).toBe(200);
      const r = await env.root({
        method: "PUT",
        url: `${base}/${itemId}/${path}`,
        payload: { ...body, scopeHash: p.json().scopeHash },
      });
      expect(r.statusCode, r.body).toBe(200);
    };
    // named without this org: the plugin is not offered any more -> cancelled
    const a = await importSkill(env, { name: "a-tools", skillName: "a-skill" });
    const ra = (await askToEnable(env.mem, { kind: "plugin", id: a })).json().request.id as string;
    await change(a, { scope: "named", orgs: [] }, "scope");
    expect(await requestRow(ra)).toMatchObject({ status: "cancelled" });
    // scope all: on in every org -> approved
    const b = await importSkill(env, { name: "b-tools", skillName: "b-skill" });
    const rb = (await askToEnable(env.mem, { kind: "plugin", id: b })).json().request.id as string;
    await change(b, { scope: "all" }, "scope");
    expect(await requestRow(rb)).toMatchObject({ status: "approved" });
    // disabled by the super admin -> cancelled, with the member's notice
    const c = await importSkill(env, { name: "c-tools", skillName: "c-skill" });
    const rc = (await askToEnable(env.mem, { kind: "plugin", id: c })).json().request.id as string;
    await change(c, { disabled: true }, "disabled");
    expect(await requestRow(rc)).toMatchObject({
      status: "cancelled",
      detail: expect.objectContaining({ cancelReason: "target_changed" }),
    });
    // removed -> cancelled, including a component request that needed it
    const d = await importSkill(env, { name: "d-tools", skillName: "d-skill" });
    const rd = (await askToEnable(env.mem, { kind: "skill", id: await skillId("d-skill") })).json()
      .request.id as string;
    const del = await env.root({ method: "DELETE", url: `${base}/${d}` });
    expect([200, 204]).toContain(del.statusCode);
    expect(await requestRow(rd)).toMatchObject({ status: "cancelled" });
  });
});

describe("second-round boundaries", () => {
  it("each follower is judged by their own subject", async () => {
    const itemId = await importSkill(env);
    const skill = await skillId("pdf-tools");
    // the requester points at the skill (switched off in the org), the follower at the plugin
    await env.db
      .insertInto("component_org_switches")
      .values({ kind: "skill", component_id: skill, org_id: env.orgId, enabled: false })
      .execute();
    const first = await askToEnable(env.mem, { kind: "skill", id: skill });
    const id = first.json().request.id as string;
    const dup = await askToEnable(mem2, { kind: "plugin", id: itemId });
    expect(dup.json().request).toMatchObject({
      id,
      enable: { subject: { kind: "plugin", id: itemId } },
    });
    // the plugin goes on from its page: the follower's plugin is usable, the skill is not
    expect((await install(env.boss, env, itemId)).statusCode).toBe(201);
    const theirs = await inbox(mem2, "catalog_request_decided");
    expect(
      theirs.map((i) => [
        i.id,
        i.request.status,
        (i.request.enable as { subject: unknown }).subject,
      ]),
    ).toEqual([[id, "approved", { kind: "plugin", id: itemId }]]);
    const mine = await inbox(env.mem, "catalog_request_decided");
    expect(
      mine.map((i) => [i.id, i.request.status, (i.request.enable as { subject: unknown }).subject]),
    ).toEqual([[id, "cancelled", { kind: "skill", id: skill }]]);
  });

  it("an approval that turns the target on but leaves the subject unusable is cancelled and says so", async () => {
    const itemId = await importSkill(env);
    const skill = await skillId("pdf-tools");
    await env.db
      .insertInto("component_org_switches")
      .values({ kind: "skill", component_id: skill, org_id: env.orgId, enabled: false })
      .execute();
    const id = (await askToEnable(env.mem, { kind: "skill", id: skill })).json().request
      .id as string;
    const r = await decide(env.boss, id, true);
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json()).toMatchObject({
      notice: "needs_another_switch",
      request: { status: "cancelled", enable: { cancelReason: "target_changed" } },
    });
    // the switch the admin turned on stays on
    const sw = await env.db
      .selectFrom("catalog_item_org_switches")
      .select("enabled")
      .where("item_id", "=", itemId)
      .where("org_id", "=", env.orgId)
      .executeTakeFirst();
    expect(sw?.enabled).toBe(true);
    // a plain approval carries no notice
    const other = await importSkill(env, { name: "e-tools", skillName: "e-skill" });
    const id2 = (await askToEnable(env.mem, { kind: "plugin", id: other })).json().request
      .id as string;
    expect((await decide(env.boss, id2, true)).json()).toMatchObject({
      notice: null,
      request: { status: "approved" },
    });
  });

  it("a failed install keeps the request pending, never approved", async () => {
    const r0 = await env.boss({
      method: "PUT",
      url: `/api/v1/orgs/${env.orgId}/extensions/fake-tools-ui`,
      payload: { enabled: true },
    });
    expect(r0.statusCode, r0.body).toBe(200);
    const appId = await seedPlugin(env, { name: "fake-dep-provider", extension: true });
    const id = (await askToEnable(env.mem, { kind: "plugin", id: appId })).json().request
      .id as string;
    vi.spyOn(env.k.app.get(ConnectorsService), "createDeferredIn").mockRejectedValueOnce(
      new ApiError("connector.connect_failed", "Could not create the connector"),
    );
    const r = await decide(env.boss, id, true);
    expect(r.json().error.code).toBe("plugin.install_failed");
    expect(await requestRow(id)).toMatchObject({ status: "pending" });
    expect(await inbox(env.mem, "catalog_request_decided")).toEqual([]);
  });

  it("each settled request's audit names only itself", async () => {
    const itemId = await importSkill(env);
    const skill = await skillId("pdf-tools");
    // the decided request (a skill, through its plugin) and a follower on the same row
    const a = (await askToEnable(env.mem, { kind: "skill", id: skill })).json().request
      .id as string;
    await askToEnable(mem2, { kind: "plugin", id: itemId });
    expect((await decide(env.boss, a, true)).statusCode).toBe(200);
    const audits = await env.db
      .selectFrom("audit_events")
      .select(["action", "target", "detail"])
      .where("action", "in", ["catalog.request_decided", "catalog.request_cancelled"])
      .execute();
    expect(audits.map((x) => x.target)).toEqual([a]);
    for (const row of audits) {
      const rid = (row.detail as { requestId?: string } | null)?.requestId;
      expect(rid).toBe(row.target);
    }
  });

  it("a scope write outside the scope writer reconciles pending requests", async () => {
    const itemId = await importSkill(env);
    const id = (await askToEnable(env.mem, { kind: "plugin", id: itemId })).json().request
      .id as string;
    await env.db
      .updateTable("catalog_items")
      .set({ shown_to_others: false })
      .where("id", "=", itemId)
      .execute();
    await writeScope(env.db, NO_HINTS, { kind: "plugin", id: itemId, scope: "named", orgs: [] });
    expect(await requestRow(id)).toMatchObject({ status: "cancelled" });
  });

  it("the platform disabling a model cancels the orgs' requests for it", async () => {
    await env.boss({
      method: "PATCH",
      url: `/api/v1/orgs/${env.orgId}/models/model-fake/disabled`,
      payload: { disable: ["fake-1"] },
    });
    const id = (await askToEnable(env.mem, { kind: "model", id: '["model-fake","fake-1"]' })).json()
      .request.id as string;
    const r = await env.root({
      method: "PATCH",
      url: "/api/v1/admin/models/model-fake/disabled",
      payload: { disable: ["fake-1"] },
    });
    expect(r.statusCode, r.body).toBe(200);
    expect(await requestRow(id)).toMatchObject({ status: "cancelled" });
  });

  it("the org admin's inbox never names a subject the org can no longer see", async () => {
    const itemId = await importSkill(env);
    const skill = await skillId("pdf-tools");
    const id = (await askToEnable(env.mem, { kind: "skill", id: skill })).json().request
      .id as string;
    expect((await inbox(env.boss, "catalog_request")).map((i) => i.id)).toEqual([id]);
    // hidden behind the writers' back (no reconciliation ran)
    await env.db
      .updateTable("catalog_items")
      .set({ scope: "named", shown_to_others: false })
      .where("id", "=", itemId)
      .execute();
    expect(await inbox(env.boss, "catalog_request")).toEqual([]);
  });

  it("a model of a provider that is off: unknown names are not found, a listed one targets the extension", async () => {
    const off = await env.boss({
      method: "PUT",
      url: `/api/v1/orgs/${env.orgId}/extensions/model-fake`,
      payload: { enabled: false },
    });
    expect(off.statusCode, off.body).toBe(200);
    const unknown = await askToEnable(env.mem, { kind: "model", id: '["model-fake","nope"]' });
    expect(unknown.statusCode, unknown.body).toBe(404);
    expect(unknown.json().error.code).toBe("model.not_found");
    const known = await askToEnable(env.mem, { kind: "model", id: '["model-fake","fake-1"]' });
    expect(known.statusCode, known.body).toBe(201);
    expect(known.json().request.enable).toMatchObject({
      target: { kind: "extension", id: "model-fake" },
      subject: { kind: "model", id: '["model-fake","fake-1"]' },
    });
  });

  it("job and bus boundaries clear an in-flight decision", async () => {
    const seen = await withEnableDecision(
      {
        orgId: env.orgId,
        requestId: randomUUID(),
        target: { kind: "plugin", id: randomUUID() },
        actor: env.bossId,
      },
      async () => withoutEnableDecision(() => currentEnableDecision()),
    );
    expect(seen).toBeUndefined();
    const inJob = await withEnableDecision(
      {
        orgId: env.orgId,
        requestId: randomUUID(),
        target: { kind: "plugin", id: randomUUID() },
        actor: env.bossId,
      },
      () =>
        runJob("cap-test", { id: "j1", data: {} } as never, async () => currentEnableDecision()),
    );
    expect(inJob).toBeUndefined();
  });
});

describe("third-round boundaries", () => {
  it("a platform update that removes the requested skill settles its request; a later asker files a fresh one", async () => {
    const item = await seedPlugin(env, { name: "notes", skills: ["a", "b"], templates: false });
    await seedPlugin(env, {
      name: "notes",
      addTo: item,
      version: "1.1.0",
      skills: ["a"],
      templates: false,
    });
    const b = await skillId("b");
    const r = await askToEnable(env.mem, { kind: "skill", id: b });
    expect(r.statusCode, r.body).toBe(201);
    expect(r.json().request.enable.target).toEqual({ kind: "plugin", id: item });
    const id = r.json().request.id as string;
    const p = await env.root({
      method: "POST",
      url: `/api/v1/admin/catalog/items/${item}/update/preview`,
      payload: { version: "1.1.0" },
    });
    expect(p.statusCode, p.body).toBe(200);
    const u = await env.root({
      method: "PUT",
      url: `/api/v1/admin/catalog/items/${item}/update`,
      payload: { version: "1.1.0", diffHash: p.json().diffHash },
    });
    expect(u.statusCode, u.body).toBe(200);
    expect(await requestRow(id)).toMatchObject({ status: "cancelled" });
    expect(await inbox(env.boss, "catalog_request")).toEqual([]);
    // the plugin's slot is free: another member's ask is a new request, not a follower
    const next = await askToEnable(mem2, { kind: "plugin", id: item });
    expect(next.statusCode, next.body).toBe(201);
    expect(next.json().request.id).not.toBe(id);
  });

  it("a duplicate ask settles a pending request whose subject went stale before following it", async () => {
    const itemId = await importSkill(env);
    const skill = await skillId("pdf-tools");
    const id = (await askToEnable(env.mem, { kind: "skill", id: skill })).json().request
      .id as string;
    // removed behind the writers' back: no reconciliation ran
    await env.db
      .updateTable("platform_skills")
      .set({ deleted_at: new Date() })
      .where("id", "=", skill)
      .execute();
    const r = await askToEnable(mem2, { kind: "plugin", id: itemId });
    expect(r.statusCode, r.body).toBe(201);
    expect(r.json().request.id).not.toBe(id);
    expect(await requestRow(id)).toMatchObject({ status: "cancelled" });
  });

  it("a follower who asks again through another subject keeps the latest one", async () => {
    const itemId = await importSkill(env);
    const skill = await skillId("pdf-tools");
    const id = (await askToEnable(env.mem, { kind: "skill", id: skill })).json().request
      .id as string;
    await askToEnable(mem2, { kind: "plugin", id: itemId });
    await askToEnable(mem2, { kind: "skill", id: skill });
    expect((await requestRow(id)).detail).toMatchObject({
      followers: [{ accountId: mem2Id, subject: { kind: "skill", id: skill } }],
    });
  });

  it("a provider switch-off ignores enable rows whose target id is not a model tuple", async () => {
    await env.boss({
      method: "PATCH",
      url: `/api/v1/orgs/${env.orgId}/models/model-fake/disabled`,
      payload: { disable: ["fake-1"] },
    });
    const model = (
      await askToEnable(env.mem, { kind: "model", id: '["model-fake","fake-1"]' })
    ).json().request.id as string;
    const odd = randomUUID();
    await env.db
      .insertInto("catalog_requests")
      .values({
        id: odd,
        org_id: env.orgId,
        kind: "enable",
        stage: "org",
        detail: JSON.stringify({
          target: { kind: "extension", id: "not-json{" },
          subject: { kind: "extension", id: "not-json{" },
        }),
        requested_by: env.memId,
      })
      .execute();
    const off = await env.boss({
      method: "PUT",
      url: `/api/v1/orgs/${env.orgId}/extensions/model-fake`,
      payload: { enabled: false },
    });
    expect(off.statusCode, off.body).toBe(200);
    expect(await requestRow(model)).toMatchObject({ status: "cancelled" });
    expect(await requestRow(odd)).toMatchObject({ status: "pending" });
  });

  it("a platform-disabled component of a builtin plugin is not found for a member", async () => {
    const itemId = await importSkill(env);
    await env.db
      .updateTable("catalog_items")
      .set({ builtin: true, scope: "all" })
      .where("id", "=", itemId)
      .execute();
    const skill = await skillId("pdf-tools");
    await env.db
      .updateTable("platform_skills")
      .set({ disabled: true })
      .where("id", "=", skill)
      .execute();
    const m = await askToEnable(env.mem, { kind: "skill", id: skill });
    expect(m.statusCode, m.body).toBe(404);
    expect(m.json().error.code).toBe("component.not_found");
    const a = await askToEnable(env.boss, { kind: "skill", id: skill });
    expect(a.statusCode, a.body).toBe(403);
    expect(a.json().error.code).toBe("catalog.item_disabled");
  });
});
