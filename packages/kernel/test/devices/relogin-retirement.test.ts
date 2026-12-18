import { randomBytes, randomUUID } from "node:crypto";
import { startTestPostgres, startTestRedis, type TestContainer } from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type KernelSchemaDb, kernelDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import { DevicesService } from "../../src/devices/devices.service.js";
import { DeviceRelogin } from "../../src/dial-in/relogin.js";
import { sha256Hex } from "../../src/identity/hash.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { OUTBOX_DISPATCH_FAILS } from "../../src/infra/outbox/outbox.dispatcher.js";
import { Offboarding } from "../../src/orgs/offboarding.js";
import { MAINTENANCE_QUEUE_NAME } from "../../src/runtime/maintenance-queue.js";
import { deviceDestroyJobId, SANDBOX_DESTROY_FOR_JOB } from "../../src/sandbox/jobs.js";
import { accountsFor, kernelTransaction } from "../helpers/identity.js";
import {
  createOrg,
  PW,
  runConfig,
  session,
  startKernel,
  type TestKernel,
} from "../helpers/runs.js";

const machine = { name: "box", os: "linux", arch: "x64", programVersion: "0.1.0", protocol: 1 };
let pg: TestContainer;
let redis: TestContainer;
let raw: ReturnType<typeof createDb>;
let db: KernelSchemaDb;
let k: TestKernel;
let orgId: string;
let ownerReq: Awaited<ReturnType<typeof session>>;

beforeAll(async () => {
  [pg, redis] = await Promise.all([startTestPostgres(), startTestRedis()]);
  raw = createDb(pg.url, 4);
  db = kernelDb(raw);
  // every maintenance add fails, so the owed outbox rows stay readable
  k = await startKernel(runConfig({ pg: pg.url, redis: redis.url }, { roles: ["api"] }), {
    overrides: [
      {
        provide: OUTBOX_DISPATCH_FAILS,
        useValue: (queue: string) => queue === MAINTENANCE_QUEUE_NAME,
      },
    ],
  });
  await accountsFor(db).createLocal({ login: "owner", password: PW, displayName: "Owner" });
  ownerReq = await session(k, "owner");
  orgId = await createOrg(ownerReq);
});

afterAll(async () => {
  await k?.close();
  await raw?.destroy();
  await Promise.all([pg?.stop(), redis?.stop()]);
});

type Member = { id: string; login: string };
async function newMember(): Promise<Member> {
  const login = `m${randomBytes(6).toString("hex")}`;
  const { id } = await accountsFor(db).createLocal({ login, password: PW, displayName: login });
  await db
    .insertInto("memberships")
    .values({ org_id: orgId, account_id: id, role: "member" })
    .execute();
  return { id, login };
}

async function newDevice(owner: string, deletedAt: Date | null = null) {
  const id = randomUUID();
  await db
    .insertInto("devices")
    .values({
      id,
      org_id: orgId,
      owner_kind: "personal",
      owner_account_id: owner,
      name: id,
      provider: "fake-local",
      deleted_at: deletedAt,
    })
    .execute();
  return id;
}

/** One decision row; pending ones name the owner (or `account` when a test corrupts it). */
async function decide(
  deviceId: string,
  outcome: "pending" | "cancelled" | "committed",
  o: { account?: string; expired?: boolean; org?: string; predecessor?: string } = {},
) {
  const candidate = `cap_dev_${randomBytes(32).toString("base64url")}`;
  const predecessor = o.predecessor ?? randomUUID();
  const pending = outcome === "pending";
  const owner = o.account ?? "";
  await sql`insert into capybara.device_relogin
    (candidate_hash, code_hash, org_id, device_id, predecessor_id, successor_id, outcome,
     account_id, session_id, provider, machine, expires_at)
    values (${sha256Hex(candidate)}, ${sha256Hex(randomUUID())}, ${o.org ?? orgId}, ${deviceId},
      ${predecessor}, ${outcome === "committed" ? randomUUID() : null}, ${outcome},
      ${pending ? owner : null}, ${pending ? "s" : null},${pending ? "fake-local" : null},
      ${pending ? JSON.stringify(machine) : null}::jsonb,
      ${pending ? sql`clock_timestamp() + ${o.expired ? "-1 minute" : "10 minutes"}::interval` : null})`.execute(
    raw,
  );
  return { candidate, hash: sha256Hex(candidate), deviceId };
}

const rowOf = async (hash: string) =>
  (
    await sql<{ row: Record<string, unknown> }>`select to_jsonb(r) as row
      from capybara.device_relogin r where candidate_hash = ${hash}`.execute(raw)
  ).rows[0]?.row;

const resolve = (p: { candidate: string; deviceId: string }) =>
  withOrgScope(orgId, () =>
    k.app
      .get(DeviceRelogin)
      .finish({ orgId, deviceId: p.deviceId, candidate: p.candidate, mode: "resolve" }),
  );

async function destroyTargets() {
  const rows = await db
    .selectFrom("outbox")
    .select("job_id")
    .where("job_name", "=", SANDBOX_DESTROY_FOR_JOB)
    .execute();
  return new Set(rows.map((r) => r.job_id));
}

const nulls = {
  account_id: null,
  session_id: null,
  provider: null,
  machine: null,
  expires_at: null,
};

const debtCount = async () =>
  Number(
    (
      await sql<{ n: string }>`select count(*) as n from capybara.device_enrollment_debts`.execute(
        raw,
      )
    ).rows[0]?.n,
  );

type Path = "removed" | "left" | "directory" | "device";
async function leave(path: Path, who: Member, deviceId: string) {
  if (path === "removed")
    return ownerReq({ method: "DELETE", url: `/api/v1/orgs/${orgId}/members/${who.id}` });
  if (path === "left") {
    const req = await session(k, who.login);
    return req({ method: "POST", url: `/api/v1/orgs/${orgId}/leave` });
  }
  if (path === "device")
    return withOrgScope(orgId, () => k.app.get(DevicesService).remove(orgId, who.id, deviceId));
  return withOrgScope(orgId, () =>
    kernelTransaction(k, () => k.app.get(Offboarding).offboard(orgId, who.id, "directory")),
  );
}

it("retirement cancels every pending proposal and preserves winners", async () => {
  for (const path of ["removed", "left", "directory", "device"] as const) {
    const who = await newMember();
    const other = await newMember();
    const live = await newDevice(who.id);
    const old = await newDevice(who.id, new Date());
    const unrelated = await newDevice(other.id);
    const fresh = await decide(live, "pending", { account: who.id });
    const expired = await decide(live, "pending", { account: who.id, expired: true });
    const winner = await decide(live, "committed");
    const cancelled = await decide(live, "cancelled");
    const oldPending = await decide(old, "pending", { account: who.id });
    const untouched = await decide(unrelated, "pending", { account: other.id });
    const winnerBefore = await rowOf(winner.hash);
    const cancelledBefore = await rowOf(cancelled.hash);
    const untouchedBefore = await rowOf(untouched.hash);
    const owedBefore = await destroyTargets();
    const debtsBefore = await debtCount();

    const res = await leave(path, who, live);
    if (typeof res === "object" && res !== null && "statusCode" in res)
      expect(res.statusCode).toBe(204);

    for (const p of [fresh, expired])
      expect(await rowOf(p.hash)).toMatchObject({ outcome: "cancelled", ...nulls });
    // a device retired by the path itself is the only one a destroy is owed for
    const swept = path === "device" ? [] : [oldPending];
    for (const p of swept)
      expect(await rowOf(p.hash)).toMatchObject({ outcome: "cancelled", ...nulls });
    expect(await rowOf(winner.hash)).toEqual(winnerBefore);
    expect(await rowOf(cancelled.hash)).toEqual(cancelledBefore);
    expect(await rowOf(untouched.hash)).toEqual(untouchedBefore);
    expect(await resolve(fresh)).toMatchObject({ outcome: "cancelled", current: false });
    expect(await resolve(winner)).toMatchObject({ outcome: "committed", current: false });

    const owed = [...(await destroyTargets())].filter((id) => !owedBefore.has(id));
    expect(owed).toEqual([deviceDestroyJobId(live)]);
    // retirement cancels decisions only; it records no new debt receipt
    expect(await debtCount()).toBe(debtsBefore);
  }
});

it("keeps pending decisions on ordinary sign-out", async () => {
  const who = await newMember();
  const live = await newDevice(who.id);
  const machineId = randomUUID();
  await db
    .insertInto("device_machines")
    .values({
      id: machineId,
      org_id: orgId,
      account_id: who.id,
      device_id: live,
      credential_hash: randomUUID(),
      os: "linux",
      arch: "x64",
      name: "box",
    })
    .execute();
  const p = await decide(live, "pending", { account: who.id });
  const before = await rowOf(p.hash);
  await withOrgScope(orgId, () =>
    k.app.get(DevicesService).signOutMachine(orgId, who.id, live, machineId),
  );
  const m = await db
    .selectFrom("device_machines")
    .select("revoked_at")
    .where("id", "=", machineId)
    .executeTakeFirstOrThrow();
  expect(m.revoked_at).not.toBeNull();
  expect(await rowOf(p.hash)).toEqual(before);
  expect((await rowOf(p.hash))?.outcome).toBe("pending");
});

it("offboarding sweeps old soft deletes without expanding stop targets", async () => {
  const who = await newMember();
  const live = await newDevice(who.id);
  const old = await newDevice(who.id, new Date());
  const p = await decide(old, "pending", { account: who.id });
  const res = await withOrgScope(orgId, () =>
    kernelTransaction(k, () => k.app.get(Offboarding).offboard(orgId, who.id, "removed")),
  );
  expect(res.devices).toEqual([live]);
  expect(await rowOf(p.hash)).toMatchObject({ outcome: "cancelled", ...nulls });
  const destroyed = await destroyTargets();
  expect(destroyed.has(deviceDestroyJobId(live))).toBe(true);
  expect(destroyed.has(deviceDestroyJobId(old))).toBe(false);
});

async function snapshot(who: Member, devices: string[]) {
  const q = async <T>(query: ReturnType<typeof sql<T>>) => (await query.execute(raw)).rows;
  return {
    member: await q(sql`select account_id from capybara.memberships where account_id = ${who.id}`),
    devices: await q(
      sql`select id, deleted_at from capybara.devices where id = any(${devices}) order by id`,
    ),
    relogin: await q(
      sql`select to_jsonb(r) as r from capybara.device_relogin r where device_id = any(${devices}) order by candidate_hash`,
    ),
    audit: await q(sql`select count(*)::int as n from capybara.audit_events`),
    outbox: await q(sql`select count(*)::int as n from capybara.outbox`),
  };
}

it("rolls back retirement and offboarding after cancellation", async () => {
  const who = await newMember();
  const live = await newDevice(who.id);
  const p = await decide(live, "pending", { account: who.id });
  const before = await snapshot(who, [live]);
  await expect(
    withOrgScope(orgId, () =>
      kernelTransaction(k, async () => {
        await k.app.get(Offboarding).offboard(orgId, who.id, "removed");
        throw new Error("boom");
      }),
    ),
  ).rejects.toThrow("boom");
  expect(await snapshot(who, [live])).toEqual(before);
  expect(await rowOf(p.hash)).toMatchObject({ outcome: "pending" });

  expect(
    (await ownerReq({ method: "DELETE", url: `/api/v1/orgs/${orgId}/members/${who.id}` }))
      .statusCode,
  ).toBe(204);
  expect(await rowOf(p.hash)).toMatchObject({ outcome: "cancelled", ...nulls });
  const audits = await db
    .selectFrom("audit_events")
    .select("id")
    .where("action", "=", "org.member.offboarded")
    .where("target", "=", who.id)
    .execute();
  expect(audits).toHaveLength(1);
});

it("refuses to leave with a decision whose owner cannot be verified", async () => {
  for (const path of ["removed", "device"] as const) {
    const who = await newMember();
    const other = await newMember();
    const live = await newDevice(who.id);
    // a pending row naming someone else than the device's owner is corrupt
    const bad = await decide(live, "pending", { account: other.id });
    const before = await snapshot(who, [live]);
    const res = await leave(path, who, live).catch((e: unknown) => e);
    const body =
      res instanceof Error
        ? { status: (res as { status?: number }).status, code: (res as { code?: string }).code }
        : {
            status: (res as { statusCode: number }).statusCode,
            code: (res as { body: string; json(): { error: { code: string } } }).body
              ? (res as { json(): { error: { code: string } } }).json().error.code
              : undefined,
          };
    expect(body).toEqual({ status: 409, code: "device.relogin_unverifiable" });
    expect(await snapshot(who, [live])).toEqual(before);
    expect((await rowOf(bad.hash))?.outcome).toBe("pending");
  }
});

it("refuses to leave while another org's decision names the same machine", async () => {
  const otherOrg = await createOrg(ownerReq, "Foreign");
  for (const path of ["removed", "device"] as const) {
    const who = await newMember();
    const live = await newDevice(who.id);
    const mine = await decide(live, "pending", { account: who.id });
    const predecessor = (await rowOf(mine.hash))?.predecessor_id as string;
    await decide(`foreign-${live}`, "cancelled", { org: otherOrg, predecessor });
    const before = await snapshot(who, [live]);
    const res = await leave(path, who, live).catch((e: unknown) => e);
    const status =
      res instanceof Error
        ? (res as { status?: number }).status
        : (res as { statusCode: number }).statusCode;
    expect(status).toBe(409);
    expect(await snapshot(who, [live])).toEqual(before);
    expect((await rowOf(mine.hash))?.outcome).toBe("pending");
  }
});
