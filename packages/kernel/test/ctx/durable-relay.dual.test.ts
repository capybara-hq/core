import { randomUUID } from "node:crypto";
import { INBOX_KEY, type TriggerEvent } from "@capybara-hq/plugin-sdk";
import {
  fakeExtensionEntry,
  registerTestExtensionNames,
  startTestPostgres,
  startTestRedis,
  type TestContainer,
  testExtensionDbUrl,
} from "@capybara-hq/testing";
import { metrics } from "@opentelemetry/api";
import { MeterProvider, MetricReader } from "@opentelemetry/sdk-metrics";
import { type Kysely, sql } from "kysely";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { fakeTriggerSourceProbe } from "../../../testing/fixtures/extensions/fake-trigger-source/src/index.js";
import type { KernelExtensionContext } from "../../src/ctx/create-ctx.js";
import {
  type ExtensionEffectEnvelope,
  ExtensionEffects,
} from "../../src/ctx/durable-effects.service.js";
import { effectHash } from "../../src/ctx/durable-envelope.js";
import {
  EXTENSION_EFFECT_REDRIVE_JOB,
  EXTENSION_QUEUE_EFFECT_JOB,
} from "../../src/ctx/durable-job.js";
import { ExtensionEffectKeys } from "../../src/ctx/durable-keys.js";
import { ExtensionEffectRelay, UNCONFIRMED_LIMIT_MS } from "../../src/ctx/durable-relay.js";
import { type KernelSchemaDb, kernelDb } from "../../src/db/kernel-schema.js";
import { pluginSchemaName } from "../../src/db/plugin-schema-name.js";
import { createDb } from "../../src/db/pool.js";
import { EXTENSION_DB_RECONCILE_QUEUE } from "../../src/extensions/db-login-jobs.js";
import { ExtensionHost } from "../../src/extensions/host.js";
import { createIsolatedBroker } from "../../src/extensions/isolated/broker.js";
import type { Invocation } from "../../src/extensions/isolated/lanes.js";
import { ExtensionRegistry } from "../../src/extensions/registry.js";
import { ExtensionRevocations } from "../../src/extensions/revocation.js";
import {
  appendEffect,
  EXTENSION_EFFECT_HANDOFF,
  handoffTable,
} from "../../src/infra/database/extension-handoff.js";
import { OUTBOX_DISPATCH_FAILS } from "../../src/infra/outbox/outbox.dispatcher.js";
import { OUTBOX_RELAY_JOB } from "../../src/infra/outbox/outbox.relay.js";
import { LockedIntervalScheduler } from "../../src/infra/schedule/locked-interval.js";
import { ScheduledRuns } from "../../src/infra/schedule/scheduled-runs.js";
import { PUSH_QUEUE } from "../../src/push/jobs.js";
import { accountsFor } from "../helpers/identity.js";
import {
  createOrg,
  PW,
  prepareRlsTestConfig,
  type Req,
  runConfig,
  session,
  startKernel,
  type TestKernel,
  type TestKernelOptions,
} from "../helpers/runs.js";

const PLUGIN = "fake-trigger-source";
/** The relay's attempts before it parks an effect (durable-relay's LAST_RETRY). */
const LAST_RETRY_FOR_TEST = 19;

class InMemoryReader extends MetricReader {
  protected async onForceFlush(): Promise<void> {}
  protected async onShutdown(): Promise<void> {}
}
const reader = new InMemoryReader();
const meterProvider = new MeterProvider({ readers: [reader] });

/** The `capybara.extension.effects.parked` count for `reason` so far. */
async function parkedCount(reason: string): Promise<number> {
  const { resourceMetrics, errors } = await reader.collect();
  expect(errors).toEqual([]);
  const points = resourceMetrics.scopeMetrics
    .filter(({ scope }) => scope.name === "capybara.kernel")
    .flatMap(({ metrics: list }) => list)
    .filter((metric) => metric.descriptor.name === "capybara.extension.effects.parked")
    .flatMap(
      (metric) => metric.dataPoints as { attributes: Record<string, unknown>; value: unknown }[],
    );
  const point = points.find((p) => p.attributes.reason === reason);
  return typeof point?.value === "number" ? point.value : 0;
}
const FOREIGN = "fake-push";
const RELAY = "extension-handoff-relay";
const BODY = "Private inbox body that must never leave the handoff";
const source = (plugin = PLUGIN) => sql.table(handoffTable(plugin));

let pgc: TestContainer;
let rd: TestContainer;
let a: TestKernel;
let b: TestKernel;
let raw: ReturnType<typeof createDb>;
let db: KernelSchemaDb;
let root: Req;
let accountId: string;
let orgId: string;
let otherOrgId: string;

beforeAll(async () => {
  expect(metrics.setGlobalMeterProvider(meterProvider)).toBe(true);
  [pgc, rd] = await Promise.all([startTestPostgres(), startTestRedis()]);
  await registerTestExtensionNames([PLUGIN, FOREIGN]);
  const config = await prepareRlsTestConfig(
    runConfig(
      { pg: pgc.url, redis: rd.url },
      {
        db: { url: pgc.url, poolMax: 5, rls: "enforce" },
        roles: ["api", "worker"],
        extensions: [fakeExtensionEntry(PLUGIN), fakeExtensionEntry(FOREIGN)],
      },
    ),
  );
  const opts: TestKernelOptions = {
    overrides: [
      {
        provide: OUTBOX_DISPATCH_FAILS,
        // the login repairs the relay owes stay owed: these cases move handoff tables themselves
        useValue: (queue: string) => queue === PUSH_QUEUE || queue === EXTENSION_DB_RECONCILE_QUEUE,
      },
    ],
  };
  a = await startKernel(config, opts);
  a.app.get(LockedIntervalScheduler).stop(RELAY);
  a.app.get(LockedIntervalScheduler).stop(OUTBOX_RELAY_JOB);
  b = await startKernel(config, opts);
  b.app.get(LockedIntervalScheduler).stop(RELAY);
  b.app.get(LockedIntervalScheduler).stop(OUTBOX_RELAY_JOB);
  raw = createDb(pgc.url, 3);
  db = kernelDb(raw);
  accountId = (
    await accountsFor(db).createLocal({
      login: "root",
      displayName: "Root",
      password: PW,
      superAdmin: true,
    })
  ).id;
  root = await session(a, "root");
});

beforeEach(async () => {
  await sql`truncate ${source()}, ${source(FOREIGN)}`.execute(raw);
  await db.deleteFrom("outbox").where("job_name", "=", EXTENSION_EFFECT_REDRIVE_JOB).execute();
  orgId = await createOrg(root, `Source ${randomUUID()}`);
  otherOrgId = await createOrg(root, `Other ${randomUUID()}`);
  await setEnabled(true);
});

it("gives the disposable extension login append-only access to the canonical handoff", async () => {
  const writer = createDb(await testExtensionDbUrl(pgc.url, PLUGIN), 1);
  try {
    const id = randomUUID();
    await sql`insert into ${source()} (id, envelope) values (${id}, '{}'::jsonb)`.execute(writer);
    await expect(sql`select id from ${source()}`.execute(writer)).rejects.toMatchObject({
      code: "42501",
    });
    expect((await sql`select id from ${source()} where id = ${id}`.execute(raw)).rows).toEqual([
      { id },
    ]);
  } finally {
    await writer.destroy();
  }
});

afterAll(async () => {
  await meterProvider.shutdown();
  metrics.disable();
  await Promise.all([a?.close(), b?.close()]);
  await raw?.destroy();
  await Promise.all([pgc?.stop(), rd?.stop()]);
});

async function setEnabled(enabled: boolean) {
  const response = await root({
    method: "PUT",
    url: `/api/v1/orgs/${orgId}/extensions/${PLUGIN}`,
    payload: { enabled },
  });
  expect(response.statusCode, response.body).toBe(200);
}

interface HandoffRow {
  id: string;
  envelope: ExtensionEffectEnvelope;
  attempts: number;
  next_attempt_at: Date;
  last_error: string | null;
  parked_at: Date | null;
}

const handoffs = async (plugin = PLUGIN) =>
  (await sql<HandoffRow>`select * from ${source(plugin)} order by id`.execute(raw)).rows;
const redrives = () =>
  db
    .selectFrom("outbox")
    .selectAll()
    .where("job_name", "=", EXTENSION_EFFECT_REDRIVE_JOB)
    .execute();
const receipts = () =>
  db.selectFrom("extension_effect_receipts").selectAll().where("org_id", "=", orgId).execute();
const visibleItems = () =>
  db
    .selectFrom("inbox_items")
    .select(["org_id", "title"])
    .where("org_id", "in", [orgId, otherOrgId])
    .execute();
const fanouts = () =>
  db
    .selectFrom("outbox")
    .select("id")
    .where("job_name", "=", "push-fanout")
    .where("org_id", "=", orgId)
    .execute();

async function tick(replica: TestKernel) {
  expect(await replica.app.get(ScheduledRuns).runNow(RELAY)).toBe(true);
}

async function stageInTransaction(key: string, beforeCommit?: () => Promise<void>) {
  const probe = fakeTriggerSourceProbe();
  if (!probe.effects || !probe.inbox) throw new Error("Missing extension fixture context");
  const { effects, inbox } = probe;
  await expect(
    effects.db.transaction().execute(async (tx) => {
      const staged = await inbox.post(
        { orgId, accountId, kind: "item.assigned", title: "Staged inbox item", body: BODY },
        { idempotencyKey: key, tx },
      );
      await beforeCommit?.();
      return staged;
    }),
  ).resolves.toEqual({ status: "staged", idempotencyKey: key });
}

async function stage(key = "inbox-key"): Promise<HandoffRow> {
  await stageInTransaction(key);
  const row = (await handoffs()).find((value) => value.envelope.body.key === key);
  if (!row) throw new Error("Missing staged handoff row");
  return row;
}

async function retry(id: string) {
  const response = await root({ method: "POST", url: `/api/v1/admin/outbox/dead/${id}/retry` });
  expect(response.statusCode, response.body).toBe(200);
  expect(response.json()).toEqual({ outcome: "retried" });
}

function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

it("allows only one replica to claim a plugin while the ticks overlap", async () => {
  await stage();
  const reachedVerify = gate();
  const releaseVerify = gate();
  const effects = a.app.get(ExtensionEffects);
  const verify = effects.verify.bind(effects);
  const spy = vi.spyOn(effects, "verify").mockImplementationOnce(async (...args) => {
    reachedVerify.resolve();
    await releaseVerify.promise;
    return verify(...args);
  });
  const first = tick(a);
  try {
    await Promise.race([reachedVerify.promise, first]);
    await tick(b);
    expect(await handoffs()).toHaveLength(1);
    expect(await visibleItems()).toEqual([]);
  } finally {
    releaseVerify.resolve();
    await first;
    spy.mockRestore();
  }
  expect(await handoffs()).toEqual([]);
  expect(await receipts()).toHaveLength(1);
  expect(await visibleItems()).toEqual([{ org_id: orgId, title: "Staged inbox item" }]);
  expect(await fanouts()).toHaveLength(1);
});

it("replays after the kernel commits delivery and the handoff acknowledgement fails", async () => {
  await stage();
  await sql`create function public.fail_test_handoff_delete() returns trigger language plpgsql as $$
    begin raise exception 'forced handoff settlement failure'; end;
  $$`.execute(raw);
  await sql`create trigger fail_test_delete before delete on ${source()}
    for each row execute function public.fail_test_handoff_delete()`.execute(raw);
  try {
    await tick(a);
    expect(await handoffs()).toHaveLength(1);
    expect(await receipts()).toHaveLength(1);
    expect(await visibleItems()).toEqual([{ org_id: orgId, title: "Staged inbox item" }]);
  } finally {
    await sql`drop trigger fail_test_delete on ${source()}`.execute(raw);
    await sql`drop function public.fail_test_handoff_delete()`.execute(raw);
  }
  await tick(b);
  expect(await handoffs()).toEqual([]);
  expect(await receipts()).toHaveLength(1);
  expect(await visibleItems()).toHaveLength(1);
  expect(await fanouts()).toHaveLength(1);
});

it("parks only metadata for altered and foreign handoffs without granting an org scope", async () => {
  const { id, envelope } = await stage();
  const foreignId = randomUUID();
  await sql`insert into ${source(FOREIGN)} (id, envelope)
    values (${foreignId}, ${JSON.stringify(envelope)}::jsonb)`.execute(raw);
  await sql`update ${source()}
    set envelope = jsonb_set(envelope, '{body,orgId}', to_jsonb(${otherOrgId}::text))
    where id = ${id}`.execute(raw);
  await tick(b);
  expect(await visibleItems()).toEqual([]);
  expect(await receipts()).toEqual([]);
  expect(await handoffs()).toEqual([]);
  expect(await handoffs(FOREIGN)).toEqual([]);
  const dead = await redrives();
  expect(dead).toHaveLength(2);
  for (const [plugin, rowId, error] of [
    [PLUGIN, id, /^signature_invalid: .+/],
    [FOREIGN, foreignId, /^scope_mismatch: .+/],
  ] as const) {
    const row = dead.find(({ data }) => (data as { rowId?: string }).rowId === rowId);
    expect(row).toMatchObject({ org_id: null, dead_at: expect.any(Date) });
    expect(row?.last_error).toMatch(error);
    expect(row?.data).toEqual({
      plugin,
      rowId,
      hash: expect.stringMatching(/^[a-f0-9]{64}$/),
      size: expect.any(Number),
    });
  }
  expect(JSON.stringify(dead)).not.toContain(BODY);
});

async function expectRetry(id: string, code: RegExp) {
  expect(await visibleItems()).toEqual([]);
  expect(await receipts()).toEqual([]);
  expect(await redrives()).toEqual([]);
  const [remaining] = await handoffs();
  expect(remaining).toMatchObject({ id, attempts: 1, parked_at: null });
  expect(remaining?.last_error).toMatch(code);
  expect(remaining?.last_error).not.toContain(BODY);
}

it("keeps current work owed when its plugin is disabled after staging", async () => {
  const { id } = await stage();
  await setEnabled(false);
  await tick(b);
  await expectRetry(id, /^org_disabled: .+/);
});

it("rechecks inbox permission after staging", async () => {
  const { id } = await stage();
  const instance = b.app.get(ExtensionRegistry).current(PLUGIN);
  if (!instance?.permissions.permissions.inbox)
    throw new Error("Missing extension permission fixture");
  const { permissions } = instance.permissions;
  delete permissions.inbox;
  try {
    await tick(b);
  } finally {
    permissions.inbox = true;
  }
  await expectRetry(id, /^\w*permission\w*: .+/);
});

async function parkAtLimit() {
  const { id } = await stage();
  await setEnabled(false);
  await sql`update ${source()} set attempts = 19 where id = ${id}`.execute(raw);
  await tick(b);
  expect(await visibleItems()).toEqual([]);
  expect(await receipts()).toEqual([]);
  const [pending] = await handoffs();
  expect(pending).toMatchObject({ id, parked_at: expect.any(Date) });
  const dead = await redrives();
  expect(dead).toHaveLength(1);
  const [row] = dead;
  if (!row) throw new Error("Expected a dead-letter redrive row");
  expect(row).toMatchObject({ org_id: orgId, dead_at: expect.any(Date), attempts: 20 });
  expect(row.data).toEqual({
    plugin: PLUGIN,
    rowId: id,
    hash: expect.stringMatching(/^[a-f0-9]{64}$/),
    size: expect.any(Number),
  });
  expect(row.last_error).toMatch(/^[\w.]+: .+/);
  expect(JSON.stringify(row)).not.toContain(BODY);
  return row.id;
}

it("parks attempt 20 and redrives the retained handoff through the super admin route", async () => {
  const redriveId = await parkAtLimit();
  await setEnabled(true);
  await tick(a);
  expect(await visibleItems()).toEqual([]);
  await retry(redriveId);
  await tick(a);
  expect(await visibleItems()).toEqual([{ org_id: orgId, title: "Staged inbox item" }]);
  expect(await receipts()).toHaveLength(1);
  expect(await handoffs()).toEqual([]);
  expect(await redrives()).toEqual([]);
});

it("refuses admin redrive when its outbox org differs from the verified handoff org", async () => {
  const redriveId = await parkAtLimit();
  await setEnabled(true);
  await db.updateTable("outbox").set({ org_id: otherOrgId }).where("id", "=", redriveId).execute();
  await retry(redriveId);
  await tick(a);
  expect(await visibleItems()).toEqual([]);
  expect(await receipts()).toEqual([]);
  expect(await handoffs()).toMatchObject([{ parked_at: expect.any(Date) }]);
  expect(await redrives()).toMatchObject([{ id: redriveId, org_id: otherOrgId }]);
  expect((await redrives())[0]?.last_error).toMatch(/^scope_mismatch: .+/);
});

it("retains a signing key through another replica's staging commit and delivery", async () => {
  const keys = a.app.get(ExtensionEffectKeys);
  const { active: oldKey } = await b.app.get(ExtensionEffectKeys).forSigning();
  const staged = gate();
  const commit = gate();
  const transaction = stageInTransaction("key-retirement", async () => {
    staged.resolve();
    await commit.promise;
  });
  let rotated: string;
  try {
    await Promise.race([staged.promise, transaction]);
    expect(await handoffs()).toEqual([]);
    rotated = (await keys.rotate()).active;
    expect(rotated).not.toBe(oldKey);
    await keys.retireUnused();
    expect(Object.hasOwn((await keys.forVerification()).keys, oldKey)).toBe(true);
  } finally {
    commit.resolve();
    await transaction;
  }

  expect(await handoffs()).toMatchObject([{ envelope: { keyId: oldKey } }]);
  await keys.retireUnused();
  expect(Object.hasOwn((await keys.forVerification()).keys, oldKey)).toBe(true);
  await tick(a);
  expect(await handoffs()).toEqual([]);
  expect(await visibleItems()).toHaveLength(1);
  await keys.retireUnused();
  expect(Object.keys((await keys.forVerification()).keys)).toEqual([rotated]);
});

it("records terminal cancellations for staged and queued effects when their org is deleted", async () => {
  const { envelope } = await stage();
  const { effects } = fakeTriggerSourceProbe();
  if (!effects) throw new Error("Missing extension fixture context");
  await effects.outbox.add(
    {
      kind: "queue",
      queue: "durable-test",
      orgId,
      data: { title: BODY },
      runAt: new Date(Date.now() + 60_000).toISOString(),
    },
    { idempotencyKey: "cancel-queued" },
  );
  const { job_id: jobId } = await db
    .selectFrom("outbox")
    .select("job_id")
    .where("org_id", "=", orgId)
    .where("job_name", "=", EXTENSION_QUEUE_EFFECT_JOB)
    .executeTakeFirstOrThrow();

  const response = await root({ method: "DELETE", url: `/api/v1/orgs/${orgId}` });
  expect(response.statusCode, response.body).toBe(204);
  const cancellations = () =>
    db
      .selectFrom("extension_effect_cancellations")
      .selectAll()
      .where("plugin", "=", PLUGIN)
      .execute();
  expect(await cancellations()).toMatchObject([
    { id: jobId, plugin: PLUGIN, reason: "organization_deleted" },
  ]);
  expect(await db.selectFrom("outbox").select("id").where("job_id", "=", jobId).execute()).toEqual(
    [],
  );
  await tick(b);
  expect(await handoffs()).toEqual([]);
  expect(await visibleItems()).toEqual([]);
  expect(await redrives()).toEqual([]);
  const terminal = await cancellations();
  expect(terminal).toHaveLength(2);
  expect(terminal).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ id: jobId, reason: "organization_deleted" }),
      expect.objectContaining({
        id: expect.stringMatching(/^[a-f0-9]{64}$/),
        reason: "organization_deleted",
      }),
    ]),
  );
  expect(JSON.stringify(terminal)).not.toContain(envelope.body.orgId);
  expect(JSON.stringify(terminal)).not.toContain(BODY);
});

it("keeps scanning owed effects on a replica where the extension was unloaded", async () => {
  const { id } = await stage();
  const schema = pluginSchemaName(PLUGIN);
  const recorded = await db
    .selectFrom("extension_handoff_tables")
    .select(["handoff_oid", "handoff_owner"])
    .where("schema_name", "=", schema)
    .executeTakeFirstOrThrow();
  // Simulate a table created by an older replica without an inventory record.
  await db.deleteFrom("extension_handoff_tables").where("schema_name", "=", schema).execute();
  const host = b.app.get(ExtensionHost);
  expect(await host.unload(PLUGIN)).toContain(PLUGIN);
  try {
    await tick(b);
    // The relay claims only from the relation the reconcile recorded: none yet, so nothing
    expect(await handoffs()).toContainEqual(expect.objectContaining({ id, attempts: 0 }));
    // what the reconcile records again (it is owed now)
    await db
      .updateTable("extension_handoff_tables")
      .set({ handoff_oid: recorded.handoff_oid, handoff_owner: recorded.handoff_owner })
      .where("schema_name", "=", schema)
      .execute();
    await tick(b);
    expect(await handoffs()).toContainEqual(
      expect.objectContaining({
        id,
        attempts: 1,
        last_error: expect.stringContaining("extension_unavailable"),
      }),
    );
  } finally {
    await host.reload(PLUGIN);
  }
  await sql`update ${source()} set next_attempt_at = now() where id = ${id}`.execute(raw);
  await tick(a);
  expect(await handoffs()).toEqual([]);
  expect(await visibleItems()).toHaveLength(1);
});

it("ignores a claimed name whose handoff has never been provisioned", async () => {
  const plugin = "unprovisioned-extension";
  const log = a.app.get(ExtensionEffectRelay).log;
  const warn = vi.spyOn(log, "warn");
  const error = vi.spyOn(log, "error");
  try {
    await db
      .insertInto("extension_name_owners")
      .values({ name: plugin, package_name: plugin })
      .execute();
    await tick(a);
    expect([...warn.mock.calls, ...error.mock.calls]).not.toContainEqual([
      expect.any(String),
      expect.objectContaining({ plugin }),
    ]);
  } finally {
    warn.mockRestore();
    error.mockRestore();
    await db.deleteFrom("extension_name_owners").where("name", "=", plugin).execute();
  }
});

it("reports a missing handoff once across replicas and clears the fault after recovery", async () => {
  const { id, envelope } = await stage();
  const keys = b.app.get(ExtensionEffectKeys);
  await keys.rotate();
  const renamed = "_temporarily_unavailable_handoff";
  const detail = "handoff_missing: The extension handoff table is missing";
  const reports = () =>
    db
      .selectFrom("extension_replica_status")
      .select("detail")
      .where("plugin", "=", PLUGIN)
      .execute();
  const first = vi.spyOn(a.app.get(ExtensionEffectRelay).log, "error");
  const second = vi.spyOn(b.app.get(ExtensionEffectRelay).log, "error");
  await sql`alter table ${source()} rename to ${sql.id(renamed)}`.execute(raw);
  try {
    await tick(a);
    await tick(b);
    await tick(a);
    expect(await reports()).toContainEqual({ detail });
    const faults = [...first.mock.calls, ...second.mock.calls].filter(
      ([message]) => message === "Extension handoff health fault",
    );
    expect(faults).toHaveLength(1);
    await keys.retireUnused();
    expect((await keys.forVerification()).keys[envelope.keyId]).toBeDefined();
  } finally {
    first.mockRestore();
    second.mockRestore();
    const survivor = sql.table(`${pluginSchemaName(PLUGIN)}.${renamed}`);
    await sql`alter table ${survivor} rename to ${sql.id(EXTENSION_EFFECT_HANDOFF)}`.execute(raw);
  }
  expect((await handoffs()).map((row) => row.id)).toEqual([id]);
  await tick(b);
  expect(await reports()).not.toContainEqual({ detail });
  expect(await handoffs()).toEqual([]);
  expect(await visibleItems()).toHaveLength(1);
});

/*
 * The apply checks the revision's current grant (#1519): a staged effect passed its request-time
 * check, but a key the super admin revokes between staging and the commit stops it at apply. It is
 * cancelled (`permission_revoked`, a terminal record) and never retried; an effect whose key is
 * still served is delivered as usual. These revoke only trigger types (the other cases here stage
 * inbox posts), so they come last.
 */

const triggerEvent = (type: string, dedupeKey: string): TriggerEvent => ({
  orgId,
  type,
  subject: { kind: "item", id: dedupeKey, title: `Item ${dedupeKey}` },
  facts: {},
  summary: `Item ${dedupeKey} changed.`,
  dedupeKey,
});
const triggerEvents = () =>
  db
    .selectFrom("trigger_events")
    .select(["type", "dedupe_key"])
    .where("org_id", "=", orgId)
    .execute();
const revokedCancellations = () =>
  db
    .selectFrom("extension_effect_cancellations")
    .select(["id", "reason"])
    .where("plugin", "=", PLUGIN)
    .where("reason", "=", "permission_revoked")
    .execute();

/** Revokes `key` of the fixture's live grant and makes both replicas' leases see it now. */
async function revokeKey(key: string): Promise<void> {
  const grant = await db
    .selectFrom("extension_revision_grants")
    .select(["version", "sha512"])
    .where("plugin", "=", PLUGIN)
    .where("state", "in", ["approved", "partially_revoked"])
    .executeTakeFirstOrThrow();
  await a.app
    .get(ExtensionRevocations)
    .revokeKeys({ plugin: PLUGIN, version: grant.version, sha512: grant.sha512 }, [key], {
      accountId: null,
    });
  for (const replica of [a, b]) {
    const host = replica.app.get(ExtensionHost) as unknown as {
      revisionLeases: { fence: (plugin?: string) => Promise<void> };
    };
    await host.revisionLeases.fence(PLUGIN);
  }
}

/** The settled outcome of one staged trigger revoked before its commit and one served post. */
async function expectRevokedTriggerCancelled(key: string, before: number) {
  // the revoked type never ran; the inbox item still served was delivered
  expect(await triggerEvents()).toEqual([]);
  expect(await visibleItems()).toEqual([{ org_id: orgId, title: "Staged inbox item" }]);
  // a terminal record and no retry: the handoff is settled and nothing is parked for a redrive
  const cancelled = await revokedCancellations();
  expect(cancelled).toHaveLength(before + 1);
  expect(cancelled).toContainEqual({
    id: effectHash([orgId, PLUGIN, "trigger", key]),
    reason: "permission_revoked",
  });
  expect(await handoffs()).toEqual([]);
  expect(await redrives()).toEqual([]);
  expect((await receipts()).map((row) => row.kind)).toEqual(["inbox.post"]);
  // a later pass finds nothing owed
  await tick(a);
  expect(await triggerEvents()).toEqual([]);
  expect(await revokedCancellations()).toHaveLength(before + 1);
}

it("cancels an in-process staged effect whose key is revoked before the commit", async () => {
  const { effects, inbox } = fakeTriggerSourceProbe();
  if (!effects || !inbox) throw new Error("Missing extension fixture context");
  const before = (await revokedCancellations()).length;
  await effects.db.transaction().execute(async (tx) => {
    // both pass their request-time checks: every key is served while staging
    await expect(
      effects.triggers.emit(triggerEvent("item.created", "revoked"), {
        idempotencyKey: "revoked",
        tx,
      }),
    ).resolves.toEqual({ status: "staged", idempotencyKey: "revoked" });
    await inbox.post(
      { orgId, accountId, kind: "item.assigned", title: "Staged inbox item" },
      { idempotencyKey: "served", tx },
    );
    // the super admin revokes the trigger type before the extension's transaction commits
    await revokeKey("permissions.triggers:item.created");
  });
  expect(await handoffs()).toHaveLength(2);
  await tick(b);
  await expectRevokedTriggerCancelled("revoked", before);
});

it("cancels an effect staged through the isolated broker whose key is revoked before the commit", async () => {
  const { effects } = fakeTriggerSourceProbe();
  if (!effects) throw new Error("Missing extension fixture context");
  const instance = a.app.get(ExtensionRegistry).current(PLUGIN);
  if (!instance) throw new Error("The extension fixture is not loaded");
  // the isolated tier's path: the child asks the broker to stage (outbox.stage: the direct form's
  // checks, then a signed envelope) and appends the envelope in its own transaction
  const broker = createIsolatedBroker({
    ctx: (instance as unknown as { ctx: KernelExtensionContext }).ctx,
    plugin: PLUGIN,
    effects: () => a.app.get(ExtensionEffects),
    keys: () => a.app.get(ExtensionEffectKeys),
    current: () => true,
    network: async () => false,
  });
  const invocation: Invocation = { mode: "org", orgId };
  const stageThroughBroker = async (tx: unknown, effect: unknown, key: string) => {
    const envelope = await broker(
      "broker.outbox.stage",
      [effect, key],
      invocation,
      new AbortController().signal,
    );
    await appendEffect(tx as Kysely<unknown>, PLUGIN, envelope as ExtensionEffectEnvelope);
  };
  const before = (await revokedCancellations()).length;
  await effects.db.transaction().execute(async (tx) => {
    await stageThroughBroker(
      tx,
      { kind: "trigger", data: triggerEvent("item.updated", "isolated") },
      "isolated",
    );
    await stageThroughBroker(
      tx,
      {
        kind: "inbox.post",
        data: { orgId, accountId, kind: "item.assigned", title: "Staged inbox item" },
      },
      "isolated-served",
    );
    await revokeKey("permissions.triggers:item.updated");
  });
  expect(await handoffs()).toHaveLength(2);
  await tick(b);
  await expectRevokedTriggerCancelled("isolated", before);
});

/** Makes both replicas' leases answer `unconfirmed` for owed effects until restored. */
function grantUnconfirmed() {
  const spies = [a, b].map((replica) => {
    const instance = replica.app.get(ExtensionRegistry).current(PLUGIN);
    if (!instance) throw new Error("The extension fixture is not loaded");
    return vi.spyOn(instance, "owedEffectGrant").mockResolvedValue("unconfirmed");
  });
  return () => {
    for (const spy of spies) spy.mockRestore();
  };
}

/** Points both relays' clocks `ms` past the real time (the unconfirmed limit's test clock). */
function clockAhead(ms: number) {
  const relays = [a, b].map((replica) => replica.app.get(ExtensionEffectRelay));
  for (const relay of relays) relay.now = () => Date.now() + ms;
  return () => {
    for (const relay of relays) relay.now = () => Date.now();
  };
}

const due = (id: string) =>
  sql`update ${source()} set next_attempt_at = now() where id = ${id}`.execute(raw);

it("retries an owed effect while the grant cannot be confirmed without spending attempts, then delivers it", async () => {
  const { id } = await stage();
  const before = (await revokedCancellations()).length;
  // the grant read fails now (as an epoch outage would): refused as at request time, kept owed
  const restore = grantUnconfirmed();
  try {
    // far more passes than the attempts an effect has, none of them spent
    for (let pass = 0; pass < LAST_RETRY_FOR_TEST + 2; pass++) {
      await tick(pass % 2 === 0 ? b : a);
      expect(await handoffs()).toMatchObject([
        {
          id,
          attempts: 0,
          parked_at: null,
          last_error: expect.stringMatching(/^grant_unconfirmed: .+/),
        },
      ]);
      await due(id);
    }
  } finally {
    restore();
  }
  expect(await visibleItems()).toEqual([]);
  expect(await receipts()).toEqual([]);
  expect(await redrives()).toEqual([]);
  expect(await revokedCancellations()).toHaveLength(before);
  await tick(a);
  expect(await handoffs()).toEqual([]);
  expect(await visibleItems()).toEqual([{ org_id: orgId, title: "Staged inbox item" }]);
});

it("parks an effect whose grant stays unconfirmed 24 h after staging, counted apart", async () => {
  const { id } = await stage();
  const restore = grantUnconfirmed();
  const errors = vi.spyOn(b.app.get(ExtensionEffectRelay).log, "error");
  const parkedBefore = await parkedCount("grant_unconfirmed");
  try {
    // just inside the limit: still retried
    const inside = clockAhead(UNCONFIRMED_LIMIT_MS - 60_000);
    try {
      await tick(b);
    } finally {
      inside();
    }
    expect(await handoffs()).toMatchObject([{ id, attempts: 0, parked_at: null }]);
    expect(await redrives()).toEqual([]);
    // past the limit: parked like an exhausted effect, its reason kept
    await due(id);
    const past = clockAhead(UNCONFIRMED_LIMIT_MS + 60_000);
    try {
      await tick(b);
    } finally {
      past();
    }
  } finally {
    restore();
  }
  // the spy's calls go with mockRestore: read them first
  const logged = [...errors.mock.calls];
  errors.mockRestore();
  expect(await handoffs()).toMatchObject([{ id, parked_at: expect.any(Date) }]);
  const [dead] = await redrives();
  expect(dead).toMatchObject({ org_id: orgId, dead_at: expect.any(Date) });
  expect(dead?.last_error).toMatch(/^grant_unconfirmed: .+/);
  expect(logged).toContainEqual([
    "Extension effect parked: its grant stayed unconfirmed",
    { plugin: PLUGIN, code: "grant_unconfirmed" },
  ]);
  expect(await parkedCount("grant_unconfirmed")).toBe(parkedBefore + 1);
  expect(await visibleItems()).toEqual([]);
});

// It revokes the inbox, which every case above stages: it stays last.
it("never applies a cancelled effect whose handoff is retried after the grant serves it again", async () => {
  const before = (await revokedCancellations()).length;
  await stageInTransaction("crash", () => revokeKey(INBOX_KEY));
  // the relay stops after the kernel commits the cancellation, before it settles the handoff
  await sql`create function public.fail_test_handoff_delete() returns trigger language plpgsql as $$
    begin raise exception 'forced handoff settlement failure'; end;
  $$`.execute(raw);
  await sql`create trigger fail_test_delete before delete on ${source()}
    for each row execute function public.fail_test_handoff_delete()`.execute(raw);
  try {
    await tick(a);
  } finally {
    await sql`drop trigger fail_test_delete on ${source()}`.execute(raw);
    await sql`drop function public.fail_test_handoff_delete()`.execute(raw);
  }
  const [left] = await handoffs();
  expect(left).toBeDefined();
  expect(await revokedCancellations()).toHaveLength(before + 1);
  // the grant serves the key again by the retry
  const served = [a, b].map((replica) => {
    const instance = replica.app.get(ExtensionRegistry).current(PLUGIN);
    if (!instance) throw new Error("The extension fixture is not loaded");
    return vi.spyOn(instance, "owedEffectGrant").mockResolvedValue("served");
  });
  try {
    if (left) await due(left.id);
    await tick(b);
  } finally {
    for (const spy of served) spy.mockRestore();
  }
  // terminal: settled without being applied
  expect(await visibleItems()).toEqual([]);
  expect(await receipts()).toEqual([]);
  expect(await handoffs()).toEqual([]);
  expect(await redrives()).toEqual([]);
  expect(await revokedCancellations()).toHaveLength(before + 1);
});
