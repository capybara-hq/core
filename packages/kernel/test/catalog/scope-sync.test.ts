import { randomUUID } from "node:crypto";
import { getQueueToken } from "@nestjs/bullmq";
import type { Queue } from "bullmq";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { orgUsable } from "../../src/catalog/org-intent.js";
import { PluginInstaller } from "../../src/catalog/plugin-install.js";
import { ScopeNoLongerWanted, ScopeStillWanted } from "../../src/catalog/scope-state.js";
import { PLUGIN_EFFECT_QUEUE, PluginScopeSync } from "../../src/catalog/scope-sync.js";
import { isExtensionEnabled } from "../../src/extensions/enabled.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { TransactionHost } from "../../src/infra/database/transaction-host.js";
import { ProviderRegistry } from "../../src/runtime/providers.js";
import { SkillsService } from "../../src/skills/skills.service.js";
import { usableSkills } from "../../src/skills/usable.js";
import { createOrg, enableConnectorExtensions, waitFor } from "../helpers/runs.js";
import { SKILL_MD } from "../skills/zip.js";
import {
  effectFailure,
  importDeployedPlugin,
  type OrgEnv,
  resetOrgCatalog,
  scopeQueueIdle,
  seedPlugin,
  setPolicy,
  setScope,
  startOrgEnv,
  templateConnectors,
} from "./org-env.js";

/**
 * The plugin scope sync (spec §5): a worker job converges every org to the item's scope by
 * installing (as the system: audit actor null, `via: "scope"`, no switch row) or uninstalling.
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
});

const sync = () => env.k.app.get(PluginScopeSync);
/** Owes an item's sync in a transaction of its own (what a scope change does in its own). */
const enqueueItem = (itemId: string) =>
  env.k.app.get(TransactionHost).run(() => sync().enqueueItem(itemId));

/**
 * Waits until the scope queue has nothing owed (an outbox row the fast path has not delivered
 * yet), waiting, delayed or running.
 */
async function idle(): Promise<void> {
  await waitFor(() => scopeQueueIdle(env), 30_000, "scope queue idle");
}

/** The live installs of an item, as the orgs they are in. */
async function liveOrgs(itemId: string): Promise<string[]> {
  const rows = await env.db
    .selectFrom("plugin_installs")
    .select("org_id")
    .where("item_id", "=", itemId)
    .where("version", "is not", null)
    .execute();
  return rows.map((r) => r.org_id).sort();
}

/**
 * Waits until an all-scoped item is live in every live org. An idle scope queue alone once let
 * an assertion run with no install yet (CI, core#894). On timeout the error carries what the
 * sync left behind (queue counts, owed outbox rows, open failures, installs, audit), so a run
 * where the sync skipped the installs shows why.
 */
async function waitForLiveInEveryOrg(itemId: string): Promise<string[]> {
  try {
    return await waitFor(
      async () => {
        const orgs = await env.db
          .selectFrom("orgs")
          .select("id")
          .where("deleted_at", "is", null)
          .execute();
        const live = await liveOrgs(itemId);
        return live.length === orgs.length ? live : null;
      },
      30_000,
      "a live install of the item in every org",
    );
  } catch (e) {
    const queue = env.k.app.get<Queue>(getQueueToken(PLUGIN_EFFECT_QUEUE));
    const state = {
      queue: await queue.getJobCounts(),
      failedJobs: (await queue.getFailed(0, 10)).map((j) => ({
        id: j.id,
        name: j.name,
        reason: j.failedReason,
      })),
      outbox: await env.db
        .selectFrom("outbox")
        .select(["id", "job_id", "attempts", "last_error", "dead_at"])
        .where("queue", "=", PLUGIN_EFFECT_QUEUE)
        .execute(),
      failures: await env.db
        .selectFrom("plugin_installs")
        .select(["org_id", "error"])
        .where("status", "=", "install_failed")
        .where("item_id", "=", itemId)
        .execute(),
      installs: await env.db
        .selectFrom("plugin_installs")
        .select(["org_id", "status"])
        .where("item_id", "=", itemId)
        .execute(),
      item: await env.db
        .selectFrom("catalog_items")
        .select(["scope", "disabled", "latest_version"])
        .where("id", "=", itemId)
        .executeTakeFirst(),
      audit: await env.db.selectFrom("audit_events").select(["action", "org_id"]).execute(),
    };
    throw new Error(`${(e as Error).message}; scope sync state: ${JSON.stringify(state)}`);
  }
}

async function auditRows(action: string) {
  return env.db
    .selectFrom("audit_events")
    .select(["actor_account_id", "org_id", "target", "detail"])
    .where("action", "=", action)
    .orderBy("id")
    .execute();
}

const skillsOnly = (name: string, deps?: { name: string; version: string }[]) =>
  seedPlugin(env, {
    name,
    skills: [`${name}-skill`],
    templates: false,
    ...(deps !== undefined && { dependencies: deps }),
  });

const skillsAndConnector = (name: string, deps?: { name: string; version: string }[]) =>
  seedPlugin(env, {
    name,
    skills: [`${name}-skill`],
    templates: { [name]: {} },
    ...(deps !== undefined && { dependencies: deps }),
  });

const usableOrgs = async (itemId: string) =>
  (
    await env.db
      .selectFrom("orgs")
      .select("id")
      .where("deleted_at", "is", null)
      .where(({ ref }) => orgUsable(env.db, ref("orgs.id"), itemId))
      .orderBy("id")
      .execute()
  ).map((row) => row.id);

/** The org's (env.orgId) switch of an item; null without a row. */
async function switchOf(itemId: string): Promise<boolean | null> {
  const row = await env.db
    .selectFrom("catalog_item_org_switches")
    .select("enabled")
    .where("item_id", "=", itemId)
    .where("org_id", "=", env.orgId)
    .executeTakeFirst();
  return row?.enabled ?? null;
}

async function switchRow(itemId: string, orgId: string, enabled: boolean): Promise<void> {
  await env.db
    .insertInto("catalog_item_org_switches")
    .values({ item_id: itemId, org_id: orgId, enabled })
    .execute();
}

describe("plugin scope sync", () => {
  it.each([
    { name: "a fresh generation with another live replica", liveReplica: true, expired: false },
    { name: "a fresh generation with only a stale replica", liveReplica: false, expired: false },
    { name: "an expired generation with another live replica", liveReplica: true, expired: true },
  ])("bounds extension loading for $name", async ({ liveReplica, expired }) => {
    const plugin = "scope-unloaded";
    const itemId = await seedPlugin(env, {
      name: plugin,
      extension: true,
      skills: [],
      templates: false,
    });
    await setScope(env, itemId, "named", [env.orgId]);
    const sha256 = "a".repeat(64);
    await env.db
      .insertInto("extension_packages")
      .values({
        sha256,
        name: plugin,
        package_name: "@test/plugin-scope-unloaded",
        version: "1.0.0",
        size: 1,
        section: "{}",
        blob_store: "pg",
        source: "file",
        source_ref: "fixture",
        uploaded_by: null,
      })
      .execute();
    await env.db
      .insertInto("extension_installs")
      .values({
        name: plugin,
        sha256,
        version: "1.0.0",
        source: "file",
        desired_state: "enabled",
      })
      .execute();
    await env.db
      .insertInto("extension_replica_status")
      .values({
        replica_id: "remote-fixture",
        plugin,
        version: "1.0.0",
        sha256,
        source: "install",
        state: "loaded",
        reason: null,
        detail: null,
        http_replica_id: null,
        heartbeat_at: liveReplica ? new Date() : new Date(0),
      })
      .onConflict((oc) =>
        oc.columns(["replica_id", "plugin"]).doUpdateSet({
          heartbeat_at: liveReplica ? new Date() : new Date(0),
        }),
      )
      .execute();
    await env.db
      .insertInto("plugin_effect_work")
      .values({
        item_id: itemId,
        org_id: env.orgId,
        generation: "1",
        state: "pending",
        generation_started_at: expired ? new Date(0) : new Date(),
        updated_at: new Date(),
      })
      .execute();
    await sync().process(
      { kind: "chunk", itemId, orgIds: [env.orgId] },
      `${itemId}-${env.orgId}-1`,
    );
    const work = await env.db
      .selectFrom("plugin_effect_work")
      .select(["state", "generation"])
      .where("item_id", "=", itemId)
      .where("org_id", "=", env.orgId)
      .executeTakeFirstOrThrow();
    const ledger = await env.db
      .selectFrom("plugin_installs")
      .select(["status", "version", "error"])
      .where("item_id", "=", itemId)
      .where("org_id", "=", env.orgId)
      .executeTakeFirst();
    if (liveReplica && !expired) {
      expect(work).toEqual({ state: "pending", generation: "1" });
      expect(ledger).toBeUndefined();
    } else {
      expect(work).toEqual({ state: "settled", generation: "1" });
      expect(ledger).toMatchObject({
        status: "install_failed",
        version: null,
        error: { operation: "install", code: "catalog.not_deployed", generation: "1" },
      });
    }
  });

  it("all: every org including a new org has intent with no install for pure content", async () => {
    const itemId = await skillsOnly("everywhere");
    const orgB = await createOrg(env.root, "Scope B");
    await setScope(env, itemId, "all");
    await enqueueItem(itemId);
    await idle();
    expect(await usableOrgs(itemId)).toContain(orgB);
    expect(await liveOrgs(itemId)).toEqual([]);
    const orgC = await createOrg(env.root, "Scope C");
    expect(await usableOrgs(itemId)).toContain(orgC);
    await waitFor(
      async () =>
        (
          await env.db
            .selectFrom("plugin_effect_work")
            .select("state")
            .where("item_id", "=", itemId)
            .where("org_id", "=", orgC)
            .executeTakeFirst()
        )?.state === "settled",
      30_000,
      "new org effect generation settled",
    );
    expect(await liveOrgs(itemId)).toEqual([]);
  });

  it("all on a model provider: a new org can use it once the scope job ran, with no admin action", async () => {
    const itemId = await seedPlugin(env, {
      name: "model-fake",
      extension: true,
      skills: [],
      templates: false,
    });
    await setScope(env, itemId, "all");
    await enqueueItem(itemId);
    await idle();
    // a provider is on only in the orgs that enabled it: here the scope job does, nobody else
    const orgN = await createOrg(env.root, "Provider N");
    const registry = env.k.app.get(ProviderRegistry);
    const fakeIn = async (orgId: string) =>
      (await withOrgScope(orgId, () => registry.list(orgId))).some(
        (p) => p.provider === "model-fake",
      );
    await waitFor(() => fakeIn(orgN), 30_000, "model-fake usable in the new org");
    const ref = { provider: "model-fake", model: "fake-1" };
    expect((await withOrgScope(orgN, () => registry.resolve(orgN, ref))).info.id).toBe("fake-1");
    expect(
      await env.db
        .selectFrom("catalog_item_org_switches")
        .select("org_id")
        .where("org_id", "=", orgN)
        .execute(),
    ).toEqual([]);
  });

  it("all: an org that switched it off stays off across a scope change and back; others and new orgs are on", async () => {
    const itemId = await skillsOnly("all-off");
    const orgB = await createOrg(env.root, "All B");
    await setScope(env, itemId, "all");
    await enqueueItem(itemId);
    await idle();
    expect(await usableOrgs(itemId)).toEqual(expect.arrayContaining([env.orgId, orgB]));
    // Org A chooses off. No connector or other org resource needs an uninstall preview.
    const url = `/api/v1/orgs/${env.orgId}/catalog/${itemId}/switch`;
    const off = await env.boss({
      method: "PUT",
      url,
      payload: { enabled: false },
    });
    expect(off.statusCode, off.body).toBe(200);
    expect(await usableOrgs(itemId)).not.toContain(env.orgId);
    // a resync of the same scope leaves it off
    await enqueueItem(itemId);
    await idle();
    expect(await usableOrgs(itemId)).not.toContain(env.orgId);
    await setScope(env, itemId, "optional");
    await enqueueItem(itemId);
    await idle();
    expect(await usableOrgs(itemId)).toEqual([]);
    await setScope(env, itemId, "all");
    await enqueueItem(itemId);
    await idle();
    const live = await usableOrgs(itemId);
    expect(live).not.toContain(env.orgId);
    expect(live).toContain(orgB);
    expect(
      await env.db
        .selectFrom("catalog_item_org_switches")
        .select(["org_id", "enabled"])
        .where("item_id", "=", itemId)
        .execute(),
    ).toEqual([{ org_id: env.orgId, enabled: false }]);
    const orgC = await createOrg(env.root, "All C");
    await waitFor(
      async () => (await usableOrgs(itemId)).includes(orgC),
      30_000,
      "install in the new org",
    );
    expect(await usableOrgs(itemId)).not.toContain(env.orgId);
  });

  it("preserves an explicit extension stop across platform scope loss and restore", async () => {
    const name = "scope-restored-extension";
    const { itemId } = await importDeployedPlugin(env, name);
    await idle();
    const enabled = () =>
      withOrgScope(env.orgId, () => isExtensionEnabled(env.db, env.orgId, name));
    const named = (orgs: string[]) => setScope(env, itemId, "named", orgs);

    await named([env.orgId]);
    await sync().syncPair(itemId, env.orgId);
    expect(await liveOrgs(itemId)).toEqual([env.orgId]);
    expect(await enabled()).toBe(true);
    const stop = await env.boss({
      method: "PUT",
      url: `/api/v1/orgs/${env.orgId}/extensions/${name}`,
      payload: { enabled: false },
    });
    expect(stop.statusCode, stop.body).toBe(200);
    expect(await enabled()).toBe(false);

    await named([]);
    await sync().syncPair(itemId, env.orgId);
    expect(await liveOrgs(itemId)).toEqual([]);
    expect(await enabled()).toBe(false);
    await named([env.orgId]);
    await sync().syncPair(itemId, env.orgId);
    expect(await liveOrgs(itemId)).toEqual([env.orgId]);
    expect(await enabled()).toBe(false);

    const url = `/api/v1/orgs/${env.orgId}/catalog/${itemId}/switch`;
    const preview = await env.boss({ method: "PUT", url, payload: { enabled: false } });
    expect(preview.statusCode, preview.body).toBe(200);
    const off = await env.boss({
      method: "PUT",
      url,
      payload: { enabled: false, confirm: preview.json().confirm },
    });
    expect(off.statusCode, off.body).toBe(200);
    expect(
      await env.db
        .selectFrom("component_org_switches")
        .select("enabled")
        .where("kind", "=", "extension")
        .where("org_id", "=", env.orgId)
        .where("component_id", "=", name)
        .executeTakeFirst(),
    ).toBeUndefined();

    const on = await env.boss({ method: "PUT", url, payload: { enabled: true } });
    expect(on.statusCode, on.body).toBe(200);
    expect(await enabled()).toBe(true);
  });

  it("named [A, B] with B switched off: A installed, B and C not", async () => {
    const a = await createOrg(env.root, "Named A");
    const b = await createOrg(env.root, "Named B");
    const c = await createOrg(env.root, "Named C");
    const itemId = await skillsOnly("listed");
    await setScope(env, itemId, "named", [a, b]);
    await switchRow(itemId, b, false);
    await enqueueItem(itemId);
    await idle();
    expect(await usableOrgs(itemId)).toEqual([a]);
    expect(await sync().syncPair(itemId, b)).toBe("unchanged");
    expect(await sync().syncPair(itemId, c)).toBe("unchanged");
  });

  it("scope sync installs an all-scoped plugin with templates into every org: each gets the template connector needs_config, created by no one", async () => {
    const other = await createOrg(env.root, "Templates B");
    await enableConnectorExtensions(env.k, other);
    const itemId = await seedPlugin(env, { name: "tpl", skills: ["tpl-skill"] });
    const before = env.mcp.requests.length;
    await setScope(env, itemId, "all");
    await enqueueItem(itemId);
    await idle();
    // (orgs of earlier tests have the connector extension off: their installs fail apart)
    const failed = await auditRows("plugin.scope_sync_failed");
    expect(failed.filter((f) => f.org_id === env.orgId || f.org_id === other)).toEqual([]);
    const orgs = await liveOrgs(itemId);
    expect(orgs).toEqual(expect.arrayContaining([env.orgId, other].sort()));
    for (const orgId of [env.orgId, other]) {
      const made = await templateConnectors(env, { orgId, itemId });
      expect(made.map((c) => c.templateId)).toEqual(["gh"]);
      const row = await env.db
        .selectFrom("connectors")
        .select("created_by")
        .where("id", "=", made[0]?.id as string)
        .executeTakeFirstOrThrow();
      expect(row.created_by).toBeNull();
      const list = await env.root({ method: "GET", url: `/api/v1/orgs/${orgId}/connectors` });
      expect(
        (list.json().connectors as { id: string; setup: string }[]).find(
          (c) => c.id === made[0]?.id,
        )?.setup,
      ).toBe("needs_config");
    }
    // nothing listed a tool or registered anything inside the installs
    expect(env.mcp.requests.length).toBe(before);
    expect(await sync().syncPair(itemId, env.orgId)).toBe("unchanged");
  });

  it("an org whose connector kind is unavailable fails the install once per failure: repeated syncs add no audit row while it stays the same", async () => {
    const lacking = await createOrg(env.root, "No connector kind");
    const itemId = await seedPlugin(env, { name: "tpl-lacking", skills: [] });
    await setScope(env, itemId, "all");
    for (let i = 0; i < 3; i++) {
      expect(await sync().syncPair(itemId, lacking)).toBe("unchanged");
    }
    const failed = (await auditRows("plugin.scope_sync_failed")).filter(
      (f) => f.org_id === lacking && f.target === itemId,
    );
    expect(failed).toHaveLength(1);
    expect(failed[0]?.detail).toMatchObject({ code: "connector.kind_unavailable" });
    const open = await env.db
      .selectFrom("plugin_installs")
      .select("error")
      .where("status", "=", "install_failed")
      .where("item_id", "=", itemId)
      .where("org_id", "=", lacking)
      .execute();
    expect(open).toMatchObject([{ error: { code: "connector.kind_unavailable" } }]);
    expect(await liveOrgs(itemId)).not.toContain(lacking);
  });

  it("all -> optional without switch rows removes the installs", async () => {
    const itemId = await skillsAndConnector("shrinking");
    const orgs = await env.db
      .selectFrom("orgs")
      .select("id")
      .where("deleted_at", "is", null)
      .execute();
    for (const { id } of orgs) await enableConnectorExtensions(env.k, id);
    await setScope(env, itemId, "all");
    await enqueueItem(itemId);
    await idle();
    await waitForLiveInEveryOrg(itemId);
    await setScope(env, itemId, "optional");
    await enqueueItem(itemId);
    await idle();
    expect(await auditRows("plugin.scope_sync_failed")).toEqual([]);
    expect(await liveOrgs(itemId)).toEqual([]);
    const removed = await auditRows("plugin.org_uninstalled");
    expect(removed.length).toBeGreaterThan(0);
    for (const r of removed) expect(r.actor_account_id).toBeNull();
    // nobody chose it: no switch row written by the uninstall either
    expect(await env.db.selectFrom("catalog_item_org_switches").selectAll().execute()).toHaveLength(
      0,
    );
  });

  it("a dependency stays installed where its dependent is on, whatever its own scope", async () => {
    const x = await createOrg(env.root, "Dep X");
    const y = await createOrg(env.root, "Dep Y");
    await enableConnectorExtensions(env.k, x);
    await enableConnectorExtensions(env.k, y);
    const depId = await skillsAndConnector("dep-b");
    const appId = await skillsAndConnector("app-a", [{ name: "dep-b", version: "^1.0.0" }]);
    await setScope(env, appId, "optional");
    await switchRow(appId, x, true);
    await setScope(env, depId, "named", [y]);
    await enqueueItem(appId);
    await enqueueItem(depId);
    await idle();
    expect(await liveOrgs(appId)).toEqual([x]);
    expect(await liveOrgs(depId)).toEqual([x, y].sort());
    // B in X is A's dependency: wanted on there, the sync leaves it
    expect(await sync().syncPair(depId, x)).toBe("unchanged");
    await enqueueItem(depId);
    await idle();
    expect(await liveOrgs(depId)).toEqual([x, y].sort());
    expect(await auditRows("plugin.scope_sync_failed")).toEqual([]);
  });

  it("a created dependency its own scope wants on survives the dependent's switch-off, untouched", async () => {
    const depId = await skillsAndConnector("dep-kept");
    const appId = await skillsAndConnector("app-off", [{ name: "dep-kept", version: "^1.0.0" }]);
    await setScope(env, appId, "optional");
    // a person switches A on (B comes along as A's dependency, created by A's install)
    const on = await env.boss({
      method: "PUT",
      url: `/api/v1/orgs/${env.orgId}/catalog/${appId}/switch`,
      payload: { enabled: true },
    });
    expect(on.statusCode, on.body).toBe(200);
    const depInstall = await env.db
      .selectFrom("plugin_installs")
      .select("id")
      .where("item_id", "=", depId)
      .where("org_id", "=", env.orgId)
      .executeTakeFirstOrThrow();
    // B's own scope becomes all
    await setScope(env, depId, "all");
    // the person switches A off: preview, then confirm
    const url = `/api/v1/orgs/${env.orgId}/catalog/${appId}/switch`;
    const pre = await env.boss({ method: "PUT", url, payload: { enabled: false } });
    expect(pre.statusCode, pre.body).toBe(200);
    const body = pre.json() as {
      preview: { kept: { kind: string; ref: string; reason: string }[] };
      confirm: string;
    };
    expect(body.preview.kept).toContainEqual({
      kind: "plugin",
      ref: depInstall.id,
      reason: "wanted_by_scope",
    });
    const off = await env.boss({
      method: "PUT",
      url,
      payload: { enabled: false, confirm: body.confirm },
    });
    expect(off.statusCode, off.body).toBe(200);
    expect(await liveOrgs(appId)).not.toContain(env.orgId);
    // B is the same install, standalone, and its (platform) skill is still on in the org
    const after = await env.db
      .selectFrom("plugin_installs")
      .select(["id", "status"])
      .where("item_id", "=", depId)
      .where("org_id", "=", env.orgId)
      .execute();
    expect(after).toEqual([{ id: depInstall.id, status: "on" }]);
    expect((await usableSkills(env.db, env.orgId)).map((x) => x.name)).toContain("dep-kept-skill");
    // the sync leaves it as it is (no reinstall)
    expect(await sync().syncPair(depId, env.orgId)).toBe("unchanged");
    const still = await env.db
      .selectFrom("plugin_installs")
      .select("id")
      .where("item_id", "=", depId)
      .where("org_id", "=", env.orgId)
      .execute();
    expect(still).toEqual([{ id: depInstall.id }]);
  });

  it("a scope install after the person switched the plugin off is refused under the org lock", async () => {
    const itemId = await skillsOnly("raced");
    await setScope(env, itemId, "named", [env.orgId]);
    // the sync decided "wanted on"; the person's switch-off commits before the install row
    await switchRow(itemId, env.orgId, false);
    await expect(
      withOrgScope(env.orgId, () =>
        env.k.app
          .get(PluginInstaller)
          .install(env.orgId, null, itemId, "1.0.0", {}, { via: "scope" }),
      ),
    ).rejects.toBeInstanceOf(ScopeNoLongerWanted);
    expect(await liveOrgs(itemId)).toEqual([]);
    const rows = await env.db
      .selectFrom("plugin_installs")
      .select("id")
      .where("item_id", "=", itemId)
      .execute();
    expect(rows).toEqual([]);
    expect(await auditRows("plugin.org_install_failed")).toEqual([]);
    expect(await auditRows("plugin.scope_sync_failed")).toEqual([]);
  });

  it("a scope uninstall after the person switched the plugin on is refused under the org lock", async () => {
    const itemId = await skillsAndConnector("raced-off");
    await setScope(env, itemId, "optional");
    // a person switches it on; the sync decided "wanted off" before that switch committed
    const on = await env.boss({
      method: "PUT",
      url: `/api/v1/orgs/${env.orgId}/catalog/${itemId}/switch`,
      payload: { enabled: true },
    });
    expect(on.statusCode, on.body).toBe(200);
    const live = await env.db
      .selectFrom("plugin_installs")
      .select("id")
      .where("item_id", "=", itemId)
      .where("org_id", "=", env.orgId)
      .executeTakeFirstOrThrow();
    await expect(
      withOrgScope(env.orgId, () =>
        env.k.app.get(PluginInstaller).uninstall(env.orgId, null, live.id, { via: "scope" }),
      ),
    ).rejects.toBeInstanceOf(ScopeStillWanted);
    expect(await liveOrgs(itemId)).toEqual([env.orgId]);
    expect(await auditRows("plugin.org_uninstalled")).toEqual([]);
    expect(await auditRows("plugin.scope_sync_failed")).toEqual([]);
    // and the sync itself, deciding now, leaves it
    expect(await sync().syncPair(itemId, env.orgId)).toBe("unchanged");
  });

  function usable(itemId: string): Promise<boolean> {
    return withOrgScope(env.orgId, async () => {
      const result = await env.db
        .selectNoFrom(orgUsable(env.db, env.orgId, itemId).as("usable"))
        .executeTakeFirstOrThrow();
      return result.usable;
    });
  }

  it("keeps declared dependencies usable while any valid root needs them without install rows", async () => {
    const dependency = await seedPlugin(env, {
      name: "shared-dependency",
      skills: [],
      templates: false,
    });
    const seedRoot = (name: string, version: string) =>
      seedPlugin(env, {
        name,
        skills: [],
        templates: false,
        dependencies: [{ name: "shared-dependency", version }],
      });
    const first = await seedRoot("first-root", "^1.0.0");
    const second = await seedRoot("second-root", "^1.0.0");
    const incompatible = await seedRoot("incompatible-root", "^2.0.0");
    await setScope(env, dependency, "named", []);
    await setScope(env, first, "all");
    await setScope(env, second, "named", [env.orgId]);
    await setScope(env, incompatible, "all");

    expect(await env.db.selectFrom("plugin_installs").select("id").execute()).toEqual([]);
    expect(await usable(dependency)).toBe(true);
    expect(await usable(incompatible)).toBe(false);
    // The root owns the setup record even when the dependency's own scope job runs first.
    expect(await sync().syncPair(dependency, env.orgId)).toBe("unchanged");
    expect(await liveOrgs(dependency)).toEqual([]);
    await setPolicy(env, first, "disabled");
    expect(await usable(dependency)).toBe(true);
    await setPolicy(env, dependency, "disabled");
    expect(await usable(second)).toBe(false);
    await setPolicy(env, dependency, "allow");
    expect(await usable(second)).toBe(true);
    await setScope(env, second, "optional");
    expect(await usable(dependency)).toBe(false);
  });

  it("fails closed for a cycle in the selected catalog versions", async () => {
    await seedPlugin(env, {
      name: "first-cycle",
      skills: [],
      templates: false,
      dependencies: [{ name: "second-cycle", version: "^1.0.0" }],
    });
    const root = await seedPlugin(env, {
      name: "second-cycle",
      skills: [],
      templates: false,
      dependencies: [{ name: "first-cycle", version: "^1.0.0" }],
    });
    await setScope(env, root, "all");
    expect(await usable(root)).toBe(false);
  });

  it("a failed scope install preserves on intent, and the next sync retries the effects", async () => {
    // the org's own skill of the same name makes the install fail (plugin.skill_conflict)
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
    await enqueueItem(itemId);
    await idle();
    expect(await liveOrgs(itemId)).toEqual([]);
    const failed = await auditRows("plugin.scope_sync_failed");
    expect(failed).toHaveLength(1);
    expect(failed[0]?.detail).toMatchObject({ op: "install", code: "plugin.skill_conflict" });
    // The failed setup keeps its audit record and leaves the desired state on.
    const r = await env.boss({ method: "GET", url: `/api/v1/orgs/${env.orgId}/catalog` });
    expect(r.statusCode, r.body).toBe(200);
    const item = (r.json() as { items: { id: string; state: string }[] }).items.find(
      (i) => i.id === itemId,
    );
    expect(item?.state).toBe("on");
    // the conflict goes away; the next sync of the item (a later scope change) installs it
    await env.db
      .updateTable("skills")
      .set({ deleted_at: new Date() })
      .where("id", "=", own.skill.id)
      .execute();
    await enqueueItem(itemId);
    await waitFor(
      async () =>
        !(await env.db
          .selectFrom("plugin_installs")
          .select("id")
          .where("item_id", "=", itemId)
          .where("org_id", "=", env.orgId)
          .where("status", "=", "install_failed")
          .executeTakeFirst()),
      30_000,
      "the successful generation clears the previous failure",
    );
    await idle();
  });

  it("removing a failed install of an all plugin leaves no off switch; a live one is removed like a switch-off", async () => {
    const itemId = await skillsAndConnector("all-failed");
    await setScope(env, itemId, "all");
    const failedId = randomUUID();
    await env.db
      .insertInto("plugin_installs")
      .values({
        id: failedId,
        org_id: env.orgId,
        item_id: itemId,
        version: null,
        status: "install_failed",
        error: effectFailure("install"),
        installed_by: env.bossId,
      })
      .execute();
    const del = (id: string) =>
      env.boss({ method: "DELETE", url: `/api/v1/orgs/${env.orgId}/plugin-installs/${id}` });
    const r = await del(failedId);
    expect(r.statusCode, r.body).toBe(200);
    expect(
      await env.db.selectFrom("plugin_installs").select("id").where("id", "=", failedId).execute(),
    ).toEqual([]);
    // a failed install was never on: removing it writes no switch row, so the org keeps
    // following the scope and the sync installs it again
    expect(await switchOf(itemId)).toBeNull();
    expect(await sync().syncPair(itemId, env.orgId)).toBe("installed");
    expect(await liveOrgs(itemId)).toContain(env.orgId);
    const live = await env.db
      .selectFrom("plugin_installs")
      .select("id")
      .where("item_id", "=", itemId)
      .where("org_id", "=", env.orgId)
      .executeTakeFirstOrThrow();
    // the org may remove that live install, which writes its switch off again
    const removed = await del(live.id);
    expect(removed.statusCode, removed.body).toBe(200);
    expect(await switchOf(itemId)).toBe(false);
    expect(await liveOrgs(itemId)).not.toContain(env.orgId);
    expect(await sync().syncPair(itemId, env.orgId)).toBe("unchanged");
    expect(await liveOrgs(itemId)).not.toContain(env.orgId);
  });
});
