import { createHash, randomUUID } from "node:crypto";
import type { DeviceProvider } from "@capybara-hq/plugin-sdk";
import { DEFAULT_SANDBOX_ROOTS, deviceExecTag } from "@capybara-hq/plugin-sdk";
import { startTestPostgres, startTestRedis, type TestContainer } from "@capybara-hq/testing";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { KernelConfigSchema } from "../../src/config/schema.js";
import { SettingsService } from "../../src/identity/settings.js";
import { KernelConfigService } from "../../src/infra/config/kernel-config.service.js";
import { KernelDb } from "../../src/infra/database/kernel-db.js";
import { asPlatform, withOrgScope } from "../../src/infra/database/org-scope.js";
import { TransactionHost } from "../../src/infra/database/transaction-host.js";
import { OutboxDispatcher } from "../../src/infra/outbox/outbox.dispatcher.js";
import { OutboxService } from "../../src/infra/outbox/outbox.service.js";
import { createLogger } from "../../src/log.js";
import { OrgLock } from "../../src/orgs/org-lock.js";
import { OrgSettingsService } from "../../src/orgs/settings.service.js";
import { SandboxOperationAuthority } from "../../src/sandbox/operation-authority.js";
import { PermissionCeilingWrites } from "../../src/sandbox/permission-ceiling-writes.js";
import {
  PermissionConfigPublication,
  parsePermissionConfigProjection,
  permissionConfigFingerprint,
  permissionConfigProjection,
} from "../../src/sandbox/permission-config-publication.js";
import { PermissionFacts } from "../../src/sandbox/permission-facts.js";
import { DeviceProviders } from "../../src/sandbox/providers.js";
import { SandboxService } from "../../src/sandbox/sandbox.service.js";
import type { NetworkApplyJob } from "../../src/sandbox/service-network-jobs.js";
import { seedCloudInstance } from "../helpers/installed-evidence.js";
import {
  buildKernel,
  prepareRlsTestConfig,
  startKernel,
  type TestKernel,
} from "../helpers/runs.js";
import { authorityCases } from "../migrations/fixtures/device-authority.js";
import { activeV4, conversions } from "../migrations/fixtures/device-public-network.js";
import { migrateThrough } from "../migrations/migrate-through.js";

let pgc: TestContainer, rd: TestContainer, a: TestKernel, b: TestKernel, db: KernelDb;
const log = createLogger("error", { write: () => {} });
const cfg = (hosts = ["a.example"]) =>
  KernelConfigSchema.parse({
    db: { url: pgc.url, rls: "enforce" },
    redis: { url: rd.url },
    masterKey: Buffer.alloc(32, 4).toString("base64"),
    roles: ["api"],
    http: { port: 0 },
    log: { level: "error" },
    marketplaces: { official: { enabled: false } },
    devices: { network: { mode: "allowlist", hosts } },
  });
const pub = (replica: TestKernel) => replica.app.get(PermissionConfigPublication);
const hashA = () => permissionConfigFingerprint(cfg());
const hashB = () => permissionConfigFingerprint(cfg(["b.example"]));
const activation = () => ({
  activation: { expectedActiveHash: hashA() },
  startup: { signal: new AbortController().signal, remainingMs: () => 30_000 },
});
const state = () =>
  asPlatform("read the deployment-wide activation test snapshot", async () => ({
    stage: await db.selectFrom("permission_config_stage").selectAll().execute(),
    pg: await db
      .selectFrom("deployment_settings")
      .selectAll()
      .where("key", "in", [
        "devicesNetwork",
        "devicesAllowedProfiles",
        "devicesOutsideSandbox",
        "devicesProjectReach",
      ])
      .orderBy("key")
      .execute(),
    orgs: await db.selectFrom("orgs").select(["id", "settings"]).orderBy("id").execute(),
    audit: await db
      .selectFrom("audit_events")
      .selectAll()
      .where("action", "=", "device.network_published")
      .orderBy("id")
      .execute(),
    publication: await db.selectFrom("permission_config_publication").selectAll().execute(),
    epochs: await db
      .selectFrom("permission_authority_epochs")
      .selectAll()
      .orderBy("kind")
      .orderBy("id")
      .execute(),
    outbox: await db.selectFrom("outbox").selectAll().orderBy("id").execute(),
    roots: await db
      .selectFrom("conversations")
      .select(["id", "org_id", "permission_profile", "permission_consent", "permission_revision"])
      .where("parent_conversation_id", "is", null)
      .orderBy("id")
      .execute(),
    intents: await db
      .selectFrom("sandbox_operation_intents")
      .selectAll()
      .orderBy("operation_id")
      .execute(),
  }));
function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}
beforeAll(async () => {
  [pgc, rd] = await Promise.all([startTestPostgres(), startTestRedis()]);
  await migrateFixture();
  a = await startKernel(cfg(), { env: {}, logger: log });
  b = await startKernel(cfg(["b.example"]), { env: {}, logger: log });
  db = a.app.get(KernelDb);
  // Drop only the after-commit delivery hint; durable rows and admission gates remain real.
  for (const replica of [a, b])
    vi.spyOn(replica.app.get(OutboxDispatcher), "dispatchOwn").mockResolvedValue();
});
beforeEach(async () => {
  await admin.query(`DELETE FROM sandbox_operation_intents; DELETE FROM outbox;
    DELETE FROM conversation_events; DELETE FROM conversations; DELETE FROM device_instances;
    DELETE FROM devices; DELETE FROM orgs; DELETE FROM accounts WHERE id='a';
    DELETE FROM permission_config_stage; DELETE FROM permission_config_publication;
    DELETE FROM permission_authority_epochs;
    DELETE FROM deployment_settings WHERE key IN ('devicesNetwork','devicesAllowedProfiles','devicesOutsideSandbox','devicesProjectReach')`);
  // Restore both local sources. Each test starts with no publication or authority.
  await a.app.get(KernelConfigService).apply(cfg(), async () => {});
  await b.app.get(KernelConfigService).apply(cfg(["b.example"]), async () => {});
});
afterAll(async () => {
  await admin?.end();
  await Promise.all([a?.close(), b?.close()]);
  await Promise.all([pgc?.stop(), rd?.stop()]);
});

let admin: pg.Client;
const legacy = conversions[1];
const digest = (bytes: string) => createHash("sha256").update(bytes).digest("hex");
async function migrateFixture() {
  await migrateThrough(pgc.url, "0285");
  admin = new pg.Client({ connectionString: pgc.url });
  await admin.connect();
  await admin.query("SET search_path TO capybara,public; SET capybara.scope='platform'");
  await admin.query(
    "INSERT INTO permission_config_publication(id,projection,fingerprint) VALUES ('platform',$1,$2)",
    [legacy.input, legacy.v3.hash],
  );
  await admin.query(`INSERT INTO deployment_settings(key,value) VALUES ('devicesNetwork','{"default":"open"}'),
    ('devicesAllowedProfiles','{"value":["request-approval","full-access"]}');
    INSERT INTO orgs(id,slug,name,settings) VALUES ('other','other','Other','{"allowedProfiles":["request-approval","full-access"]}');
    INSERT INTO accounts(id,display_name) VALUES ('a','Alice');
    INSERT INTO devices(id,org_id,owner_kind,owner_account_id,network_hosts) VALUES ('d','other','personal','a','["legacy.example"]');
    INSERT INTO device_instances(org_id,device_id,provider,status) VALUES ('other','d','device-docker','suspended');
    INSERT INTO conversations(id,org_id,account_id,kind,external,device_id,permission_profile,permission_consent)
    VALUES ('c','other','a','external','{}','d','full-access','{"deviceId":"d","scopeRevision":"legacy"}')`);
  // The split-role fixture takes ownership of the existing schema and applies the remaining SQL.
  const runtime = await prepareRlsTestConfig(cfg());
  expect(runtime.db.rls).toBe("enforce");
  for (const table of [...tables].reverse()) {
    // Bootstrap owns unrelated settings such as uiTheme across test cases.
    const filter =
      table === "deployment_settings"
        ? "WHERE key IN ('devicesNetwork','devicesAllowedProfiles')"
        : "";
    await admin.query(
      `CREATE TEMP TABLE saved_${table} AS SELECT * FROM ${table} ${filter}; DELETE FROM ${table} ${filter}`,
    );
  }
}
const tables = [
  "permission_config_publication",
  "permission_config_stage",
  "deployment_settings",
  "orgs",
  "accounts",
  "devices",
  "device_instances",
  "conversations",
];
async function restoreMigration() {
  for (const table of tables)
    await admin.query(`INSERT INTO ${table} SELECT * FROM saved_${table}`);
  const snapshot = await state();
  expect(snapshot.stage).toEqual([
    {
      id: "platform",
      previous_hash: legacy.v3.hash,
      baseline: JSON.parse(legacy.baseline.bytes),
      baseline_hash: legacy.baseline.hash,
    },
  ]);
  expect(snapshot.pg).toContainEqual(
    expect.objectContaining({ key: "devicesNetwork", value: { mode: "allowlist", hosts: [] } }),
  );
  expect(snapshot.orgs[0]?.settings).toMatchObject({ deviceNetwork: { hosts: [] } });
  return snapshot;
}
const startup = () => ({ startup: activation().startup });
function candidate(
  replica: TestKernel,
  network: { mode?: "open" | "allowlist"; hosts?: string[] } = {},
  allowedProfiles?: ("request-approval" | "full-access")[],
) {
  const config = structuredClone(replica.app.get(KernelConfigService).get());
  config.devices.network = network;
  if (allowedProfiles) config.devices.allowedProfiles = allowedProfiles;
  return new PermissionConfigPublication(
    replica.app.get(KernelDb),
    replica.app.get(TransactionHost),
    new KernelConfigService({ config, env: {} }, log),
    replica.app.get(PermissionCeilingWrites),
  );
}
async function rejectMissing() {
  const before = await state();
  const results = await Promise.allSettled([pub(a).initialize(), pub(b).initialize()]);
  expect(results.map((r) => r.status)).toEqual(["rejected", "rejected"]);
  await expect(pub(a).initialize(activation())).rejects.toThrow();
  await expect(pub(b).assertCurrent()).rejects.toThrow();
  expect(await state()).toEqual(before);
}
it.each(authorityCases)("startup refuses missing publication with %s", async (_name, sql) => {
  await admin.query(sql);
  await rejectMissing();
});
it("startup refuses missing publication with non-object org settings", async () => {
  await admin.query(
    "INSERT INTO orgs(id,slug,name,settings) VALUES ('other','other','Other','[]')",
  );
  await rejectMissing();
});
it("startup refuses loss of both publication rows after migration", async () => {
  await restoreMigration();
  await admin.query(
    "DELETE FROM permission_config_stage; DELETE FROM permission_config_publication",
  );
  expect(
    await withOrgScope("unrelated", () => db.selectFrom("devices").select("id").execute()),
  ).toEqual([]);
  await rejectMissing();
});
it("startup serializes two matching fresh replicas without seeding an epoch", async () => {
  const results = await Promise.all([
    candidate(a).initialize(startup()),
    candidate(b).initialize(startup()),
  ]);
  expect(results.map((r) => r.outcome).sort()).toEqual(["initialized", "matching"]);
  expect((await state()).epochs).toEqual([]);
});
it.each([
  "profiles",
  "absent",
  "hash",
  "configured",
  "previous",
  "missing active",
  "changed active",
])("startup rejects staged tampering: %s", async (kind) => {
  await restoreMigration();
  if (kind === "profiles") {
    const narrow = (bytes: string) => bytes.replace(',"full-access"', "");
    const old = narrow(conversions[2].v3.bytes),
      baseline = narrow(conversions[2].baseline.bytes);
    await admin.query("UPDATE permission_config_publication SET projection=$1,fingerprint=$2", [
      old,
      digest(old),
    ]);
    await admin.query(
      "UPDATE permission_config_stage SET previous_hash=$1,baseline=$2,baseline_hash=$3",
      [digest(old), baseline, digest(baseline)],
    );
  }
  if (kind === "profiles" || kind === "absent")
    await admin.query(
      "UPDATE permission_config_stage SET baseline=jsonb_set(baseline,'{allowedProfiles}',$1)",
      [JSON.stringify(["request-approval", "full-access"])],
    );
  if (kind === "configured")
    await admin.query("UPDATE permission_config_stage SET baseline=$1,baseline_hash=$2", [
      activeV4.modeOnly.bytes,
      activeV4.modeOnly.hash,
    ]);
  if (kind === "hash")
    await admin.query("UPDATE permission_config_stage SET baseline_hash=repeat('0',64)");
  if (kind === "previous")
    await admin.query("UPDATE permission_config_stage SET previous_hash=repeat('0',64)");
  if (kind === "missing active") await admin.query("DELETE FROM permission_config_publication");
  if (kind === "changed active")
    await admin.query("UPDATE permission_config_publication SET fingerprint=repeat('0',64)");
  const before = await state();
  expect(parsePermissionConfigProjection(before.stage[0]?.baseline)).toEqual(
    before.stage[0]?.baseline,
  );
  const effects = vi.spyOn(a.app.get(PermissionCeilingWrites), "publishNetworkLocked");
  try {
    await expect(pub(a).initialize(startup())).rejects.toThrow();
    await expect(pub(a).initialize(activation())).rejects.toThrow();
    await expect(pub(a).assertCurrent()).rejects.toThrow();
    expect(effects).not.toHaveBeenCalled();
    expect(await state()).toEqual(before);
  } finally {
    effects.mockRestore();
  }
});
it("startup closes admission and hot publication even with a matching v4 while staged", async () => {
  await restoreMigration();
  await admin.query("UPDATE permission_config_publication SET projection=$1, fingerprint=$2", [
    legacy.baseline.bytes,
    legacy.baseline.hash,
  ]);
  const p = candidate(a);
  const before = await state();
  await expect(p.assertCurrent()).rejects.toThrow();
  const config = cfg();
  config.devices.network = {};
  await expect(p.publish(config, config)).rejects.toThrow();
  expect(await state()).toEqual(before);
});
it("startup rejects a corrupt matching v4 on admission and reload", async () => {
  await pub(a).initialize();
  await admin.query("UPDATE permission_config_publication SET projection=$1", [
    legacy.baseline.bytes,
  ]);
  const before = await state();
  await expect(pub(a).assertCurrent()).rejects.toThrow();
  await expect(pub(a).initialize(activation())).rejects.toThrow();
  await expect(pub(a).publish(cfg(), cfg())).rejects.toThrow();
  expect(await state()).toEqual(before);
});
it("startup rolls back conversion after CAS on outbox failure", async () => {
  const before = await restoreMigration();
  const outbox = a.app.get(OutboxService),
    add = outbox.add.bind(outbox);
  let sawBaseline = false;
  const spy = vi.spyOn(outbox, "add").mockImplementation(async (job) => {
    if (job.name === "sandbox-network-apply") {
      expect(
        (
          await db
            .selectFrom("permission_config_publication")
            .select("fingerprint")
            .executeTakeFirstOrThrow()
        ).fingerprint,
      ).toBe(legacy.baseline.hash);
      sawBaseline = true;
      throw new Error("conversion outbox fault");
    }
    return add(job);
  });
  try {
    await expect(candidate(a).initialize(startup())).rejects.toMatchObject({
      outcome: "rolled-back",
    });
    expect(sawBaseline).toBe(true);
    expect(await state()).toEqual(before);
    await expect(candidate(b).assertCurrent()).rejects.toThrow();
  } finally {
    spy.mockRestore();
  }
  expect((await candidate(b).initialize(startup())).outcome).toBe("matching");
});
function checkConversion(
  before: Awaited<ReturnType<typeof state>>,
  after: Awaited<ReturnType<typeof state>>,
) {
  expect(after.stage).toEqual([]);
  expect(after.publication[0]?.fingerprint).toBe(legacy.baseline.hash);
  expect(after.pg).toEqual(before.pg);
  expect(after.orgs).toEqual(before.orgs);
  expect(after.roots).toMatchObject([
    { permission_consent: null, permission_profile: "request-approval" },
  ]);
  expect(after.epochs.find((row) => row.kind === "platform")?.revision).toBe(1);
  expect(after.audit.length).toBe(before.audit.length + 1);
  expect(after.outbox.filter((job) => job.job_name === "sandbox-network-apply")).toHaveLength(1);
}
it("startup races two replicas on committed migration and rejects a legacy expected hash", async () => {
  const before = await restoreMigration();
  const local = candidate(a, { mode: "open" });
  const [mismatch, match] = await Promise.all([
    local.initialize(startup()),
    candidate(b).initialize(startup()),
  ]);
  expect(mismatch).toEqual({
    outcome: "mismatch",
    activeHash: legacy.baseline.hash,
    candidateHash: activeV4.modeOnly.hash,
  });
  expect(match.outcome).toBe("matching");
  const after = await state();
  checkConversion(before, after);
  await expect(local.assertCurrent()).rejects.toThrow();
  await expect(
    local.initialize({ activation: { expectedActiveHash: legacy.v3.hash } }),
  ).rejects.toThrow(/active=/);
  expect(await state()).toEqual(after);
  await candidate(b).assertCurrent();
});
it("startup replay leaves future orgs closed when every migrated org has an override", async () => {
  const before = await restoreMigration();
  expect(before.orgs).toHaveLength(1);
  expect(before.orgs[0]?.settings).toMatchObject({ deviceNetwork: { hosts: [] } });
  const delegated = cfg();
  delegated.devices.network = {};
  const config = a.app.get(KernelConfigService);
  expect((await candidate(a).initialize(startup())).outcome).toBe("matching");
  checkConversion(before, await state());
  await config.apply(delegated, (old, next) => pub(a).publish(old, next));
  const future = await consent();
  const view = await withOrgScope(future.orgId, () =>
    a.app.get(OrgSettingsService).view(future.orgId, null),
  );
  expect(view.settings).not.toHaveProperty("deviceNetwork");
  expect(view.effectiveNetwork).toEqual({ mode: "allowlist", hosts: [] });
  expect((await future.admit(a)).rules.publicNetwork).toEqual({ allowlist: [] });
  const stable = await state();
  expect((await candidate(b).initialize(startup())).outcome).toBe("matching");
  expect(await state()).toEqual(stable);
});

it("startup commits configured profiles before rejecting a different candidate", async () => {
  const before = await restoreMigration();
  const { v3, baseline } = conversions[2];
  await admin.query("UPDATE permission_config_publication SET projection=$1,fingerprint=$2", [
    v3.bytes,
    v3.hash,
  ]);
  await admin.query(
    "UPDATE permission_config_stage SET previous_hash=$1,baseline=$2,baseline_hash=$3",
    [v3.hash, baseline.bytes, baseline.hash],
  );
  await expect(
    pub(a).initialize({ ...startup(), activation: { expectedActiveHash: v3.hash } }),
  ).rejects.toThrow(/active=/);
  const committed = await state();
  expect(committed.publication[0]?.fingerprint).toBe(baseline.hash);
  expect(committed.stage).toEqual([]);
  expect(committed.pg).toEqual(before.pg);
  expect((await candidate(b, {}, ["request-approval", "full-access"]).initialize()).outcome).toBe(
    "matching",
  );
  expect(await state()).toEqual(committed);
});
// Use the independent fixture connection even inside a startup transaction.
async function unrelatedCommit() {
  await admin.query("begin");
  await admin.query("commit");
}

// Each startup transaction owns a fresh client. Hold only the acknowledgement of
// the compare-and-set we observed, after PostgreSQL has committed it.
function interceptPublicationCommit(
  previous: string,
  next: string,
  onCommit: () => void | Promise<void>,
) {
  let writer: pg.Client | undefined;
  const original = pg.Client.prototype.query;
  return vi.spyOn(pg.Client.prototype, "query").mockImplementation(function (
    this: pg.Client,
    ...args: unknown[]
  ) {
    const result = Reflect.apply(original, this, args);
    const [sql, values] = args;
    if (
      typeof sql === "string" &&
      /^update .*"permission_config_publication" set /i.test(sql) &&
      Array.isArray(values) &&
      values.includes(previous) &&
      values.includes(next)
    )
      writer = this;
    if (sql === "commit" && this === writer)
      return (result as Promise<unknown>).then(async (value) => {
        await onCommit();
        return value;
      });
    return result;
  } as typeof original);
}

it.each([
  ["lost commit acknowledgement", "earlier"],
  ["lost commit acknowledgement", "interleaved"],
  ["before candidate", "none"],
])("startup retries only forward after %s (unrelated commit: %s)", async (phase, interference) => {
  const before = await restoreMigration();
  const abort = new AbortController();
  const spy =
    phase === "lost commit acknowledgement"
      ? interceptPublicationCommit(legacy.v3.hash, legacy.baseline.hash, () => abort.abort())
      : undefined;
  const ceilings = a.app.get(PermissionCeilingWrites),
    lock = ceilings.lock.bind(ceilings);
  let locks = 0;
  const fault = vi.spyOn(ceilings, "lock").mockImplementation(async (...args) => {
    await lock(...args);
    if (phase === "before candidate" && ++locks === 2) throw new Error("between commits");
  });
  const outbox = a.app.get(OutboxService);
  const add = outbox.add.bind(outbox);
  let interleaved = false;
  const effects = vi.spyOn(outbox, "add").mockImplementation(async (job) => {
    if (interference === "interleaved" && job.name === "sandbox-network-apply") {
      await unrelatedCommit();
      interleaved = true;
    }
    return add(job);
  });
  try {
    if (interference === "earlier") await unrelatedCommit();
    const result = candidate(a, { mode: "open" }).initialize({
      startup: { signal: abort.signal, remainingMs: () => 30000 },
      activation: { expectedActiveHash: legacy.baseline.hash },
    });
    if (phase === "before candidate") {
      await expect(result).rejects.toMatchObject({ outcome: "rolled-back" });
      expect(locks).toBe(2);
    } else await expect(result).rejects.toMatchObject({ outcome: "uncertain" });
  } finally {
    spy?.mockRestore();
    fault.mockRestore();
    effects.mockRestore();
  }
  if (interference === "interleaved") expect(interleaved).toBe(true);
  const committed = await state();
  checkConversion(before, committed);
  expect((await candidate(b).initialize(startup())).outcome).toBe("matching");
  expect(await state()).toEqual(committed);
});
it("startup allows only one of two different activations and replays its target", async () => {
  await candidate(a).initialize();
  const options = { ...startup(), activation: { expectedActiveHash: legacy.baseline.hash } };
  const results = await Promise.allSettled([
    pub(a).initialize(options),
    pub(b).initialize(options),
  ]);
  expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
  const after = await state();
  const winner = results[0]?.status === "fulfilled" ? a : b;
  const loser = winner === a ? b : a;
  expect((await pub(winner).initialize(options)).outcome).toBe("already-active");
  await expect(pub(loser).assertCurrent()).rejects.toThrow();
  expect(await state()).toEqual(after);
});

it("startup delivers migration work and replays a lost acknowledgement on a restarted replica", async () => {
  const before = await restoreMigration();
  const config = cfg();
  config.devices.network = {};
  const stat = vi.fn(async () => {});
  await admin.query(`UPDATE devices SET provider='@activation-replay';
    UPDATE device_instances SET provider='@activation-replay',status='running',handle='{"id":"h"}',created_at=now()`);
  const boot = async () => {
    const kernel = await buildKernel(config, { env: {}, logger: log });
    vi.spyOn(kernel.app.get(OutboxDispatcher), "dispatchOwn").mockResolvedValue();
    await kernel.start();
    kernel.app.get(DeviceProviders).register({
      plugin: "@activation-replay",
      version: "1",
      impl: {
        declarations: {
          owner: false,
          privateHosts: false,
          outsideSandbox: false,
          hostServices: false,
          egressAllowlist: true,
        },
        stat,
      } as unknown as DeviceProvider,
    });
    return kernel;
  };
  const installed = () =>
    withOrgScope("other", () =>
      db
        .selectFrom("device_instances")
        .select(["generation", "instance_limits", "status"])
        .where("device_id", "=", "d")
        .executeTakeFirstOrThrow(),
    );
  const deliver = (kernel: TestKernel, job: NetworkApplyJob) =>
    withOrgScope(job.orgId, () => kernel.app.get(SandboxService).reconcileNetwork(job));
  const first = await boot();
  const job: NetworkApplyJob = { orgId: "other", deviceId: "d", level: "platform", epoch: 1 };
  try {
    const after = await state();
    checkConversion(before, after);
    expect(after.outbox.find((j) => j.job_name === "sandbox-network-apply")?.data).toEqual(job);
    await deliver(first, job);
    expect(stat).toHaveBeenCalledTimes(1);
    expect((await installed()).instance_limits).toMatchObject({
      network: { kind: "allowlist", hosts: [] },
    });
  } finally {
    await first.close();
  }
  const stable = await installed();
  const committed = await state();
  const restart = await boot();
  try {
    await deliver(restart, job);
    expect(await installed()).toEqual(stable);
    expect(stat).toHaveBeenCalledTimes(1);
    expect(await state()).toEqual(committed);
  } finally {
    await restart.close();
  }
});

it("startup reload compares the verified old publication against locked PG and org choices", async () => {
  const before = await restoreMigration();
  await candidate(a).initialize();
  const current = cfg();
  current.devices.network = {};
  const service = new KernelConfigService({ config: current, env: {} }, log);
  const changed = vi.fn();
  service.onChange(changed);
  const next = cfg(["a.example"]);
  const reload = (raw: unknown) =>
    service.apply(raw, (old, updated) => pub(a).publish(old, updated));
  // The singleton on A already contains a.example. The durable baseline still delegates both leaves.
  await admin.query(`INSERT INTO orgs(id,slug,name) VALUES ('new','new','New')`);
  const spy = vi.spyOn(a.app.get(PermissionCeilingWrites), "publishNetworkLocked");
  try {
    await reload(next);
    const policies = spy.mock.calls[0]?.[0].policies;
    const empty = { mode: "allowlist", hosts: [] };
    expect(policies?.get("other")).toEqual({ before: empty, after: empty });
    expect(policies?.get("new")).toEqual({
      before: empty,
      after: { mode: "allowlist", hosts: ["a.example"] },
    });
    expect(changed).toHaveBeenCalledTimes(1);
    await pub(b).initialize(activation());
    const stable = await state();
    expect(stable.pg).toEqual(before.pg);
    const prior = service.get();
    await reload({ ...current, log: { level: "debug" } });
    expect(service.get()).toBe(prior);
    expect(service.fieldSource("devices.network.hosts")).toBe("file");
    expect(changed).toHaveBeenCalledTimes(1);
    expect(await state()).toEqual(stable);
  } finally {
    spy.mockRestore();
  }
});

it("concurrent different ordinary initializers establish one winner without overwriting", async () => {
  const results = await Promise.all([pub(a).initialize(), pub(b).initialize()]);
  expect(results.map((r) => r.outcome).sort()).toEqual(["initialized", "mismatch"]);
  const before = await state();
  await Promise.all([pub(a).initialize(), pub(b).initialize()]);
  expect(await state()).toEqual(before);
});

it("B holds authority before duplicate B and competing C enter: one CAS transition", async () => {
  await pub(a).initialize();
  const f = await consent();
  const operationId = await admittedIntent(f);
  const before = await state();
  const held = gate(),
    release = gate();
  const ceilings = b.app.get(PermissionCeilingWrites);
  const original = ceilings.lock.bind(ceilings);
  let locks = 0;
  const spy = vi.spyOn(ceilings, "lock").mockImplementation(async (...args) => {
    await original(...args);
    if (++locks === 2) {
      held.resolve();
      await release.promise;
    }
  });
  const cConfig = cfg(["c.example"]);
  const c = new PermissionConfigPublication(
    db,
    a.app.get(TransactionHost),
    new KernelConfigService({ config: cConfig, env: {} }, log),
    a.app.get(PermissionCeilingWrites),
  );
  const winner = pub(b).initialize(activation());
  const failed = winner.catch((e: unknown) => e);
  try {
    await held.promise;
    const duplicate = pub(b).initialize(activation());
    const competitor = c.initialize(activation()).catch((e: unknown) => e);
    release.resolve();
    expect((await winner).outcome).toBe("activated");
    expect((await duplicate).outcome).toBe("already-active");
    expect(await competitor).toBeInstanceOf(Error);
    const after = await state();
    expect(after.publication[0]?.fingerprint).toBe(hashB());
    expect(
      after.outbox.filter((row) => row.job_id === `sandbox-operation-revoke-${operationId}`),
    ).toHaveLength(1);
    const previous = before.epochs.find((r) => r.kind === "platform")?.revision ?? 0;
    expect(after.epochs.find((r) => r.kind === "platform")?.revision).toBe(previous + 1);
    const stable = await state();
    await pub(b).initialize(activation());
    expect(await state()).toEqual(stable);
  } finally {
    release.resolve();
    await failed;
    spy.mockRestore();
  }
});

async function consent(kind: "instance" | "owner" = "instance") {
  const owner = kind === "owner";
  const provider = owner ? "@activation-owner" : "@activation-dual";
  const accountId = randomUUID(),
    orgId = randomUUID(),
    agentId = randomUUID(),
    conversationId = randomUUID(),
    deviceId = randomUUID();
  await db
    .insertInto("accounts")
    .values({ id: accountId, display_name: "Dual test", email: null })
    .execute();
  await db
    .insertInto("orgs")
    .values({ id: orgId, slug: orgId, name: "Dual test", created_by: accountId })
    .execute();
  return withOrgScope(orgId, async () => {
    await db
      .insertInto("memberships")
      .values({ org_id: orgId, account_id: accountId, role: "owner" })
      .execute();
    await db
      .insertInto("agents")
      .values({
        id: agentId,
        org_id: orgId,
        owner_account_id: accountId,
        visibility: "org",
        current_version: 1,
      })
      .execute();
    await db
      .insertInto("devices")
      .values({
        id: deviceId,
        org_id: orgId,
        owner_kind: "personal",
        owner_account_id: accountId,
        provider,
      })
      .execute();
    await db
      .insertInto("conversations")
      .values({
        id: conversationId,
        org_id: orgId,
        account_id: accountId,
        agent_id: agentId,
        title: null,
        source: "web",
        device_id: deviceId,
      })
      .execute();
    for (const replica of [a, b])
      replica.app.get(DeviceProviders).register({
        plugin: provider,
        version: "test",
        impl: {
          declarations: {
            owner,
            privateHosts: false,
            outsideSandbox: false,
            egressAllowlist: !owner,
            hostServices: false,
          },
          exec() {
            throw new Error("no provider IO");
          },
          stat() {
            throw new Error("no provider IO");
          },
          readFile() {
            throw new Error("no provider IO");
          },
        } as unknown as DeviceProvider,
      });
    // Apply the actual network before admission. Owner instances publish their device-specific workspace.
    const applyDesired = async (replica: TestKernel) => {
      await seedCloudInstance(replica, { orgId, deviceId, provider, version: "test" });
      if (owner) {
        const roots = {
          ...DEFAULT_SANDBOX_ROOTS,
          workspace: `/home/owner/.capybara/workspace/${deviceId}`,
        };
        await db
          .updateTable("device_instances")
          .set({
            handle: JSON.stringify({ id: deviceId, roots }),
            permission_roots: JSON.stringify(roots),
          })
          .where("org_id", "=", orgId)
          .where("device_id", "=", deviceId)
          .execute();
      }
    };
    await applyDesired(a);
    const preview = await a.app.get(PermissionFacts).preview(orgId, accountId, deviceId);
    await db
      .updateTable("conversations")
      .set({
        permission_profile: "full-access",
        // what the profile service stores: the scope confirmed, the identity and the reach covered
        permission_consent: JSON.stringify({
          deviceId,
          ...(preview.owner && { owner: true }),
          scopeRevision: preview.scopeRevision,
          identity: preview.consentIdentity,
          reach: preview.consentReach,
        }),
      })
      .where("id", "=", conversationId)
      .execute();
    const row = () =>
      withOrgScope(orgId, () =>
        db
          .selectFrom("conversations")
          .selectAll()
          .where("id", "=", conversationId)
          .executeTakeFirstOrThrow(),
      );
    const view = (replica: TestKernel) =>
      withOrgScope(orgId, async () =>
        replica.app.get(PermissionFacts).view(orgId, accountId, await row()),
      );
    const ctx = {
      orgId,
      deviceId,
      holderConversationId: conversationId,
      actor: { accountId, conversationId },
    };
    const admit = (replica: TestKernel) =>
      withOrgScope(orgId, async () => {
        await applyDesired(replica);
        return replica.app
          .get(SandboxOperationAuthority)
          .resolve(ctx, "exec", new AbortController().signal);
      });
    return {
      row,
      view,
      admit,
      applyDesired,
      provider,
      owner,
      ctx,
      accountId,
      orgId,
      deviceId,
      conversationId,
      scopeRevision: preview.scopeRevision,
    };
  });
}

it("full-scope-a-b-a-does-not-resurrect-consent", async () => {
  await pub(a).initialize();
  const f = await consent();
  expect((await f.admit(a)).profile).toBe("full-access");
  expect((await pub(b).initialize()).outcome).toBe("mismatch");
  expect((await f.admit(a)).profile).toBe("full-access");
  await pub(b).initialize(activation());
  const afterB = await state();
  await expect(f.admit(a)).rejects.toThrow(/current permission configuration/);
  expect((await f.admit(b)).profile).toBe("approve-for-me");
  expect((await pub(a).initialize()).outcome).toBe("mismatch");
  await expect(pub(a).initialize(activation())).rejects.toThrow(/active=/);
  expect(await state()).toEqual(afterB);
  await pub(a).initialize({ activation: { expectedActiveHash: hashB() } });
  expect((await f.view(a)).profile).toBe("approve-for-me");
  expect((await f.admit(a)).profile).toBe("approve-for-me");
  expect((await f.row()).permission_consent).toBeNull();
  expect((await f.view(a)).scopeRevision).not.toBe(f.scopeRevision);
  const afterA = await state();
  expect(afterA.epochs.find((r) => r.kind === "device" && r.id === f.deviceId)?.full_revision).toBe(
    (afterB.epochs.find((r) => r.kind === "device" && r.id === f.deviceId)?.full_revision ?? 0) + 1,
  );
  await pub(a).initialize({ activation: { expectedActiveHash: hashB() } });
  expect(await state()).toEqual(afterA);
});

async function mixedIntents(full: Awaited<ReturnType<typeof consent>>) {
  return {
    rootConversationId: full.conversationId,
    full: await admittedIntent(full),
    network: await admittedIntent(await consent(), true),
    write: await admittedIntent(await consent(), true, "writeFile"),
    owner: await admittedIntent(await consent("owner")),
  };
}

function assertMixedEffects(
  before: Awaited<ReturnType<typeof state>>,
  after: Awaited<ReturnType<typeof state>>,
  intents: Awaited<ReturnType<typeof mixedIntents>>,
  changesNetwork: boolean,
) {
  const platform = before.epochs.find((row) => row.kind === "platform");
  if (!platform) throw new Error("Missing platform epoch fixture");
  // Both changes remove a.example. Only replacing it with b.example widens coverage.
  const targetIds = before.intents
    .filter((i) => i.operation_id !== intents.owner)
    .map((i) => i.device_id);
  // Both snapshots are ordered by (kind, id). Compare every row, including unchanged epochs.
  expect(after.epochs).toHaveLength(before.epochs.length);
  expect(after.epochs).toEqual(
    before.epochs.map((row) => ({
      ...row,
      revision: row.revision + Number(row === platform),
      full_revision:
        row.full_revision +
        Number(changesNetwork && row.kind === "device" && targetIds.includes(row.id)),
    })),
  );
  const owner = before.intents.find((op) => op.operation_id === intents.owner);
  expect(before.roots.find((row) => row.id === owner?.root_conversation_id)).toMatchObject({
    permission_profile: "full-access",
    permission_consent: { owner: true },
  });
  // Revocation follows admitted reach. Even writeFile carries the removed host on this instance.
  expect(before.intents.find((row) => row.operation_id === intents.write)).toMatchObject({
    method: "writeFile",
    state: "admitted",
    rules: { writeRoots: "instance", publicNetwork: { allowlist: ["a.example"] } },
  });
  const revoked: string[] = [intents.full, intents.network, intents.write];
  for (const row of after.intents) {
    const previous = before.intents.find((entry) => entry.operation_id === row.operation_id);
    expect(previous).toBeDefined();
    if (revoked.includes(row.operation_id))
      expect(row).toEqual({
        ...previous,
        state: "revoked",
        outcome_unknown: false,
        updated_at: row.updated_at,
      });
    else expect(row).toEqual(previous);
  }
  expect(after.intents).toHaveLength(before.intents.length);
  const oldOutboxIds = new Set(before.outbox.map((row) => row.id));
  expect(after.outbox.filter((row) => oldOutboxIds.has(row.id))).toEqual(before.outbox);
  const added = after.outbox.filter((row) => !oldOutboxIds.has(row.id));
  expect(
    added
      .filter((job) => job.job_name === "sandbox-network-apply")
      .map((job) => job.job_id)
      .sort(),
  ).toEqual(
    targetIds.map((id) => `sandbox-network-apply-platform-${platform.revision + 1}-${id}`).sort(),
  );
  const root = before.roots.find((row) => row.id === intents.rootConversationId);
  if (!root) throw new Error("Missing Full root fixture");
  expect(root.permission_profile).toBe("full-access");
  const revision = root.permission_revision + 1;
  // the consent resets (and its recheck is queued) only on the widening
  expect(after.roots).toEqual(
    before.roots.map((row) =>
      row.id === root.id && changesNetwork
        ? {
            ...row,
            permission_profile: "approve-for-me",
            permission_consent: null,
            permission_revision: revision,
          }
        : row,
    ),
  );
  const expectedJobs = [
    ...revoked.map((operationId) => {
      const orgId = before.intents.find((i) => i.operation_id === operationId)?.org_id;
      if (!orgId) throw new Error("Missing intent organization");
      return {
        job_id: `sandbox-operation-revoke-${operationId}`,
        queue: "cap-kernel-maintenance",
        job_name: "sandbox-operation-revoke",
        data: { operationId, orgId },
        org_id: orgId,
      };
    }),
    ...(changesNetwork
      ? [
          {
            job_id: `permission-recheck-${root.id}-${revision}`,
            queue: "cap-kernel-maintenance",
            job_name: "permission-approval-recheck",
            data: { orgId: root.org_id, rootConversationId: root.id, revision },
            org_id: root.org_id,
          },
        ]
      : []),
  ];
  expect(
    added
      .filter((job) => job.job_name !== "sandbox-network-apply")
      .map(({ job_id, queue, job_name, data, org_id }) => ({
        job_id,
        queue,
        job_name,
        data,
        org_id,
      }))
      .sort((a, b) => a.job_id.localeCompare(b.job_id)),
  ).toEqual(expectedJobs.sort((a, b) => a.job_id.localeCompare(b.job_id)));
}

it("mixed-hot-restart-payload-keeps-effective-network", async () => {
  await pub(a).initialize();
  const f = await consent();
  const effects = await mixedIntents(f);
  const beforeMixed = await state();
  const mixed = cfg([]);
  mixed.http.port = 4321;
  const config = a.app.get(KernelConfigService);
  await config.apply(mixed, (before, next) => pub(a).publish(before, next));
  assertMixedEffects(beforeMixed, await state(), effects, false);
  const effective = cfg([]);
  expect(config.get().devices.network.hosts).toEqual([]);
  expect(config.get().http.port).toBe(0);
  expect((await state()).publication[0]).toMatchObject({
    fingerprint: permissionConfigFingerprint(effective),
    projection: permissionConfigProjection(effective),
  });
  // A matching replica admits under the narrower list. B still has its startup list.
  const matching = await startKernel(effective, { env: {}, logger: log });
  try {
    const provider = a.app.get(DeviceProviders).forDevice("@activation-dual");
    if (!provider) throw new Error("Missing test provider");
    matching.app.get(DeviceProviders).register(provider);
    expect((await f.admit(matching)).profile).toBe("full-access");
  } finally {
    await matching.close();
  }
  await expect(f.admit(b)).rejects.toThrow(/current permission configuration/);
  expect((await f.admit(a)).profile).toBe("full-access");
  const before = await state();
  await config.apply({ ...cfg([]), http: { port: 4322 } }, (old, next) =>
    pub(a).publish(old, next),
  );
  expect(await state()).toEqual(before);
  expect((await f.admit(a)).profile).toBe("full-access");
});

it.each(["watch", "activation"])(
  "mixed-watch-explicit-activation-both-orders: %s acquires first",
  async (first) => {
    await pub(a).initialize();
    const f = await consent();
    const effects = await mixedIntents(f);
    const before = await state();
    const loserHeld = gate(),
      loserRelease = gate();
    const held = gate(),
      release = gate();
    const owner = first === "watch" ? a : b;
    const ceilings = owner.app.get(PermissionCeilingWrites);
    const original = ceilings.lock.bind(ceilings);
    let acquired = 0;
    const spy = vi.spyOn(ceilings, "lock").mockImplementation(async (...args) => {
      await original(...args);
      if (++acquired === (first === "watch" ? 1 : 2)) {
        held.resolve();
        await release.promise;
      }
    });
    const loserCeilings = (first === "watch" ? b : a).app.get(PermissionCeilingWrites);
    const originalLoser = loserCeilings.lock.bind(loserCeilings);
    const loserSpy = vi.spyOn(loserCeilings, "lock").mockImplementation(async (...args) => {
      await originalLoser(...args);
      loserHeld.resolve();
      await loserRelease.promise;
    });
    const watch = () =>
      a.app.get(KernelConfigService).apply(cfg([]), (old, next) => pub(a).publish(old, next));
    const activate = () => pub(b).initialize(activation());
    let losing: Promise<unknown> | undefined;
    const winning = first === "watch" ? watch() : activate();
    const firstResult = winning.catch((e: unknown) => e);
    try {
      await held.promise;
      losing = (first === "watch" ? activate() : watch()).catch((e: unknown) => e);
      release.resolve();
      await winning;
      await loserHeld.promise;
      const afterWinner = await state();
      assertMixedEffects(before, afterWinner, effects, first === "activation");
      loserRelease.resolve();
      const loserResult = await losing;
      expect(await state()).toEqual(afterWinner);
      if (first === "watch") {
        expect(loserResult).toBeInstanceOf(Error);
        expect((await f.admit(a)).profile).toBe("full-access");
        await expect(f.admit(b)).rejects.toThrow();
      } else {
        expect((await f.admit(b)).profile).toBe("approve-for-me");
        await expect(f.admit(a)).rejects.toThrow();
      }
      const expected = first === "watch" ? cfg([]) : cfg(["b.example"]);
      expect((await state()).publication[0]).toMatchObject({
        fingerprint: permissionConfigFingerprint(expected),
        projection: permissionConfigProjection(expected),
      });
      expect(a.app.get(KernelConfigService).get().devices.network.hosts).toEqual(
        first === "watch" ? [] : ["a.example"],
      );
    } finally {
      release.resolve();
      loserRelease.resolve();
      await firstResult;
      await losing;
      spy.mockRestore();
      loserSpy.mockRestore();
    }
  },
);

async function admittedIntent(
  f: Awaited<ReturnType<typeof consent>>,
  restricted = false,
  method: "exec" | "writeFile" = "exec",
) {
  return withOrgScope(f.orgId, async () => {
    if (restricted)
      await db
        .updateTable("conversations")
        .set({ permission_profile: "approve-for-me", permission_consent: null })
        .where("id", "=", f.conversationId)
        .execute();
    await f.applyDesired(a);
    const scope = await a.app
      .get(SandboxOperationAuthority)
      .resolve(f.ctx, method, new AbortController().signal);
    expect(scope.rules.publicNetwork).toEqual(f.owner ? "open" : { allowlist: ["a.example"] });
    await db
      .insertInto("sandbox_operation_intents")
      .values({
        operation_id: scope.operationId,
        org_id: f.orgId,
        account_id: f.accountId,
        device_id: f.deviceId,
        root_conversation_id: f.conversationId,
        conversation_id: f.conversationId,
        run_id: null,
        call_id: null,
        ordinal: 0,
        method,
        input_hash: "a".repeat(64),
        tag: deviceExecTag(Date.now(), randomUUID()),
        input: "{}",
        rules: JSON.stringify(scope.rules),
        epochs: JSON.stringify({ platform: 0, org: f.owner ? null : 0, device: 0, root: 0 }),
        provider: f.provider,
        provider_version: "test",
        instance_id: f.deviceId,
        instance_created_at: new Date(),
        deadline: new Date(Date.now() + 30_000),
        retain_until: new Date(Date.now() + 60_000),
        state: "admitted",
        execution_id: randomUUID(),
      })
      .execute();
    return scope.operationId;
  });
}

it.each(["earlier", "interleaved"])(
  "lost COMMIT acknowledgment across replicas preserves exactly one semantic and revoke transition (unrelated commit: %s)",
  async (interference) => {
    await pub(a).initialize();
    const f = await consent();
    const operationId = await admittedIntent(f);
    const abort = new AbortController(),
      committed = gate(),
      ack = gate();
    const spy = interceptPublicationCommit(hashA(), hashB(), () => {
      committed.resolve();
      return ack.promise;
    });
    const ceilings = b.app.get(PermissionCeilingWrites);
    const publish = ceilings.publishNetworkLocked.bind(ceilings);
    let interleaved = false;
    const effects = vi
      .spyOn(ceilings, "publishNetworkLocked")
      .mockImplementation(async (change) => {
        // The publication CAS has completed, but its transaction has not committed yet.
        if (interference === "interleaved" && change.origin === "config") {
          interleaved = true;
          await unrelatedCommit();
        }
        return publish(change);
      });
    try {
      if (interference === "earlier") await unrelatedCommit();
      const run = pub(b).initialize({
        ...activation(),
        startup: { signal: abort.signal, remainingMs: () => 30_000 },
      });
      const outcome = run.catch((e: unknown) => e);
      await Promise.race([committed.promise, run]);
      abort.abort();
      if (interference === "interleaved") expect(interleaved).toBe(true);
      expect(await outcome).toMatchObject({ outcome: "uncertain" });
      spy.mockRestore();
      ack.resolve();
      const before = await state();
      expect(before.publication).toMatchObject([{ fingerprint: hashB() }]);
      expect(
        before.outbox.filter((row) => row.job_id === `sandbox-operation-revoke-${operationId}`),
      ).toHaveLength(1);
      expect((await pub(b).initialize(activation())).outcome).toBe("already-active");
      expect(await state()).toEqual(before);
      await expect(f.admit(a)).rejects.toThrow(/current permission configuration/);
      expect((await f.admit(b)).profile).toBe("approve-for-me");
    } finally {
      ack.resolve();
      spy.mockRestore();
      effects.mockRestore();
    }
  },
);

it("delegated DB writer serializes before frozen startup activation using current stored semantics", async () => {
  await pub(a).initialize();
  const config = a.app.get(KernelConfigService);
  const delegated = cfg();
  delete delegated.devices.network.hosts;
  await admin.query(
    'INSERT INTO deployment_settings(key,value) VALUES (\'devicesNetwork\',\'{"mode":"allowlist","hosts":["a.example"]}\')',
  );
  await config.apply(delegated, (old, next) => pub(a).publish(old, next));
  const f = await consent();
  await db
    .updateTable("accounts")
    .set({ is_super_admin: true })
    .where("id", "=", f.accountId)
    .execute();
  const before = await state();
  const entered = gate(),
    release = gate();
  const ceilings = a.app.get(PermissionCeilingWrites),
    original = ceilings.lock.bind(ceilings);
  const spy = vi.spyOn(ceilings, "lock").mockImplementation(async (...args) => {
    await original(...args);
    entered.resolve();
    await release.promise;
  });
  const setting = asPlatform("apply the delegated deployment setting as super admin", () =>
    a.app.get(SettingsService).update({ devicesNetwork: { hosts: [] } }, f.accountId),
  );
  const settingResult = setting.catch((e: unknown) => e);
  try {
    await entered.promise;
    const starting = pub(b).initialize({
      activation: { expectedActiveHash: permissionConfigFingerprint(delegated) },
      startup: { signal: new AbortController().signal, remainingMs: () => 30_000 },
    });
    release.resolve();
    await setting;
    expect((await starting).outcome).toBe("activated");
    const after = await state();
    expect(
      after.epochs.find((r) => r.kind === "device" && r.id === f.deviceId)?.full_revision,
    ).toBe(
      (before.epochs.find((r) => r.kind === "device" && r.id === f.deviceId)?.full_revision ?? 0) +
        1,
    );
    expect(after.epochs.find((r) => r.kind === "platform")?.revision).toBe(
      (before.epochs.find((r) => r.kind === "platform")?.revision ?? 0) + 2,
    );
    expect((await f.admit(b)).profile).toBe("approve-for-me");
    await expect(f.admit(a)).rejects.toThrow();
  } finally {
    release.resolve();
    await settingResult;
    spy.mockRestore();
  }
});

it("a mixed PG edit rolls back Full roots and outbox across orgs, then fences B before delivery", async () => {
  await pub(a).initialize();
  const delegated = cfg();
  delete delegated.devices.network.hosts;
  await admin.query("INSERT INTO deployment_settings(key,value) VALUES ('devicesNetwork',$1)", [
    JSON.stringify({ mode: "allowlist", hosts: ["a.example"] }),
  ]);
  for (const replica of [a, b])
    await replica.app
      .get(KernelConfigService)
      .apply(delegated, (old, next) => pub(replica).publish(old, next));
  const first = await consent(),
    second = await consent(),
    masked = await consent(),
    owner = await consent("owner");
  const affected = [first, second];
  await withOrgScope(masked.orgId, () =>
    a.app
      .get(OrgSettingsService)
      .update(masked.orgId, { deviceNetwork: { hosts: [] } }, masked.accountId),
  );
  await withOrgScope(masked.orgId, () => masked.applyDesired(a));
  const operations = [await admittedIntent(first), await admittedIntent(second)];
  const ownerOperation = await admittedIntent(owner);
  await db
    .updateTable("accounts")
    .set({ is_super_admin: true })
    .where("id", "=", first.accountId)
    .execute();
  const edit = () =>
    asPlatform("replace the public hosts across organizations", () =>
      a.app
        .get(SettingsService)
        .update({ devicesNetwork: { hosts: ["b.example"] } }, first.accountId),
    );
  // Resolve against the last confirmed row on B without re-seeding instance evidence.
  const resolve = (f: typeof first) =>
    withOrgScope(f.orgId, () =>
      b.app.get(SandboxOperationAuthority).resolve(f.ctx, "exec", new AbortController().signal),
    );
  const changes = () =>
    asPlatform("check profile events across organization roots", () =>
      db
        .selectFrom("conversation_events")
        .select("conversation_id")
        .where("type", "=", "permission_profile_changed")
        .orderBy("conversation_id")
        .execute(),
    );
  for (const f of affected)
    expect(await resolve(f)).toMatchObject({
      profile: "full-access",
      rules: { publicNetwork: { allowlist: ["a.example"] } },
    });
  for (const f of [owner, masked])
    expect((await resolve(f)).rules.publicNetwork).toEqual(f.owner ? "open" : { allowlist: [] });
  const before = await state();
  expect(await changes()).toEqual([]);
  const outbox = a.app.get(OutboxService);
  const add = outbox.add.bind(outbox);
  const pending: string[] = [];
  const fault = vi.spyOn(outbox, "add").mockImplementation(async (job) => {
    const result = await add(job);
    if (job.name === "sandbox-network-apply") {
      if (!job.orgId) throw new Error("Network work must identify the organization");
      pending.push(job.orgId);
      if (pending.length === 2) {
        expect(await changes()).toEqual(
          affected
            .map((f) => f.conversationId)
            .sort()
            .map((conversation_id) => ({ conversation_id })),
        );
        throw new Error("second network outbox failure");
      }
    }
    return result;
  });
  try {
    await expect(edit()).rejects.toThrow("second network outbox failure");
  } finally {
    fault.mockRestore();
  }
  expect(pending.sort()).toEqual(affected.map((f) => f.orgId).sort());
  expect(await state()).toEqual(before);
  expect(await changes()).toEqual([]);
  await edit();
  const after = await state();
  expect(after.publication).toEqual(before.publication);
  expect(after.orgs).toEqual(before.orgs);
  expect(after.pg).toMatchObject([
    { key: "devicesNetwork", value: { mode: "allowlist", hosts: ["b.example"] } },
  ]);
  expect(after.audit).toHaveLength(before.audit.length + 1);
  const platform = before.epochs.find((row) => row.kind === "platform");
  if (!platform) throw new Error("Missing platform epoch");
  expect(after.epochs).toEqual(
    before.epochs.map((row) => ({
      ...row,
      revision: row.revision + Number(row === platform),
      full_revision:
        row.full_revision +
        Number(row.kind === "device" && affected.some((f) => f.deviceId === row.id)),
    })),
  );
  const jobs = after.outbox.filter((job) => !before.outbox.some((old) => old.id === job.id));
  expect(jobs).toHaveLength(6);
  expect(await changes()).toEqual(
    affected
      .map((f) => f.conversationId)
      .sort()
      .map((conversation_id) => ({ conversation_id })),
  );
  for (const [index, f] of affected.entries()) {
    const previous = before.roots.find((r) => r.id === f.conversationId);
    if (!previous) throw new Error("Missing Full root");
    expect(previous.permission_profile).toBe("full-access");
    expect(after.roots.find((r) => r.id === f.conversationId)).toEqual({
      ...previous,
      permission_profile: "approve-for-me",
      permission_consent: null,
      permission_revision: previous.permission_revision + 1,
    });
    expect(after.intents.find((row) => row.operation_id === operations[index])).toMatchObject({
      state: "revoked",
      outcome_unknown: false,
    });
    expect(
      jobs
        .filter((job) => job.org_id === f.orgId)
        .map((job) => job.job_id)
        .sort(),
    ).toEqual(
      [
        `permission-recheck-${f.conversationId}-${previous.permission_revision + 1}`,
        `sandbox-network-apply-platform-${platform.revision + 1}-${f.deviceId}`,
        `sandbox-operation-revoke-${operations[index]}`,
      ].sort(),
    );
    await expect(resolve(f)).rejects.toMatchObject({
      code: "forbidden",
      message: expect.stringContaining("not verified"),
    });
  }
  for (const f of [owner, masked]) {
    expect(after.roots.find((r) => r.id === f.conversationId)).toEqual(
      before.roots.find((r) => r.id === f.conversationId),
    );
    expect((await resolve(f)).rules.publicNetwork).toEqual(f.owner ? "open" : { allowlist: [] });
  }
  expect(after.intents.find((row) => row.operation_id === ownerOperation)).toEqual(
    before.intents.find((row) => row.operation_id === ownerOperation),
  );
  await edit();
  expect(await state()).toEqual(after);
});

it("a second org writer rechecks a previously narrow patch after the first replica commits", async () => {
  await pub(a).initialize();
  for (const replica of [a, b])
    await replica.app
      .get(KernelConfigService)
      .apply(cfg(["a.example", "b.example"]), (old, next) => pub(replica).publish(old, next));
  const f = await consent();
  const other = await consent();
  const settings = b.app.get(OrgSettingsService);
  const patch = { deviceNetwork: { hosts: ["b.example"] } };
  const scoped = <T>(fn: () => Promise<T>) => withOrgScope(f.orgId, fn);
  expect((await f.admit(b)).rules.publicNetwork).toEqual({ allowlist: ["a.example", "b.example"] });
  await scoped(() => settings.assertOnlyNarrows(f.orgId, patch));
  const before = await state();
  const held = gate(),
    release = gate(),
    attempted = gate();
  const ceilings = a.app.get(PermissionCeilingWrites);
  const publish = ceilings.publishNetworkLocked.bind(ceilings);
  const pause = vi.spyOn(ceilings, "publishNetworkLocked").mockImplementation(async (change) => {
    await publish(change);
    held.resolve();
    await release.promise;
  });
  const lock = b.app.get(OrgLock);
  const acquire = lock.lockAndAuthorize.bind(lock);
  const contender = vi.spyOn(lock, "lockAndAuthorize").mockImplementation((...args) => {
    const result = acquire(...args);
    attempted.resolve();
    return result;
  });
  const winner = scoped(() =>
    a.app
      .get(OrgSettingsService)
      .updateAndView(f.orgId, { deviceNetwork: { hosts: ["a.example"] } }, f.accountId),
  );
  const pending: Promise<unknown>[] = [winner];
  try {
    await Promise.race([
      held.promise,
      winner.then(() => {
        throw new Error("Missing publication barrier");
      }),
    ]);
    const second = scoped(() =>
      settings.updateAndView(f.orgId, patch, f.accountId, undefined, undefined, {
        onlyNarrows: true,
      }),
    );
    pending.push(second);
    await Promise.race([
      attempted.promise,
      second.then(() => {
        throw new Error("Missing org lock");
      }),
    ]);
    expect(await state()).toEqual(before);
    release.resolve();
    const [view] = await Promise.all([
      winner,
      expect(second).rejects.toMatchObject({ code: "org.sandbox_egress_not_allowed" }),
    ]);
    expect(view.effectiveNetwork).toEqual({ mode: "allowlist", hosts: ["a.example"] });
    expect((await scoped(() => settings.view(f.orgId, null))).effectiveNetwork).toEqual(
      view.effectiveNetwork,
    );
  } finally {
    release.resolve();
    await Promise.allSettled(pending);
    pause.mockRestore();
    contender.mockRestore();
  }
  const after = await state();
  expect(after.publication).toEqual(before.publication);
  expect(after.roots).toEqual(before.roots);
  expect(after.audit).toHaveLength(before.audit.length + 1);
  expect(after.orgs.find((row) => row.id === other.orgId)).toEqual(
    before.orgs.find((row) => row.id === other.orgId),
  );
  const epoch = before.epochs.find((row) => row.kind === "org" && row.id === f.orgId);
  if (!epoch) throw new Error("Missing org epoch");
  expect(after.epochs).toEqual(
    before.epochs.map((row) => (row === epoch ? { ...row, revision: row.revision + 1 } : row)),
  );
  expect(after.outbox.filter((job) => !before.outbox.some((old) => old.id === job.id))).toEqual([
    expect.objectContaining({
      org_id: f.orgId,
      job_id: `sandbox-network-apply-org-${epoch.revision + 1}-${f.deviceId}`,
    }),
  ]);
});
