import { randomUUID } from "node:crypto";
import { sql } from "kysely";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { CatalogItemView } from "../../src/catalog/catalog.service.js";
import { PluginScopeSync } from "../../src/catalog/scope-sync.js";
import { ExtensionAdminOps } from "../../src/extensions/admin-ops.js";
import {
  PLATFORM_INBOX_TYPES,
  PlatformInboxService,
} from "../../src/inbox/platform-inbox.service.js";
import { addPushAuthNotice } from "../../src/inbox/platform-notices.js";
import { KernelDb } from "../../src/infra/database/kernel-db.js";
import { asPlatform, withOrgScope } from "../../src/infra/database/org-scope.js";
import { SkillsService } from "../../src/skills/skills.service.js";
import { waitFor } from "../helpers/runs.js";
import { SKILL_MD } from "../skills/zip.js";
import {
  effectFailure,
  importDeployedPlugin,
  importSkill,
  type OrgEnv,
  resetOrgCatalog,
  seedPlugin,
  setScope,
  startOrgEnv,
} from "./org-env.js";

/** These direct calls publish no invalidation hints. */
const NO_HINTS = { publishAfterCommit: () => undefined };

/**
 * The super admin's inbox (`GET /api/v1/admin/inbox`, plugin scope phase 2 Task 11, spec §5.1 rule
 * 5 and §13.5): requests to the platform (`access` / `import`), plugins waiting for a permission
 * confirmation, failed scope syncs and platform notices. Read live; nothing is decided here (each item names what it is about, the web links to its page).
 */

let env: OrgEnv;

beforeAll(async () => {
  env = await startOrgEnv();
});

afterAll(async () => {
  await env?.stop();
});

beforeEach(async () => {
  await resetOrgCatalog(env);
  await env.db.deleteFrom("platform_notices").execute();
});

const NO_ITEMS = {
  catalog_request: 0,
  permission_confirmation: 0,
  scope_sync_failed: 0,
  extension_disabled: 0,
  ownership_transferred: 0,
  push_auth_failed: 0,
};

interface Item {
  type: string;
  id: string;
  createdAt: string;
  [k: string]: unknown;
}

async function count(): Promise<number> {
  const r = await env.root({ method: "GET", url: "/api/v1/admin/inbox/count" });
  expect(r.statusCode, r.body).toBe(200);
  return (r.json() as { total: number }).total;
}

const failureRows = () =>
  env.db
    .selectFrom("plugin_installs")
    .select(["item_id", "error"])
    .where("status", "=", "install_failed")
    .execute();

const liveIn = async (itemId: string): Promise<boolean> =>
  (await env.db
    .selectFrom("plugin_installs")
    .select("id")
    .where("org_id", "=", env.orgId)
    .where("item_id", "=", itemId)
    .where("version", "is not", null)
    .executeTakeFirst()) !== undefined;

async function inbox(): Promise<{
  items: Item[];
  truncated: boolean;
  total: number;
  byType: Record<string, number>;
}> {
  const r = await env.root({ method: "GET", url: "/api/v1/admin/inbox" });
  expect(r.statusCode, r.body).toBe(200);
  return r.json();
}

const ofType = async (type: string) => (await inbox()).items.filter((i) => i.type === type);

describe("platform inbox", () => {
  it("is for super admins only, and empty when nothing waits", async () => {
    expect((await env.boss({ method: "GET", url: "/api/v1/admin/inbox" })).statusCode).toBe(403);
    expect((await env.mem({ method: "GET", url: "/api/v1/admin/inbox" })).statusCode).toBe(403);
    expect(await inbox()).toEqual({ items: [], truncated: false, total: 0, byType: NO_ITEMS });
    expect(await count()).toBe(0);
    expect((await env.boss({ method: "GET", url: "/api/v1/admin/inbox/count" })).statusCode).toBe(
      403,
    );
  });

  it("lists an org's access request until it is decided", async () => {
    const itemId = await importSkill(env);
    await setScope(env, itemId, "named", []);
    const r = await env.boss({
      method: "POST",
      url: `/api/v1/orgs/${env.orgId}/catalog/${itemId}/requests`,
      payload: { kind: "access", note: "for sales" },
    });
    expect(r.statusCode, r.body).toBe(201);
    const id = r.json().request.id as string;
    const items = await ofType("catalog_request");
    expect(items).toEqual([
      expect.objectContaining({
        id,
        request: expect.objectContaining({
          id,
          kind: "access",
          orgId: env.orgId,
          note: "for sales",
          item: expect.objectContaining({ id: itemId }),
        }),
      }),
    ]);
    const decided = await env.root({
      method: "POST",
      url: `/api/v1/admin/catalog/requests/${id}/decide`,
      payload: { approve: false },
    });
    expect(decided.statusCode, decided.body).toBe(200);
    expect(await ofType("catalog_request")).toEqual([]);
  });

  it("lists a plugin whose extension permissions wait for a confirmation", async () => {
    // imported and deployed, then its extension uninstalled: the item waits for a confirmation
    const { itemId } = await importDeployedPlugin(env, "unconfirmed");
    expect(await ofType("permission_confirmation")).toEqual([]);
    await asPlatform("disable and uninstall the fixture extension", async () => {
      const ops = env.k.app.get(ExtensionAdminOps);
      await ops.disable("unconfirmed", null);
      await ops.uninstall("unconfirmed", null);
    });
    expect(await ofType("permission_confirmation")).toEqual([
      expect.objectContaining({
        id: itemId,
        item: expect.objectContaining({ id: itemId, name: "unconfirmed", pending: true }),
      }),
    ]);
  });

  it("lists a failed scope sync until the pair syncs without failing", async () => {
    // the org's own skill of the same name makes the scope install fail (plugin.skill_conflict)
    const md = new TextEncoder().encode(SKILL_MD("clash-skill"));
    const own = await withOrgScope(env.orgId, () =>
      env.k.app.get(SkillsService).createVersionFromFiles(env.orgId, env.bossId, {
        name: "clash-skill",
        description: "Mine.",
        files: [{ path: "SKILL.md", size: md.byteLength, sha256: "x".repeat(64), data: md }],
      }),
    );
    const itemId = await seedPlugin(env, {
      name: "clash",
      skills: ["clash-skill"],
      templates: false,
    });
    await setScope(env, itemId, "named", [env.orgId]);
    expect(await env.k.app.get(PluginScopeSync).syncPair(itemId, env.orgId)).toBe("unchanged");
    const items = await ofType("scope_sync_failed");
    expect(items).toEqual([
      expect.objectContaining({
        id: `${itemId}/${env.orgId}`,
        failure: expect.objectContaining({
          item: expect.objectContaining({ id: itemId, name: "clash" }),
          org: expect.objectContaining({ id: env.orgId }),
          op: "install",
          code: "plugin.skill_conflict",
        }),
      }),
    ]);
    // the conflict goes away: the next sync of the pair installs it and the failure is gone
    await env.db
      .updateTable("skills")
      .set({ deleted_at: new Date() })
      .where("id", "=", own.skill.id)
      .execute();
    expect(await env.k.app.get(PluginScopeSync).syncPair(itemId, env.orgId)).toBe("unchanged");
    expect(await ofType("scope_sync_failed")).toEqual([]);
    expect(await failureRows()).toEqual([]);
  });

  it("a dependency a platform update added that fails to install is listed until it installs", async () => {
    const depId = await seedPlugin(env, {
      name: "depb",
      skills: ["depb-skill"],
      templates: { depb: {} },
    });
    const itemId = await seedPlugin(env, {
      name: "depa",
      skills: ["depa-skill"],
      templates: { depa: {} },
    });
    await setScope(env, itemId, "named", [env.orgId]);
    const sync = env.k.app.get(PluginScopeSync);
    expect(await sync.syncPair(itemId, env.orgId)).toBe("installed");
    // a platform update adds a dependency no imported version satisfies yet
    const v = await env.db
      .selectFrom("catalog_item_versions")
      .select("manifest")
      .where("item_id", "=", itemId)
      .executeTakeFirstOrThrow();
    await env.db
      .updateTable("catalog_item_versions")
      .set({
        manifest: JSON.stringify({
          ...(v.manifest as Record<string, unknown>),
          dependencies: [{ name: "depb", version: "^2.0.0" }],
        }),
      })
      .where("item_id", "=", itemId)
      .execute();
    expect(await sync.syncPair(itemId, env.orgId)).toBe("unchanged");
    expect(await liveIn(depId)).toBe(false);
    expect(await ofType("scope_sync_failed")).toEqual([
      expect.objectContaining({
        id: `${itemId}/${env.orgId}`,
        failure: expect.objectContaining({
          op: "dependencies",
          code: "catalog.dependency_unresolved",
        }),
      }),
    ]);
    expect(await count()).toBe(1);
    // the version is imported and the platform moved to it: the next sync installs the
    // dependency and clears the failure
    await seedPlugin(env, {
      name: "depb",
      skills: ["depb-skill"],
      templates: { depb: {} },
      version: "2.0.0",
      addTo: depId,
    });
    await env.db
      .updateTable("catalog_items")
      .set({ platform_synced_version: "2.0.0" })
      .where("id", "=", depId)
      .execute();
    expect(await sync.syncPair(itemId, env.orgId)).toBe("unchanged");
    expect(await liveIn(depId)).toBe(true);
    expect(await ofType("scope_sync_failed")).toEqual([]);
    expect(await failureRows()).toEqual([]);
    await env.db
      .updateTable("plugin_installs")
      .set({ status: "install_failed", error: effectFailure("uninstall") })
      .where("item_id", "=", depId)
      .where("org_id", "=", env.orgId)
      .execute();
    expect(await ofType("scope_sync_failed")).toHaveLength(1);
    await setScope(env, itemId, "named", []);
    expect(await sync.syncPair(itemId, env.orgId)).toBe("removed");
    expect(await liveIn(depId)).toBe(false);
    expect(await failureRows()).toEqual([]);
  });

  it("truncates at 100 items, with the total and the count", async () => {
    const ids = Array.from({ length: 101 }, () => randomUUID());
    await env.db
      .insertInto("catalog_items")
      .values(
        ids.map((id, i) => ({
          id,
          name: `bulk-${i}`,
          package_name: `@acme/plugin-bulk-${i}`,
          publisher: "Acme",
          description: "bulk",
          latest_version: "1.0.0",
          policy: "allow" as const,
        })),
      )
      .execute();
    await env.db
      .insertInto("plugin_installs")
      .values(
        ids.map((id) => ({
          item_id: id,
          org_id: env.orgId,
          id: randomUUID(),
          version: null,
          status: "install_failed" as const,
          error: effectFailure("install", "internal", "boom"),
        })),
      )
      .execute();
    const r = await inbox();
    expect(r.items).toHaveLength(100);
    expect(r.truncated).toBe(true);
    expect(r.total).toBe(101);
    // byType counts everything waiting, not the 100 listed
    expect(r.byType).toEqual({ ...NO_ITEMS, scope_sync_failed: 101 });
    expect(await count()).toBe(101);
  });

  it("lists one open push_auth_failed notice per plugin until it is dismissed", async () => {
    await addPushAuthNotice(env.db, NO_HINTS, "push-a");
    await addPushAuthNotice(env.db, NO_HINTS, "push-a");
    await addPushAuthNotice(env.db, NO_HINTS, "push-b");
    const view = await inbox();
    expect(view.byType).toEqual({ ...NO_ITEMS, push_auth_failed: 2 });
    const items = await ofType("push_auth_failed");
    expect(items.map((i) => (i.notice as { detail: unknown }).detail)).toEqual(
      expect.arrayContaining([{ plugin: "push-a" }, { plugin: "push-b" }]),
    );
    expect(items[0]?.notice).toMatchObject({ kind: "push_auth_failed" });
    const a = items.find(
      (i) => (i.notice as { detail: { plugin: string } }).detail.plugin === "push-a",
    );
    const r = await env.root({
      method: "POST",
      url: `/api/v1/admin/inbox/notices/${a?.id}/dismiss`,
    });
    expect(r.statusCode, r.body).toBe(204);
    expect(await count()).toBe(1);
    // dismissed: the next refusal tells the platform again
    await addPushAuthNotice(env.db, NO_HINTS, "push-a");
    expect(await count()).toBe(2);
  });

  it("byType counts every source and sums to the total", async () => {
    const itemId = randomUUID();
    await env.db
      .insertInto("catalog_items")
      .values({
        id: itemId,
        name: "counted",
        package_name: "@acme/plugin-counted",
        publisher: "Acme",
        description: "counted",
        latest_version: "1.0.0",
        policy: "allow" as const,
      })
      .execute();
    await env.db
      .insertInto("plugin_installs")
      .values({
        id: randomUUID(),
        item_id: itemId,
        org_id: env.orgId,
        version: null,
        status: "install_failed",
        error: effectFailure("install"),
      })
      .execute();
    await env.db
      .insertInto("platform_notices")
      .values({
        id: randomUUID(),
        kind: "ownership_transferred",
        detail: JSON.stringify({
          ref: { kind: "skill", id: randomUUID() },
          name: "weekly",
          fromOrg: { id: randomUUID(), name: "Gone" },
          reason: "org_deleted",
          usedBy: 0,
        }),
      })
      .execute();
    const pending = () =>
      ({
        id: randomUUID(),
        updatedAt: new Date().toISOString(),
        owner: { kind: "platform" },
      }) as unknown as CatalogItemView;
    // the requests and the pending list from stubs (their own tests cover them), the rest from PG
    const service = new PlatformInboxService(
      { listDeployment: async () => [], countPendingDeployment: async () => 2 },
      { list: (async () => [pending(), pending()]) as never },
      env.k.app.get(KernelDb),
      NO_HINTS,
    );
    const view = await asPlatform("list the fixture inbox as a super admin", () => service.list());
    expect(view.byType).toEqual({
      catalog_request: 2,
      permission_confirmation: 2,
      scope_sync_failed: 1,
      extension_disabled: 0,
      ownership_transferred: 1,
      push_auth_failed: 0,
    });
    expect(Object.keys(view.byType).sort()).toEqual([...PLATFORM_INBOX_TYPES].sort());
    expect(view.total).toBe(6);
    expect(
      await asPlatform("count the fixture inbox as a super admin", () => service.count()),
    ).toBe(6);
  });

  it("a plugin its scope turns on whose extension is disabled waits until the extension is enabled", async () => {
    const { itemId } = await importDeployedPlugin(env, "switched-off");
    const ops = env.k.app.get(ExtensionAdminOps);
    // optional: nobody's install is owed, so a disabled extension is not an inbox item
    await asPlatform("disable the fixture extension", () => ops.disable("switched-off", null));
    expect(await ofType("extension_disabled")).toEqual([]);
    // the scope turns it on: shown, with its extension and version
    await setScope(env, itemId, "all");
    const [shown] = await ofType("extension_disabled");
    expect(shown).toMatchObject({
      type: "extension_disabled",
      id: itemId,
      disabled: {
        item: { id: itemId, name: "switched-off" },
        extension: { name: "switched-off", version: "1.0.0" },
      },
    });
    expect((await inbox()).byType).toEqual({ ...NO_ITEMS, extension_disabled: 1 });
    expect(await count()).toBe(1);
    // the item disabled on the platform (a master switch): not shown
    await env.db
      .updateTable("catalog_items")
      .set({ disabled: true })
      .where("id", "=", itemId)
      .execute();
    expect(await ofType("extension_disabled")).toEqual([]);
    await env.db
      .updateTable("catalog_items")
      .set({ disabled: false })
      .where("id", "=", itemId)
      .execute();
    // enabled again: gone
    await asPlatform("enable the fixture extension", () => ops.enable("switched-off", null));
    expect(await ofType("extension_disabled")).toEqual([]);
    // split mode: the re-enabled extension loads once the reconcile the enable owed brought its
    // database login back; the scope sync defers meanwhile instead of failing, and its recovery
    // (owed again when the pair stays pending) applies it once the extension runs
    await waitFor(
      async () => {
        await env.db
          .updateTable("plugin_effect_work")
          .set({ updated_at: sql<Date>`now() - interval '3 minutes'` })
          .where("item_id", "=", itemId)
          .where("state", "=", "pending")
          .execute();
        await asPlatform("recover the deferred pair", () =>
          env.k.app.get(PluginScopeSync).recover(),
        );
        return (await count()) === 0;
      },
      30_000,
      "the platform inbox emptied",
    );
  });
});
