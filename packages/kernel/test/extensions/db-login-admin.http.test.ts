import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startTestPostgres, startTestRedis, type TestContainer } from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { type KernelSchemaDb, kernelDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import { ExtensionDataPurge } from "../../src/extensions/data-purge.js";
import {
  EXTENSION_DB_RECONCILE_QUEUE,
  extensionDbReconcileJobId,
} from "../../src/extensions/db-login-jobs.js";
import { EXTENSION_DB_LOGIN_SWEEP_JOB } from "../../src/extensions/db-login-reconcile.processor.js";
import { EXTENSION_DATA_PURGE_AUDIT, ExtensionDbLogins } from "../../src/extensions/db-logins.js";
import { ApiTokenService } from "../../src/identity/api-tokens.js";
import { OUTBOX_DISPATCH_FAILS } from "../../src/infra/outbox/outbox.dispatcher.js";
import { OUTBOX_RELAY_JOB } from "../../src/infra/outbox/outbox.relay.js";
import { LockedIntervalScheduler } from "../../src/infra/schedule/locked-interval.js";
import type { OperationContext } from "../../src/platform/operation.js";
import { PlatformOperations } from "../../src/platform/registry.js";
import { importReviewConfirmation } from "../helpers/catalog-review.js";
import { accountsFor } from "../helpers/identity.js";
import { pluginTgz } from "../helpers/plugin-packages.js";
import {
  ageSessionAuthentication,
  createOrg,
  PW,
  prepareRlsTestConfig,
  type Req,
  reauthenticate,
  runConfig,
  session,
  startKernel,
  type TestKernel,
} from "../helpers/runs.js";
import { inTestOperationScope } from "../platform/operation-scope.js";

/**
 * The super admin's routes for extension database logins in split mode (provisioning plan task
 * 4b): the retry (a new generation, one owed reconcile, audited) and "uninstall and delete data"
 * (turns the extension off, deletes the catalog plugin shipping it, uninstalls it and writes the
 * purge confirmation bound to the new generation; session only, refusals before any write). Both
 * are super admin only. The reconcile queue's dispatch is held back: nothing is dropped here.
 */

const MAX_BYTES = 4 * 1024 * 1024;
const BASE = "/api/v1/admin/extensions";

let pgc: TestContainer;
let rd: TestContainer;
let db: KernelSchemaDb;
let raw: ReturnType<typeof createDb>;
let pluginsDir: string;
let k: TestKernel;
let root: Req;
let boss: Req;
let rootId: string;
let rootOrg: string;
let bossOrg: string;

const row = (name: string) =>
  db.selectFrom("extension_db_logins").selectAll().where("name", "=", name).executeTakeFirst();

const owed = async (name: string) =>
  (
    await db
      .selectFrom("outbox")
      .select("job_id")
      .where("queue", "=", EXTENSION_DB_RECONCILE_QUEUE)
      .where(sql<boolean>`data->>'name' = ${name}`)
      .orderBy("id")
      .execute()
  ).map((r) => r.job_id);

const audits = (name: string, action: string) =>
  db
    .selectFrom("audit_events")
    .select(["id", "actor_account_id", "detail"])
    .where("action", "=", action)
    .where("target", "=", name)
    .orderBy("id")
    .execute();

/** Imports a plugin with an extension into the platform catalog; returns the item id. */
async function importPlugin(name: string): Promise<string> {
  const bytes = await pluginTgz({
    manifest: { name },
    packageName: `@acme/plugin-${name}`,
    extension: {},
  });
  const r = await root({
    method: "POST",
    url: "/api/v1/admin/catalog/import/file",
    headers: { "content-type": "application/octet-stream" },
    payload: Buffer.from(bytes),
  });
  expect(r.statusCode, r.body).toBe(200);
  const c = await root({
    method: "POST",
    url: `/api/v1/admin/catalog/imports/${r.json().stagingId}/confirm`,
    payload: { ...importReviewConfirmation(r.json().review) },
  });
  expect(c.statusCode, c.body).toBe(201);
  return (c.json() as { item: { id: string } }).item.id;
}

/** Imports and enables a plugin's extension: its login is desired active (one owed reconcile). */
async function enabledPlugin(name: string): Promise<string> {
  const itemId = await importPlugin(name);
  const install = await db
    .selectFrom("extension_installs")
    .select("desired_state")
    .where("name", "=", name)
    .executeTakeFirstOrThrow();
  if (install.desired_state !== "enabled") await post(`${BASE}/${name}/enable`, 200);
  expect((await row(name))?.desired).toBe("active");
  return itemId;
}

/**
 * An enabled extension whose plugin was deleted through the plugin's own flow (off, delete the
 * plugin, on again): installed, no live catalog item offers it.
 */
async function standalone(name: string): Promise<string> {
  const itemId = await enabledPlugin(name);
  await post(`${BASE}/${name}/disable`, 200);
  const removed = await root({ method: "DELETE", url: `/api/v1/admin/catalog/items/${itemId}` });
  expect(removed.statusCode, removed.body).toBeLessThan(300);
  await post(`${BASE}/${name}/enable`, 200);
  return itemId;
}

async function post(url: string, status: number, payload?: Record<string, unknown>) {
  const res = await root({ method: "POST", url, ...(payload !== undefined && { payload }) });
  expect(res.statusCode, res.body).toBe(status);
  return res;
}

const deleteData = (name: string, confirm = name) =>
  root({ method: "POST", url: `${BASE}/${name}/delete-data`, payload: { confirm } });

const installOf = (name: string) =>
  db
    .selectFrom("extension_installs")
    .select("desired_state")
    .where("name", "=", name)
    .executeTakeFirst();

/** Runs a Platform operation the way the tool does after the person approved its card. */
async function runOp(id: string, input: unknown): Promise<unknown> {
  const op = k.app.get(PlatformOperations).get(id);
  if (op === null) throw new Error(`no operation ${id}`);
  const ctx: OperationContext = {
    orgId: rootOrg,
    actorAccountId: rootId,
    agentId: randomUUID(),
    conversationId: randomUUID(),
    runId: randomUUID(),
    signal: new AbortController().signal,
  };
  return inTestOperationScope(op, ctx, () => op.run(op.input.parse(input), ctx));
}

beforeAll(async () => {
  [pgc, rd] = await Promise.all([startTestPostgres(), startTestRedis()]);
  pluginsDir = await mkdtemp(join(tmpdir(), "kernel-db-login-admin-"));
  const config = await prepareRlsTestConfig(
    runConfig(
      { pg: pgc.url, redis: rd.url },
      {
        db: { url: pgc.url, poolMax: 5, rls: "enforce" },
        roles: ["api", "worker"],
        extensionHost: { dir: pluginsDir },
        packages: { maxBytes: MAX_BYTES },
      },
    ),
  );
  expect(config.db.mode).toBe("split");
  raw = createDb(pgc.url, 3);
  db = kernelDb(raw);
  k = await startKernel(config, {
    overrides: [
      {
        provide: OUTBOX_DISPATCH_FAILS,
        useValue: (queue: string) => queue === EXTENSION_DB_RECONCILE_QUEUE,
      },
    ],
  });
  for (const job of [OUTBOX_RELAY_JOB, EXTENSION_DB_LOGIN_SWEEP_JOB])
    k.app.get(LockedIntervalScheduler).stop(job);
  const accounts = accountsFor(db);
  rootId = (
    await accounts.createLocal({ login: "root", password: PW, displayName: "R", superAdmin: true })
  ).id;
  await accounts.createLocal({ login: "boss", password: PW, displayName: "B" });
  root = await session(k, "root");
  boss = await session(k, "boss");
  // boss administers an org of their own, and is no super admin
  bossOrg = await createOrg(boss, "Boss Org");
  rootOrg = await createOrg(root, "Root Org");
});

afterAll(async () => {
  await k?.close();
  await raw?.destroy();
  if (pluginsDir) await rm(pluginsDir, { recursive: true, force: true });
  await Promise.all([pgc?.stop(), rd?.stop()]);
});

describe("access", () => {
  it("only a super admin reaches the retry and delete-data routes; an org admin is refused", async () => {
    await standalone("dla-access");
    const before = await row("dla-access");
    for (const [method, url, payload] of [
      ["POST", `${BASE}/dla-access/db-login/retry`, undefined],
      ["GET", `${BASE}/dla-access/delete-data`, undefined],
      ["POST", `${BASE}/dla-access/delete-data`, { confirm: "dla-access" }],
    ] as const) {
      const res = await boss({ method, url, ...(payload && { payload }) });
      expect(res.statusCode, res.body).toBe(403);
    }
    // nothing moved
    expect((await row("dla-access"))?.generation).toBe(before?.generation);
    expect((await installOf("dla-access"))?.desired_state).toBe("enabled");
  });

  it("a super admin's personal token is refused on delete-data (a human session only); nothing changes", async () => {
    const before = await row("dla-access");
    const { token } = await k.app.get(ApiTokenService).createPersonal(rootId, { name: "purge" });
    const res = await k.http.inject({
      method: "POST",
      url: `${BASE}/dla-access/delete-data`,
      headers: { authorization: `Bearer ${token}` },
      payload: { confirm: "dla-access" },
    });
    expect(res.statusCode, res.body).toBe(403);
    expect(res.json().error.code).toBe("auth.session_required");
    expect(await row("dla-access")).toEqual(before);
    expect((await installOf("dla-access"))?.desired_state).toBe("enabled");
    expect(await audits("dla-access", EXTENSION_DATA_PURGE_AUDIT)).toEqual([]);
  });

  it("the confirmation must carry the extension's name as typed", async () => {
    const before = await row("dla-access");
    const empty = await root({
      method: "POST",
      url: `${BASE}/dla-access/delete-data`,
      payload: {},
    });
    expect(empty.statusCode, empty.body).toBe(400);
    const wrong = await deleteData("dla-access", "dla-other");
    expect(wrong.statusCode, wrong.body).toBe(400);
    expect(wrong.json().error.code).toBe("validation_failed");
    expect(await row("dla-access")).toEqual(before);
    expect((await installOf("dla-access"))?.desired_state).toBe("enabled");
  });
});

describe("retry", () => {
  it("bumps the generation, owes one reconcile with the new id and audits the request", async () => {
    await enabledPlugin("dla-retry");
    const before = await row("dla-retry");
    if (!before) throw new Error("no login row");
    const jobsBefore = await owed("dla-retry");
    const res = await post(`${BASE}/dla-retry/db-login/retry`, 200);
    expect(res.json()).toEqual({ generation: before.generation + 1 });
    expect((await row("dla-retry"))?.generation).toBe(before.generation + 1);
    expect(await owed("dla-retry")).toEqual([
      ...jobsBefore,
      extensionDbReconcileJobId("dla-retry", before.generation + 1),
    ]);
    const audit = await audits("dla-retry", "extension.db_login.retry_requested");
    expect(audit).toHaveLength(1);
    expect(audit[0]?.actor_account_id).toBe(rootId);
    expect(audit[0]?.detail).toMatchObject({
      name: "dla-retry",
      generation: before.generation + 1,
    });
  });

  it("through the Platform tool: the audit says it was the agent", async () => {
    const before = await row("dla-retry");
    if (!before) throw new Error("no login row");
    expect(await runOp("extensions.retry-db-login", { name: "dla-retry" })).toMatchObject({
      generation: before.generation + 1,
    });
    const audit = await audits("dla-retry", "extension.db_login.retry_requested");
    expect(audit.at(-1)?.detail).toMatchObject({
      via: "agent",
      operation: "extensions.retry-db-login",
      generation: before.generation + 1,
    });
  });

  it("an extension without a login row: 404, nothing owed", async () => {
    const res = await post(`${BASE}/dla-none/db-login/retry`, 404);
    expect(res.json().error.code).toBe("extension.db_login_not_found");
    expect(await owed("dla-none")).toEqual([]);
  });
});

describe("uninstall and delete data", () => {
  it("refuses while a catalog plugin of any owner still ships it, listing each; never deletes one", async () => {
    const name = "dla-blocked";
    const itemId = await enabledPlugin(name);
    const before = await row(name);
    const platformEntry = {
      reason: "catalog",
      itemId,
      name,
      displayName: null,
      owner: { kind: "platform" },
      builtin: false,
    };
    const pre = await root({ method: "GET", url: `${BASE}/${name}/delete-data` });
    expect(pre.statusCode, pre.body).toBe(200);
    expect(pre.json()).toEqual({ blockers: [platformEntry], installed: true, enabled: true });
    const refused = await deleteData(name);
    expect(refused.statusCode, refused.body).toBe(409);
    expect(refused.json().error.code).toBe("extension.purge_blocked");
    expect(refused.json().error.details).toEqual([platformEntry]);
    // another org's item names its owner
    await db
      .updateTable("catalog_items")
      .set({ owner_org_id: bossOrg })
      .where("id", "=", itemId)
      .execute();
    try {
      const theirs = await deleteData(name);
      expect(theirs.statusCode, theirs.body).toBe(409);
      expect(theirs.json().error.details).toEqual([
        { ...platformEntry, owner: { kind: "org", orgId: bossOrg, name: "Boss Org" } },
      ]);
    } finally {
      await db
        .updateTable("catalog_items")
        .set({ owner_org_id: null })
        .where("id", "=", itemId)
        .execute();
    }
    // a built-in plugin says so
    await db.updateTable("catalog_items").set({ builtin: true }).where("id", "=", itemId).execute();
    const builtin = await deleteData(name);
    expect(builtin.json().error.details).toEqual([{ ...platformEntry, builtin: true }]);
    await db
      .updateTable("catalog_items")
      .set({ builtin: false })
      .where("id", "=", itemId)
      .execute();
    // nothing changed: still on, the plugin live, the login active at its generation
    expect((await installOf(name))?.desired_state).toBe("enabled");
    const item = await db
      .selectFrom("catalog_items")
      .select("deleted_at")
      .where("id", "=", itemId)
      .executeTakeFirstOrThrow();
    expect(item.deleted_at).toBeNull();
    expect(await row(name)).toMatchObject({ desired: "active", generation: before?.generation });
    expect(await audits(name, "extension.disabled")).toEqual([]);
  });

  it("once the plugin is gone: turns it off, uninstalls it and writes the confirmation bound to the generation", async () => {
    const name = "dla-blocked";
    // the person deletes the plugin through its own flow, then turns the extension back on
    const itemId = (
      await db
        .selectFrom("catalog_items")
        .select("id")
        .where("name", "=", name)
        .where("deleted_at", "is", null)
        .executeTakeFirstOrThrow()
    ).id;
    await post(`${BASE}/${name}/disable`, 200);
    const removed = await root({ method: "DELETE", url: `/api/v1/admin/catalog/items/${itemId}` });
    expect(removed.statusCode, removed.body).toBeLessThan(300);
    await post(`${BASE}/${name}/enable`, 200);
    const pre = await root({ method: "GET", url: `${BASE}/${name}/delete-data` });
    expect(pre.json()).toEqual({ blockers: [], installed: true, enabled: true });
    const disabledBefore = (await audits(name, "extension.disabled")).length;
    const loginBefore = await row(name);
    const owedBefore = await owed(name);
    await ageSessionAuthentication(db, rootId);
    const stale = await deleteData(name);
    expect(stale.statusCode, stale.body).toBe(403);
    expect(stale.json().error.code).toBe("auth.reauth_required");
    expect(await installOf(name)).toEqual({ desired_state: "enabled" });
    expect(await row(name)).toEqual(loginBefore);
    expect(await owed(name)).toEqual(owedBefore);
    expect(await audits(name, EXTENSION_DATA_PURGE_AUDIT)).toEqual([]);
    await reauthenticate(root);
    const res = await deleteData(name);
    expect(res.statusCode, res.body).toBe(202);
    const { generation } = res.json() as { generation: number };
    expect(await installOf(name)).toBeUndefined();
    expect(await audits(name, "extension.disabled")).toHaveLength(disabledBefore + 1);
    expect(await audits(name, "extension.uninstalled")).toHaveLength(1);
    // the login is desired purged at the returned generation, its reconcile owed with that id
    expect(await row(name)).toMatchObject({ desired: "purged", state: "pending", generation });
    expect(await owed(name)).toContain(extensionDbReconcileJobId(name, generation));
    // the durable confirmation: bound to that generation, naming the super admin's audit event
    const confirmation = await db
      .selectFrom("extension_data_purges")
      .selectAll()
      .where("name", "=", name)
      .executeTakeFirstOrThrow();
    expect(confirmation).toMatchObject({
      generation,
      confirmed_generation: generation,
      requested_by: rootId,
    });
    const confirmed = await audits(name, EXTENSION_DATA_PURGE_AUDIT);
    expect(confirmed).toHaveLength(1);
    expect(confirmed[0]?.id).toBe(confirmation.audit_id);
    expect(confirmed[0]?.actor_account_id).toBe(rootId);
    // the list keeps showing it, with the deletion in progress; so does the Platform read
    const body = (await root({ method: "GET", url: BASE })).json() as {
      extensions: { name: string }[];
      dataKept: { name: string; dbLogin: { desired: string; generation: number } }[];
    };
    expect(body.extensions.map((e) => e.name)).not.toContain(name);
    expect(body.dataKept.find((e) => e.name === name)?.dbLogin).toMatchObject({
      desired: "purged",
      generation,
    });
    expect(await runOp("extensions.platform-get", { name })).toMatchObject({
      name,
      installed: false,
      dbLogin: { desired: "purged", generation },
    });
  });

  it("a failure after the disable says what happened; it stays installed and off, and the same action resumes", async () => {
    const name = "dla-resume";
    await standalone(name);
    const spy = vi
      .spyOn(k.app.get(ExtensionDbLogins), "requestPurge")
      .mockRejectedValueOnce(new Error("lost the connection"));
    const failed = await deleteData(name);
    spy.mockRestore();
    expect(failed.statusCode, failed.body).toBe(409);
    expect(failed.json().error).toMatchObject({
      code: "extension.purge_incomplete",
      details: [{ done: ["disabled"], cause: "internal" }],
    });
    expect(failed.json().error.message).toContain("again to resume");
    // the uninstall rolled back with the confirmation: still installed (off), its page stays
    expect((await installOf(name))?.desired_state).toBe("disabled");
    expect(await audits(name, "extension.uninstalled")).toEqual([]);
    expect(
      await db
        .selectFrom("extension_data_purges")
        .select("name")
        .where("name", "=", name)
        .execute(),
    ).toEqual([]);
    const res = await deleteData(name);
    expect(res.statusCode, res.body).toBe(202);
    expect((await row(name))?.desired).toBe("purged");
  });

  it("a plugin that appears after the preflight is caught inside the final transaction", async () => {
    const name = "dla-race";
    const itemId = await enabledPlugin(name);
    // the preflight ran before the plugin was imported
    const spy = vi
      .spyOn(k.app.get(ExtensionDataPurge), "preflight")
      .mockResolvedValueOnce({ blockers: [], installed: true, enabled: true });
    const res = await deleteData(name);
    spy.mockRestore();
    expect(res.statusCode, res.body).toBe(409);
    expect(res.json().error.code).toBe("extension.purge_blocked");
    expect(res.json().error.details).toMatchObject([{ reason: "catalog", itemId }]);
    expect(res.json().error.message).toContain("was turned off");
    // the disable stands; nothing of the final step committed
    expect((await installOf(name))?.desired_state).toBe("disabled");
    expect(await audits(name, "extension.uninstalled")).toEqual([]);
    expect(await audits(name, EXTENSION_DATA_PURGE_AUDIT)).toEqual([]);
    expect((await row(name))?.desired).toBe("disabled");
  });

  it("an extension already uninstalled: the kept data is listed and deleted once its plugin is gone", async () => {
    const name = "dla-kept";
    const itemId = await enabledPlugin(name);
    await post(`${BASE}/${name}/disable`, 200);
    // uninstalled on its extension page: the plugin stays in the catalog
    expect((await root({ method: "DELETE", url: `${BASE}/${name}` })).statusCode).toBe(204);
    expect((await row(name))?.desired).toBe("disabled");
    const kept = (await root({ method: "GET", url: BASE })).json() as {
      dataKept: { name: string }[];
    };
    expect(kept.dataKept.map((e) => e.name)).toContain(name);
    expect(await runOp("extensions.platform-get", { name })).toMatchObject({
      installed: false,
      dbLogin: { desired: "disabled" },
    });
    const pre = (await runOp("extensions.delete-data", { name })) as {
      blockers: { itemId?: string }[];
      installed: boolean;
    };
    expect(pre.installed).toBe(false);
    expect(pre.blockers.map((b) => b.itemId)).toEqual([itemId]);
    expect((await deleteData(name)).statusCode).toBe(409);
    const removed = await root({ method: "DELETE", url: `/api/v1/admin/catalog/items/${itemId}` });
    expect(removed.statusCode, removed.body).toBeLessThan(300);
    const res = await deleteData(name);
    expect(res.statusCode, res.body).toBe(202);
    const { generation } = res.json() as { generation: number };
    expect(await row(name)).toMatchObject({ desired: "purged", generation });
    expect(
      (
        await db
          .selectFrom("extension_data_purges")
          .select("generation")
          .where("name", "=", name)
          .executeTakeFirstOrThrow()
      ).generation,
    ).toBe(generation);
  });

  it("refuses a config-declared extension before anything changes", async () => {
    // model-fake is declared in the startup config
    const before = await row("model-fake");
    const res = await deleteData("model-fake");
    expect(res.statusCode, res.body).toBe(409);
    expect(res.json().error.code).toBe("extension.purge_blocked");
    expect(res.json().error.details).toEqual([{ reason: "declared" }]);
    expect((await row("model-fake"))?.generation).toBe(before?.generation);
    expect(await audits("model-fake", EXTENSION_DATA_PURGE_AUDIT)).toEqual([]);
  });

  it("an unknown extension: 404", async () => {
    const res = await deleteData("dla-unknown");
    expect(res.statusCode, res.body).toBe(404);
    expect(res.json().error.code).toBe("extension.not_found");
    expect(await row("dla-unknown")).toBeUndefined();
  });
});
