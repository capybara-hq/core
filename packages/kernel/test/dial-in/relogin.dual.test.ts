import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { DEVICE_DIAL_IN_PROTOCOL } from "@capybara-hq/plugin-sdk/device-protocol";
import { startTestPostgres, startTestRedis, type TestContainer } from "@capybara-hq/testing";
import { Redis } from "ioredis";
import { sql } from "kysely";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type KernelSchemaDb, kernelDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import { DevicesService } from "../../src/devices/devices.service.js";
import { DialInMachines } from "../../src/dial-in/machines.js";
import { DeviceRelogin } from "../../src/dial-in/relogin.js";
import {
  cancelDeviceProposals,
  cancelElapsed,
  cancelPending,
  reloginParentBlocker,
} from "../../src/dial-in/relogin-ownership.js";
import { orgDeviceBlocker } from "../../src/erasure/device-cleanup.js";
import { sha256Hex } from "../../src/identity/hash.js";
import { KernelDb } from "../../src/infra/database/kernel-db.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { TransactionHost } from "../../src/infra/database/transaction-host.js";
import { accountsFor } from "../helpers/identity.js";
import { bootstrapFixture, fakeDialInPkg } from "../helpers/plugin-packages.js";
import {
  createOrg,
  enableExtensions,
  gate,
  PW,
  type Req,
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
const secret = () => `cap_dev_${randomBytes(32).toString("base64url")}`;
const codeInvalid = { code: "device_sign_in.code_invalid" };
const root = resolve(fileURLToPath(new URL("../../../..", import.meta.url)));
const runner = join(root, "packages/device/test/helpers/run-cli.ts");
const tsx = join(root, "node_modules/.bin/tsx");

let home: string;
/** The deployment as the CLI sees it: one URL in front of either replica. */
let proxy: Server;
let deployment: string;
let backend: () => TestKernel;
/** Finish requests the proxy forwarded, and how many replies it drops next. */
const finishes: Array<{ mode: string }> = [];
let dropFinishReplies = 0;
const paths: string[] = [];

let pg: TestContainer;
let redis: TestContainer;
let raw: ReturnType<typeof createDb>;
let db: KernelSchemaDb;
let bootstrap: Awaited<ReturnType<typeof bootstrapFixture>>;
let a: TestKernel;
let b: TestKernel;
let orgId: string;
let otherOrgId: string;
let main: Owner;

type Owner = { accountId: string; sessionId: string };
/** The web session the CLI test confirms its codes with. */
let owner: Req;

beforeAll(async () => {
  backend = () => a;
  proxy = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => {
      body += c;
    });
    req.on("end", () => {
      paths.push(req.url ?? "");
      const finish = req.url === "/api/v1/device/finish";
      if (finish) finishes.push({ mode: JSON.parse(body).mode });
      const up = request(
        {
          host: "127.0.0.1",
          port: backend().port,
          path: req.url,
          method: req.method,
          headers: req.headers,
        },
        (r) => {
          let reply = "";
          r.on("data", (c) => {
            reply += c;
          });
          r.on("end", () => {
            // delivered to the kernel, its answer lost on the way back
            if (finish && dropFinishReplies > 0) {
              dropFinishReplies--;
              res.socket?.destroy();
              return;
            }
            res.writeHead(r.statusCode ?? 502, r.headers);
            res.end(reply);
          });
        },
      );
      up.on("error", () => res.socket?.destroy());
      up.end(body);
    });
  });
  await new Promise<void>((r) => proxy.listen(0, "127.0.0.1", r));
  deployment = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
  home = mkdtempSync(join("/tmp", "drc-"));
  [pg, redis] = await Promise.all([startTestPostgres(), startTestRedis()]);
  raw = createDb(pg.url, 4);
  db = kernelDb(raw);
  bootstrap = await bootstrapFixture([
    {
      bytes: await fakeDialInPkg({ name: provider, protocol: DEVICE_DIAL_IN_PROTOCOL }),
      required: false,
    },
  ]);
  const boot = () =>
    startKernel(
      runConfig(
        { pg: pg.url, redis: redis.url },
        // the URL the device CLI is given: a proxy in front of either replica
        { roles: ["api"], http: { publicUrl: deployment } },
      ),
      { bootstrap: { dir: bootstrap.dir }, bootstrapManifest: bootstrap.manifest },
    );
  a = await boot();
  b = await boot();
  const accountId = (
    await accountsFor(db).createLocal({ login: "owner", password: PW, displayName: "Owner" })
  ).id;
  const req = await session(a, "owner");
  orgId = await createOrg(req);
  otherOrgId = await createOrg(req, "Other");
  main = { accountId, sessionId: await sessionOf(accountId) };
  await enableExtensions(raw, orgId, provider);
  await enableExtensions(raw, otherOrgId, provider);
});

afterAll(async () => {
  await new Promise((r) => proxy?.close(r));
  if (home) rmSync(home, { recursive: true, force: true });
  await b?.close();
  await a?.close();
  await raw?.destroy();
  await bootstrap?.cleanup();
  await Promise.all([pg?.stop(), redis?.stop()]);
});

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

/** A separate member, so a test can remove its membership and history without side effects. */
async function newOwner(): Promise<Owner> {
  const login = `m${randomBytes(6).toString("hex")}`;
  const { id } = await accountsFor(db).createLocal({ login, password: PW, displayName: login });
  await db
    .insertInto("memberships")
    .values({ org_id: orgId, account_id: id, role: "member" })
    .execute();
  await session(a, login);
  return { accountId: id, sessionId: await sessionOf(id) };
}

async function seed(owner: Owner = main, org = orgId) {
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
  return propose({ orgId: org, deviceId, predecessorId, original, owner });
}

async function propose(target: {
  orgId: string;
  deviceId: string;
  predecessorId: string;
  original: string;
  owner: Owner;
}) {
  const candidate = secret();
  await sql`insert into capybara.device_relogin
    (candidate_hash, code_hash, org_id, device_id, predecessor_id, account_id, session_id, provider, machine, expires_at)
    values (${sha256Hex(candidate)},${sha256Hex(randomUUID())},${target.orgId},${target.deviceId},
      ${target.predecessorId},${target.owner.accountId},${target.owner.sessionId},${provider},
      ${JSON.stringify(machine)}::jsonb,clock_timestamp()+interval '10 minutes')`.execute(raw);
  return { ...target, candidate };
}

type Proposal = Awaited<ReturnType<typeof seed>>;
async function finish(k: TestKernel, p: Proposal, mode: "commit" | "resolve") {
  const { orgId, deviceId, candidate, original } = p;
  const target = { orgId, deviceId, candidate };
  return withOrgScope(orgId, () =>
    k.app
      .get(DeviceRelogin)
      .finish(mode === "commit" ? { ...target, mode, original } : { ...target, mode }),
  );
}

const hashOf = (p: Proposal) => sha256Hex(p.candidate);

/** The decision row exactly as PostgreSQL stores it. */
async function evidence(p: Proposal) {
  const { rows } = await sql<{
    row: string;
  }>`select to_jsonb(r)::text as row from capybara.device_relogin r where candidate_hash=${hashOf(p)}`.execute(
    raw,
  );
  return rows.map((r) => r.row);
}

async function checkMachines(p: Proposal, successorId: string | null) {
  const rows = await db
    .selectFrom("device_machines")
    .select(["id", "credential_hash", "revoked_at"])
    .where("device_id", "=", p.deviceId)
    .execute();
  expect(rows).toHaveLength(successorId ? 2 : 1);
  expect(rows.filter((r) => r.revoked_at === null)).toEqual([
    {
      id: successorId ?? p.predecessorId,
      credential_hash: sha256Hex(successorId ? p.candidate : p.original),
      revoked_at: null,
    },
  ]);
  const audits = await db
    .selectFrom("audit_events")
    .select("id")
    .where("target", "=", p.deviceId)
    .where("action", "=", "device.machine_connected")
    .execute();
  expect(audits).toHaveLength(successorId ? 1 : 0);
}

async function inOrg<T>(k: TestKernel, org: string, fn: (db: KernelSchemaDb) => Promise<T>) {
  return withOrgScope(org, () =>
    k.app.get(TransactionHost).run(() => fn(k.app.get(KernelDb).db as KernelSchemaDb)),
  );
}

// The gate opens only after PostgreSQL confirms that the second backend is waiting.
async function contend<T, U>(
  hold: () => Promise<T>,
  wait: () => Promise<U>,
  beforeUnlock?: () => Promise<void>,
) {
  const held = gate();
  const release = gate();
  let pid = 0;
  const first = withOrgScope(orgId, () =>
    a.app.get(TransactionHost).run(async () => {
      const backend = await sql<{ pid: number }>`select pg_backend_pid() as pid`.execute(
        a.app.get(KernelDb).db,
      );
      pid = backend.rows[0]?.pid ?? 0;
      const result = await hold();
      held.open();
      await release.promise;
      await beforeUnlock?.();
      return result;
    }),
  );
  await Promise.race([held.promise, first]);
  const second = wait();
  try {
    await Promise.race([
      second.then(() => {
        throw Error("Decision escaped the first transaction");
      }),
      waitFor(
        async () =>
          (
            await sql`select 1 from pg_stat_activity where ${pid} = any(pg_blocking_pids(pid))`.execute(
              raw,
            )
          ).rows.length > 0,
      ),
    ]);
  } finally {
    release.open();
  }
  return Promise.all([first, second] as const);
}

// Pause the first real finish inside PostgreSQL after its terminal update.
// Release only once the second backend queues behind that exact transaction.
async function raceDecisions<T, U>(first: () => Promise<T>, second: () => Promise<U>) {
  await sql`create function capybara.hold_relogin() returns trigger language plpgsql as
    $$ begin perform pg_advisory_xact_lock(15560287); return new; end $$`.execute(raw);
  try {
    await sql`create trigger hold_relogin after update of outcome on capybara.device_relogin
      for each row execute function capybara.hold_relogin()`.execute(raw);
    const pair = await raw.transaction().execute(async (trx) => {
      const lock = await sql<{
        pid: number;
      }>`select pg_backend_pid() as pid, pg_advisory_xact_lock(15560287)`.execute(trx);
      const waitBehind = async (pid: number, operation: Promise<unknown>) =>
        Promise.race([
          operation.then(() => {
            throw Error("Decision completed before the barrier");
          }),
          waitFor(
            async () =>
              (
                await sql<{ pid: number }>`select pid from pg_stat_activity
          where datname=current_database() and ${pid}=any(pg_blocking_pids(pid))`.execute(trx)
              ).rows[0]?.pid,
          ),
        ]);
      const winner = first();
      const pid = await waitBehind(lock.rows[0]?.pid ?? 0, winner);
      const waiter = second();
      await waitBehind(pid, waiter);
      return [winner, waiter] as const;
    });
    return await Promise.all(pair);
  } finally {
    await sql`drop function capybara.hold_relogin() cascade`.execute(raw);
  }
}

it("requires locked personal ownership for both finish modes", async () => {
  // A verified soft delete keeps the decision readable after membership and history are gone.
  for (const mode of ["commit", "resolve"] as const) {
    const owner = await newOwner();
    const p = await seed(owner);
    const decided = await finish(a, p, mode);
    expect(decided.outcome).toBe(mode === "commit" ? "committed" : "cancelled");
    await db.deleteFrom("device_machines").where("device_id", "=", p.deviceId).execute();
    await db
      .deleteFrom("memberships")
      .where("org_id", "=", orgId)
      .where("account_id", "=", owner.accountId)
      .execute();
    await db
      .updateTable("devices")
      .set({ deleted_at: new Date() })
      .where("id", "=", p.deviceId)
      .execute();
    for (const k of [a, b, a]) {
      for (const again of ["commit", "resolve"] as const)
        expect(await finish(k, p, again)).toEqual({ ...decided, current: false });
    }
    expect(
      await db
        .selectFrom("device_machines")
        .select("id")
        .where("device_id", "=", p.deviceId)
        .execute(),
    ).toEqual([]);
  }

  // Missing, nonpersonal, foreign and conflicting mappings stay unchanged, even when expired.
  const stranger = await newOwner();
  const breaks: Record<string, (p: Proposal) => Promise<void>> = {
    missing: async (p) => {
      await db.deleteFrom("device_machines").where("device_id", "=", p.deviceId).execute();
      await db.deleteFrom("devices").where("id", "=", p.deviceId).execute();
    },
    nonpersonal: async (p) => {
      await sql`alter table capybara.devices drop constraint devices_owner_kind_check`.execute(raw);
      await sql`update capybara.devices set owner_kind='shared' where id=${p.deviceId}`.execute(
        raw,
      );
    },
    foreign: async (p) => {
      await db
        .updateTable("devices")
        .set({ owner_account_id: stranger.accountId })
        .where("id", "=", p.deviceId)
        .execute();
    },
    conflicting: async (p) => {
      await db
        .updateTable("device_machines")
        .set({ account_id: stranger.accountId })
        .where("id", "=", p.predecessorId)
        .execute();
    },
  };
  for (const [kind, damage] of Object.entries(breaks)) {
    for (const terminal of [undefined, "commit", "resolve"] as const) {
      const p = await seed();
      if (terminal) await finish(a, p, terminal);
      await sql`update capybara.device_relogin set expires_at=clock_timestamp()-interval '1 second'
        where candidate_hash=${hashOf(p)} and outcome='pending'`.execute(raw);
      await damage(p);
      try {
        const before = await evidence(p);
        expect(before, `${kind} ${terminal ?? "pending"}`).toHaveLength(1);
        for (const k of [a, b])
          for (const mode of ["commit", "resolve"] as const)
            await expect(finish(k, p, mode), `${kind} ${terminal} ${mode}`).rejects.toMatchObject(
              codeInvalid,
            );
        expect(await evidence(p)).toEqual(before);
      } finally {
        if (kind === "nonpersonal") {
          await sql`update capybara.devices set owner_kind='personal' where id=${p.deviceId}`.execute(
            raw,
          );
          await sql`alter table capybara.devices add constraint devices_owner_kind_check
            check (owner_kind in ('personal'))`.execute(raw);
        }
      }
    }
  }

  // An absent decision is unknown even while the machine history survives.
  const p = await seed();
  const before = await db.selectFrom("device_relogin").select("candidate_hash").execute();
  for (const mode of ["commit", "resolve"] as const)
    await expect(finish(a, { ...p, candidate: secret() }, mode)).rejects.toMatchObject(codeInvalid);
  expect(await db.selectFrom("device_relogin").select("candidate_hash").execute()).toEqual(before);
  await checkMachines(p, null);
});

it.each([
  ["commit", "resolve"],
  ["resolve", "commit"],
] as const)("%s then %s agree on one outcome across replicas", async (firstMode, secondMode) => {
  const p = await seed();
  const [first, second] = await raceDecisions(
    () => finish(a, p, firstMode),
    () => finish(b, p, secondMode),
  );
  expect(second.outcome).toBe(first.outcome);
  expect(second).toEqual(first);
  expect(first).toMatchObject({
    outcome: firstMode === "commit" ? "committed" : "cancelled",
    current: true,
    predecessorId: p.predecessorId,
    deviceId: p.deviceId,
  });
  // This test file owns its dedicated Valkey container.
  const cache = new Redis(redis.url);
  try {
    await cache.flushdb();
    expect(await finish(b, p, "resolve")).toEqual(first);
    expect(await finish(a, p, "commit")).toEqual(first);
  } finally {
    cache.disconnect();
  }
  if (firstMode === "commit") expect(first.successorId).toBeTruthy();
  else expect(first.successorId).toBeNull();
  await checkMachines(p, first.successorId);
});

it("rechecks expiry after waiting and retains only the cancellation", async () => {
  const p = await seed();
  const [, result] = await contend(
    async () => {
      await sql`update capybara.device_relogin set expires_at=clock_timestamp()-interval '1 second' where candidate_hash=${hashOf(p)}`.execute(
        a.app.get(KernelDb).db,
      );
    },
    () => finish(b, p, "commit"),
  );
  expect(result).toMatchObject({ outcome: "cancelled", current: true, successorId: null });
  expect(await finish(a, p, "resolve")).toEqual(result);
  const record =
    await sql`select outcome,account_id,session_id,provider,machine,expires_at from capybara.device_relogin where candidate_hash=${hashOf(p)}`.execute(
      raw,
    );
  expect(record.rows).toEqual([
    {
      outcome: "cancelled",
      account_id: null,
      session_id: null,
      provider: null,
      machine: null,
      expires_at: null,
    },
  ]);
  await checkMachines(p, null);
});

it("refuses another org scope, a wrong target and a wrong original credential", async () => {
  const p = await seed();
  await expect(
    withOrgScope(otherOrgId, () =>
      a.app.get(DeviceRelogin).finish({
        mode: "resolve",
        orgId,
        deviceId: p.deviceId,
        candidate: p.candidate,
      }),
    ),
  ).rejects.toMatchObject(codeInvalid);
  await expect(finish(a, { ...p, orgId: otherOrgId }, "resolve")).rejects.toMatchObject(
    codeInvalid,
  );
  for (const change of [
    { deviceId: randomUUID() },
    { candidate: secret() },
    { original: secret() },
  ])
    await expect(finish(a, { ...p, ...change }, "commit")).rejects.toMatchObject(codeInvalid);
  expect(await evidence(p)).toHaveLength(1);
  expect(
    await db
      .selectFrom("device_relogin")
      .select("outcome")
      .where("candidate_hash", "=", hashOf(p))
      .executeTakeFirstOrThrow(),
  ).toEqual({ outcome: "pending" });
  await checkMachines(p, null);
});

it("does not issue past the legacy settlement fence", async () => {
  const p = await seed();
  await db
    .updateTable("device_machines")
    .set({ legacy_settlement_fence: randomUUID() })
    .where("id", "=", p.predecessorId)
    .execute();
  const before = await evidence(p);
  await expect(finish(b, p, "commit")).rejects.toMatchObject({ code: "sandbox.busy" });
  expect(await evidence(p)).toEqual(before);
  await checkMachines(p, null);
});

it("rejects a second proposal for A and reports supersession after logout", async () => {
  const p = await seed();
  const stale = await propose(p);
  const [result] = await raceDecisions(
    () => finish(a, p, "commit"),
    async () => {
      await expect(finish(b, stale, "commit")).rejects.toMatchObject(codeInvalid);
    },
  );
  expect(result.outcome).toBe("committed");
  await checkMachines(p, result.successorId);
  await withOrgScope(orgId, () =>
    a.app.get(DialInMachines).revokeMachine(result.successorId as string),
  );
  expect(await finish(b, p, "resolve")).toEqual({ ...result, current: false });
  expect(await finish(b, stale, "resolve")).toMatchObject({ outcome: "cancelled", current: false });
});

it.each(["org", "membership"] as const)(
  "waits for the %s lock before taking the device",
  async (kind) => {
    const p = await seed();
    const kernel = a.app.get(KernelDb);
    const [, result] = await contend(
      async () => {
        if (kind === "membership") {
          await kernel
            .selectFrom("memberships")
            .select("role")
            .where("org_id", "=", orgId)
            .where("account_id", "=", main.accountId)
            .forNoKeyUpdate()
            .executeTakeFirstOrThrow();
          return;
        }
        await kernel
          .selectFrom("orgs")
          .select("id")
          .where("id", "=", orgId)
          .forNoKeyUpdate()
          .executeTakeFirstOrThrow();
      },
      () => finish(b, p, "commit"),
      async () => {
        await kernel
          .selectFrom("devices")
          .select("id")
          .where("org_id", "=", orgId)
          .where("id", "=", p.deviceId)
          .forNoKeyUpdate()
          .noWait()
          .executeTakeFirstOrThrow();
      },
    );
    expect(result.outcome).toBe("committed");
  },
);

async function seedAuthority(p: Proposal) {
  const { deviceId, predecessorId } = p;
  const root = randomUUID();
  await sql`insert into capybara.conversations(id,org_id,account_id,kind,external)
    values (${root},${orgId},${main.accountId},'external','{}')`.execute(raw);
  await db
    .insertInto("conversation_device_directories")
    .values({
      org_id: orgId,
      device_id: deviceId,
      root_conversation_id: root,
      id: randomUUID(),
      path: "/original",
      granted_by: main.accountId,
    })
    .execute();
  await db
    .insertInto("device_private_hosts")
    .values({
      org_id: orgId,
      device_id: deviceId,
      id: randomUUID(),
      host: "original.test",
      granted_by: main.accountId,
    })
    .execute();
  await sql`insert into capybara.device_instances(org_id,device_id,provider,status,handle)
    values (${orgId},${deviceId},${provider},'running','{"id":"original"}')`.execute(raw);
  await sql`insert into capybara.device_service_placements
    (org_id,device_id,account_id,extension,service,placement_id,generation,status,spec,digest,machine_id,epoch)
    values (${orgId},${deviceId},${main.accountId},'local-agents','agents',${randomUUID()},1,'ready','{}','digest',${predecessorId},'original')`.execute(
    raw,
  );
  await sql`insert into capybara.device_owner_consents(id,org_id,device_id,account_id,machine_id,epoch,kind,decision)
    values (${randomUUID()},${orgId},${deviceId},${main.accountId},${predecessorId},'original','hostServices','{}')`.execute(
    raw,
  );
}

async function snapshot(p: Proposal) {
  const { deviceId } = p;
  const tables = [
    "device_machines",
    "device_instances",
    "conversation_device_directories",
    "device_private_hosts",
    "device_owner_consents",
    "device_service_placements",
    "device_enrollment_debts",
  ] as const;
  return {
    decision: await evidence(p),
    device: await Promise.all(
      tables.map((table) =>
        db.selectFrom(table).selectAll().where("device_id", "=", deviceId).execute(),
      ),
    ),
    epochs: await db
      .selectFrom("permission_authority_epochs")
      .selectAll()
      .where("id", "=", deviceId)
      .execute(),
    audits: await db
      .selectFrom("audit_events")
      .selectAll()
      .where("target", "=", deviceId)
      .execute(),
    outbox: (
      await sql`select * from capybara.outbox where data->>'deviceId'=${deviceId}`.execute(raw)
    ).rows,
  };
}

it("rolls back every write when PostgreSQL revokes zero rows", async () => {
  const p = await seed();
  await seedAuthority(p);
  const before = await snapshot(p);
  await sql`create function capybara.skip_revocation() returns trigger language plpgsql as
    $$ begin return null; end $$`.execute(raw);
  try {
    await sql`create trigger skip_revocation before update of revoked_at on capybara.device_machines
      for each row execute function capybara.skip_revocation()`.execute(raw);
    await expect(finish(a, p, "commit")).rejects.toThrow("no result");
    expect(await snapshot(p)).toEqual(before);
    await checkMachines(p, null);
  } finally {
    await sql`drop function capybara.skip_revocation() cascade`.execute(raw);
  }
  const retry = await finish(b, p, "commit");
  expect(retry.outcome).toBe("committed");
  await checkMachines(p, retry.successorId);
  expect((await snapshot(p)).device.at(-1)).toHaveLength(1);
});

async function expectExpiryWhileBlocked(p: Proposal, hold: () => Promise<unknown>) {
  const hash = hashOf(p);
  await sql`update capybara.device_relogin set expires_at=clock_timestamp()+interval '2 seconds' where candidate_hash=${hash}`.execute(
    raw,
  );
  const [, result] = await contend(
    hold,
    () => finish(b, p, "commit"),
    async () => {
      await waitFor(
        async () =>
          (
            await sql`select 1 from capybara.device_relogin where candidate_hash=${hash} and expires_at<=clock_timestamp()`.execute(
              raw,
            )
          ).rows.length > 0,
      );
    },
  );
  expect(result).toMatchObject({ outcome: "cancelled", current: true, successorId: null });
  await checkMachines(p, null);
  expect(
    await db
      .selectFrom("device_relogin")
      .select(["outcome", "session_id", "machine", "expires_at"])
      .where("candidate_hash", "=", hash)
      .executeTakeFirstOrThrow(),
  ).toEqual({ outcome: "cancelled", session_id: null, machine: null, expires_at: null });
  expect(await finish(a, p, "commit")).toEqual(result);
}

it("rolls back a late replacement held past expiry and persists only cancellation", async () => {
  const p = await seed();
  await seedAuthority(p);
  const before = await snapshot(p);
  await expectExpiryWhileBlocked(p, () =>
    a.app
      .get(KernelDb)
      .selectFrom("device_instances")
      .select("device_id")
      .where("org_id", "=", orgId)
      .where("device_id", "=", p.deviceId)
      .forUpdate()
      .executeTakeFirstOrThrow(),
  );
  const after = await snapshot(p);
  expect({ ...after, decision: before.decision }).toEqual(before);
});

it("refuses nested finish before writes even if the outer transaction swallows the error", async () => {
  const p = await seed();
  const before = await snapshot(p);
  const caught = await withOrgScope(orgId, () =>
    a.app.get(TransactionHost).run(async () => {
      try {
        await finish(a, p, "commit");
      } catch (error) {
        return error;
      }
      return null;
    }),
  );
  expect(caught).toMatchObject({ message: "Device re-login must start outside a transaction" });
  expect(await snapshot(p)).toEqual(before);
});

it("cancels an expired approval before rejecting a revoked session after a lock wait", async () => {
  const p = await seed();
  try {
    await expectExpiryWhileBlocked(p, () =>
      a.app
        .get(KernelDb)
        .updateTable("sessions")
        .set({ revoked_at: new Date() })
        .where("id", "=", main.sessionId)
        .executeTakeFirstOrThrow(),
    );
  } finally {
    await db
      .updateTable("sessions")
      .set({ revoked_at: null })
      .where("id", "=", main.sessionId)
      .execute();
  }
});

it("reads the committed outcome after the approving session is revoked", async () => {
  const p = await seed();
  const result = await finish(a, p, "commit");
  expect(result.outcome).toBe("committed");
  await db
    .updateTable("sessions")
    .set({ revoked_at: new Date() })
    .where("id", "=", main.sessionId)
    .execute();
  try {
    expect(await finish(b, p, "resolve")).toEqual(result);
    expect(await finish(b, p, "commit")).toEqual(result);
    await checkMachines(p, result.successorId);
  } finally {
    await db
      .updateTable("sessions")
      .set({ revoked_at: null })
      .where("id", "=", main.sessionId)
      .execute();
  }
});

it("rechecks the session after a concurrent sign-out and still allows resolve", async () => {
  const p = await seed();
  try {
    await contend(
      () =>
        a.app
          .get(KernelDb)
          .updateTable("sessions")
          .set({ revoked_at: new Date() })
          .where("id", "=", main.sessionId)
          .execute(),
      async () => {
        await expect(finish(b, p, "commit")).rejects.toMatchObject(codeInvalid);
      },
    );
    expect(await finish(b, p, "resolve")).toMatchObject({ outcome: "cancelled", current: true });
    await checkMachines(p, null);
  } finally {
    await db
      .updateTable("sessions")
      .set({ revoked_at: null })
      .where("id", "=", main.sessionId)
      .execute();
  }
});

it("cannot resurrect a machine after a competing logout", async () => {
  const p = await seed();
  await contend(
    () =>
      a.app.get(DialInMachines).logOut({
        orgId,
        accountId: main.accountId,
        deviceId: p.deviceId,
        machineId: p.predecessorId,
      }),
    async () => {
      await expect(finish(b, p, "commit")).rejects.toMatchObject(codeInvalid);
    },
  );
  expect(await finish(b, p, "resolve")).toMatchObject({ outcome: "cancelled", current: false });
  expect(
    await db
      .selectFrom("device_machines")
      .select("id")
      .where("device_id", "=", p.deviceId)
      .where("revoked_at", "is", null)
      .execute(),
  ).toEqual([]);
});

it("cancels only overdue proposals on one device", async () => {
  const p = await seed();
  const live = await propose(p);
  const sibling = await seed();
  await sql`update capybara.device_relogin set expires_at=clock_timestamp()-interval '1 second'
    where candidate_hash in (${hashOf(p)},${hashOf(sibling)})`.execute(raw);
  await inOrg(a, orgId, (tx) => cancelElapsed(tx, orgId, p.deviceId));
  for (const item of [p, live, sibling]) {
    const row = await db
      .selectFrom("device_relogin")
      .select(["outcome", "session_id"])
      .where("candidate_hash", "=", hashOf(item))
      .executeTakeFirstOrThrow();
    expect(row).toEqual(
      item === p
        ? { outcome: "cancelled", session_id: null }
        : { outcome: "pending", session_id: main.sessionId },
    );
  }
  await checkMachines(p, null);
});

it("cancels every pending proposal of the given devices and preserves winners", async () => {
  const first = await seed();
  const second = await seed();
  const committed = await seed();
  const won = await finish(a, committed, "commit");
  const cancelled = await seed();
  await finish(a, cancelled, "resolve");
  const unrelated = await seed();
  const pending = [first, await propose(first), second];
  await sql`update capybara.device_relogin set expires_at=clock_timestamp()-interval '1 second'
    where candidate_hash=${hashOf(second)}`.execute(raw);
  const winners = await Promise.all([committed, cancelled].map(evidence));
  await inOrg(a, orgId, (tx) =>
    cancelDeviceProposals(
      tx,
      orgId,
      [second, committed, cancelled, first].map((p) => p.deviceId),
    ),
  );
  for (const p of pending)
    expect(
      await db
        .selectFrom("device_relogin")
        .select([
          "outcome",
          "successor_id",
          "account_id",
          "session_id",
          "provider",
          "machine",
          "expires_at",
        ])
        .where("candidate_hash", "=", hashOf(p))
        .executeTakeFirstOrThrow(),
    ).toEqual({
      outcome: "cancelled",
      successor_id: null,
      account_id: null,
      session_id: null,
      provider: null,
      machine: null,
      expires_at: null,
    });
  expect(await Promise.all([committed, cancelled].map(evidence))).toEqual(winners);
  expect(await finish(b, committed, "resolve")).toEqual(won);
  expect((await evidence(unrelated))[0]).toContain('"outcome": "pending"');
  // A prior winner is verified and kept; a repeated cancellation changes nothing.
  expect(
    await inOrg(a, orgId, (tx) => cancelPending(tx, orgId, committed.deviceId, hashOf(committed))),
  ).toBe(false);
  expect(
    await inOrg(a, orgId, (tx) => cancelPending(tx, orgId, unrelated.deviceId, hashOf(unrelated))),
  ).toBe(true);
  for (const p of pending) await checkMachines(p, null);
});

it("rejects cancellation of unverifiable rows unchanged", async () => {
  const p = await seed();
  const stranger = await newOwner();
  await db
    .updateTable("devices")
    .set({ owner_account_id: stranger.accountId })
    .where("id", "=", p.deviceId)
    .execute();
  const before = await evidence(p);
  await expect(
    inOrg(a, orgId, (tx) => cancelPending(tx, orgId, p.deviceId, hashOf(p))),
  ).rejects.toThrow();
  await expect(
    inOrg(a, orgId, (tx) => cancelDeviceProposals(tx, orgId, [p.deviceId])),
  ).rejects.toThrow();
  expect(await evidence(p)).toEqual(before);
});

it("keeps a device with decisions from physical removal and a referenced machine from erasure", async () => {
  const p = await seed();
  await finish(a, p, "resolve");
  // The guard blocks device removal while any decision survives, whatever its outcome.
  expect(await inOrg(a, orgId, (tx) => reloginParentBlocker(tx, p.deviceId))).toBe(
    "device_relogin",
  );
  const free = await seed();
  await db.deleteFrom("device_relogin").where("candidate_hash", "=", hashOf(free)).execute();
  expect(await inOrg(a, orgId, (tx) => reloginParentBlocker(tx, free.deviceId))).toBeUndefined();

  // A historical machine of an erased account on another owner's device stays while a
  // decision names it, so conflicting ownership evidence is never lost.
  const erased = await newOwner();
  const historical = randomUUID();
  await db
    .insertInto("device_machines")
    .values({
      id: historical,
      org_id: orgId,
      device_id: free.deviceId,
      account_id: erased.accountId,
      credential_hash: sha256Hex(secret()),
      name: "old",
      os: "linux",
      arch: "x64",
      revoked_at: new Date(),
    })
    .execute();
  await db
    .updateTable("accounts")
    .set({ status: "disabled", erasure_requested: true })
    .where("id", "=", erased.accountId)
    .execute();
  const conflicting = await propose({ ...free, predecessorId: historical });
  const erase = () =>
    inOrg(a, orgId, () =>
      a.app.get(DevicesService).eraseHistoricalMachine(orgId, erased.accountId),
    );
  expect(await erase()).toEqual({ blocked: "device_relogin" });
  expect(
    await db.selectFrom("device_machines").select("id").where("id", "=", historical).execute(),
  ).toHaveLength(1);
  await db.deleteFrom("device_relogin").where("candidate_hash", "=", hashOf(conflicting)).execute();
  expect(await erase()).toBe(true);
  expect(
    await db.selectFrom("device_machines").select("id").where("id", "=", historical).execute(),
  ).toEqual([]);
});

it("reports a decision naming a device of another org as a shared device reference", async () => {
  const foreign = await seed(main, otherOrgId);
  const blocker = () => inOrg(a, otherOrgId, (tx) => orgDeviceBlocker(tx, otherOrgId));
  const baseline = await blocker();
  expect(baseline).not.toBe("shared-device-reference");
  await sql`insert into capybara.device_relogin (candidate_hash, code_hash, org_id, device_id, predecessor_id, outcome)
    values (${sha256Hex(secret())},${sha256Hex(randomUUID())},${orgId},${foreign.deviceId},${foreign.predecessorId},'cancelled')`.execute(
    raw,
  );
  expect(await blocker()).toBe("shared-device-reference");
});

/** One CLI run in the isolated HOME: its exit code and JSON events. */
async function cli(
  args: string[],
  onVerification?: (userCode: string) => Promise<void>,
): Promise<{ code: number; events: Array<Record<string, unknown>>; stderr: string }> {
  const child: ChildProcessWithoutNullStreams = spawn(
    tsx,
    [
      "--tsconfig",
      join(root, "tsconfig.base.json"),
      "--conditions=@capybara-hq/source",
      runner,
      ...args,
    ],
    {
      cwd: home,
      env: { PATH: process.env.PATH ?? "", HOME: home, LANG: "en_US.UTF-8" },
    },
  );
  const events: Array<Record<string, unknown>> = [];
  let stderr = "";
  child.stderr.on("data", (c) => {
    stderr += c;
  });
  const lines = createInterface({ input: child.stdout });
  const handled: Promise<void>[] = [];
  lines.on("line", (line) => {
    let event: Record<string, unknown>;
    try {
      event = JSON.parse(line);
    } catch {
      return;
    }
    events.push(event);
    if (event.event === "verification" && onVerification)
      handled.push(
        onVerification(String(event.userCode)).catch((error: unknown) => {
          // a failed approval would leave the program polling until its code expires
          child.kill();
          throw error;
        }),
      );
    // the two consent questions: host services yes, outside the sandbox no
    if (event.event === "question")
      child.stdin.write(
        `${JSON.stringify({ answer: event.id === "host-services" ? "yes" : "no" })}\n`,
      );
  });
  const code = await new Promise<number>((r) => child.on("close", (c) => r(c ?? 1)));
  await Promise.all(handled);
  return { code, events, stderr };
}

const login = (approve: (userCode: string) => Promise<void>) =>
  cli(["login", "--url", deployment, "--json", "--no-browser"], approve);

async function choices(userCode: string) {
  const res = await owner({
    method: "GET",
    url: `/api/v1/device/providers?orgId=${orgId}&userCode=${userCode}`,
  });
  expect(res.statusCode, res.body).toBe(200);
  return (
    res.json() as {
      providers: {
        plugin: string;
        devices: { id: string; machineId?: string; selection?: string }[];
      }[];
    }
  ).providers.flatMap((p) => p.devices);
}

async function confirm(body: Record<string, unknown>) {
  const res = await owner({
    method: "POST",
    url: "/api/v1/device/confirm",
    payload: { orgId, provider, ...body },
  });
  expect(res.statusCode, res.body).toBe(200);
  return res.json() as Record<string, unknown>;
}

const machinesOf = (deviceId: string) =>
  db
    .selectFrom("device_machines")
    .select(["id", "revoked_at", "credential_hash"])
    .where("device_id", "=", deviceId)
    .orderBy("created_at")
    .execute();

const connection = (deviceId: string) => join(home, ".capybara", "device", "connections", deviceId);
const storedSecret = (deviceId: string) => {
  const dir = connection(deviceId);
  const pointer = join(dir, "generation.json");
  const pair = existsSync(pointer)
    ? join(dir, "generations", JSON.parse(readFileSync(pointer, "utf8")).generation)
    : dir;
  const file = join(pair, "credential.json");
  return existsSync(file)
    ? (JSON.parse(readFileSync(file, "utf8")).credential as string)
    : undefined;
};

it("never resends after a lost reply: the other replica resolves, publishes and logs out the successor", async () => {
  // a member of its own: other tests here sign the shared owner out and fill its device quota
  const name = `cli${randomBytes(4).toString("hex")}`;
  const { id } = await accountsFor(db).createLocal({
    login: name,
    password: PW,
    displayName: name,
  });
  await db
    .insertInto("memberships")
    .values({ org_id: orgId, account_id: id, role: "member" })
    .execute();
  owner = await session(a, name);
  // a first login: a new device, issued at once
  let deviceId = "";
  const first = await login(async (userCode) => {
    const created = await confirm({ userCode, name: "box" });
    deviceId = String(created.deviceId);
  });
  expect(first.code, first.stderr).toBe(0);
  const [original] = await machinesOf(deviceId);
  expect(original?.revoked_at).toBeNull();
  const originalSecret = storedSecret(deviceId) as string;
  expect(sha256Hex(originalSecret)).toBe(original?.credential_hash);

  // a re-login of the same device: the commit lands, its reply and the resolve reply are lost
  dropFinishReplies = 2;
  const second = await login(async (userCode) => {
    const choice = (await choices(userCode)).find((d) => d.id === deviceId);
    expect(choice?.machineId).toBe(original?.id);
    const proposed = await confirm({ userCode, deviceId, selection: choice?.selection });
    expect(proposed).toMatchObject({ deviceId, pending: true, predecessorId: original?.id });
  });
  expect(second.code).toBe(1);
  expect(second.stderr).toContain("login --url");
  expect(finishes.map((f) => f.mode)).toEqual(["commit", "resolve"]);
  const replaced = await machinesOf(deviceId);
  expect(replaced).toHaveLength(2);
  expect(replaced[0]?.revoked_at).not.toBeNull();
  const successor = replaced[1];
  expect(successor?.revoked_at).toBeNull();
  // nothing published here yet: the original stays selected and nothing new runs
  expect(storedSecret(deviceId)).toBe(originalSecret);

  // the other replica answers the restart: resolve only, no new code, no second commit
  backend = () => b;
  paths.length = 0;
  const recovered = await cli(["login", "--url", deployment, "--json", "--no-browser"]);
  expect(recovered.code, recovered.stderr).toBe(0);
  expect(paths).toEqual(["/api/v1/device/finish"]);
  expect(finishes.map((f) => f.mode)).toEqual(["commit", "resolve", "resolve"]);
  expect(recovered.events).toContainEqual(
    expect.objectContaining({ event: "recovered", deviceId, outcome: "replaced" }),
  );
  const published = storedSecret(deviceId) as string;
  expect(sha256Hex(published)).toBe(successor?.credential_hash);
  expect(await machinesOf(deviceId)).toHaveLength(2);

  // logout gives the successor up once and never falls back to the original
  paths.length = 0;
  const out = await cli(["logout", "-c", deviceId]);
  expect(out.code, out.stderr).toBe(0);
  expect(paths).toEqual(["/api/v1/device/logout"]);
  expect((await machinesOf(deviceId)).every((m) => m.revoked_at !== null)).toBe(true);
  expect(storedSecret(deviceId)).toBeUndefined();
  // the connection is gone: a rerun finds nothing to log out and sends nothing
  paths.length = 0;
  const again = await cli(["logout", "-c", deviceId]);
  expect(again.code).toBe(1);
  expect(again.stderr).toContain("no usable connection");
  expect(paths).toEqual([]);
});
