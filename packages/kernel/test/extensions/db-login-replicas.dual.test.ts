import {
  fakeExtensionEntry,
  registerTestExtensionNames,
  startTestPostgres,
  startTestRedis,
  type TestContainer,
} from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import type { KernelConfig } from "../../src/config/schema.js";
import { ExtensionEffectRelay } from "../../src/ctx/durable-relay.js";
import { databaseOf, pluginSchemaName } from "../../src/db/extension-db.js";
import { extensionLoginName } from "../../src/db/extension-login-name.js";
import { type KernelSchemaDb, kernelDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import {
  EXTENSION_DB_RECONCILE_QUEUE,
  extensionDbReconcileJobId,
} from "../../src/extensions/db-login-jobs.js";
import { ExtensionDbLoginReconciler } from "../../src/extensions/db-login-reconcile.js";
import { ExtensionDbLogins } from "../../src/extensions/db-logins.js";
import { ExtensionRegistry } from "../../src/extensions/registry.js";
import { handoffTable } from "../../src/infra/database/extension-handoff.js";
import { asPlatform } from "../../src/infra/database/org-scope.js";
import { TransactionHost } from "../../src/infra/database/transaction-host.js";
import { OUTBOX_DISPATCH_FAILS } from "../../src/infra/outbox/outbox.dispatcher.js";
import { LockedIntervalScheduler } from "../../src/infra/schedule/locked-interval.js";
import {
  buildKernelWithConfig,
  prepareRlsTestConfig,
  runConfig,
  startKernel,
  type TestKernel,
  type TestKernelOptions,
  waitFor,
} from "../helpers/runs.js";

/**
 * Extension logins across replicas and modes (provisioning spec, "Replicas" and "Modes"): two
 * workers racing one reconcile are serialized by `extension-db-login:<name>`; an `api` + `gateway`
 * replica without the provisioner URL applies the start gate from the login rows and loads the
 * extension once a worker made its login ready; a worker without the URL is refused; and single
 * mode keeps no rows, owes no jobs and gates nothing.
 */

const GATED = "fake-lifecycle";

let pgc: TestContainer;
let single: TestContainer;
let rd: TestContainer;
let a: TestKernel;
let b: TestKernel;
let edge: TestKernel;
let solo: TestKernel;
let raw: ReturnType<typeof createDb>;
let soloRaw: ReturnType<typeof createDb>;
let db: KernelSchemaDb;
let database: string;
let split: KernelConfig;

beforeAll(async () => {
  [pgc, single, rd] = await Promise.all([
    startTestPostgres(),
    startTestPostgres(),
    startTestRedis(),
  ]);
  await registerTestExtensionNames([GATED]);
  const workerConfig = await prepareRlsTestConfig(
    runConfig(
      { pg: pgc.url, redis: rd.url },
      { db: { url: pgc.url, poolMax: 5, rls: "enforce" }, roles: ["worker"] },
    ),
  );
  database = databaseOf(workerConfig.db.url);
  raw = createDb(pgc.url, 2);
  db = kernelDb(raw);
  // the race below drives its reconciles itself
  const held: TestKernelOptions = {
    overrides: [
      {
        provide: OUTBOX_DISPATCH_FAILS,
        useValue: (queue: string) => queue === EXTENSION_DB_RECONCILE_QUEUE,
      },
    ],
  };
  [a, b] = await Promise.all([startKernel(workerConfig, held), startKernel(workerConfig, held)]);
  // the serving replica: api and gateway, never the provisioner URL
  const { provisionerUrl: _, ...edgeDb } = workerConfig.db;
  split = { ...workerConfig, db: edgeDb };
  await db
    .updateTable("extension_db_logins")
    .set({ state: "pending" })
    .where("name", "=", GATED)
    .execute();
  // built directly: startKernel would prepare the database again and hand the URL back
  const edgeBuilt = await buildKernelWithConfig({
    ...split,
    roles: ["api", "gateway"],
    extensions: [...split.extensions, fakeExtensionEntry(GATED)],
  });
  await edgeBuilt.start();
  edge = edgeBuilt;
  // single mode, on its own database (not through startKernel, which prepares split roles when
  // the suite enforces RLS)
  const built = await buildKernelWithConfig(
    runConfig(
      { pg: single.url, redis: rd.url },
      { db: { url: single.url, poolMax: 5 }, extensions: [fakeExtensionEntry(GATED)] },
    ),
  );
  await built.start();
  solo = built;
  soloRaw = createDb(single.url, 2);
});

afterAll(async () => {
  await Promise.all([a?.close(), b?.close(), edge?.close(), solo?.close()]);
  await Promise.all([raw?.destroy(), soloRaw?.destroy()]);
  await Promise.all([pgc?.stop(), single?.stop(), rd?.stop()]);
});

const desire = (k: TestKernel, name: string) =>
  asPlatform("test writer", () =>
    k.app.get(TransactionHost).run(() => k.app.get(ExtensionDbLogins).desire(name, "active")),
  );

const provisionedAudits = (name: string) =>
  db
    .selectFrom("audit_events")
    .select("action")
    .where("target", "=", name)
    .where("action", "=", "extension.db_login.provisioned")
    .execute();

it("serializes two workers reconciling one login", async () => {
  const name = "dbr-race";
  await desire(a, name);
  const outcomes = await Promise.all([
    a.app.get(ExtensionDbLoginReconciler).reconcile(name),
    b.app.get(ExtensionDbLoginReconciler).reconcile(name),
  ]);
  expect(outcomes).toEqual([{ outcome: "ready" }, { outcome: "ready" }]);
  expect(
    await db
      .selectFrom("extension_db_logins")
      .select(["state", "password_revision", "pending_revision", "reconciled_generation"])
      .where("name", "=", name)
      .executeTakeFirst(),
  ).toEqual({
    state: "ready",
    password_revision: 1,
    pending_revision: null,
    reconciled_generation: 1,
  });
  expect(
    (
      await sql<{ login: boolean }>`select rolcanlogin as login from pg_catalog.pg_roles
        where rolname = ${extensionLoginName(database, name)}`.execute(raw)
    ).rows,
  ).toEqual([{ login: true }]);
});

it("provisions the login once: a late reconcile on the other replica changes nothing", async () => {
  const name = "dbr-race";
  expect(await provisionedAudits(name)).toHaveLength(1);
  expect(await b.app.get(ExtensionDbLoginReconciler).reconcile(name)).toEqual({
    outcome: "ready",
  });
  expect(await provisionedAudits(name)).toHaveLength(1);
});

it("does not request a repair when another worker registers the handoff after the relay scan", async () => {
  const name = "dbr-relay";
  const schema = pluginSchemaName(name);
  await desire(a, name);
  // Discovery can see the new table before the first reconcile records its identity.
  await db.insertInto("extension_handoff_tables").values({ schema_name: schema }).execute();
  const relay = b.app.get(ExtensionEffectRelay);
  const acquire = relay.lockService.acquire.bind(relay.lockService);
  // Only intercept this pass, even if a scheduled relay runs on the same replica.
  const { signal } = new AbortController();
  const lock = vi.spyOn(relay.lockService, "acquire").mockImplementation(async (key, opts) => {
    if (key === `extension-effect-relay-${name}` && opts.signal === signal) {
      await a.app.get(ExtensionDbLoginReconciler).reconcile(name);
    }
    return acquire(key, opts);
  });
  try {
    await relay.relayOnce(signal);
  } finally {
    lock.mockRestore();
  }
  expect(
    await db
      .selectFrom("extension_db_logins")
      .select(["state", "generation", "reconciled_generation"])
      .where("name", "=", name)
      .executeTakeFirstOrThrow(),
  ).toEqual({ state: "ready", generation: 1, reconciled_generation: 1 });
  expect(
    await db
      .selectFrom("extension_handoff_tables")
      .select("missing")
      .where("schema_name", "=", schema)
      .executeTakeFirstOrThrow(),
  ).toEqual({ missing: false });
});

it("keeps an extension off on the api and gateway replica while its login is not ready", async () => {
  expect(edge.app.get(ExtensionRegistry).current(GATED)).toBeUndefined();
  expect(
    await db
      .selectFrom("extension_replica_status")
      .select(["state", "reason", "detail"])
      .where("plugin", "=", GATED)
      .execute(),
  ).toEqual([{ state: "pending", reason: "db_login", detail: "pending" }]);
});

it("loads it on that replica once a worker's reconcile made the login ready", async () => {
  // a retry owes the reconcile; the worker re-asserts the login and announces it ready
  await asPlatform("retry the login", () => a.app.get(ExtensionDbLogins).retry(GATED, null));
  expect(await a.app.get(ExtensionDbLoginReconciler).reconcile(GATED)).toEqual({
    outcome: "ready",
  });
  await waitFor(
    async () => edge.app.get(ExtensionRegistry).current(GATED) !== undefined,
    30_000,
    "the gated extension loaded on the api replica",
  );
});

it("refuses a worker without the provisioner URL in split mode", async () => {
  await expect(buildKernelWithConfig({ ...split, roles: ["worker"] })).rejects.toThrow(
    /db\.provisionerUrl is required for the worker role in split mode/,
  );
});

it("single mode: loads extensions without login rows and gates nothing", async () => {
  expect(solo.app.get(ExtensionRegistry).current(GATED)).toBeDefined();
  expect(
    await kernelDb(soloRaw).selectFrom("extension_db_logins").select("name").execute(),
  ).toEqual([]);
});

it("single mode: the writers owe nothing and the retry refuses", async () => {
  const logins = solo.app.get(ExtensionDbLogins);
  await asPlatform("test writer", () =>
    solo.app.get(TransactionHost).run(async () => {
      await logins.desire(GATED, "disabled");
      await logins.desire("another-extension", "active");
    }),
  );
  const soloDb = kernelDb(soloRaw);
  expect(await soloDb.selectFrom("extension_db_logins").select("name").execute()).toEqual([]);
  expect(
    await soloDb
      .selectFrom("outbox")
      .select("id")
      .where("queue", "=", EXTENSION_DB_RECONCILE_QUEUE)
      .execute(),
  ).toEqual([]);
  await expect(logins.retry(GATED, null)).rejects.toMatchObject({
    code: "extension.db_login_unavailable",
  });
});

it.each(["handoff_missing", "handoff_foreign"] as const)(
  "records %s and queues one repair across replicas for an unchanged registration",
  async (code) => {
    // Drive both passes explicitly so the scheduled relay cannot report the fault first.
    for (const worker of [a, b])
      worker.app.get(LockedIntervalScheduler).stop("extension-handoff-relay");
    const name = code === "handoff_missing" ? "dbr-missing" : "dbr-owner";
    await desire(a, name);
    expect(await a.app.get(ExtensionDbLoginReconciler).reconcile(name)).toEqual({
      outcome: "ready",
    });
    const registration = () =>
      db
        .selectFrom("extension_handoff_tables")
        .select(["handoff_oid", "handoff_owner", "missing"])
        .where("schema_name", "=", pluginSchemaName(name))
        .executeTakeFirstOrThrow();
    const before = await registration();
    expect(before.missing).toBe(false);
    const table = sql.table(handoffTable(name));
    if (code === "handoff_missing") await sql`drop table ${table}`.execute(raw);
    else await sql`alter table ${table} owner to current_user`.execute(raw);

    const relay = a.app.get(ExtensionEffectRelay);
    const error = vi.spyOn(relay.log, "error");
    try {
      await relay.relayOnce();
      expect(error).toHaveBeenCalledWith(
        "Extension handoff health fault",
        expect.objectContaining({ plugin: name, code }),
      );
    } finally {
      error.mockRestore();
    }
    await b.app.get(ExtensionEffectRelay).relayOnce();
    expect(await registration()).toEqual({ ...before, missing: true });
    expect(
      await db
        .selectFrom("extension_db_logins")
        .select(["generation", "reconciled_generation"])
        .where("name", "=", name)
        .executeTakeFirstOrThrow(),
    ).toEqual({ generation: 2, reconciled_generation: 1 });
    // Generation 1 is the original install. Only one repair should follow it.
    const jobs = await db
      .selectFrom("outbox")
      .select("job_id")
      .where("queue", "=", EXTENSION_DB_RECONCILE_QUEUE)
      .where(sql<boolean>`data->>'name' = ${name}`)
      .where("job_id", "!=", extensionDbReconcileJobId(name, 1))
      .execute();
    expect(jobs).toEqual([{ job_id: extensionDbReconcileJobId(name, 2) }]);
  },
);
