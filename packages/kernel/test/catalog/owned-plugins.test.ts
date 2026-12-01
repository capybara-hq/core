import { createHash, randomUUID } from "node:crypto";
import { sql } from "kysely";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { CatalogScopeService } from "../../src/catalog/catalog-scope.service.js";
import { OwnedItems } from "../../src/catalog/owned-items.js";
import { PlatformComponents } from "../../src/catalog/platform-components.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import {
  runOutsideTransaction,
  TransactionHost,
} from "../../src/infra/database/transaction-host.js";
import { SkillsService } from "../../src/skills/skills.service.js";
import { usableSkills } from "../../src/skills/usable.js";
import { StorageService } from "../../src/storage/storage.service.js";
import { accountsFor } from "../helpers/identity.js";
import { createOrg, enableExtensions, PW, type Req, session, waitFor } from "../helpers/runs.js";
import { SKILL_MD } from "../skills/zip.js";
import {
  configureConnector,
  type OrgEnv,
  resetOrgCatalog,
  seedPlugin,
  setDeployment,
  setScope,
  settleScope,
  startOrgEnv,
  templateConnectors,
} from "./org-env.js";
import { skillPlugin } from "./packages.js";

/**
 * Plugin scope phase 3, Task 7 (spec §14, P3-17 to P3-21; pre-flight F9, F13 to F15): the owner
 * org's admin toggles 可共享 on its own plugin and deletes it after a preview. A plugin no other
 * org uses is removed. A plugin another org uses transfers to the platform with a notice.
 * Org deletion applies the same rule to every item the org owns.
 */

let env: OrgEnv;
/** Org A ("Acme"; boss is its admin, mem a member). */
let orgA: string;
/** Org B ("B"; root is its owner). */
let orgB: string;
/** Org C ("C"; root is its owner). */
let orgC: string;
/** A guest of org A (role `guest`). */
let guest: Req;
/** An account in no org. */
let outsider: Req;

beforeAll(async () => {
  env = await startOrgEnv();
  orgA = env.orgId;
  orgB = await createOrg(env.root, "B");
  orgC = await createOrg(env.root, "C");
  const g = await accountsFor(env.db).createLocal({
    login: "guest",
    password: PW,
    displayName: "G",
  });
  await env.db
    .insertInto("memberships")
    .values({ org_id: orgA, account_id: g.id, role: "guest" })
    .execute();
  guest = await session(env.k, "guest");
  await accountsFor(env.db).createLocal({ login: "outsider", password: PW, displayName: "O" });
  outsider = await session(env.k, "outsider");
});

afterAll(async () => {
  await env?.stop();
});

beforeEach(async () => {
  await resetOrgCatalog(env);
  await setDeployment(env, { customSkills: "allow" });
  await env.db.deleteFrom("org_notices").execute();
  await env.db.deleteFrom("platform_notices").execute();
});

afterEach(() => {
  vi.restoreAllMocks();
});

const errorOf = (r: { statusCode: number; body: string }) =>
  [r.statusCode, (JSON.parse(r.body) as { error?: { code: string } }).error?.code] as const;

const uploads = (orgId: string) => `/api/v1/orgs/${orgId}/catalog/uploads`;
const owned = (orgId: string, itemId: string) => `/api/v1/orgs/${orgId}/owned-plugins/${itemId}`;

async function prepare(req: Req, orgId: string, bytes: Uint8Array) {
  const p = await req({
    method: "POST",
    url: `${uploads(orgId)}/file`,
    headers: { "content-type": "application/octet-stream" },
    payload: Buffer.from(bytes),
  });
  expect(p.statusCode, p.body).toBe(200);
  return p.json() as { stagingId: string; review: { reviewHash: string } };
}

/** Uploads and confirms a package in the org; returns the item id after asserting the outcome. */
async function uploaded(req: Req, orgId: string, bytes: Uint8Array): Promise<string> {
  const prepared = await prepare(req, orgId, bytes);
  const c = await req({
    method: "POST",
    url: `${uploads(orgId)}/${prepared.stagingId}/confirm`,
    payload: { reviewHash: prepared.review.reviewHash },
  });
  expect(c.statusCode, c.body).toBe(201);
  expect((c.json() as { outcome: string }).outcome).toBe("installed");
  return (c.json() as { item: { id: string } }).item.id;
}

const usable = async (orgId: string) => (await usableSkills(env.db, orgId)).map((s) => s.name);

/** Uploads a declarative plugin with a skill in the owner org. */
async function uploadSkillPlugin(name: string): Promise<string> {
  const skill = `${name}-notes`;
  const itemId = await uploaded(env.boss, orgA, await skillPlugin(name, { skill }));
  await waitFor(
    async () => (await usable(orgA)).includes(skill),
    30_000,
    `${skill} usable in its owner org`,
  );
  return itemId;
}

/** Shares a confirmed item of org A with org B (the super admin's association), where it is on. */
async function sharedWithB(orgId: string, itemId: string, skill: string, req: Req): Promise<void> {
  const s = await req({
    method: "PUT",
    url: `${owned(orgId, itemId)}/shareable`,
    payload: { shareable: true },
  });
  expect(s.statusCode, s.body).toBe(204);
  await setScope(env, itemId, "named", [orgId, orgB]);
  await env.db
    .updateTable("catalog_items")
    .set({ scope_version: sql<number>`scope_version + 1` })
    .where("id", "=", itemId)
    .execute();
  await env.k.app
    .get(TransactionHost)
    .run(() => env.k.app.get(CatalogScopeService).enqueueSync(itemId));
  await waitFor(async () => (await usable(orgB)).includes(skill), 30_000, `${skill} usable in B`);
  // nothing owed still runs (the confirm's sync under the old scope) behind a later preview
  await settleScope(env, itemId);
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

interface DeletePreview {
  outcome: "removed" | "transferred";
  orgs: { id: string; name: string }[];
  agents: { id: string; name: string }[];
  previewHash: string;
}

async function preview(req: Req, orgId: string, itemId: string): Promise<DeletePreview> {
  const r = await req({ method: "POST", url: `${owned(orgId, itemId)}/delete/preview` });
  expect(r.statusCode, r.body).toBe(200);
  return r.json() as DeletePreview;
}

const del = (req: Req, orgId: string, itemId: string, previewHash: string) =>
  req({ method: "POST", url: `${owned(orgId, itemId)}/delete`, payload: { previewHash } });

describe("org-owned plugins", () => {
  it("shareable toggles the plugin and its components", async () => {
    const itemId = await uploaded(env.boss, orgA, await skillPlugin("share-a"));
    const put = (req: Req, orgId: string, shareable: boolean) =>
      req({ method: "PUT", url: `${owned(orgId, itemId)}/shareable`, payload: { shareable } });
    const r = await put(env.boss, orgA, true);
    expect(r.statusCode, r.body).toBe(204);
    const item = await env.db
      .selectFrom("catalog_items")
      .select("shareable")
      .where("id", "=", itemId)
      .executeTakeFirstOrThrow();
    expect(item.shareable).toBe(true);
    const skills = await env.db
      .selectFrom("platform_skills")
      .select("shareable")
      .where("catalog_item_id", "=", itemId)
      .execute();
    expect(skills.length).toBeGreaterThan(0);
    expect(skills.every((s) => s.shareable)).toBe(true);
    // a member may not; another org (root is B's owner) does not see A's item
    expect(errorOf(await put(env.mem, orgA, false))[0]).toBe(403);
    expect(errorOf(await put(env.root, orgB, false))).toEqual([404, "catalog.item_not_found"]);
    // off again
    expect((await put(env.boss, orgA, false)).statusCode).toBe(204);
    expect(
      (
        await env.db
          .selectFrom("platform_skills")
          .select("shareable")
          .where("catalog_item_id", "=", itemId)
          .execute()
      ).every((s) => !s.shareable),
    ).toBe(true);
  });

  it("delete an unshared plugin removes it", async () => {
    const itemId = await uploadSkillPlugin("own-rm");
    const agentId = await agentUsingSkill(orgA, itemId, "Helper");
    // another org's admin, a member, a guest and an outsider cannot preview or delete it
    const other = await env.root({ method: "POST", url: `${owned(orgB, itemId)}/delete/preview` });
    expect(errorOf(other)).toEqual([404, "catalog.item_not_found"]);
    const p = await preview(env.boss, orgA, itemId);
    // a member and a guest are members below admin: 403 forbidden; an outsider does not see
    // the org: 404 org.not_found (OrgGuard)
    for (const [req, status, code] of [
      [env.mem, 403, "forbidden"],
      [guest, 403, "forbidden"],
      [outsider, 404, "org.not_found"],
    ] as const) {
      const pre = await req({ method: "POST", url: `${owned(orgA, itemId)}/delete/preview` });
      expect(errorOf(pre)).toEqual([status, code]);
      expect(errorOf(await del(req, orgA, itemId, p.previewHash))).toEqual([status, code]);
    }
    expect((await del(env.mem, orgA, itemId, p.previewHash)).statusCode).toBe(403);
    expect(errorOf(await del(env.root, orgB, itemId, p.previewHash))).toEqual([
      404,
      "catalog.item_not_found",
    ]);
    expect(p).toMatchObject({
      outcome: "removed",
      orgs: [],
      agents: [{ id: agentId, name: "Helper" }],
    });
    const d = await del(env.boss, orgA, itemId, p.previewHash);
    expect(d.statusCode, d.body).toBe(204);
    const row = await env.db
      .selectFrom("catalog_items")
      .select(["deleted_at", "owner_org_id"])
      .where("id", "=", itemId)
      .executeTakeFirstOrThrow();
    expect(row.deleted_at).not.toBeNull();
    expect(row.owner_org_id).toBe(orgA);
    expect(await usable(orgA)).not.toContain("own-rm-notes");
    // the owner org's install is uninstalled through the normal path (ruling P3-41), and the
    // owner org's audit log shows the removal (M6)
    expect(
      await env.db
        .selectFrom("plugin_installs")
        .select("id")
        .where("item_id", "=", itemId)
        .execute(),
    ).toEqual([]);
    const audits = await env.db
      .selectFrom("audit_events")
      .select(["action", "org_id"])
      .where("action", "in", ["plugin.org_uninstalled", "catalog.removed"])
      .execute();
    expect(audits).toEqual(
      expect.arrayContaining([
        { action: "plugin.org_uninstalled", org_id: orgA },
        { action: "catalog.removed", org_id: orgA },
      ]),
    );
    // gone: a second delete is a 404
    expect(errorOf(await del(env.boss, orgA, itemId, p.previewHash))).toEqual([
      404,
      "catalog.item_not_found",
    ]);
  });

  it("delete a shared plugin transfers it", async () => {
    const itemId = await uploadSkillPlugin("own-tx");
    await sharedWithB(orgA, itemId, "own-tx-notes", env.boss);
    expect(await env.k.app.get(OwnedItems).usedByOthers({ kind: "plugin", id: itemId })).toEqual([
      { id: orgB, name: "B" },
    ]);
    const p = await preview(env.boss, orgA, itemId);
    expect(p).toMatchObject({ outcome: "transferred", orgs: [{ id: orgB, name: "B" }] });
    const d = await del(env.boss, orgA, itemId, p.previewHash);
    expect(d.statusCode, d.body).toBe(204);
    const row = await env.db
      .selectFrom("catalog_items")
      .select(["deleted_at", "owner_org_id"])
      .where("id", "=", itemId)
      .executeTakeFirstOrThrow();
    expect(row).toEqual({ deleted_at: null, owner_org_id: null });
    const comps = await env.db
      .selectFrom("platform_skills")
      .select("owner_org_id")
      .where("catalog_item_id", "=", itemId)
      .where("deleted_at", "is", null)
      .execute();
    expect(comps.map((c) => c.owner_org_id)).toEqual([null]);
    const listed = await env.db
      .selectFrom("catalog_item_scope_orgs")
      .select("org_id")
      .where("item_id", "=", itemId)
      .execute();
    expect(listed.map((l) => l.org_id)).toEqual([orgB]);
    await waitFor(
      async () => !(await usable(orgA)).includes("own-tx-notes"),
      30_000,
      "own-tx-notes gone from A",
    );
    expect(await usable(orgB)).toContain("own-tx-notes");
    const inbox = await env.root({ method: "GET", url: "/api/v1/admin/inbox" });
    const items = (
      inbox.json() as {
        items: { type: string; notice?: { detail: { reason: string; ref: unknown } } }[];
      }
    ).items.filter((i) => i.type === "ownership_transferred");
    expect(items).toHaveLength(1);
    expect(items[0]?.notice?.detail).toMatchObject({
      reason: "owner_deleted",
      ref: { kind: "plugin", id: itemId },
      fromOrg: { id: orgA, name: "Acme" },
      usedBy: 1,
    });
    // the former owner can no longer act on it
    expect(
      errorOf(await env.boss({ method: "POST", url: `${owned(orgA, itemId)}/delete/preview` })),
    ).toEqual([404, "catalog.item_not_found"]);
  });

  it("a transfer narrows an `all` item and an own-scope `all` component", async () => {
    const itemId = await uploaded(env.boss, orgA, await skillPlugin("own-all"));
    const s = await env.boss({
      method: "PUT",
      url: `${owned(orgA, itemId)}/shareable`,
      payload: { shareable: true },
    });
    expect(s.statusCode, s.body).toBe(204);
    await env.db
      .updateTable("catalog_items")
      .set({ scope: "all", shown_to_others: true, scope_version: sql<number>`scope_version + 1` })
      .where("id", "=", itemId)
      .execute();
    await env.db
      .updateTable("platform_skills")
      .set({ scope_mode: "own", scope: "all" })
      .where("catalog_item_id", "=", itemId)
      .execute();
    await env.k.app
      .get(TransactionHost)
      .run(() => env.k.app.get(CatalogScopeService).enqueueSync(itemId));
    for (const org of [orgB, orgC]) {
      await waitFor(
        async () => (await usable(org)).includes("own-all"),
        30_000,
        `own-all in ${org}`,
      );
    }
    expect(
      (await env.k.app.get(OwnedItems).usedByOthers({ kind: "plugin", id: itemId })).map(
        (o) => o.id,
      ),
    ).toEqual([orgB, orgC]);
    const p = await preview(env.boss, orgA, itemId);
    expect(p.outcome).toBe("transferred");
    expect((await del(env.boss, orgA, itemId, p.previewHash)).statusCode).toBe(204);
    const item = await env.db
      .selectFrom("catalog_items")
      .select(["scope", "owner_org_id"])
      .where("id", "=", itemId)
      .executeTakeFirstOrThrow();
    expect(item).toEqual({ scope: "named", owner_org_id: null });
    const listed = await env.db
      .selectFrom("catalog_item_scope_orgs")
      .select("org_id")
      .where("item_id", "=", itemId)
      .execute();
    expect(listed.map((l) => l.org_id).sort()).toEqual([orgB, orgC].sort());
    const skill = await env.db
      .selectFrom("platform_skills")
      .select(["id", "scope_mode", "scope", "owner_org_id"])
      .where("catalog_item_id", "=", itemId)
      .executeTakeFirstOrThrow();
    expect(skill).toMatchObject({ scope_mode: "own", scope: "named", owner_org_id: null });
    const compOrgs = await env.db
      .selectFrom("component_scope_orgs")
      .select("org_id")
      .where("component_id", "=", skill.id)
      .execute();
    expect(compOrgs.map((c) => c.org_id).sort()).toEqual([orgB, orgC].sort());
    await waitFor(
      async () => !(await usable(orgA)).includes("own-all"),
      30_000,
      "own-all gone from A",
    );
    expect(await usable(orgB)).toContain("own-all");
    expect(await usable(orgC)).toContain("own-all");
  });

  it("stale preview", async () => {
    const itemId = await uploaded(env.boss, orgA, await skillPlugin("own-stale"));
    const s = await env.boss({
      method: "PUT",
      url: `${owned(orgA, itemId)}/shareable`,
      payload: { shareable: true },
    });
    expect(s.statusCode, s.body).toBe(204);
    await env.db
      .updateTable("catalog_items")
      .set({ scope: "optional", shown_to_others: true })
      .where("id", "=", itemId)
      .execute();
    const p = await preview(env.boss, orgA, itemId);
    expect(p).toMatchObject({ outcome: "removed", orgs: [] });
    // org C turns it on after the preview
    const on = await env.root({
      method: "PUT",
      url: `/api/v1/orgs/${orgC}/catalog/${itemId}/switch`,
      payload: { enabled: true },
    });
    expect(on.statusCode, on.body).toBe(200);
    expect(errorOf(await del(env.boss, orgA, itemId, p.previewHash))).toEqual([
      409,
      "catalog.preview_stale",
    ]);
    const now = await preview(env.boss, orgA, itemId);
    expect(now).toMatchObject({ outcome: "transferred", orgs: [{ id: orgC, name: "C" }] });
  });
});

let deletedOrgSequence = 0;
const newOrg = () => createOrg(env.root, `Gone ${++deletedOrgSequence}`);
const deleteOrg = (orgId: string) => env.root({ method: "DELETE", url: `/api/v1/orgs/${orgId}` });

const itemRow = (itemId: string) =>
  env.db
    .selectFrom("catalog_items")
    .select(["deleted_at", "owner_org_id"])
    .where("id", "=", itemId)
    .executeTakeFirstOrThrow();

/** An org skill of `orgId` made shareable and associated with org B (promoted); its platform id. */
async function promotedSkill(orgId: string, name: string): Promise<string> {
  const md = new TextEncoder().encode(SKILL_MD(name, `Use for ${name} work.`));
  const r = await withOrgScope(orgId, () =>
    env.k.app.get(SkillsService).createVersionFromFiles(orgId, env.rootId, {
      name,
      description: `Use for ${name} work.`,
      files: [
        {
          path: "SKILL.md",
          size: md.byteLength,
          sha256: createHash("sha256").update(md).digest("hex"),
          data: md,
        },
      ],
    }),
  );
  const id = r.skill.id;
  const s = await env.root({
    method: "PUT",
    url: `/api/v1/orgs/${orgId}/skills/${id}/shareable`,
    payload: { shareable: true },
  });
  expect(s.statusCode, s.body).toBe(200);
  const body = { scope: "named", orgs: [orgId, orgB] };
  const p = await env.root({
    method: "POST",
    url: `/api/v1/admin/components/skill/${id}/scope/preview`,
    payload: body,
  });
  expect(p.statusCode, p.body).toBe(200);
  const put = await env.root({
    method: "PUT",
    url: `/api/v1/admin/components/skill/${id}/scope`,
    payload: { ...body, scopeHash: p.json().scopeHash },
  });
  expect(put.statusCode, put.body).toBe(200);
  const platformId = put.json().id as string;
  expect(platformId).not.toBe(id);
  return platformId;
}

describe("org deletion and what the org owns", () => {
  it("shared items survive their org", async () => {
    const orgX = await newOrg();
    const shared = await uploaded(env.root, orgX, await skillPlugin("del-shared"));
    await sharedWithB(orgX, shared, "del-shared", env.root);
    const report = await promotedSkill(orgX, "del-report");
    await waitFor(
      async () => (await usable(orgB)).includes("del-report"),
      30_000,
      "del-report usable in B",
    );
    const solo = await uploaded(env.root, orgX, await skillPlugin("del-solo"));

    const d = await deleteOrg(orgX);
    expect(d.statusCode, d.body).toBe(204);

    // the shared plugin and the promoted skill are the platform's now, still on in B
    expect(await itemRow(shared)).toMatchObject({ deleted_at: null, owner_org_id: null });
    const skill = await env.db
      .selectFrom("platform_skills")
      .select(["owner_org_id", "deleted_at"])
      .where("id", "=", report)
      .executeTakeFirstOrThrow();
    expect(skill).toEqual({ owner_org_id: null, deleted_at: null });
    expect(await usable(orgB)).toEqual(expect.arrayContaining(["del-shared", "del-report"]));
    const notices = await env.db
      .selectFrom("platform_notices")
      .select(["kind", "detail"])
      .execute();
    expect(notices).toHaveLength(2);
    expect(notices.map((n) => n.kind)).toEqual(["ownership_transferred", "ownership_transferred"]);
    expect(notices.map((n) => (n.detail as { ref: unknown }).ref)).toEqual(
      expect.arrayContaining([
        { kind: "plugin", id: shared },
        { kind: "skill", id: report },
      ]),
    );
    for (const n of notices) {
      expect(n.detail).toMatchObject({ reason: "org_deleted", fromOrg: { id: orgX }, usedBy: 1 });
    }

    // An unshared plugin is removed.
    expect((await itemRow(solo)).deleted_at).not.toBeNull();

    // the deleted org's storage purge leaves the promoted skill's files readable
    await env.k.app.get(StorageService).deleteOrg(orgX);
    const v = await env.db
      .selectFrom("platform_skill_versions")
      .select(["object_prefix"])
      .where("skill_id", "=", report)
      .executeTakeFirstOrThrow();
    expect(v.object_prefix).toBeTruthy();
    const md = await env.k.app.get(StorageService).deployment().get(`${v.object_prefix}SKILL.md`);
    expect(md).not.toBeNull();
    expect(await new Response(md?.body).text()).toContain("name: del-report");
  });

  it("upload confirmed after its org was deleted", async () => {
    const orgX = await newOrg();
    const prepared = await prepare(env.root, orgX, await skillPlugin("del-late"));
    expect((await deleteOrg(orgX)).statusCode).toBe(204);
    const c = await env.root({
      method: "POST",
      url: `${uploads(orgX)}/${prepared.stagingId}/confirm`,
      payload: { reviewHash: prepared.review.reviewHash },
    });
    expect(errorOf(c)).toEqual([404, "org.not_found"]);
    expect(
      await env.db
        .selectFrom("catalog_items")
        .select("id")
        .where("name", "=", "del-late")
        .execute(),
    ).toEqual([]);
  });

  it("a platform update and the owner org's deletion take their locks in one order", async () => {
    // ruling P3-50: the orgs first, then the item, then its components
    const orgX = await newOrg();
    await enableExtensions(env.db, orgX, "fake-connector");
    const itemId = await seedPlugin(env, {
      name: "del-upd",
      skills: ["upd-notes"],
      templates: { gh: { defaultToolPolicies: { search: "allow", delete_all: "allow" } } },
    });
    await seedPlugin(env, {
      name: "del-upd",
      addTo: itemId,
      version: "2.0.0",
      skills: ["upd-notes"],
      templates: { gh: { defaultToolPolicies: { search: "ask", delete_all: "allow" } } },
    });
    await setScope(env, itemId, "named", [orgX]);
    const ins = await env.root({
      method: "POST",
      url: `/api/v1/orgs/${orgX}/catalog/${itemId}/install`,
      payload: {},
    });
    expect(ins.statusCode, ins.body).toBe(201);
    const [made] = await templateConnectors(env, { orgId: orgX, itemId });
    await configureConnector(env, made?.id as string, { orgId: orgX, req: env.root });
    // org X owns it, at its applied version 2.0.0 (the super admin's generic update reaches it)
    await env.db
      .updateTable("catalog_items")
      .set({ owner_org_id: orgX, latest_version: "2.0.0" })
      .where("id", "=", itemId)
      .execute();
    for (const table of ["platform_skills", "platform_connector_templates"] as const) {
      await env.db
        .updateTable(table as "platform_skills")
        .set({ owner_org_id: orgX })
        .where("catalog_item_id", "=", itemId)
        .execute();
    }
    const p = await env.root({
      method: "POST",
      url: `/api/v1/admin/catalog/items/${itemId}/update/preview`,
      payload: { version: "2.0.0" },
    });
    expect(p.statusCode, p.body).toBe(200);
    expect(
      (p.json() as { connectorOrgs: { orgId: string }[] }).connectorOrgs.map((c) => c.orgId),
    ).toEqual([orgX]);
    // the deletion starts while the update holds its rows, and waits on a lock before it goes on
    let deletion: Promise<{ statusCode: number; body: string }> | undefined;
    const original = PlatformComponents.prototype.applySyncIn;
    vi.spyOn(PlatformComponents.prototype, "applySyncIn").mockImplementationOnce(async function (
      this: PlatformComponents,
      ...args
    ) {
      const r = await original.apply(this, args);
      // a request of its own, outside the update's transaction context
      deletion = runOutsideTransaction(() => deleteOrg(orgX));
      await waitFor(
        async () => {
          const row = await sql<{ n: number }>`
              SELECT count(*)::int AS n FROM pg_stat_activity
              WHERE wait_event_type = 'Lock' AND datname = current_database()`.execute(env.db);
          return (row.rows[0]?.n ?? 0) > 0;
        },
        10_000,
        "the deletion waits on a lock",
      );
      return r;
    });
    const u = await env.root({
      method: "PUT",
      url: `/api/v1/admin/catalog/items/${itemId}/update`,
      payload: { version: "2.0.0", diffHash: p.json().diffHash },
    });
    expect(deletion).toBeDefined();
    const d = await (deletion as Promise<{ statusCode: number; body: string }>);
    // no deadlock (40P01 -> 500) on either side
    expect(u.statusCode, u.body).toBe(200);
    expect(d.statusCode, d.body).toBe(204);
    expect((await itemRow(itemId)).deleted_at).not.toBeNull();
  });
});
