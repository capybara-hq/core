import { randomUUID } from "node:crypto";
import { deviceExecTag } from "@capybara-hq/plugin-sdk";
import { sql } from "kysely";
import { expect, it, vi } from "vitest";
import { lockHostDevice } from "../../src/device-access/host-gate.js";
import { completedDebt } from "../../src/devices/debt-settlement.js";
import {
  confirmTree,
  reserveTree,
  sealPlacement,
  stopBinding,
  stopTreeBinding,
} from "../../src/devices/grant-lifecycle.js";
import { GrantRepair } from "../../src/devices/grant-repair.js";
import { GrantWorker } from "../../src/devices/grant-worker.js";
import { OwnerDecisions } from "../../src/devices/owner-decisions.service.js";
import { OwnerLock } from "../../src/devices/owner-lock.js";
import { withdrawPage } from "../../src/devices/withdraw-authority.js";
import { fenceWithdrawal, type WithdrawalPage } from "../../src/devices/withdrawal-fence.js";
import { DialInMachines } from "../../src/dial-in/machines.js";
import { sha256Hex } from "../../src/identity/hash.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { withTransactionFence } from "../../src/infra/database/transaction-host.js";
import { XactLock } from "../../src/infra/database/xact-lock.js";
import { PermissionAuthorityLock } from "../../src/sandbox/permission-authority-lock.js";
import { conversationsFor, eventLogFor } from "../helpers/conversations.js";
import { ceilingWritesOver } from "../helpers/identity.js";
import { fixture, machineId, owner, placementId, service, tree } from "./grant-fixture.js";

const replica = fixture(true);

function enrollmentServices() {
  const handles = replica();
  const { db, tx, outbox } = handles;
  const ceilings = ceilingWritesOver({ db, txHost: tx });
  const networks = { invalidate: vi.fn() } as never;
  const dial = new DialInMachines(
    networks,
    db,
    tx,
    {} as never,
    { publish: async () => {} } as never,
    { warn: () => {} },
    ceilings,
    outbox,
    {} as never,
  );
  const owners = new OwnerLock(
    {} as never,
    db,
    tx,
    { lockAndAuthorize: async () => {} } as never,
    ceilings,
  );
  const decisions = new OwnerDecisions(db, tx, owners, ceilings, outbox, {} as never, networks);
  return { ...handles, dial, decisions, ceilings };
}

it.each(["exec", "background"] as const)(
  "retires a stopping %s binding without proving exit or blocking new dispatch",
  (method) =>
    withOrgScope("o", async () => {
      const { db, tx, outbox, decisions } = enrollmentServices();
      const { dial } = enrollmentServices();
      const credential = randomUUID();
      await db
        .updateTable("device_machines")
        .set({ credential_hash: sha256Hex(credential) })
        .where("org_id", "=", "o")
        .where("id", "=", machineId)
        .executeTakeFirstOrThrow();
      const dispatch = () => dial.dispatchGeneration({ ...owner, machineId }, credential, false);
      expect(await dispatch()).toBeDefined();
      const op = randomUUID(),
        tag = deviceExecTag(Date.now(), randomUUID());
      const state = method === "exec" ? "dispatching" : "background-running";
      const execution =
        method === "background"
          ? JSON.stringify({ instanceId: "instance", tag, startedAt: null })
          : null;
      await sql`INSERT INTO capybara.sandbox_operation_intents
        (operation_id, org_id, account_id, device_id, root_conversation_id, conversation_id,
         ordinal, method, input_hash, tag, rules, epochs, provider, provider_version,
         instance_machine_id, instance_id, instance_handle, instance_created_at, deadline,
         retain_until, state, execution_id, execution_ref)
        SELECT ${op}, 'o', 'a', 'd', 'one', 'one', 0, ${method}, 'input', ${tag}, '{}', '{}',
         'device-local', '1', ${machineId}, 'instance', handle, created_at,
         now() + interval '1 minute', now() + interval '1 day', ${state}, ${randomUUID()}, ${execution}::jsonb
        FROM capybara.device_instances WHERE org_id='o' AND device_id='d'`.execute(db.db);
      const binding = await db
        .insertInto("device_work_bindings")
        .values({
          org_id: "o",
          device_id: "d",
          account_id: "a",
          id: randomUUID(),
          instance_id: "instance",
          tag,
          machine_id: machineId,
          epoch: "test",
          required_scope: "{}",
          status: state,
        })
        .returningAll()
        .executeTakeFirstOrThrow();
      const readBinding = () =>
        db
          .selectFrom("device_work_bindings")
          .select(["status", "stopped_at"])
          .where("org_id", "=", "o")
          .where("id", "=", binding.id)
          .executeTakeFirst();
      await tx.run(() => stopBinding(db.db, outbox, binding, "withdrawn"));
      expect(await readBinding()).toEqual({ status: "stopping", stopped_at: null });
      expect(await dispatch()).toBeUndefined();
      const { retirement } = await decisions.list(owner);
      if (!retirement) throw Error("Missing command retirement");
      expect(retirement.machineId).toBe(machineId);
      expect(await decisions.retire(owner, retirement)).toEqual({
        outcome: "owner_acknowledged_uncertain",
      });
      expect(
        await db
          .selectFrom("sandbox_operation_intents")
          .select([
            "state",
            "owner_acknowledged_uncertain",
            "revoke_acknowledged",
            "outcome_unknown",
          ])
          .where("org_id", "=", "o")
          .where("operation_id", "=", op)
          .executeTakeFirstOrThrow(),
      ).toEqual({
        state: "revoked",
        owner_acknowledged_uncertain: true,
        revoke_acknowledged: false,
        outcome_unknown: true,
      });
      expect(await readBinding()).toBeUndefined();
      expect(
        await db
          .selectFrom("device_provider_stop_evidence")
          .select(["settled_at", "target_id"])
          .where("org_id", "=", "o")
          .where("source_id", "=", op)
          .executeTakeFirstOrThrow(),
      ).toEqual({ settled_at: null, target_id: tag });
      expect((await decisions.list(owner)).retirement).toBeUndefined();
      expect(await dispatch()).toBeDefined();
    }),
);

it("archives under an inherited run fence and detaches old trees on logout without granting a replacement the right to settle them", () =>
  withOrgScope("o", async () => {
    const { db, tx, raw, grant, outbox, ceilings, dial, decisions } = enrollmentServices();
    const handles = { db, txHost: tx };
    const conversations = conversationsFor(handles, {
      eventLog: eventLogFor(raw, { publish: async () => {} }),
      agents: { get: async () => ({}) as never },
    });
    const g = await grant();
    await sql`INSERT INTO capybara.device_delegations(id,org_id,device_id,account_id,conversation_id,scope,decision)
   VALUES ('direct','o','d','a','two',${JSON.stringify(g.scope)}::jsonb,'{}')`.execute(db.db);
    await sql`UPDATE capybara.device_machines SET legacy_settlement_fence=gen_random_uuid()
      WHERE org_id='o' AND id=${machineId}`.execute(db.db);
    await sql`INSERT INTO capybara.conversation_device_directories(id,org_id,device_id,root_conversation_id,path)
      VALUES ('old','o','d','two','/extra'),('other','o','d','one','/extra')`.execute(db.db);
    let prelude = false;
    await withTransactionFence(
      async ({ prelude: beforeRows }) => {
        await beforeRows?.();
        if (beforeRows) prelude = true;
        return "exclusive";
      },
      () => conversations.setArchived("o", "two", "a", true),
    );
    expect(prelude).toBe(true);
    const directories = await db
      .selectFrom("conversation_device_directories")
      .select(["id", "revoked_at"])
      .where("org_id", "=", "o")
      .orderBy("id")
      .execute();
    expect(directories).toEqual([
      { id: "old", revoked_at: expect.any(Date) },
      { id: "other", revoked_at: null },
    ]);
    const cleared = await sql`UPDATE capybara.device_machines SET legacy_settlement_fence=NULL
      WHERE org_id='o' AND id=${machineId} AND legacy_settlement_fence IS NOT NULL`.execute(db.db);
    expect(cleared.numAffectedRows).toBe(1n);
    expect(
      await db
        .selectFrom("device_delegations")
        .select("revoked_reason")
        .where("org_id", "=", "o")
        .where("id", "=", "direct")
        .executeTakeFirst(),
    ).toEqual({ revoked_reason: "archived" });
    const agent = tree("one"),
      person = { ...tree("other"), initiator: "person" as const };
    await tx.run(async () => {
      for (const input of [{ ...agent, grant: g }, person]) {
        await reserveTree(db.db, outbox, input);
        expect(await confirmTree(db.db, input, 1)).toBe(true);
      }
      await sql`INSERT INTO capybara.device_host_services(org_id,device_id,extension,service,placement_id,digest)
     VALUES ('o','d','local-agents','agents',${placementId},'digest')`.execute(db.db);
    });
    await sql`UPDATE capybara.device_machines SET boot_id=${randomUUID()},debt_commitment=repeat('a',64) WHERE org_id='o' AND id=${machineId}`.execute(
      db.db,
    );
    expect(await dial.logOut({ ...owner, machineId })).toBe(true);
    const debts = () =>
      db
        .selectFrom("device_enrollment_debts")
        .selectAll()
        .where("org_id", "=", "o")
        .where("device_id", "=", "d")
        .execute();
    const old = await debts();
    expect(old).toHaveLength(3);
    expect(old.every((b) => b.machine_id === machineId && b.epoch === "test")).toBe(true);
    expect(old.map((b) => b.tree_id)).toEqual(
      expect.arrayContaining([agent.treeId, person.treeId]),
    );
    const fresh = await dial.issue({
      ...owner,
      name: "Test",
      os: "linux",
      arch: "arm64",
      programVersion: "1",
    });
    await db
      .updateTable("devices")
      .set({ logged_out_at: null })
      .where("org_id", "=", "o")
      .where("id", "=", "d")
      .execute();
    await db
      .updateTable("device_machines")
      .set({
        consent_revision: 1,
        consent: JSON.stringify({
          epoch: "new",
          revision: 1,
          outsideSandbox: false,
          hostServices: true,
        }),
      })
      .where("org_id", "=", "o")
      .where("id", "=", fresh.machineId)
      .execute();
    expect(await debts()).toHaveLength(3);
    const dispatchReplacement = () =>
      dial.dispatchGeneration({ ...owner, machineId: fresh.machineId }, fresh.credential, false);
    expect(await dispatchReplacement()).toBeUndefined();
    const retirement = (await decisions.list(owner)).retirement;
    if (!retirement) throw new Error("Missing retirement");
    expect(retirement.machineId).toBe(machineId);
    await expect(decisions.retire(owner, { ...retirement, fence: randomUUID() })).rejects.toThrow();
    expect(await debts()).toHaveLength(3);
    const next = randomUUID();
    await sql`INSERT INTO capybara.device_owner_consents(id,org_id,device_id,account_id,machine_id,epoch,kind,service,files_digest,decision)
 VALUES ('next-host','o','d','a',${fresh.machineId},'new','hostServices',null,null,'{}'),
 ('next-service','o','d','a',${fresh.machineId},'new','service',${service},'digest','{}')`.execute(
      db.db,
    );
    await db
      .updateTable("device_service_placements")
      .set({
        machine_id: fresh.machineId,
        epoch: "new",
        placement_id: next,
        generation: 2,
        status: "ready",
        reservations: 0,
      })
      .where("org_id", "=", "o")
      .where("status", "=", "stopped")
      .returning("placement_id")
      .executeTakeFirstOrThrow();
    await decisions.retire(owner, retirement);
    expect(await dispatchReplacement()).toBeDefined();
    expect(await debts()).toHaveLength(0);
    expect(
      await tx.run(() =>
        completedDebt(db.db, { ...owner, machineId, newMachineId: fresh.machineId }),
      ),
    ).toBeUndefined();
    const original = await db
      .selectFrom("device_machines")
      .select("legacy_retirement")
      .where("org_id", "=", "o")
      .where("id", "=", machineId)
      .executeTakeFirstOrThrow();
    expect(original.legacy_retirement).toMatchObject({
      outcome: "owner_acknowledged_uncertain",
      enrollmentDebts: expect.arrayContaining([expect.objectContaining({ tree_id: agent.treeId })]),
    });
    const key = { ...owner, extension: "local-agents", service: "agents", placementId: next };
    const stopTree = vi.fn(),
      retire = vi.fn(async () => {
        await db
          .updateTable("device_service_placements")
          .set({ status: "retired" })
          .where("org_id", "=", "o")
          .where("placement_id", "=", next)
          .execute();
        return true;
      }),
      replace = vi.fn(async () => true);
    const worker = new GrantWorker(
      db,
      tx,
      outbox,
      ceilings,
      { forDevice: () => ({ impl: { declarations: { owner: true }, stopTree } }) } as never,
      { retire, replace } as never,
    );
    for (const b of old) await worker.process({ ...owner, id: b.id, kind: "stop", revision: 1 });
    await worker.process({ ...key, placementId, kind: "rotate" });
    expect(retire).not.toHaveBeenCalled();
    expect(stopTree).not.toHaveBeenCalled();
    await tx.run(() => sealPlacement(db.db, outbox, key));
    await worker.process({ ...key, kind: "rotate" });
    expect(retire).toHaveBeenCalledOnce();
    expect(replace).toHaveBeenCalledOnce();
  }));

it("prunes only a bounded page of conclusively stopped bindings and cascades dependencies", () =>
  withOrgScope("o", async () => {
    const { db, tx, outbox } = replica();
    await sql`INSERT INTO capybara.device_work_bindings(org_id,device_id,account_id,id,instance_id,tag,required_scope,status,stopped_at)
 SELECT 'o','d','a','prune-'||n,'i','prune-'||n,'{}','stopped',now()-interval '1 hour' FROM generate_series(1,501) n`.execute(
      db.db,
    );
    await sql`INSERT INTO capybara.device_work_dependencies(org_id,binding_id,authority_kind,authority_id,revision,required_scope)
 SELECT 'o',id,'outside','old',1,'{}' FROM capybara.device_work_bindings WHERE id LIKE 'prune-%'`.execute(
      db.db,
    );
    const repair = new GrantRepair(
      {} as never,
      {} as never,
      {} as never,
      db,
      tx,
      outbox,
      ceilingWritesOver({ db, txHost: tx }),
    );
    await repair.repair("o");
    const remaining = () =>
      db
        .selectFrom("device_work_dependencies")
        .select("binding_id")
        .where("org_id", "=", "o")
        .where("authority_id", "=", "old")
        .execute();
    expect(await remaining()).toHaveLength(1);
    await repair.repair("o");
    expect(await remaining()).toHaveLength(0);
  }));

it("keeps detached tree debt after re-enrollment between stop dispatch and reply", () =>
  withOrgScope("o", async () => {
    const { db, tx, outbox } = replica();
    const ceilings = ceilingWritesOver({ db, txHost: tx });
    const networks = { invalidate: vi.fn() } as never;
    const dial = new DialInMachines(
      networks,
      db,
      tx,
      {} as never,
      { publish: async () => {} } as never,
      { warn: () => {} },
      ceilings,
      outbox,
      {} as never,
    );
    const person = { ...tree("one"), initiator: "person" as const };
    const id = await tx.run(async () => {
      const { bindingId } = await reserveTree(db.db, outbox, person);
      expect(await confirmTree(db.db, person, 1)).toBe(true);
      await stopTreeBinding(db.db, outbox, person, "withdrawn");
      return bindingId;
    });
    const stopTree = vi.fn(async (_handle: unknown, work: unknown) => {
      expect(tx.current()).toBeUndefined();
      const replacement = await dial.issue({
        ...owner,
        name: "replacement",
        os: "linux",
        arch: "arm64",
        programVersion: "1",
      });
      expect(replacement.machineId).not.toBe(machineId);
      return work;
    });
    const worker = new GrantWorker(
      db,
      tx,
      outbox,
      ceilings,
      { forDevice: () => ({ impl: { declarations: { owner: true }, stopTree } }) } as never,
      {} as never,
    );
    await worker.process({ ...owner, id, kind: "stop", revision: 1 });
    expect(stopTree).toHaveBeenCalledOnce();
    expect(
      await db
        .selectFrom("device_provider_stop_evidence")
        .select(["machine_id", "settled_at"])
        .where("org_id", "=", "o")
        .where("source_id", "=", id)
        .execute(),
    ).toEqual([{ machine_id: machineId, settled_at: null }]);
    expect(
      await db
        .selectFrom("device_enrollment_debts")
        .select(["machine_id", "tree_id", "placement_id"])
        .where("org_id", "=", owner.orgId)
        .where("device_id", "=", owner.deviceId)
        .where("id", "=", id)
        .execute(),
    ).toEqual([{ machine_id: machineId, tree_id: person.treeId, placement_id: placementId }]);
  }));

it("retains exact stopped trees only while a refused message awaits external delivery", () =>
  withOrgScope("o", async () => {
    const { db, tx, outbox } = replica();
    const repair = new GrantRepair(
      {} as never,
      {} as never,
      {} as never,
      db,
      tx,
      outbox,
      ceilingWritesOver({ db, txHost: tx }),
    );
    const outcomes = [
      "tree_gone",
      "placement_sealed",
      "reconciliation_pending",
      "unsent",
      "uncertain",
      "unsent",
      "tree_gone",
    ];
    for (const [i, outcome] of outcomes.entries()) {
      const key = `retry-${i}`;
      await sql`INSERT INTO capybara.conversations(id,org_id,device_id,account_id,kind,external) VALUES (${key},'o','d','a','external','{"extension":"local-agents"}')`.execute(
        db.db,
      );
      await sql`INSERT INTO capybara.conversation_events(org_id,conversation_id,seq,type,payload) VALUES ('o',${key},1,'external_user_message',${JSON.stringify({ messageId: i === 6 ? "different" : key, deliverySeq: 1 })}::jsonb)`.execute(
        db.db,
      );
      await sql`INSERT INTO capybara.device_work_bindings(org_id,device_id,account_id,id,instance_id,conversation_id,service,placement_id,tree_id,required_scope,status,stopped_at)
 VALUES ('o','d','a',${key},'i',${key},${service},${placementId},${key},'{}','stopped',now()-interval '1 hour')`.execute(
        db.db,
      );
      await sql`INSERT INTO capybara.device_host_decisions(id,org_id,device_id,account_id,kind,conversation_id,placement_id,tree_id,turn_id,scope,decision,closed_at)
 VALUES (${key},'o','d','a','message',${key},${i === 5 ? "another" : placementId},${key},${key},'{}',${JSON.stringify({ outcome, launch: true })}::jsonb,now())`.execute(
        db.db,
      );
    }
    const retained = async () =>
      (
        await db
          .selectFrom("device_work_bindings")
          .select("id")
          .where("org_id", "=", "o")
          .where("id", "like", "retry-%")
          .orderBy("id")
          .execute()
      ).map((row) => row.id);
    await repair.repair("o");
    expect(await retained()).toEqual(["retry-0", "retry-1", "retry-2", "retry-3"]);
    await sql`UPDATE capybara.conversations SET external_delivered_seq=1 WHERE org_id='o' AND id IN ('retry-0','retry-1');
 UPDATE capybara.conversations SET external_delivered_seq=-1 WHERE org_id='o' AND id='retry-2';
 UPDATE capybara.conversations SET deleted_at=now() WHERE org_id='o' AND id='retry-3'`.execute(
      db.db,
    );
    await repair.repair("o");
    expect(await retained()).toEqual([]);
  }));

it("keeps owner reductions available while refusing new consent during drain", () =>
  withOrgScope("o", async () => {
    const { db, tx, outbox } = replica();
    const ceilings = ceilingWritesOver({ db, txHost: tx });
    const owners = new OwnerLock(
      {} as never,
      db,
      tx,
      { lockAndAuthorize: async () => {} } as never,
      ceilings,
    );
    const decisions = new OwnerDecisions(
      db,
      tx,
      owners,
      ceilings,
      outbox,
      {} as never,
      { invalidate: vi.fn() } as never,
    );
    await sql`INSERT INTO capybara.device_owner_consents(id,org_id,device_id,account_id,machine_id,epoch,kind,decision)
    VALUES ('outside','o','d','a',${machineId},'test','outsideSandbox','{}')`.execute(db.db);
    await tx.run(() => fenceWithdrawal(db.db, outbox, "o", "device-local"));
    const input = {
      machineId,
      epoch: "test",
      ceilingRevision: 1,
      expectedRevision: 1,
      kind: "outsideSandbox" as const,
    };
    await expect(decisions.change(owner, input, false)).resolves.toMatchObject({ revision: 2 });
    await expect(decisions.change(owner, { ...input, expectedRevision: 2 }, true)).rejects.toThrow(
      /withdrawn/,
    );
  }));

it("drains a dispatch reserved on another replica before the disable committed", () =>
  withOrgScope("o", async () => {
    const a = replica(),
      b = replica();
    const locks = new PermissionAuthorityLock(a.db, a.tx, new XactLock(a.db, a.tx));
    function barrier() {
      let resolve!: () => void;
      const promise = new Promise<void>((ready) => {
        resolve = ready;
      });
      return { promise, resolve };
    }
    const reserved = barrier();
    const release = barrier();
    const dispatch = a.tx.run(async () => {
      await lockHostDevice(a.db.db, locks, owner);
      const result = await reserveTree(a.db.db, a.outbox, {
        ...tree("one"),
        grant: await a.grant(),
      });
      reserved.resolve();
      await release.promise;
      return result;
    });
    const ceilings = ceilingWritesOver({ db: b.db, txHost: b.tx });
    try {
      await Promise.race([reserved.promise, dispatch]);
      await b.tx.run(() => fenceWithdrawal(b.db.db, b.outbox, "o", "device-local"));
    } finally {
      release.resolve();
    }
    const { bindingId } = await dispatch;
    const job = await b.db
      .selectFrom("outbox")
      .select("data")
      .where("org_id", "=", "o")
      .where("job_name", "=", "device-withdraw")
      .executeTakeFirstOrThrow();
    const drain = () =>
      b.tx.run(() => withdrawPage(b.db.db, b.outbox, ceilings, job.data as WithdrawalPage));
    await drain();
    await drain();
    expect(
      await a.db
        .selectFrom("device_work_bindings")
        .select("status")
        .where("org_id", "=", "o")
        .where("id", "=", bindingId)
        .executeTakeFirstOrThrow(),
    ).toEqual({ status: "stopping" });
    expect(
      await a.db
        .selectFrom("device_owner_consents")
        .select("id")
        .where("org_id", "=", "o")
        .where("revoked_at", "is", null)
        .execute(),
    ).toEqual([]);
    expect(
      await a.db
        .selectFrom("outbox")
        .select("id")
        .where("org_id", "=", "o")
        .where("job_name", "=", "device-grant")
        .where(sql<boolean>`data->>'kind'='stop'`)
        .execute(),
    ).toHaveLength(1);
  }));

it("prunes only a bounded page of old completed withdrawals", () =>
  withOrgScope("o", async () => {
    const { db, tx, outbox } = replica();
    await sql`INSERT INTO capybara.device_withdrawals(org_id,id,scope,phase,state,created_at)
      SELECT 'o', i::text, 'org','done','complete',now()-interval '8 days' FROM generate_series(1,101) i;
      INSERT INTO capybara.device_withdrawals(org_id,id,scope,phase,state,created_at)
      VALUES ('o','recent','org','done','complete',now()),('o','active','org','delegation','pending',now()-interval '8 days')`.execute(
      db.db,
    );
    const repair = new GrantRepair(
      {} as never,
      {} as never,
      {} as never,
      db,
      tx,
      outbox,
      ceilingWritesOver({ db, txHost: tx }),
    );
    const ids = async () =>
      (
        await db
          .selectFrom("device_withdrawals")
          .select("id")
          .where("org_id", "=", "o")
          .orderBy("id")
          .execute()
      ).map((r) => r.id);
    await repair.repair("o");
    expect(await ids()).toHaveLength(3);
    await repair.repair("o");
    expect(await ids()).toEqual(["active", "recent"]);
  }));
