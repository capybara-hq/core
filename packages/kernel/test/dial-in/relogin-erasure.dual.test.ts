// Two replicas race replacement decisions against retirement and purge. A named barrier parks
// the first mover inside PostgreSQL, holding its locks, until the second one queues behind it.
import { randomBytes, randomUUID } from "node:crypto";
import { DEVICE_DIAL_IN_PROTOCOL } from "@capybara-hq/plugin-sdk/device-protocol";
import { startTestPostgres, startTestRedis, type TestContainer } from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type KernelSchemaDb, kernelDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import { DevicesService } from "../../src/devices/devices.service.js";
import { DialInAuthService } from "../../src/dial-in/auth.service.js";
import { DeviceRelogin } from "../../src/dial-in/relogin.js";
import { AccountDeviceCleanup } from "../../src/erasure/device-cleanup.js";
import { eraseOrgBatch } from "../../src/erasure/org-batches.js";
import { purgeReloginPage, ReloginPageChanged } from "../../src/erasure/relogin.js";
import { sha256Hex } from "../../src/identity/hash.js";
import { KernelDb } from "../../src/infra/database/kernel-db.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { TransactionHost } from "../../src/infra/database/transaction-host.js";
import { Offboarding } from "../../src/orgs/offboarding.js";
import { OrgLock } from "../../src/orgs/org-lock.js";
import { accountsFor, kernelTransaction } from "../helpers/identity.js";
import { bootstrapFixture, fakeDialInPkg } from "../helpers/plugin-packages.js";
import {
  createOrg,
  enableExtensions,
  PW,
  runConfig,
  session,
  startKernel,
  type TestKernel,
  waitFor,
} from "../helpers/runs.js";

const provider = "fake-local";
const machine = {
  name: "box",
  os: "linux",
  arch: "x64",
  programVersion: "0.1.0",
  protocol: DEVICE_DIAL_IN_PROTOCOL,
};
const codeInvalid = { code: "device_sign_in.code_invalid" };
const secret = () => `cap_dev_${randomBytes(32).toString("base64url")}`;
const BARRIER = 15560402;

let pg: TestContainer;
let redis: TestContainer;
let raw: ReturnType<typeof createDb>;
let db: KernelSchemaDb;
let bootstrap: Awaited<ReturnType<typeof bootstrapFixture>>;
let a: TestKernel;
let b: TestKernel;
let orgId: string;
let otherOrgId: string;
let main: string;
let ownerReq: Awaited<ReturnType<typeof session>>[];

const kernels = () => [a, b];
const handle = (k: TestKernel) => k.app.get(KernelDb).db as KernelSchemaDb;
const inOrg = <T>(k: TestKernel, org: string, fn: (db: KernelSchemaDb) => Promise<T>) =>
  withOrgScope(org, () => k.app.get(TransactionHost).run(() => fn(handle(k))));

beforeAll(async () => {
  [pg, redis] = await Promise.all([startTestPostgres(), startTestRedis()]);
  raw = createDb(pg.url, 10);
  db = kernelDb(raw);
  bootstrap = await bootstrapFixture([
    {
      bytes: await fakeDialInPkg({ name: provider, protocol: DEVICE_DIAL_IN_PROTOCOL }),
      required: false,
    },
  ]);
  const boot = () =>
    startKernel(runConfig({ pg: pg.url, redis: redis.url }, { roles: ["api"] }), {
      bootstrap: { dir: bootstrap.dir },
      bootstrapManifest: bootstrap.manifest,
    });
  a = await boot();
  b = await boot();
  main = (await accountsFor(db).createLocal({ login: "owner", password: PW, displayName: "Owner" }))
    .id;
  ownerReq = [await session(a, "owner"), await session(b, "owner")];
  orgId = await createOrg(ownerReq[0] as (typeof ownerReq)[number]);
  otherOrgId = await createOrg(ownerReq[0] as (typeof ownerReq)[number], "Other");
  await enableExtensions(raw, orgId, provider);
  await enableExtensions(raw, otherOrgId, provider);
});

afterAll(async () => {
  await b?.close();
  await a?.close();
  await raw?.destroy();
  await bootstrap?.cleanup();
  await Promise.all([pg?.stop(), redis?.stop()]);
});

// ---------------------------------------------------------------------------------------------
// Barriers

/**
 * Parks the first writer of a decision or of a device's retirement. The trigger takes a shared
 * advisory lock after the write, so the writer keeps every row lock it took until the holder lets
 * it go; the writes after it are visible to nobody until then.
 */
async function installBarrier() {
  await sql`create function capybara.park_relogin() returns trigger language plpgsql as
    $$ begin perform pg_advisory_xact_lock_shared(${sql.raw(String(BARRIER))}); return null; end $$`.execute(
    raw,
  );
  await sql`create trigger park_relogin_write after insert or update of outcome or delete
    on capybara.device_relogin for each row execute function capybara.park_relogin()`.execute(raw);
  await sql`create trigger park_device_retire after update of deleted_at
    on capybara.devices for each row execute function capybara.park_relogin()`.execute(raw);
}

async function removeBarrier() {
  await sql`drop function if exists capybara.park_relogin() cascade`.execute(raw);
}

/** A transaction that holds the exclusive barrier lock until `release`. */
async function holdBarrier() {
  let release!: () => void;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  let held!: () => void;
  const ready = new Promise<void>((resolve) => {
    held = resolve;
  });
  const done = raw
    .transaction()
    .execute(async (trx) => {
      await sql`select pg_advisory_xact_lock(${BARRIER})`.execute(trx);
      held();
      await released;
    })
    .then(() => undefined);
  await Promise.race([ready, done]);
  return { release, done };
}

/** Throws if `operation` finishes before the barrier lets it. */
const early = (what: string, operation: Promise<unknown>) =>
  operation.then(
    () => {
      throw new Error(`${what} finished before its barrier`);
    },
    (error: unknown) => {
      throw new Error(`${what} failed before its barrier: ${String(error)}`);
    },
  );

const backendsBlockedBy = (pid: number) =>
  waitFor(
    async () => {
      const { rows } = await sql<{
        pid: number;
      }>`select pid from pg_stat_activity where datname = current_database()
        and ${pid}::int = any(pg_blocking_pids(pid))`.execute(raw);
      return rows[0]?.pid;
    },
    15_000,
    `a backend blocked behind ${pid}`,
  );

/**
 * Parks `first` on the barrier, queues `second` behind it (unless it cannot contend with
 * `first`), releases the barrier and settles both.
 */
async function race<T, U>(first: () => Promise<T>, second: () => Promise<U>, contend = true) {
  await installBarrier();
  const hold = await holdBarrier();
  try {
    const one = first();
    const parked = await Promise.race([
      early("the first mover", one),
      waitFor(
        async () =>
          (
            await sql<{ pid: number }>`select pid from pg_locks
              where locktype = 'advisory' and not granted and classid = 0 and objid = ${BARRIER}`.execute(
              raw,
            )
          ).rows[0]?.pid,
        15_000,
        "the first mover on its barrier",
      ),
    ]);
    const two = second();
    if (contend) await Promise.race([early("the second mover", two), backendsBlockedBy(parked)]);
    hold.release();
    return (await Promise.allSettled([one, two])) as [
      PromiseSettledResult<T>,
      PromiseSettledResult<U>,
    ];
  } finally {
    hold.release();
    await hold.done;
    await removeBarrier();
  }
}

function settled<T>(result: PromiseSettledResult<T>): T {
  if (result.status === "rejected") throw result.reason;
  return result.value;
}
const codeOf = (result: PromiseSettledResult<unknown>) =>
  result.status === "rejected" ? ((result.reason as { code?: string }).code ?? "error") : "ok";

// ---------------------------------------------------------------------------------------------
// Seeds

type Person = { accountId: string; login: string; sessionId: string };

async function sessionOf(accountId: string) {
  return (
    await db
      .selectFrom("sessions")
      .select("id")
      .where("account_id", "=", accountId)
      .where("revoked_at", "is", null)
      .orderBy("created_at", "desc")
      .executeTakeFirstOrThrow()
  ).id;
}

async function person(org: string, member = true): Promise<Person> {
  const login = `m${randomBytes(6).toString("hex")}`;
  const { id } = await accountsFor(db).createLocal({ login, password: PW, displayName: login });
  if (member)
    await db
      .insertInto("memberships")
      .values({ org_id: org, account_id: id, role: "member" })
      .execute();
  await session(a, login);
  return { accountId: id, login, sessionId: await sessionOf(id) };
}

type Device = { orgId: string; deviceId: string; predecessorId: string; original: string };

async function device(org: string, owner: { accountId: string }): Promise<Device> {
  const deviceId = randomUUID();
  const original = secret();
  const predecessorId = randomUUID();
  await db
    .insertInto("devices")
    .values({
      id: deviceId,
      org_id: org,
      owner_kind: "personal",
      owner_account_id: owner.accountId,
      name: deviceId,
      provider,
    })
    .execute();
  await db
    .insertInto("device_machines")
    .values({
      id: predecessorId,
      org_id: org,
      device_id: deviceId,
      account_id: owner.accountId,
      credential_hash: sha256Hex(original),
      name: machine.name,
      os: machine.os,
      arch: machine.arch,
    })
    .execute();
  return { orgId: org, deviceId, predecessorId, original };
}

type Proposal = Device & { candidate: string; owner: Person };

async function propose(d: Device, owner: Person): Promise<Proposal> {
  const candidate = secret();
  await sql`insert into capybara.device_relogin
    (candidate_hash, code_hash, org_id, device_id, predecessor_id, account_id, session_id, provider, machine, expires_at)
    values (${sha256Hex(candidate)},${sha256Hex(randomUUID())},${d.orgId},${d.deviceId},
      ${d.predecessorId},${owner.accountId},${owner.sessionId},${provider},
      ${JSON.stringify(machine)}::jsonb,clock_timestamp()+interval '10 minutes')`.execute(raw);
  return { ...d, candidate, owner };
}

/** A terminal decision (the winner of an earlier proposal), so a purge has something to erase. */
async function terminal(d: Device, outcome: "cancelled" | "committed" = "cancelled") {
  const candidate = secret();
  await sql`insert into capybara.device_relogin
    (candidate_hash, code_hash, org_id, device_id, predecessor_id, successor_id, outcome)
    values (${sha256Hex(candidate)},${sha256Hex(randomUUID())},${d.orgId},${d.deviceId},
      ${d.predecessorId},${outcome === "committed" ? randomUUID() : null},${outcome})`.execute(raw);
  return sha256Hex(candidate);
}

/** Every decision of a device, exactly as PostgreSQL stores it. */
async function decisions(deviceId: string) {
  const { rows } = await sql<{
    row: Record<string, unknown>;
  }>`select to_jsonb(r) as row from capybara.device_relogin r where device_id = ${deviceId}
    order by candidate_hash`.execute(raw);
  return rows.map((r) => r.row);
}

async function machinesOf(d: Device) {
  const { rows } = await sql<{
    id: string;
    revoked: boolean;
  }>`select id, revoked_at is not null as revoked
    from capybara.device_machines where device_id = ${d.deviceId} order by created_at, id`.execute(
    raw,
  );
  return rows.map((m) => ({ role: m.id === d.predecessorId ? "predecessor" : "successor", ...m }));
}

async function auditCount(action: string, target?: string) {
  const { rows } = await sql<{ n: string }>`select count(*) as n from capybara.audit_events
    where action = ${action} and (${target ?? null}::text is null or target = ${target ?? null})`.execute(
    raw,
  );
  return Number(rows[0]?.n);
}

const outboxCount = async () =>
  Number(
    (await sql<{ n: string }>`select count(*) as n from capybara.outbox`.execute(raw)).rows[0]?.n,
  );

/** Everything an unrelated owner has: device, machines and decisions. */
async function owned(d: Device) {
  const { rows } = await sql<{ row: unknown }>`select jsonb_build_object(
      'device', (select to_jsonb(x) from capybara.devices x where x.id = ${d.deviceId}),
      'machines', (select coalesce(jsonb_agg(to_jsonb(m) order by m.id), '[]') from capybara.device_machines m
        where m.device_id = ${d.deviceId}),
      'decisions', (select coalesce(jsonb_agg(to_jsonb(r) order by r.candidate_hash), '[]')
        from capybara.device_relogin r where r.device_id = ${d.deviceId})) as row`.execute(raw);
  return rows[0]?.row;
}

async function finish(k: TestKernel, p: Proposal, mode: "commit" | "resolve") {
  const { orgId: org, deviceId, candidate, original } = p;
  const target = { orgId: org, deviceId, candidate };
  return withOrgScope(org, () =>
    k.app
      .get(DeviceRelogin)
      .finish(mode === "commit" ? { ...target, mode, original } : { ...target, mode }),
  );
}

/** The confirmation's recording of a deferred approval, called as its private step. */
async function approve(k: TestKernel, d: Device, owner: Person) {
  const svc = k.app.get(DialInAuthService) as unknown as {
    proposeIn(
      accountId: string,
      sessionId: string,
      codeHash: string,
      review: object,
      info: object,
    ): Promise<{ candidate: string }>;
  };
  return withOrgScope(d.orgId, () =>
    svc.proposeIn(
      owner.accountId,
      owner.sessionId,
      sha256Hex(randomUUID()),
      {
        orgId: d.orgId,
        provider,
        deviceId: d.deviceId,
        machineId: d.predecessorId,
        accountId: owner.accountId,
        sessionId: owner.sessionId,
        codeHash: "",
      },
      {
        machine,
        userCode: "ABCD-EFGH",
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
      },
    ),
  );
}

// ---------------------------------------------------------------------------------------------
// Rivals: retirement, offboarding and purge

type Rival = "device" | "removed" | "left" | "directory" | "account" | "org";
const retirements: Rival[] = ["device", "removed", "left", "directory"];
const purges: Rival[] = ["account", "org"];

const purgeAccount = (k: TestKernel, org: string, accountId: string) =>
  inOrg(k, org, (tx) => purgeReloginPage(tx, org, accountId));
const purgeOrg = (k: TestKernel, org: string) =>
  inOrg(k, org, (tx) => eraseOrgBatch(tx, org, "rows"));

type World = {
  rival: Rival;
  org: string;
  who: Person;
  d: Device;
  bystander: Device;
};

/** `who` owns the device under race. An org purge gets its own org, tombstoned at the start. */
async function world(rival: Rival): Promise<World> {
  let org = orgId;
  if (rival === "org") {
    // Only the rows under test, so the org purge reaches the decisions first.
    org = `purged-${randomUUID()}`;
    await db.insertInto("orgs").values({ id: org, slug: org, name: org }).execute();
  }
  const who = await person(org, rival !== "org");
  const d = await device(org, who);
  // The bystander is another owner in the same org, or an owner of another org for an org purge.
  const other = rival === "org" ? { accountId: main } : await person(org);
  const bystander = await device(rival === "org" ? otherOrgId : org, other);
  await propose(bystander, {
    accountId: other.accountId,
    sessionId: await sessionOf(other.accountId),
  } as Person);
  return { rival, org, who, d, bystander };
}

/** The fence a purge needs: a disabled account whose erasure is requested, or a tombstoned org. */
async function fence(w: World) {
  if (w.rival === "account")
    await db
      .updateTable("accounts")
      .set({ status: "disabled", erasure_requested: true })
      .where("id", "=", w.who.accountId)
      .execute();
  if (w.rival === "org") {
    // A purge starts after the org's devices are destroyed and their machines closed.
    await db.updateTable("orgs").set({ deleted_at: new Date() }).where("id", "=", w.org).execute();
    await db
      .updateTable("devices")
      .set({ files_destroyed_at: new Date() })
      .where("org_id", "=", w.org)
      .execute();
    await db
      .updateTable("device_machines")
      .set({ revoked_at: new Date() })
      .where("org_id", "=", w.org)
      .execute();
  }
}

/** The rival as a closure over its kernel, with any login done beforehand. */
async function rivalOn(k: TestKernel, w: World): Promise<() => Promise<unknown>> {
  const { org, who, d } = w;
  switch (w.rival) {
    case "device":
      return () =>
        withOrgScope(org, () => k.app.get(DevicesService).remove(org, who.accountId, d.deviceId));
    case "removed": {
      const req = ownerReq[kernels().indexOf(k)] as (typeof ownerReq)[number];
      return () => req({ method: "DELETE", url: `/api/v1/orgs/${org}/members/${who.accountId}` });
    }
    case "left": {
      const req = await session(k, who.login);
      return () => req({ method: "POST", url: `/api/v1/orgs/${org}/leave` });
    }
    case "directory":
      // The directory sync's order: the admission fence, then the org row, then the offboarding.
      return () =>
        withOrgScope(org, () =>
          kernelTransaction(k, async () => {
            const lock = k.app.get(OrgLock);
            await lock.lockForRemoval(org);
            await lock.tryLock(org);
            return k.app.get(Offboarding).offboard(org, who.accountId, "directory");
          }),
        );
    case "account":
      return () => purgeAccount(k, org, who.accountId);
    case "org":
      return () => purgeOrg(k, org);
  }
}

const rejects = (result: PromiseSettledResult<unknown>) =>
  expect(result.status, JSON.stringify(result)).toBe("rejected");

it("serializes approval, commit and resolve against retirement, offboarding and purge", async () => {
  for (const actor of ["commit", "resolve", "approval"] as const) {
    for (const rival of [...retirements, ...purges]) {
      for (const first of ["actor", "rival"] as const) {
        const purged = purges.includes(rival);
        // A purge needs a disabled account or a tombstoned org: neither a commit nor an approval
        // can finish before it, so only the purge goes first for them.
        if (purged && first === "actor" && actor !== "resolve") continue;
        const label = `${actor} ${first === "actor" ? "before" : "after"} ${rival}`;
        const w = await world(rival);
        const p = actor === "approval" ? undefined : await propose(w.d, w.who);
        // A purge always has a terminal decision of the device to erase.
        if (actor === "approval" && purged) await terminal(w.d);
        await fence(w);
        const bystander = await owned(w.bystander);
        const connected = await auditCount("device.machine_connected");
        const [actorKernel, rivalKernel] = first === "actor" ? [a, b] : [b, a];
        const act = () =>
          actor === "approval"
            ? approve(actorKernel, w.d, w.who)
            : finish(actorKernel, p as Proposal, actor);
        const against = await rivalOn(rivalKernel, w);
        const results = await race(
          first === "actor" ? act : against,
          first === "actor" ? against : act,
        );
        const [acting, rivalling] = first === "actor" ? results : [results[1], results[0]];
        if (rivalling.status === "rejected")
          throw new Error(`${label}: the rival failed`, { cause: rivalling.reason });

        // The rival always succeeds. HTTP rivals answer 204.
        const done = settled(rivalling);
        if (typeof done === "object" && done !== null && "statusCode" in done)
          expect(done.statusCode, label).toBe(204);

        const rows = await decisions(w.d.deviceId);
        const machines = await machinesOf(w.d);
        expect(await owned(w.bystander), `${label}: an unrelated owner changed`).toEqual(bystander);
        expect(machines.length, `${label}: a second issuance`).toBeLessThanOrEqual(2);
        expect(
          rows.filter((r) => r.outcome === "pending"),
          label,
        ).toEqual([]);

        if (purged) {
          // Everything of the device is erased once, and nothing was issued or recreated.
          expect(rows, label).toEqual([]);
          expect(machines, label).toEqual([
            { role: "predecessor", id: w.d.predecessorId, revoked: rival === "org" },
          ]);
          expect(await auditCount("device.machine_connected"), label).toBe(connected);
          if (actor === "resolve" && first === "actor")
            expect(settled(acting), label).toMatchObject({ outcome: "cancelled" });
          else if (actor === "resolve") expect(codeOf(acting), label).toBe(codeInvalid.code);
          else if (actor === "commit") expect(codeOf(acting), label).toBe(codeInvalid.code);
          else rejects(acting);
          continue;
        }

        // Retirement: one durable outcome, and the device is retired either way.
        const retired = await db
          .selectFrom("devices")
          .select("deleted_at")
          .where("id", "=", w.d.deviceId)
          .executeTakeFirstOrThrow();
        expect(retired.deleted_at, label).not.toBeNull();
        // Only the device's own removal revokes at once; offboarding owes the destruction.
        if (rival === "device")
          expect(await machinesOf(w.d).then((m) => m.filter((x) => !x.revoked)), label).toEqual([]);
        if (actor === "approval") {
          if (first === "actor") {
            // The late rival cancels the approval it found.
            expect(
              rows.map((r) => r.outcome),
              label,
            ).toEqual(["cancelled"]);
            expect(settled(acting), label).toMatchObject({ candidate: expect.any(String) });
          } else {
            expect(rows, label).toEqual([]);
            rejects(acting);
          }
          continue;
        }
        if (actor === "commit" && first === "actor") {
          // The commit won while it was in flight; retirement then revoked its successor.
          expect(settled(acting), label).toMatchObject({ outcome: "committed", current: true });
          expect(
            rows.map((r) => r.outcome),
            label,
          ).toEqual(["committed"]);
          expect(
            machines.map((m) => m.role),
            label,
          ).toEqual(["predecessor", "successor"]);
          expect(await auditCount("device.machine_connected"), label).toBe(connected + 1);
        } else {
          // Cancellation first, or a resolve: the retained winner is the cancellation.
          expect(settled(acting), label).toMatchObject({ outcome: "cancelled", successorId: null });
          expect(
            rows.map((r) => r.outcome),
            label,
          ).toEqual(["cancelled"]);
          expect(
            machines.map((m) => m.role),
            label,
          ).toEqual(["predecessor"]);
          expect(await auditCount("device.machine_connected"), label).toBe(connected);
        }
      }
    }
  }
});

// ---------------------------------------------------------------------------------------------
// Pages of a purge

const credentialHashes = (n: number) =>
  Array.from({ length: n }, () => sha256Hex(secret())).sort((x, y) => (x < y ? -1 : 1));

async function cancelledRow(tx: KernelSchemaDb, org: string, deviceId: string, hash: string) {
  await tx
    .insertInto("device_relogin")
    .values({
      candidate_hash: hash,
      code_hash: sha256Hex(randomUUID()),
      org_id: org,
      device_id: deviceId,
      predecessor_id: randomUUID(),
      outcome: "cancelled",
    })
    .execute();
}

/**
 * A tombstoned org (or an org with a disabled subject) of retired devices whose ids ascend while
 * the hashes of their decisions descend. Device 000 holds the largest hash.
 */
async function pages(size: number) {
  const org = `pages-${randomUUID()}`;
  const subject = `${org}-subject`;
  await db
    .insertInto("orgs")
    .values({ id: org, slug: org, name: org, deleted_at: new Date() })
    .execute();
  await db
    .insertInto("accounts")
    .values({ id: subject, display_name: "Subject", status: "disabled", erasure_requested: true })
    .execute();
  const hashes = credentialHashes(size);
  const ids = hashes.map((_, i) => `${org}-dev-${String(size - 1 - i).padStart(3, "0")}`);
  for (const [i, hash] of hashes.entries()) {
    await db
      .insertInto("devices")
      .values({
        id: ids[i] as string,
        org_id: org,
        owner_kind: "personal",
        owner_account_id: subject,
        deleted_at: new Date(),
        files_destroyed_at: new Date(),
      })
      .execute();
    await cancelledRow(db, org, ids[i] as string, hash);
  }
  return { org, subject, hashes, ids };
}

const remaining = async (org: string) =>
  (
    await db
      .selectFrom("device_relogin")
      .select("candidate_hash")
      .where("org_id", "=", org)
      .orderBy("candidate_hash")
      .execute()
  ).map((r) => r.candidate_hash);

class Probe extends Error {}
/** Whether another transaction holds the row lock the query asks for. */
async function held(query: ReturnType<typeof sql>) {
  try {
    await raw.transaction().execute(async (trx) => {
      await query.execute(trx);
      throw new Probe();
    });
  } catch (error) {
    if (error instanceof Probe) return false;
    if ((error as { code?: string }).code === "55P03") return true;
    throw error;
  }
  return false;
}
const deviceLock = (id: string) =>
  sql`select from capybara.devices where id = ${id} for no key update nowait`;
const decisionLock = (hash: string) =>
  sql`select from capybara.device_relogin where candidate_hash = ${hash} for update nowait`;

/** Holds `locked` in a side transaction; `during` runs on the other replica while the page waits. */
async function parkPage<T>(
  locked: ReturnType<typeof sql>,
  page: () => Promise<T>,
  during: () => Promise<void>,
  inspect: (waiter: { tuple: string[] }) => Promise<void>,
) {
  let release!: () => void;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  let holding!: () => void;
  const ready = new Promise<void>((resolve) => {
    holding = resolve;
  });
  let holderPid = 0;
  const holder = raw.transaction().execute(async (trx) => {
    holderPid = (await sql<{ pid: number }>`select pg_backend_pid() as pid`.execute(trx)).rows[0]
      ?.pid as number;
    await locked.execute(trx);
    holding();
    await released;
  });
  await Promise.race([ready, holder]);
  const parked = page();
  try {
    const waiter = await Promise.race([early("the page", parked), backendsBlockedBy(holderPid)]);
    const tuple = await sql<{ relname: string }>`select c.relname from pg_locks l
      join pg_class c on c.oid = l.relation where l.pid = ${waiter} and l.locktype = 'tuple'`.execute(
      raw,
    );
    await inspect({ tuple: tuple.rows.map((r) => r.relname) });
    await during();
  } finally {
    release();
    await holder;
  }
  return parked;
}

it("purge pages survive a changed candidate set", async () => {
  const seeded = await pages(129);
  const { org } = seeded;
  const request = await db
    .insertInto("data_erasure_requests")
    .values({
      kind: "org",
      org_id: org,
      target_id: org,
      stage: "rows",
      progress: JSON.stringify({ pass: 0 }),
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  const progress = async () =>
    (
      await db
        .selectFrom("data_erasure_requests")
        .select("progress")
        .where("id", "=", request.id)
        .executeTakeFirstOrThrow()
    ).progress;
  const page = (k: TestKernel) => () =>
    inOrg(k, org, async (tx) => {
      await tx
        .updateTable("data_erasure_requests")
        .set({ progress: JSON.stringify({ pass: 1 }) })
        .where("id", "=", request.id)
        .execute();
      return eraseOrgBatch(tx, org, "rows");
    });

  // The first page covers the 128 smallest hashes, so device 000 (the largest) is outside it.
  const firstPage = seeded.hashes.slice(0, 128);
  const firstIds = firstPage.map((h) => seeded.ids[seeded.hashes.indexOf(h)] as string).sort();
  expect(firstIds).not.toContain(seeded.ids[128]);

  // Parked at its first device lock: after page discovery and before any decision lock.
  // A hash below every seeded one, so the late decision always lands inside the page.
  const late = `${"0".repeat(63)}1`;
  const dropped = firstPage[5] as string;
  await expect(
    parkPage(
      sql`select from capybara.devices where id = ${firstIds[0]} for no key update`,
      page(a),
      async () => {
        // Replica 2 changes the candidate set while replica 1 waits: one row leaves, one arrives.
        await inOrg(b, org, async (tx) => {
          await tx.deleteFrom("device_relogin").where("candidate_hash", "=", dropped).execute();
          await cancelledRow(tx, org, firstIds[1] as string, late);
        });
      },
      async ({ tuple }) => {
        expect(tuple).toEqual(["devices"]);
        for (const id of firstIds.slice(1)) expect(await held(deviceLock(id)), id).toBe(false);
        for (const hash of firstPage) expect(await held(decisionLock(hash)), hash).toBe(false);
      },
    ),
  ).rejects.toBeInstanceOf(ReloginPageChanged);
  // The page rolled back with its progress, and the change survived it.
  expect(await progress()).toEqual({ pass: 0 });
  const changed = [...seeded.hashes.filter((h) => h !== dropped), late].sort();
  expect(await remaining(org)).toEqual(changed);

  // Parked at its first decision lock: every device of the page is held, no later decision is.
  const second = changed.slice(0, 128);
  const later = `${"0".repeat(63)}2`;
  await expect(
    parkPage(
      sql`select from capybara.device_relogin where candidate_hash = ${second[0]} for update`,
      page(b),
      async () => {
        await inOrg(a, org, (tx) => cancelledRow(tx, org, firstIds[2] as string, later));
      },
      async ({ tuple }) => {
        expect(tuple).toEqual(["device_relogin"]);
        // The page now spans the devices of its own hashes: the late one, not the dropped one.
        const owner = new Map(seeded.hashes.map((h, i) => [h, seeded.ids[i] as string]));
        owner.set(late, firstIds[1] as string);
        const parents = [...new Set(second.map((h) => owner.get(h) as string))];
        expect(parents).not.toContain(undefined);
        for (const id of parents) expect(await held(deviceLock(id)), id).toBe(true);
        for (const hash of second.slice(1))
          expect(await held(decisionLock(hash)), hash).toBe(false);
      },
    ),
  ).rejects.toBeInstanceOf(ReloginPageChanged);
  expect(await progress()).toEqual({ pass: 0 });
  expect(await remaining(org)).toEqual([...changed, later].sort());

  // Rediscovery from the start finds every row, the late ones included.
  const total = changed.length + 1;
  expect(await page(a)()).toEqual({ removed: 128 });
  expect(await page(b)()).toEqual({ removed: total - 128 });
  expect(await remaining(org)).toEqual([]);
  expect(await page(a)()).not.toMatchObject({ blocked: "device_relogin" });
});

// ---------------------------------------------------------------------------------------------
// Device cleanup against purge

/** The account worker's device cleanup over a replica, with the retirement it needs stubbed. */
const cleanupOn = (k: TestKernel) =>
  new AccountDeviceCleanup(k.app.get(KernelDb), k.app.get(TransactionHost), {
    retireForErasure: async () => {},
    oweErasureVerification: async () => undefined,
    eraseHistoricalMachine: async () => false,
    revokeOrgMachine: async () => false,
  });
const cleanup = (k: TestKernel, org: string, subject: string) =>
  inOrg(k, org, () => cleanupOn(k).batch(org, subject));

/** Terminal decisions whose personal device is gone: nobody can be given them. */
const unattributable = async (org: string) =>
  (
    await sql<{ n: string }>`select count(*) as n from capybara.device_relogin r
      where r.org_id = ${org} and not exists (select from capybara.devices d
        where d.org_id = r.org_id and d.id = r.device_id)`.execute(raw)
  ).rows[0]?.n;

/** Workers queue, in order, behind one row lock held in a side transaction. */
async function queued(locked: ReturnType<typeof sql>, operations: (() => Promise<unknown>)[]) {
  let release!: () => void;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  let holding!: () => void;
  const ready = new Promise<void>((resolve) => {
    holding = resolve;
  });
  let pid = 0;
  const holder = raw.transaction().execute(async (trx) => {
    pid = (await sql<{ pid: number }>`select pg_backend_pid() as pid`.execute(trx)).rows[0]
      ?.pid as number;
    await locked.execute(trx);
    holding();
    await released;
  });
  await Promise.race([ready, holder]);
  try {
    const started: Promise<unknown>[] = [];
    for (const [i, operation] of operations.entries()) {
      started.push(operation());
      await Promise.race([
        early(`worker ${i}`, started[i] as Promise<unknown>),
        waitFor(
          async () =>
            Number(
              (
                await sql<{ n: string }>`select count(*) as n from pg_stat_activity
                  where datname = current_database() and wait_event_type = 'Lock'
                    and pid <> ${pid}::int`.execute(raw)
              ).rows[0]?.n,
            ) > i,
          15_000,
          `worker ${i} queued behind the holder`,
        ),
      ]);
    }
    release();
    return await Promise.allSettled(started);
  } finally {
    release();
    await holder;
  }
}

it("device cleanup cannot strand a decision", async () => {
  for (const kind of ["account", "org"] as const) {
    for (const first of ["purge", "cleanup"] as const) {
      const label = `${first} first, ${kind} purge`;
      const seeded = await pages(129);
      const { org, subject } = seeded;
      // Device 000 sorts first for the cleanup, and its decision is outside the first page.
      const lone = seeded.ids[128] as string;
      const purge = (k: TestKernel) =>
        kind === "account" ? purgeAccount(k, org, subject) : purgeOrg(k, org);
      let purged: PromiseSettledResult<unknown>;
      let cleaned: PromiseSettledResult<unknown>;
      if (first === "purge") {
        // The purge parks after its delete; the cleanup races it from the other replica.
        [purged, cleaned] = await race(
          () => purge(a),
          () => cleanup(b, org, subject),
          kind === "account",
        );
      } else if (kind === "account") {
        // Both take the account row: the cleanup queues first, the purge behind it.
        const both = await queued(
          sql`select from capybara.accounts where id = ${subject} for no key update`,
          [() => cleanup(a, org, subject), () => purge(b)],
        );
        cleaned = both[0] as PromiseSettledResult<unknown>;
        purged = both[1] as PromiseSettledResult<unknown>;
      } else {
        // An org purge never takes the account row: the cleanup runs to its end first.
        [cleaned, purged] = await Promise.allSettled([cleanup(a, org, subject)]).then(
          async ([result]) => [
            result as PromiseSettledResult<unknown>,
            ...(await Promise.allSettled([purge(b)])),
          ],
        );
      }
      expect(settled(purged), label).toMatchObject({ removed: expect.any(Number) });
      // The device of the surviving decision is kept while the decision exists.
      expect(settled(cleaned), label).toMatchObject({ blocked: "device_relogin" });
      expect(await unattributable(org), label).toBe("0");
      if ((await remaining(org)).length)
        expect(
          await db.selectFrom("devices").select("id").where("id", "=", lone).executeTakeFirst(),
          label,
        ).toEqual({ id: lone });

      // Drain the rest: purge pages until no decision is left, then nothing is unattributable.
      for (let n = 0; n < 4 && (await remaining(org)).length; n++) await purge(a);
      expect(await remaining(org), label).toEqual([]);
      expect(await unattributable(org), label).toBe("0");
    }
  }
});

// ---------------------------------------------------------------------------------------------
// Account and org purge over shared rows

it("account and org purge drain shared rows once", async () => {
  for (const first of ["account", "org"] as const) {
    const org = `shared-${randomUUID()}`;
    const subject = `${org}-subject`;
    const other = `${org}-other`;
    await db
      .insertInto("orgs")
      .values({ id: org, slug: org, name: org, deleted_at: new Date() })
      .execute();
    await db
      .insertInto("accounts")
      .values([
        { id: subject, display_name: "Subject", status: "disabled", erasure_requested: true },
        { id: other, display_name: "Other" },
      ])
      .execute();
    const seedFor = async (owner: string, n: number) => {
      for (const hash of credentialHashes(n)) {
        const deviceId = `${org}-${owner}-${hash.slice(0, 8)}`;
        await db
          .insertInto("devices")
          .values({
            id: deviceId,
            org_id: org,
            owner_kind: "personal",
            owner_account_id: owner,
            deleted_at: new Date(),
            files_destroyed_at: new Date(),
          })
          .execute();
        await cancelledRow(db, org, deviceId, hash);
      }
    };
    await seedFor(subject, 5);
    await seedFor(other, 3);
    const copies = async () => ({
      audit: await auditCount("device.enrollment_debt_discarded"),
      outbox: await outboxCount(),
      devices: (
        await sql<{
          n: string;
        }>`select count(*) as n from capybara.devices where org_id = ${org}`.execute(raw)
      ).rows[0]?.n,
      requests: (
        await sql<{ n: string }>`select count(*) as n from capybara.data_erasure_requests`.execute(
          raw,
        )
      ).rows[0]?.n,
    });
    const before = await copies();
    const account = (k: TestKernel) => purgeAccount(k, org, subject);
    const whole = (k: TestKernel) => purgeOrg(k, org);
    const [one, two] =
      first === "account"
        ? await race(
            () => account(a),
            () => whole(b),
          )
        : await race(
            () => whole(a),
            () => account(b),
          );
    // Every row is removed by exactly one of them, whichever went first.
    expect(settled(one), first).toEqual({ removed: first === "account" ? 5 : 8 });
    expect(settled(two), first).toEqual({ removed: first === "account" ? 3 : 0 });
    expect(await remaining(org), first).toEqual([]);
    expect(await copies(), first).toEqual(before);
    // The loser rechecked its scope: nothing comes back on a rerun from either replica.
    for (const k of kernels()) {
      expect(await account(k), first).toEqual({ removed: 0 });
    }
    expect(await copies(), first).toEqual(before);
  }
});

// ---------------------------------------------------------------------------------------------
// Rollback

async function inject(trigger: string, event: "update of outcome" | "delete") {
  await sql`create function capybara.inject_relogin() returns trigger language plpgsql as
    $$ begin raise exception 'injected failure'; end $$`.execute(raw);
  await sql`create constraint trigger ${sql.id(trigger)} after ${sql.raw(event)}
    on capybara.device_relogin deferrable initially deferred for each row
    execute function capybara.inject_relogin()`.execute(raw);
}
const withdraw = () => sql`drop function if exists capybara.inject_relogin() cascade`.execute(raw);

async function snapshot(w: World) {
  const q = async <T>(query: ReturnType<typeof sql<T>>) => (await query.execute(raw)).rows;
  return {
    decisions: await decisions(w.d.deviceId),
    bystander: await owned(w.bystander),
    devices: await q(
      sql`select id, deleted_at from capybara.devices where org_id = ${w.org} order by id`,
    ),
    memberships: await q(
      sql`select org_id, account_id, role from capybara.memberships where org_id = ${w.org} order by account_id`,
    ),
    machines: await machinesOf(w.d),
    audit: await q(sql`select count(*)::int as n from capybara.audit_events`),
    outbox: await q(sql`select count(*)::int as n from capybara.outbox`),
  };
}

const failed = (result: PromiseSettledResult<unknown>) => {
  if (result.status === "rejected") return true;
  const value = result.value as { statusCode?: number } | undefined;
  return typeof value?.statusCode === "number" && value.statusCode >= 500;
};

it("rolls back after cancellation and after page deletion", async () => {
  // A throw after the cancellation, before the commit, in each way a decision gets cancelled.
  for (const rival of [...retirements, "resolve"] as const) {
    const label = `cancellation by ${rival}`;
    const w = await world(rival === "resolve" ? "device" : rival);
    const p = await propose(w.d, w.who);
    const before = await snapshot(w);
    const run = async (k: TestKernel) =>
      rival === "resolve" ? finish(k, p, "resolve") : (await rivalOn(k, w))();
    await inject("inject_cancel", "update of outcome");
    const first = await Promise.allSettled([run(a)]);
    await withdraw();
    expect(failed(first[0]), label).toBe(true);
    expect(await snapshot(w), label).toEqual(before);
    const retry = await Promise.allSettled([run(b)]);
    expect(failed(retry[0]), label).toBe(false);
    expect(
      (await decisions(w.d.deviceId)).map((r) => r.outcome),
      label,
    ).toEqual(["cancelled"]);
    if (rival === "device") expect(await auditCount("device.deleted", w.d.deviceId), label).toBe(1);
    else if (rival !== "resolve")
      expect(await auditCount("org.member.offboarded", w.who.accountId), label).toBe(1);
    expect(await owned(w.bystander), label).toEqual(before.bystander);
  }

  // A throw after the page's delete, before the commit, in each purge.
  for (const rival of purges) {
    const label = `${rival} purge`;
    const w = await world(rival);
    await propose(w.d, w.who);
    await terminal(w.d);
    await fence(w);
    const before = await snapshot(w);
    await inject("inject_delete", "delete");
    const first = await Promise.allSettled([(await rivalOn(a, w))()]);
    await withdraw();
    expect(failed(first[0]), label).toBe(true);
    expect(await snapshot(w), label).toEqual(before);
    // One retry removes the rows once; another finds nothing left.
    expect(
      settled((await Promise.allSettled([(await rivalOn(b, w))()]))[0] as never),
      label,
    ).toEqual({
      removed: rival === "org" ? 2 : 2,
    });
    expect(await decisions(w.d.deviceId), label).toEqual([]);
    // Nothing of the decisions is left to remove; an org purge moves on to its next table.
    const again = settled((await Promise.allSettled([(await rivalOn(a, w))()]))[0] as never);
    if (rival === "account") expect(again, label).toEqual({ removed: 0 });
    expect(await decisions(w.d.deviceId), label).toEqual([]);
    expect(await owned(w.bystander), label).toEqual(before.bystander);
  }
});

// ---------------------------------------------------------------------------------------------
// Unknown after purge

it("reports unknown after purge and never reissues", async () => {
  for (const rival of purges) {
    const label = `${rival} purge`;
    const w = await world(rival);
    const pending = await propose(w.d, w.who);
    // A decision that already has a winner: the finish of a cancelled one is also unknown.
    const cancelled = await propose(await device(w.org, w.who), w.who);
    await finish(a, cancelled, "resolve");
    await fence(w);
    const bystander = await owned(w.bystander);
    const connected = await auditCount("device.machine_connected");
    const outbox = await outboxCount();
    await (await rivalOn(a, w))();
    expect(await decisions(w.d.deviceId), label).toEqual([]);
    expect(await decisions(cancelled.deviceId), label).toEqual([]);
    const machines = await machinesOf(w.d);
    const after = await outboxCount();
    for (const round of [1, 2])
      for (const k of kernels())
        for (const p of [pending, cancelled])
          for (const mode of ["commit", "resolve"] as const)
            await expect(finish(k, p, mode), `${label} ${round} ${mode}`).rejects.toMatchObject(
              codeInvalid,
            );
    expect(await decisions(w.d.deviceId), label).toEqual([]);
    expect(await decisions(cancelled.deviceId), label).toEqual([]);
    expect(await machinesOf(w.d), label).toEqual(machines);
    expect(machines, label).toEqual([
      { role: "predecessor", id: w.d.predecessorId, revoked: rival === "org" },
    ]);
    expect(await auditCount("device.machine_connected"), label).toBe(connected);
    expect(await outboxCount(), label).toBe(after);
    expect(after, label).toBe(outbox);
    expect(await owned(w.bystander), label).toEqual(bystander);
  }
});
