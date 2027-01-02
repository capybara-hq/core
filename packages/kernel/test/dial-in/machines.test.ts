import { generateKeyPairSync, randomUUID } from "node:crypto";
import { startTestPostgres, startTestRedis, type TestContainer } from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { KernelSchemaDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import type { DispatchTarget } from "../../src/dial-in/envelope.js";
import { DialInMachines } from "../../src/dial-in/machines.js";
import { asPlatform, withOrgScope } from "../../src/infra/database/org-scope.js";
import { TransactionHost } from "../../src/infra/database/transaction-host.js";
import type { RefusalReason } from "../../src/infra/logging/refusal-diagnostics.js";
import { OUTBOX_DISPATCH_FAILS } from "../../src/infra/outbox/outbox.dispatcher.js";
import { acctTopic } from "../../src/invalidation/hints.js";
import { InvalidationHints } from "../../src/invalidation/invalidation-hints.js";
import { legacyDbFor } from "../helpers/conversations.js";
import { accountsFor } from "../helpers/identity.js";
import { testMembers } from "../helpers/members.js";
import {
  createOrg,
  PW,
  runConfig,
  session,
  startKernel,
  type TestKernel,
} from "../helpers/runs.js";

/**
 * Machine rows and credentials (environments spec §13.2): one active machine per device
 * device, a credential accepted only while the machine, its device, the org and the
 * person's membership all stand.
 */

let pgc: TestContainer;
let rd: TestContainer;
let raw: ReturnType<typeof createDb>;
let db: KernelSchemaDb;
let k: TestKernel;
let machines: DialInMachines;
let txHost: TransactionHost;
let ownerId: string;
let orgId: string;

const authenticate = (credential: string) =>
  asPlatform("look up the fixture machine credential", () => machines.authenticate(credential));

beforeAll(async () => {
  [pgc, rd] = await Promise.all([startTestPostgres(), startTestRedis()]);
  raw = createDb(pgc.url, 3);
  db = legacyDbFor(raw);
  k = await startKernel(runConfig({ pg: pgc.url, redis: rd.url }, { roles: ["api"] }), {
    // Keep the owed kill visible even when the outbox fast path runs before the assertion.
    overrides: [
      { provide: OUTBOX_DISPATCH_FAILS, useValue: (queue) => queue === "cap-kernel-maintenance" },
    ],
  });
  machines = k.app.get(DialInMachines);
  txHost = k.app.get(TransactionHost);
  ownerId = (await accountsFor(db).createLocal({ login: "owner", password: PW, displayName: "O" }))
    .id;
  orgId = await createOrg(await session(k, "owner"));
});

afterAll(async () => {
  await k?.close();
  await raw?.destroy();
  await Promise.all([pgc?.stop(), rd?.stop()]);
});

async function member(org = orgId): Promise<string> {
  const login = `m-${randomUUID().slice(0, 8)}`;
  const id = (await accountsFor(db).createLocal({ login, password: PW, displayName: login })).id;
  await testMembers(db).add(org, id, "member", ownerId);
  return id;
}

/**
 * A dial-in device of `accountId` with a signed-in machine; returns the ids and the credential.
 * Its provider is not loaded here: the machine rows and credentials never ask it.
 */
async function connected(accountId: string, org = orgId) {
  return withOrgScope(org, () =>
    txHost.run(async () => {
      const deviceId = randomUUID();
      await db
        .insertInto("devices")
        .values({
          id: deviceId,
          org_id: org,
          owner_kind: "personal",
          owner_account_id: accountId,
          name: `Box ${deviceId.slice(0, 6)}`,
          provider: "fake-dial-in",
        })
        .execute();
      const issued = await machines.issue({
        orgId: org,
        deviceId,
        accountId,
        name: "box",
        os: "linux",
        arch: "x64",
        programVersion: "0.1.0",
      });
      return { deviceId, ...issued };
    }),
  );
}

describe("DialInMachines", () => {
  it("issue returns a cap_dev_ credential that authenticates", async () => {
    const a = await member();
    const m = await connected(a);
    expect(m.credential).toMatch(/^cap_dev_[A-Za-z0-9_-]{43}$/);
    expect(await authenticate(m.credential)).toEqual({
      machineId: m.machineId,
      orgId,
      deviceId: m.deviceId,
      accountId: a,
    });
    expect(await authenticate("cap_pat_whatever")).toBeNull();
    expect(await authenticate(`${m.credential}x`)).toBeNull();
    expect(await authenticate("")).toBeNull();
  });

  it.each(["logout", "replace", "abandon"])(
    "revokes shell permissions on %s without losing earlier kill debt",
    async (mode) => {
      const accountId = await member();
      const { machineId, deviceId } = await connected(accountId);
      const root = randomUUID(),
        host = randomUUID(),
        prior = randomUUID(),
        tag = "018ee730-5286-7000-981b-9a655730d987";
      await sql`INSERT INTO capybara.conversations(id,org_id,account_id,kind,external)
      VALUES (${root},${orgId},${accountId},'external','{}')`.execute(raw);
      await db
        .insertInto("conversation_device_directories")
        .values({
          org_id: orgId,
          device_id: deviceId,
          root_conversation_id: root,
          id: randomUUID(),
          path: "/previous",
          granted_by: accountId,
        })
        .execute();
      await db
        .insertInto("device_private_hosts")
        .values([
          {
            org_id: orgId,
            device_id: deviceId,
            id: host,
            host: "private.test",
            granted_by: accountId,
          },
          {
            org_id: orgId,
            device_id: deviceId,
            id: prior,
            host: "prior.test",
            granted_by: accountId,
            revoked_at: new Date(),
            kill_tags: ["earlier"],
          },
        ])
        .execute();
      await sql`INSERT INTO capybara.sandbox_operation_intents
      (operation_id,org_id,account_id,device_id,ordinal,method,input_hash,epochs,provider,provider_version,
       deadline,retain_until,state,execution_id,revoke_acknowledged,outcome_unknown,instance_created_at,instance_id,tag,rules)
      VALUES (${randomUUID()},${orgId},${accountId},${deviceId},0,'exec','input','{}','fake-dial-in','1',
       now(),now()+interval '1 day','revoked','execution',false,true,now(),'instance',${tag},'{"privateHosts":["private.test"]}')`.execute(
        raw,
      );
      await withOrgScope(orgId, async () => {
        if (mode === "logout") await machines.logOut({ orgId, deviceId, accountId, machineId });
        else if (mode === "abandon") await machines.revokeMachine(machineId);
        else
          await machines.issue({
            orgId,
            deviceId,
            accountId,
            name: "box",
            os: "linux",
            arch: "x64",
            programVersion: "0.1.0",
          });
      });
      expect(
        await db
          .selectFrom("conversation_device_directories")
          .select("revoked_at")
          .where("device_id", "=", deviceId)
          .executeTakeFirstOrThrow(),
      ).toEqual({ revoked_at: expect.any(Date) });
      expect(
        await db
          .selectFrom("device_private_hosts")
          .select(["id", "kill_tags", "kill_acked_at", "revoked_at"])
          .where("device_id", "=", deviceId)
          .execute(),
      ).toEqual(
        expect.arrayContaining([
          { id: host, kill_tags: [tag], kill_acked_at: null, revoked_at: expect.any(Date) },
          { id: prior, kill_tags: ["earlier"], kill_acked_at: null, revoked_at: expect.any(Date) },
        ]),
      );
      expect(
        await db
          .selectFrom("outbox")
          .select(["job_name", "queue", "data", "org_id"])
          .where("job_id", "=", `device-private-host-revoke-${host}`)
          .executeTakeFirst(),
      ).toEqual({
        job_name: "device-private-host-revoke",
        queue: "cap-kernel-maintenance",
        org_id: orgId,
        data: { orgId, deviceId, hostId: host },
      });
    },
  );

  it("issuing again revokes the device's active machine", async () => {
    const a = await member();
    const m = await connected(a);
    const again = await withOrgScope(orgId, () =>
      txHost.run(() =>
        machines.issue({
          orgId,
          deviceId: m.deviceId,
          accountId: a,
          name: "box-2",
          os: "darwin",
          arch: "arm64",
          programVersion: "0.1.1",
        }),
      ),
    );
    expect(await authenticate(m.credential)).toBeNull();
    expect((await authenticate(again.credential))?.machineId).toBe(again.machineId);
    expect((await withOrgScope(orgId, () => machines.activeFor(m.deviceId)))?.id).toBe(
      again.machineId,
    );
  });

  it("stops authenticating when the device is deleted", async () => {
    const a = await member();
    const m = await connected(a);
    await db
      .updateTable("devices")
      .set({ deleted_at: new Date() })
      .where("id", "=", m.deviceId)
      .execute();
    expect(await authenticate(m.credential)).toBeNull();
  });

  it("stops authenticating when the person leaves the org or is disabled", async () => {
    const a = await member();
    const m = await connected(a);
    await db.deleteFrom("memberships").where("account_id", "=", a).execute();
    expect(await authenticate(m.credential)).toBeNull();

    const b = await member();
    const n = await connected(b);
    await db.updateTable("accounts").set({ status: "disabled" }).where("id", "=", b).execute();
    expect(await authenticate(n.credential)).toBeNull();
  });

  it("stops authenticating when the org is deleted", async () => {
    const res = await (await session(k, "owner"))({
      method: "POST",
      url: "/api/v1/orgs",
      payload: { name: "Doomed" },
    });
    const org = (res.json() as { org: { id: string } }).org.id;
    const a = await member(org);
    const m = await connected(a, org);
    expect(await authenticate(m.credential)).not.toBeNull();
    await db.updateTable("orgs").set({ deleted_at: new Date() }).where("id", "=", org).execute();
    expect(await authenticate(m.credential)).toBeNull();
  });

  it("revokeActive ends the credential; a second call is a no-op", async () => {
    const a = await member();
    const m = await connected(a);
    expect(await withOrgScope(orgId, () => machines.revokeActive(m.deviceId, "revoked"))).toBe(
      m.machineId,
    );
    expect(await authenticate(m.credential)).toBeNull();
    expect(await withOrgScope(orgId, () => machines.activeFor(m.deviceId))).toBeNull();
    expect(
      await withOrgScope(orgId, () => machines.revokeActive(m.deviceId, "revoked")),
    ).toBeNull();
  });

  it("refreshes the owner on first hello, stale recovery and replacement, not a short reconnect", async () => {
    const a = await member();
    const { machineId, deviceId } = await connected(a);
    const hints = vi.spyOn(k.app.get(InvalidationHints), "publishAfterCommit");
    const hello = async (id: string, notify: boolean) => {
      hints.mockClear();
      await withOrgScope(orgId, () =>
        machines.recordConnect(id, {
          version: "0.2.0",
          os: "linux",
          arch: "x64",
          runId: randomUUID(),
        }),
      );
      const call = expect(hints);
      (notify ? call : call.not).toHaveBeenCalledWith([acctTopic(a)], {
        kind: "conversation-state",
      });
    };
    try {
      await hello(machineId, true);
      await hello(machineId, false);
      await db
        .updateTable("device_machines")
        .where("id", "=", machineId)
        .set({ last_seen_at: sql<Date>`now() - interval '4 minutes'` })
        .execute();
      await hello(machineId, true);
      await hello(machineId, false);
      const replacement = await withOrgScope(orgId, () =>
        txHost.run(() =>
          machines.issue({
            orgId,
            deviceId,
            accountId: a,
            name: "box",
            os: "linux",
            arch: "x64",
            programVersion: "0.2.0",
          }),
        ),
      );
      // Traffic can mark the replacement seen before its first hello.
      await withOrgScope(orgId, () => machines.touch(replacement.machineId));
      await hello(replacement.machineId, true);
      await hello(replacement.machineId, false);
    } finally {
      hints.mockRestore();
    }
  });

  it("recordConnect stores what the program reported; touch writes at most every 60 s", async () => {
    const a = await member();
    const m = await connected(a);
    const runId = randomUUID();
    const { x } = generateKeyPairSync("ed25519").publicKey.export({ format: "jwk" });
    if (!x) throw new Error("Missing test continuity key");
    const debtCommitment = Buffer.from(x, "base64url").toString("hex");
    await withOrgScope(orgId, () =>
      machines.recordConnect(m.machineId, {
        version: "0.2.0",
        os: "linux",
        arch: "arm64",
        bootId: "boot-1",
        runId,
        debtCommitment,
      }),
    );
    const row = await db
      .selectFrom("device_machines")
      .selectAll()
      .where("id", "=", m.machineId)
      .executeTakeFirstOrThrow();
    expect(row).toMatchObject({
      program_version: "0.2.0",
      os: "linux",
      arch: "arm64",
      boot_id: "boot-1",
      program_run_id: runId,
      debt_commitment: debtCommitment,
      debt_key_unavailable: false,
    });
    expect(row.last_seen_at).not.toBeNull();

    const seen = row.last_seen_at as Date;
    await withOrgScope(orgId, () => machines.touch(m.machineId));
    const same = await db
      .selectFrom("device_machines")
      .select("last_seen_at")
      .where("id", "=", m.machineId)
      .executeTakeFirstOrThrow();
    expect(same.last_seen_at?.getTime()).toBe(seen.getTime());

    await db
      .updateTable("device_machines")
      .set({ last_seen_at: sql<Date>`now() - interval '2 minutes'` })
      .where("id", "=", m.machineId)
      .execute();
    await withOrgScope(orgId, () => machines.touch(m.machineId));
    const later = await db
      .selectFrom("device_machines")
      .select("last_seen_at")
      .where("id", "=", m.machineId)
      .executeTakeFirstOrThrow();
    expect(later.last_seen_at?.getTime()).toBeGreaterThan(Date.now() - 10_000);
  });
});

it("logout revokes the device's delegations", async () => {
  const { deviceId, machineId } = await connected(ownerId);
  const accountId = ownerId;
  const agentId = randomUUID();
  const taskId = randomUUID();
  const id = randomUUID();
  await db
    .insertInto("agents")
    .values({
      id: agentId,
      org_id: orgId,
      owner_account_id: accountId,
      visibility: "private",
      current_version: 1,
    })
    .execute();
  await db
    .insertInto("automations")
    .values({
      id: taskId,
      org_id: orgId,
      account_id: accountId,
      agent_id: agentId,
      name: "Test task",
      prompt: "Check",
      trigger: JSON.stringify({ kind: "cron", cron: "0 3 * * *" }),
      mode: "new",
    })
    .execute();
  await db
    .insertInto("device_delegations")
    .values({
      id,
      org_id: orgId,
      device_id: deviceId,
      account_id: accountId,
      task_id: taskId,
      scope: "{}",
      decision: "{}",
    })
    .execute();
  await withOrgScope(orgId, () =>
    machines.logOut({ orgId, deviceId, machineId, accountId: ownerId }),
  );
  expect(
    await db
      .selectFrom("device_delegations")
      .select(["revoked_at", "revoked_reason"])
      .where("org_id", "=", orgId)
      .where("id", "=", id)
      .executeTakeFirst(),
  ).toEqual({
    revoked_at: expect.any(Date),
    revoked_reason: "logout",
  });
});

it("dispatchGeneration keeps exact admission equivalence and reports single-snapshot refusal reasons", async () => {
  const accountId = await member();
  const { deviceId, machineId, credential } = await connected(accountId);
  const identity = { orgId, accountId, deviceId, machineId };
  const check = async (
    cleanup: boolean,
    draining: boolean,
    target: DispatchTarget = {},
    cred = credential,
  ) => {
    const reasons: RefusalReason[] = [];
    const generation = await withOrgScope(orgId, () =>
      machines.dispatchGeneration(identity, cred, cleanup, draining, target, (r) => {
        reasons.push(r);
      }),
    );
    return { generation, reasons };
  };

  // Admitted baseline: no refusal callback invoked.
  const ok = await check(false, false);
  expect(ok.generation).toBe("[null,null]");
  expect(ok.reasons).toEqual([]);

  // Throwing onRefused never alters refusal or throws.
  await expect(
    withOrgScope(orgId, () =>
      machines.dispatchGeneration(identity, "cap_dev_wrong", false, false, {}, () => {
        throw new Error("callback exploded");
      }),
    ),
  ).resolves.toBeUndefined();

  // 1. Credential / identity mismatch -> IDENTITY_CHANGED
  expect(await check(false, false, {}, "cap_dev_wrong")).toEqual({
    generation: undefined,
    reasons: ["IDENTITY_CHANGED"],
  });

  // 2. Host service stop owed -> HOST_STOP_OWED (for matching service or draining barrier; cleanup & unrelated service still allowed)
  await db
    .insertInto("device_host_services")
    .values({
      org_id: orgId,
      device_id: deviceId,
      extension: "local-agents",
      service: "agents",
      digest: "d".repeat(64),
      placement_id: "p1",
      stop_owed_at: new Date(),
    })
    .execute();
  expect(await check(false, false, { service: "local-agents.agents" })).toEqual({
    generation: undefined,
    reasons: ["HOST_STOP_OWED"],
  });
  expect(await check(false, true)).toEqual({
    generation: undefined,
    reasons: ["HOST_STOP_OWED"],
  });
  expect((await check(false, false, { service: "other.svc" })).generation).toBe("[null,null]");
  expect((await check(true, true)).generation).toBe("[null,null]");
  await db
    .deleteFrom("device_host_services")
    .where("org_id", "=", orgId)
    .where("device_id", "=", deviceId)
    .execute();

  // 3. Stopping work binding -> SERVICE_STOP_PENDING when !barrier, DRAIN_STOP_PENDING when barrier
  const bindingId = randomUUID();
  await db
    .insertInto("device_work_bindings")
    .values({
      id: bindingId,
      org_id: orgId,
      device_id: deviceId,
      account_id: accountId,
      instance_id: deviceId,
      machine_id: machineId,
      epoch: "e1",
      service: "local-agents.agents",
      placement_id: "p1",
      tree_id: "tree-1",
      required_scope: "{}",
      status: "stopping",
    })
    .execute();
  expect(await check(false, false, { service: "local-agents.agents", tree: "tree-1" })).toEqual({
    generation: undefined,
    reasons: ["SERVICE_STOP_PENDING"],
  });
  expect(await check(false, true)).toEqual({
    generation: undefined,
    reasons: ["DRAIN_STOP_PENDING"],
  });
  expect(
    (await check(false, false, { service: "local-agents.agents", tree: "tree-2" })).generation,
  ).toBe("[null,null]");
  expect((await check(true, true)).generation).toBe("[null,null]");
  await db
    .deleteFrom("device_work_bindings")
    .where("org_id", "=", orgId)
    .where("id", "=", bindingId)
    .execute();

  // 4. Enrollment debt during draining -> DRAIN_STOP_PENDING (allowed when !draining or cleanup)
  const debtId = randomUUID();
  await db
    .insertInto("device_enrollment_debts")
    .values({
      id: debtId,
      org_id: orgId,
      device_id: deviceId,
      account_id: accountId,
      machine_id: machineId,
      epoch: "e0",
      instance_id: deviceId,
      service: "local-agents.agents",
      placement_id: "p0",
      tree_id: "tree-0",
    })
    .execute();
  expect(await check(false, true)).toEqual({
    generation: undefined,
    reasons: ["DRAIN_STOP_PENDING"],
  });
  expect((await check(false, false)).generation).toBe("[null,null]");
  expect((await check(true, true)).generation).toBe("[null,null]");
  await db
    .deleteFrom("device_enrollment_debts")
    .where("org_id", "=", orgId)
    .where("id", "=", debtId)
    .execute();

  // 5. Pending ceiling reductions -> GRANT_STALE (cleanup still allowed)
  await db
    .updateTable("device_machines")
    .set({ pending_ceiling_reductions: JSON.stringify([{ lower: {}, expected: {} }]) })
    .where("id", "=", machineId)
    .execute();
  expect(await check(false, false)).toEqual({
    generation: undefined,
    reasons: ["GRANT_STALE"],
  });
  expect((await check(true, false)).generation).toBe("[null,null]");
  await db
    .updateTable("device_machines")
    .set({ pending_ceiling_reductions: "[]" })
    .where("id", "=", machineId)
    .execute();

  // 6. Active org withdrawal -> GRANT_STALE (cleanup still allowed)
  const withdrawalId = randomUUID();
  await db
    .insertInto("device_withdrawals")
    .values({
      id: withdrawalId,
      org_id: orgId,
      scope: "org",
      state: "pending",
    })
    .execute();
  expect(await check(false, false)).toEqual({
    generation: undefined,
    reasons: ["GRANT_STALE"],
  });
  expect((await check(true, false)).generation).toBe("[null,null]");
  await db
    .deleteFrom("device_withdrawals")
    .where("org_id", "=", orgId)
    .where("id", "=", withdrawalId)
    .execute();

  // 7. Missing network snapshot for non-empty network target -> GRANT_STALE (empty network still allowed)
  expect(
    await check(false, false, {
      service: "browser.svc",
      network: {
        service: "browser.svc",
        epoch: "e1",
        revision: 1,
        expiresAt: Date.now() + 60_000,
        scopes: [
          {
            scopeId: "s1",
            conversationId: "c1",
            hosts: ["10.0.0.1:80"],
            loopbackPorts: [],
            idleExpiresAt: Date.now() + 60_000,
          },
        ],
      },
    }),
  ).toEqual({
    generation: undefined,
    reasons: ["GRANT_STALE"],
  });
  expect(
    (
      await check(false, false, {
        service: "browser.svc",
        network: {
          service: "browser.svc",
          epoch: "e1",
          revision: 1,
          expiresAt: Date.now() + 60_000,
          scopes: [],
        },
      })
    ).generation,
  ).toBe("[null,null]");

  // 8. Legacy settlement fence -> DRAIN_STOP_PENDING (even for cleanup)
  await db
    .updateTable("device_machines")
    .set({ legacy_settlement_fence: randomUUID() })
    .where("id", "=", machineId)
    .execute();
  expect(await check(false, false)).toEqual({
    generation: undefined,
    reasons: ["DRAIN_STOP_PENDING"],
  });
  expect(await check(true, true)).toEqual({
    generation: undefined,
    reasons: ["DRAIN_STOP_PENDING"],
  });
  await db
    .updateTable("device_machines")
    .set({ legacy_settlement_fence: null })
    .where("id", "=", machineId)
    .execute();

  // 9. Tag-only stopping binding (no service) -> CHECK_FAILED when !barrier, DRAIN_STOP_PENDING when barrier
  const tagBindingId = randomUUID();
  await db
    .insertInto("device_work_bindings")
    .values({
      id: tagBindingId,
      org_id: orgId,
      device_id: deviceId,
      account_id: accountId,
      instance_id: deviceId,
      machine_id: machineId,
      epoch: "e1",
      tag: "tag-stop-1",
      required_scope: "{}",
      status: "stopping",
    })
    .execute();
  expect(await check(false, false, { tag: "tag-stop-1" })).toEqual({
    generation: undefined,
    reasons: ["CHECK_FAILED"],
  });
  expect(await check(false, true)).toEqual({
    generation: undefined,
    reasons: ["DRAIN_STOP_PENDING"],
  });
  await db
    .deleteFrom("device_work_bindings")
    .where("org_id", "=", orgId)
    .where("id", "=", tagBindingId)
    .execute();

  // 10. Revoked exec intent with only a tag (no service) -> CHECK_FAILED when !barrier, DRAIN_STOP_PENDING when barrier
  const intentId = randomUUID();
  const intentTag = "01950000-0000-7000-8000-000000000001";
  await sql`INSERT INTO capybara.sandbox_operation_intents
    (operation_id,org_id,account_id,device_id,ordinal,method,input_hash,epochs,provider,provider_version,
     deadline,retain_until,state,execution_id,revoke_acknowledged,outcome_unknown,instance_created_at,
     instance_id,instance_machine_id,tag,rules)
    VALUES (${intentId},${orgId},${accountId},${deviceId},0,'exec','input','{}','fake-dial-in','1',
     now(),now()+interval '1 day','revoked','execution',false,false,now(),
     ${deviceId},${machineId},${intentTag},'{}')`.execute(raw);
  expect(await check(false, false, { tag: intentTag })).toEqual({
    generation: undefined,
    reasons: ["CHECK_FAILED"],
  });
  expect(await check(false, true)).toEqual({
    generation: undefined,
    reasons: ["DRAIN_STOP_PENDING"],
  });
  expect(
    (await check(false, false, { tag: "01950000-0000-7000-8000-000000000002" })).generation,
  ).toBe("[null,null]");
  expect((await check(true, true)).generation).toBe("[null,null]");
  await db
    .deleteFrom("sandbox_operation_intents")
    .where("org_id", "=", orgId)
    .where("operation_id", "=", intentId)
    .execute();

  // Admitted again once all blockers cleared.
  expect((await check(false, false)).generation).toBe("[null,null]");
});
