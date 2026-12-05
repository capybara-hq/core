import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startTestPostgres, startTestRedis, type TestContainer } from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { type KernelSchemaDb, kernelDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import {
  EXTENSION_DB_RECONCILE_QUEUE,
  extensionDbReconcileJobId,
} from "../../src/extensions/db-login-jobs.js";
import { EXTENSION_DB_LOGIN_SWEEP_JOB } from "../../src/extensions/db-login-reconcile.processor.js";
import { EXTENSION_DATA_PURGE_AUDIT, ExtensionDbLogins } from "../../src/extensions/db-logins.js";
import { OUTBOX_DISPATCH_FAILS } from "../../src/infra/outbox/outbox.dispatcher.js";
import { OUTBOX_RELAY_JOB } from "../../src/infra/outbox/outbox.relay.js";
import { LockedIntervalScheduler } from "../../src/infra/schedule/locked-interval.js";
import { accountsFor } from "../helpers/identity.js";
import { pluginTgz } from "../helpers/plugin-packages.js";
import {
  createOrg,
  PW,
  prepareRlsTestConfig,
  type Req,
  runConfig,
  session,
  startKernel,
  type TestKernel,
} from "../helpers/runs.js";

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
    payload: { reviewHash: r.json().review.reviewHash },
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
  if (install.desired_state !== "enabled") {
    const e = await root({ method: "POST", url: `${BASE}/${name}/enable` });
    expect(e.statusCode, e.body).toBe(200);
  }
  expect((await row(name))?.desired).toBe("active");
  return itemId;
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
  await createOrg(boss, "Boss Org");
});

afterAll(async () => {
  await k?.close();
  await raw?.destroy();
  if (pluginsDir) await rm(pluginsDir, { recursive: true, force: true });
  await Promise.all([pgc?.stop(), rd?.stop()]);
});

describe("access", () => {
  it("only a super admin reaches the retry and delete-data routes; an org admin is refused", async () => {
    await enabledPlugin("dla-access");
    const before = await row("dla-access");
    for (const [url, payload] of [
      [`${BASE}/dla-access/db-login/retry`, undefined],
      [`${BASE}/dla-access/delete-data`, { confirm: true }],
    ] as const) {
      const res = await boss({ method: "POST", url, ...(payload && { payload }) });
      expect(res.statusCode, res.body).toBe(403);
    }
    // nothing moved
    expect((await row("dla-access"))?.generation).toBe(before?.generation);
    expect(
      await db
        .selectFrom("extension_installs")
        .select("name")
        .where("name", "=", "dla-access")
        .execute(),
    ).toHaveLength(1);
  });

  it("the delete-data route needs the explicit confirmation in its body", async () => {
    const res = await root({ method: "POST", url: `${BASE}/dla-access/delete-data`, payload: {} });
    expect(res.statusCode, res.body).toBe(400);
  });
});

describe("retry", () => {
  it("bumps the generation, owes one reconcile with the new id and audits the request", async () => {
    await enabledPlugin("dla-retry");
    const before = await row("dla-retry");
    if (!before) throw new Error("no login row");
    const jobsBefore = await owed("dla-retry");
    const res = await root({ method: "POST", url: `${BASE}/dla-retry/db-login/retry` });
    expect(res.statusCode, res.body).toBe(200);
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

  it("an extension without a login row: 404, nothing owed", async () => {
    const res = await root({ method: "POST", url: `${BASE}/dla-none/db-login/retry` });
    expect(res.statusCode, res.body).toBe(404);
    expect(res.json().error.code).toBe("extension.db_login_not_found");
    expect(await owed("dla-none")).toEqual([]);
  });
});

describe("uninstall and delete data", () => {
  it("turns it off, deletes its catalog plugin, uninstalls it and writes the confirmation bound to the generation", async () => {
    const name = "dla-purge";
    const itemId = await enabledPlugin(name);
    const res = await root({
      method: "POST",
      url: `${BASE}/${name}/delete-data`,
      payload: { confirm: true },
    });
    expect(res.statusCode, res.body).toBe(202);
    const { generation } = res.json() as { generation: number };
    // the steps, each through its own service and audited there
    expect(
      await db.selectFrom("extension_installs").select("name").where("name", "=", name).execute(),
    ).toEqual([]);
    const item = await db
      .selectFrom("catalog_items")
      .select("deleted_at")
      .where("id", "=", itemId)
      .executeTakeFirstOrThrow();
    expect(item.deleted_at).not.toBeNull();
    expect(await audits(name, "extension.disabled")).toHaveLength(1);
    expect(await audits(name, "extension.uninstalled")).toHaveLength(1);
    // the login is desired purged at the returned generation, its reconcile owed with that id
    const login = await row(name);
    expect(login).toMatchObject({ desired: "purged", state: "pending", generation });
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
    // the list keeps showing it, with the deletion in progress
    const list = await root({ method: "GET", url: BASE });
    expect(list.statusCode, list.body).toBe(200);
    const body = list.json() as {
      extensions: { name: string }[];
      dataKept: { name: string; dbLogin: { desired: string; generation: number } }[];
    };
    expect(body.extensions.map((e) => e.name)).not.toContain(name);
    expect(body.dataKept.find((e) => e.name === name)?.dbLogin).toMatchObject({
      desired: "purged",
      generation,
    });
  });

  it("a failure at the confirmation keeps it installed and off, and the same action resumes", async () => {
    const name = "dla-resume";
    const itemId = await enabledPlugin(name);
    const spy = vi
      .spyOn(k.app.get(ExtensionDbLogins), "requestPurge")
      .mockRejectedValueOnce(new Error("lost the connection"));
    const failed = await root({
      method: "POST",
      url: `${BASE}/${name}/delete-data`,
      payload: { confirm: true },
    });
    spy.mockRestore();
    expect(failed.statusCode).toBe(500);
    // the uninstall rolled back with the confirmation: still installed (off), its page stays
    const install = await db
      .selectFrom("extension_installs")
      .select("desired_state")
      .where("name", "=", name)
      .executeTakeFirstOrThrow();
    expect(install.desired_state).toBe("disabled");
    expect(await audits(name, "extension.uninstalled")).toEqual([]);
    expect(
      await db
        .selectFrom("extension_data_purges")
        .select("name")
        .where("name", "=", name)
        .execute(),
    ).toEqual([]);
    // the committed earlier step stands (the plugin is gone); the retry finishes the rest
    const item = await db
      .selectFrom("catalog_items")
      .select("deleted_at")
      .where("id", "=", itemId)
      .executeTakeFirstOrThrow();
    expect(item.deleted_at).not.toBeNull();
    const res = await root({
      method: "POST",
      url: `${BASE}/${name}/delete-data`,
      payload: { confirm: true },
    });
    expect(res.statusCode, res.body).toBe(202);
    expect((await row(name))?.desired).toBe("purged");
  });

  it("deletes the data of an extension already uninstalled, and the plugin still shipping it", async () => {
    const name = "dla-kept";
    const itemId = await enabledPlugin(name);
    expect((await root({ method: "POST", url: `${BASE}/${name}/disable` })).statusCode).toBe(200);
    // uninstalled on its Extension tab: the plugin stays in the catalog
    expect((await root({ method: "DELETE", url: `${BASE}/${name}` })).statusCode).toBe(204);
    expect((await row(name))?.desired).toBe("disabled");
    const kept = (await root({ method: "GET", url: BASE })).json() as {
      dataKept: { name: string; pluginItemIds: string[] }[];
    };
    expect(kept.dataKept.find((e) => e.name === name)?.pluginItemIds).toEqual([itemId]);
    const res = await root({
      method: "POST",
      url: `${BASE}/${name}/delete-data`,
      payload: { confirm: true },
    });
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
    const item = await db
      .selectFrom("catalog_items")
      .select("deleted_at")
      .where("id", "=", itemId)
      .executeTakeFirstOrThrow();
    expect(item.deleted_at).not.toBeNull();
  });

  it("refuses a config-declared extension before anything changes", async () => {
    // model-fake is declared in the startup config
    const before = await row("model-fake");
    const res = await root({
      method: "POST",
      url: `${BASE}/model-fake/delete-data`,
      payload: { confirm: true },
    });
    expect(res.statusCode, res.body).toBe(409);
    expect(res.json().error.code).toBe("extension.purge_blocked");
    expect(res.json().error.details).toEqual([{ reason: "declared" }]);
    expect((await row("model-fake"))?.generation).toBe(before?.generation);
    expect(await audits("model-fake", EXTENSION_DATA_PURGE_AUDIT)).toEqual([]);
  });

  it("refuses a plugin shipped by a built-in catalog item before anything changes", async () => {
    const name = "dla-builtin";
    const itemId = await enabledPlugin(name);
    await db.updateTable("catalog_items").set({ builtin: true }).where("id", "=", itemId).execute();
    const res = await root({
      method: "POST",
      url: `${BASE}/${name}/delete-data`,
      payload: { confirm: true },
    });
    expect(res.statusCode, res.body).toBe(409);
    expect(res.json().error.details).toEqual([{ reason: "builtin", itemId }]);
    const install = await db
      .selectFrom("extension_installs")
      .select("desired_state")
      .where("name", "=", name)
      .executeTakeFirstOrThrow();
    expect(install.desired_state).toBe("enabled");
    expect((await row(name))?.desired).toBe("active");
  });

  it("an unknown extension: 404", async () => {
    const res = await root({
      method: "POST",
      url: `${BASE}/dla-unknown/delete-data`,
      payload: { confirm: true },
    });
    expect(res.statusCode, res.body).toBe(404);
    expect(res.json().error.code).toBe("extension.not_found");
    expect(await row("dla-unknown")).toBeUndefined();
  });
});
