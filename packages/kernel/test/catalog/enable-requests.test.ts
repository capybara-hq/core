import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { encodeModelId } from "../../src/catalog/enable-targets.js";
import { createOrg } from "../helpers/runs.js";
import {
  importSkill,
  importTemplate,
  install,
  type OrgEnv,
  resetOrgCatalog,
  setBuiltin,
  setPolicy,
  setScope,
  startOrgEnv,
  templateConnectors,
} from "./org-env.js";

// Point-of-use enable requests (org-usable spec 2026-12-02, "Members and guests"): a member asks
// the org admins to turn on what a picker subject needs; the kernel resolves the owning switch,
// an approval calls that switch's ordinary writer, and a switch change cancels a stale request.

let env: OrgEnv;

beforeAll(async () => {
  env = await startOrgEnv();
});

afterAll(async () => {
  await env?.stop();
});

beforeEach(async () => {
  await resetOrgCatalog(env);
  await env.db.deleteFrom("model_disabled").execute();
});

type Req = OrgEnv["root"];
type Subject = { kind: string; id: string };
interface EnableView {
  id: string;
  kind: string;
  status: string;
  item: { id: string } | null;
  enable: {
    target: Subject;
    subject: Subject;
    name: string | null;
    cancelReason: string | null;
  } | null;
}

const askToEnable = (req: Req, subject: Subject, orgId = env.orgId, note?: string) =>
  req({
    method: "POST",
    url: `/api/v1/orgs/${orgId}/catalog-requests/enable`,
    payload: { subject, ...(note !== undefined && { note }) },
  });

const decide = (req: Req, id: string, approve: boolean) =>
  req({
    method: "POST",
    url: `/api/v1/orgs/${env.orgId}/catalog-requests/${id}/decide`,
    payload: { approve },
  });

async function inbox(req: Req, type: string): Promise<{ id: string; request: EnableView }[]> {
  const r = await req({ method: "GET", url: `/api/v1/orgs/${env.orgId}/inbox` });
  expect(r.statusCode, r.body).toBe(200);
  return (r.json() as { items: { type: string; id: string; request: EnableView }[] }).items.filter(
    (i) => i.type === type,
  );
}

const requestRow = (id: string) =>
  env.db
    .selectFrom("catalog_requests")
    .select(["status", "decided_by", "detail"])
    .where("id", "=", id)
    .executeTakeFirstOrThrow();

interface ComponentRow {
  id: string;
  name: string;
  on: boolean;
  requestable?: true;
  pendingRequestId?: string | null;
}
async function components(req: Req, kind: string): Promise<ComponentRow[]> {
  const r = await req({
    method: "GET",
    url: `/api/v1/orgs/${env.orgId}/components?kind=${kind}`,
  });
  expect(r.statusCode, r.body).toBe(200);
  return (r.json() as { components: ComponentRow[] }).components;
}

async function skillOf(name: string): Promise<ComponentRow> {
  const row = (await components(env.boss, "skill")).find((c) => c.name === name);
  expect(row).toBeDefined();
  return row as ComponentRow;
}

/** The org admin switches a component off (confirming the preview when it asks for one). */
async function switchComponentOff(kind: string, id: string): Promise<void> {
  const url = `/api/v1/orgs/${env.orgId}/components/${kind}/${id}/switch`;
  let r = await env.boss({ method: "PUT", url, payload: { enabled: false } });
  expect(r.statusCode, r.body).toBe(200);
  const confirm = (r.json() as { confirm?: string }).confirm;
  if (confirm !== undefined) {
    r = await env.boss({ method: "PUT", url, payload: { enabled: false, confirm } });
    expect(r.statusCode, r.body).toBe(200);
  }
}

const pluginSwitch = async (itemId: string) =>
  (
    await env.db
      .selectFrom("catalog_item_org_switches")
      .select("enabled")
      .where("item_id", "=", itemId)
      .where("org_id", "=", env.orgId)
      .executeTakeFirst()
  )?.enabled ?? null;

const componentSwitch = async (kind: string, id: string) =>
  (
    await env.db
      .selectFrom("component_org_switches")
      .select("enabled")
      .where("kind", "=", kind as never)
      .where("component_id", "=", id)
      .where("org_id", "=", env.orgId)
      .executeTakeFirst()
  )?.enabled ?? null;

describe("resolving the owning switch", () => {
  it("a skill of an off plugin targets the plugin; approval switches on exactly the plugin", async () => {
    const itemId = await importSkill(env);
    const skill = await skillOf("pdf-tools");
    expect(skill.on).toBe(false);
    // the member's picker read carries the request entry
    const before = (await components(env.mem, "skill")).find((c) => c.id === skill.id);
    expect(before).toMatchObject({ on: false, requestable: true, pendingRequestId: null });
    const r = await askToEnable(env.mem, { kind: "skill", id: skill.id }, env.orgId, "need it");
    expect(r.statusCode, r.body).toBe(201);
    const req = r.json().request as EnableView;
    expect(req).toMatchObject({
      kind: "enable",
      status: "pending",
      item: { id: itemId },
      enable: {
        target: { kind: "plugin", id: itemId },
        subject: { kind: "skill", id: skill.id },
        cancelReason: null,
      },
    });
    const after = (await components(env.mem, "skill")).find((c) => c.id === skill.id);
    expect(after).toMatchObject({ requestable: true, pendingRequestId: req.id });
    expect((await inbox(env.boss, "catalog_request")).map((i) => i.id)).toEqual([req.id]);
    const ok = await decide(env.boss, req.id, true);
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ok.json().request).toMatchObject({ status: "approved", enable: { cancelReason: null } });
    expect(await pluginSwitch(itemId)).toBe(true);
    // only the plugin's switch: the skill's own switch was never written
    expect(await componentSwitch("skill", skill.id)).toBeNull();
    expect((await skillOf("pdf-tools")).on).toBe(true);
    const notices = await inbox(env.mem, "catalog_request_decided");
    expect(notices.map((i) => [i.id, i.request.status])).toEqual([[req.id, "approved"]]);
  });

  it("a switched-off skill of an on plugin targets the skill; approval writes only its switch", async () => {
    const itemId = await importSkill(env);
    expect((await install(env.boss, env, itemId)).statusCode).toBe(201);
    const skill = await skillOf("pdf-tools");
    await switchComponentOff("skill", skill.id);
    const r = await askToEnable(env.mem, { kind: "skill", id: skill.id });
    expect(r.statusCode, r.body).toBe(201);
    const req = r.json().request as EnableView;
    expect(req.item).toBeNull();
    expect(req.enable).toMatchObject({
      target: { kind: "skill", id: skill.id },
      subject: { kind: "skill", id: skill.id },
      name: "pdf-tools",
    });
    // the org admins see it although it names no catalog item
    expect((await inbox(env.boss, "catalog_request")).map((i) => i.id)).toEqual([req.id]);
    const switchedBefore = await env.db
      .selectFrom("catalog_item_org_switches")
      .select(["enabled", "updated_at"])
      .where("item_id", "=", itemId)
      .where("org_id", "=", env.orgId)
      .executeTakeFirstOrThrow();
    const ok = await decide(env.boss, req.id, true);
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ok.json().request.status).toBe("approved");
    expect(await componentSwitch("skill", skill.id)).toBe(true);
    // the plugin's switch is untouched
    const switchedAfter = await env.db
      .selectFrom("catalog_item_org_switches")
      .select(["enabled", "updated_at"])
      .where("item_id", "=", itemId)
      .where("org_id", "=", env.orgId)
      .executeTakeFirstOrThrow();
    expect(switchedAfter).toEqual(switchedBefore);
  });

  it("a duplicate ask returns the org's pending request for the same switch", async () => {
    const itemId = await importSkill(env);
    const skill = await skillOf("pdf-tools");
    const first = await askToEnable(env.mem, { kind: "skill", id: skill.id });
    expect(first.statusCode, first.body).toBe(201);
    // the same switch through another subject (the plugin itself), by another person
    const dup = await askToEnable(env.boss, { kind: "plugin", id: itemId });
    expect(dup.statusCode, dup.body).toBe(200);
    expect(dup.json().request.id).toBe(first.json().request.id);
    const again = await askToEnable(env.mem, { kind: "skill", id: skill.id });
    expect(again.statusCode, again.body).toBe(200);
    expect(again.json().request.id).toBe(first.json().request.id);
    const pending = await env.db
      .selectFrom("catalog_requests")
      .select("id")
      .where("org_id", "=", env.orgId)
      .where("status", "=", "pending")
      .execute();
    expect(pending).toHaveLength(1);
  });

  it("hidden, blocked, built-in and unshared plugins offer no request", async () => {
    const hidden = await importSkill(env, { name: "hidden-tools", skillName: "hidden-skill" });
    await setScope(env, hidden, "named", []);
    await env.db
      .updateTable("catalog_items")
      .set({ shown_to_others: false })
      .where("id", "=", hidden)
      .execute();
    const h = await askToEnable(env.mem, { kind: "plugin", id: hidden });
    expect(h.statusCode, h.body).toBe(404);
    expect(h.json().error.code).toBe("catalog.item_not_found");

    const blocked = await importSkill(env, { name: "blocked-tools", skillName: "blocked-skill" });
    await setPolicy(env, blocked, "disabled");
    // a member does not learn of a disabled item; an org admin hears why
    expect((await askToEnable(env.mem, { kind: "plugin", id: blocked })).statusCode).toBe(404);
    const b = await askToEnable(env.boss, { kind: "plugin", id: blocked });
    expect(b.statusCode, b.body).toBe(403);
    expect(b.json().error.code).toBe("catalog.item_disabled");

    const builtin = await importSkill(env, { name: "core-tools", skillName: "core-skill" });
    await setBuiltin(env, builtin);
    const bi = await askToEnable(env.mem, { kind: "plugin", id: builtin });
    expect(bi.statusCode, bi.body).toBe(409);
    expect(bi.json().error.code).toBe("catalog.request_invalid");

    // an org-owned plugin of another org that its owner does not share
    const other = await createOrg(env.root, "Other");
    const foreign = await importSkill(env, { name: "foreign-tools", skillName: "foreign-skill" });
    await env.db
      .updateTable("catalog_items")
      .set({ owner_org_id: other, shareable: false })
      .where("id", "=", foreign)
      .execute();
    const f = await askToEnable(env.mem, { kind: "plugin", id: foreign });
    expect(f.statusCode, f.body).toBe(404);
    // and none of them is in a picker projection or wrote a request
    expect(
      await env.db
        .selectFrom("catalog_requests")
        .select("id")
        .where("org_id", "=", env.orgId)
        .execute(),
    ).toEqual([]);
  });

  it("members of another org cannot ask or see the request", async () => {
    const itemId = await importSkill(env);
    const other = await createOrg(env.root, "Elsewhere");
    // env.mem is not a member of the other org
    const r = await askToEnable(env.mem, { kind: "plugin", id: itemId }, other);
    expect(r.statusCode, r.body).toBe(404);
    const mine = await askToEnable(env.mem, { kind: "plugin", id: itemId });
    expect(mine.statusCode, mine.body).toBe(201);
    const id = mine.json().request.id as string;
    // the other org's inbox does not hold it, and its route does not decide it
    const otherInbox = await env.root({ method: "GET", url: `/api/v1/orgs/${other}/inbox` });
    expect(otherInbox.statusCode, otherInbox.body).toBe(200);
    expect((otherInbox.json() as { items: { id: string }[] }).items.map((i) => i.id)).not.toContain(
      id,
    );
    const cross = await env.root({
      method: "POST",
      url: `/api/v1/orgs/${other}/catalog-requests/${id}/decide`,
      payload: { approve: true },
    });
    expect(cross.statusCode, cross.body).toBe(404);
    // a member cannot decide in its own org either
    expect((await decide(env.mem, id, true)).statusCode).toBe(403);
    // guests and service principals aside, the subject id is validated
    const bad = await askToEnable(env.mem, { kind: "model", id: "model-fake/fake-1" });
    expect(bad.statusCode, bad.body).toBe(400);
  });
});

describe("stale targets", () => {
  it("the target turned on by another path approves an indirect request whose subject is usable now", async () => {
    const itemId = await importSkill(env);
    const skill = await skillOf("pdf-tools");
    const id = (await askToEnable(env.mem, { kind: "skill", id: skill.id })).json().request
      .id as string;
    // the org admin switches the plugin on from its page: the skill follows it, nothing else needed
    expect((await install(env.boss, env, itemId)).statusCode).toBe(201);
    expect(await requestRow(id)).toMatchObject({ status: "approved", decided_by: env.bossId });
    const notices = await inbox(env.mem, "catalog_request_decided");
    expect(notices.map((i) => [i.id, i.request.status])).toEqual([[id, "approved"]]);
  });

  it("the target turned on by another path cancels an indirect request that needs another switch now", async () => {
    const itemId = await importSkill(env);
    const skill = await skillOf("pdf-tools");
    // the org switched the skill off earlier: with the plugin on it still needs its own switch
    await env.db
      .insertInto("component_org_switches")
      .values({ kind: "skill", component_id: skill.id, org_id: env.orgId, enabled: false })
      .execute();
    const r = await askToEnable(env.mem, { kind: "skill", id: skill.id });
    expect(r.json().request.enable.target).toEqual({ kind: "plugin", id: itemId });
    const id = r.json().request.id as string;
    expect((await install(env.boss, env, itemId)).statusCode).toBe(201);
    const row = await requestRow(id);
    expect(row.status).toBe("cancelled");
    expect(row.decided_by).toBe(env.bossId);
    expect((row.detail as { cancelReason?: string }).cancelReason).toBe("target_changed");
    const notices = await inbox(env.mem, "catalog_request_decided");
    expect(notices.map((i) => [i.id, i.request.status, i.request.enable?.cancelReason])).toEqual([
      [id, "cancelled", "target_changed"],
    ]);
    const dismiss = await env.mem({
      method: "POST",
      url: `/api/v1/orgs/${env.orgId}/catalog-requests/${id}/dismiss`,
    });
    expect(dismiss.statusCode, dismiss.body).toBe(204);
    // asking again targets the skill's own switch
    const again = await askToEnable(env.mem, { kind: "skill", id: skill.id });
    expect(again.json().request.enable.target).toEqual({ kind: "skill", id: skill.id });
  });

  it("the target turned on by another path approves a direct request", async () => {
    const itemId = await importSkill(env);
    const id = (await askToEnable(env.mem, { kind: "plugin", id: itemId })).json().request
      .id as string;
    expect((await install(env.boss, env, itemId)).statusCode).toBe(201);
    expect(await requestRow(id)).toMatchObject({ status: "approved", decided_by: env.bossId });
  });

  it("switching the plugin off cancels a request for a component that needed it", async () => {
    const itemId = await importSkill(env);
    expect((await install(env.boss, env, itemId)).statusCode).toBe(201);
    const skill = await skillOf("pdf-tools");
    await switchComponentOff("skill", skill.id);
    const id = (await askToEnable(env.mem, { kind: "skill", id: skill.id })).json().request
      .id as string;
    const url = `/api/v1/orgs/${env.orgId}/catalog/${itemId}/switch`;
    let off = await env.boss({ method: "PUT", url, payload: { enabled: false } });
    const confirm = (off.json() as { confirm?: string }).confirm;
    if (confirm !== undefined) {
      off = await env.boss({ method: "PUT", url, payload: { enabled: false, confirm } });
    }
    expect(off.statusCode, off.body).toBe(200);
    const row = await requestRow(id);
    expect(row.status).toBe("cancelled");
    expect((row.detail as { cancelReason?: string }).cancelReason).toBe("target_changed");
    // the member can ask again: the plugin is the owning switch now
    const again = await askToEnable(env.mem, { kind: "skill", id: skill.id });
    expect(again.statusCode, again.body).toBe(201);
    expect(again.json().request.enable.target).toEqual({ kind: "plugin", id: itemId });
  });

  it("a subject usable already at decision is approved, not refused", async () => {
    const itemId = await importSkill(env);
    expect((await install(env.boss, env, itemId)).statusCode).toBe(201);
    const skill = await skillOf("pdf-tools");
    await switchComponentOff("skill", skill.id);
    const id = (await askToEnable(env.mem, { kind: "skill", id: skill.id })).json().request
      .id as string;
    // the skill came back on behind the writers' back (no settlement ran)
    await env.db
      .updateTable("component_org_switches")
      .set({ enabled: true })
      .where("kind", "=", "skill")
      .where("component_id", "=", skill.id)
      .where("org_id", "=", env.orgId)
      .execute();
    const r = await decide(env.boss, id, true);
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json().request.status).toBe("approved");
  });

  it("a target that is no longer the owning switch at decision is refused and cancelled", async () => {
    const itemId = await importSkill(env);
    const skill = await skillOf("pdf-tools");
    const id = (await askToEnable(env.mem, { kind: "skill", id: skill.id })).json().request
      .id as string;
    // behind the writers' back: the plugin came on, and the skill was switched off
    await env.db
      .insertInto("catalog_item_org_switches")
      .values({ item_id: itemId, org_id: env.orgId, enabled: true })
      .execute();
    await env.db
      .insertInto("component_org_switches")
      .values({ kind: "skill", component_id: skill.id, org_id: env.orgId, enabled: false })
      .execute();
    const r = await decide(env.boss, id, true);
    expect(r.statusCode, r.body).toBe(409);
    expect(r.json().error.code).toBe("catalog.request_stale");
    expect(await requestRow(id)).toMatchObject({ status: "cancelled" });
  });

  it("an enable request filed through the plugin route stays decidable", async () => {
    const itemId = await importSkill(env);
    const r = await env.mem({
      method: "POST",
      url: `/api/v1/orgs/${env.orgId}/catalog/${itemId}/requests`,
      payload: { kind: "enable" },
    });
    expect(r.statusCode, r.body).toBe(201);
    const id = r.json().request.id as string;
    expect(r.json().request.enable).toMatchObject({
      target: { kind: "plugin", id: itemId },
      subject: { kind: "plugin", id: itemId },
    });
    // the same switch through the point-of-use route is that request
    const dup = await askToEnable(env.mem, { kind: "plugin", id: itemId });
    expect(dup.json().request.id).toBe(id);
    const ok = await decide(env.boss, id, true);
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ok.json().request.status).toBe("approved");
    expect(await pluginSwitch(itemId)).toBe(true);
  });
});

describe("models and connectors", () => {
  it("a model the org disabled: the tuple id, the picker entry and an approval of that model only", async () => {
    const disable = await env.boss({
      method: "PATCH",
      url: `/api/v1/orgs/${env.orgId}/models/model-fake/disabled`,
      payload: { disable: ["fake-1"] },
    });
    expect(disable.statusCode, disable.body).toBe(200);
    type Providers = {
      providers: {
        provider: string;
        models: { id: string }[];
        requestableModels: { id: string; requestable: true; pendingRequestId: string | null }[];
      }[];
    };
    const read = async (req: Req) => {
      const r = await req({ method: "GET", url: `/api/v1/orgs/${env.orgId}/models?kind=chat` });
      expect(r.statusCode, r.body).toBe(200);
      return (r.json() as Providers).providers.find((p) => p.provider === "model-fake");
    };
    const before = await read(env.mem);
    expect(before?.models.map((m) => m.id)).not.toContain("fake-1");
    expect(before?.requestableModels).toEqual([
      expect.objectContaining({ id: "fake-1", requestable: true, pendingRequestId: null }),
    ]);
    const id = encodeModelId("model-fake", "fake-1");
    expect(id).toBe('["model-fake","fake-1"]');
    // a non-canonical spelling of the same pair is refused
    const spaced = await askToEnable(env.mem, { kind: "model", id: '["model-fake", "fake-1"]' });
    expect(spaced.statusCode, spaced.body).toBe(400);
    const r = await askToEnable(env.mem, { kind: "model", id });
    expect(r.statusCode, r.body).toBe(201);
    const req = r.json().request as EnableView;
    expect(req.enable).toMatchObject({ target: { kind: "model", id }, name: "fake-1" });
    expect((await read(env.mem))?.requestableModels[0]?.pendingRequestId).toBe(req.id);
    // a name the provider does not list is not found, exactly like a platform-disabled model
    const unknown = await askToEnable(env.mem, {
      kind: "model",
      id: encodeModelId("model-fake", "nope"),
    });
    expect(unknown.statusCode, unknown.body).toBe(404);
    expect(unknown.json().error.code).toBe("model.not_found");
    const ok = await decide(env.boss, req.id, true);
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ok.json().request.status).toBe("approved");
    const after = await read(env.mem);
    expect(after?.models.map((m) => m.id)).toContain("fake-1");
    expect(after?.requestableModels).toEqual([]);
  });

  it("a platform-disabled model is hidden from requests and pickers", async () => {
    await env.db
      .insertInto("model_disabled")
      .values({ org_id: null, provider: "model-fake", model: "fake-1", disabled_by: env.rootId })
      .execute();
    const r = await askToEnable(env.mem, {
      kind: "model",
      id: encodeModelId("model-fake", "fake-1"),
    });
    expect(r.statusCode, r.body).toBe(404);
    expect(r.json().error.code).toBe("model.not_found");
  });

  it("a disabled connector: picker entry, request and approval of that connector", async () => {
    const itemId = await importTemplate(env);
    expect((await install(env.boss, env, itemId)).statusCode).toBe(201);
    const [conn] = await templateConnectors(env, { itemId });
    expect(conn).toBeDefined();
    const connectorId = (conn as { id: string }).id;
    const off = await env.boss({
      method: "PATCH",
      url: `/api/v1/orgs/${env.orgId}/connectors/${connectorId}`,
      payload: { status: "disabled" },
    });
    expect(off.statusCode, off.body).toBe(200);
    type Conn = {
      id: string;
      status: string;
      requestable?: true;
      pendingRequestId?: string | null;
    };
    const list = async () =>
      (
        (await env.mem({ method: "GET", url: `/api/v1/orgs/${env.orgId}/connectors` })).json() as {
          connectors: Conn[];
        }
      ).connectors.find((c) => c.id === connectorId);
    expect(await list()).toMatchObject({
      status: "disabled",
      requestable: true,
      pendingRequestId: null,
    });
    const r = await askToEnable(env.mem, { kind: "connector", id: connectorId });
    expect(r.statusCode, r.body).toBe(201);
    const req = r.json().request as EnableView;
    expect(req.enable?.target).toEqual({ kind: "connector", id: connectorId });
    expect((await list())?.pendingRequestId).toBe(req.id);
    const ok = await decide(env.boss, req.id, true);
    expect(ok.statusCode, ok.body).toBe(200);
    const on = await list();
    expect(on?.status).toBe("active");
    expect(on?.requestable).toBeUndefined();
  });
});
