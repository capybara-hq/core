import { generateKeyPairSync, randomUUID, sign } from "node:crypto";
import {
  type DebtEvidence,
  type DebtReceipt,
  debtProofBytes,
  deviceExecTag,
} from "@capybara-hq/plugin-sdk";
import { sql } from "kysely";
import { expect, it } from "vitest";
import {
  completedDebt,
  confirmDebt,
  type DebtSnapshot,
  snapshotDebt,
} from "../../src/devices/debt-settlement.js";
import { trackExec } from "../../src/devices/grant-exec.js";
import { confirmTree, reserveTree } from "../../src/devices/grant-lifecycle.js";
import { OwnerDecisions } from "../../src/devices/owner-decisions.service.js";
import { OwnerLock } from "../../src/devices/owner-lock.js";
import { DialInMachines } from "../../src/dial-in/machines.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { ceilingWritesOver } from "../helpers/identity.js";
import { fixture, machineId, owner, placementId, tree } from "./grant-fixture.js";

const replica = fixture(true);
async function logout(keyLost = false, commandStop = false, recovery = false) {
  const { db, tx, outbox, grant } = replica();
  const bootId = randomUUID();
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const commitment = publicKey
    .export({ format: "der", type: "spki" })
    .subarray(-32)
    .toString("hex");
  const tag = deviceExecTag(Date.now(), randomUUID());
  await tx.run(async () => {
    await db
      .updateTable("device_machines")
      .set({ boot_id: bootId, debt_commitment: commitment })
      .where("org_id", "=", "o")
      .where("id", "=", machineId)
      .execute();
    const key = tree("one");
    await reserveTree(db.db, outbox, { ...key, grant: await grant() });
    await confirmTree(db.db, key, 1);
    if (recovery)
      await sql`UPDATE capybara.device_service_placements SET status='sealed', install_dispatched_at=now(),
        next_spec='{"service":"local-agents.agents","recovery":{}}'
        WHERE org_id='o' AND placement_id=${placementId}`.execute(db.db);
    await sql`INSERT INTO capybara.device_private_hosts(id,org_id,device_id,host,granted_by,revoked_at,kill_tags)
      VALUES ('original','o','d','10.0.0.1:443','a',now(),ARRAY[${tag}]::text[]),
      ('unrelated','o','d','10.0.0.2:443','a',now(),ARRAY['different'])`.execute(db.db);
    await sql`INSERT INTO capybara.sandbox_operation_intents
(operation_id,org_id,account_id,device_id,root_conversation_id,conversation_id,ordinal,method,input_hash,tag,rules,epochs,
provider,provider_version,instance_machine_id,instance_id,instance_created_at,deadline,retain_until,state,execution_id)
VALUES (${randomUUID()},'o','a','d','one','one',0,'exec','input',${tag},'{"privateHosts":[],"writeRoots":[],"publicNetwork":"open"}','{}',
'device-local','1',${machineId},'instance',now(),now()+interval '1 minute',now()+interval '1 day','revoked',${randomUUID()})`.execute(
      db.db,
    );
    if (commandStop) {
      const command = await db
        .selectFrom("sandbox_operation_intents")
        .selectAll()
        .where("org_id", "=", "o")
        .where("tag", "=", tag)
        .executeTakeFirstOrThrow();
      await sql`INSERT INTO capybara.device_work_bindings
        (id,org_id,device_id,account_id,instance_id,tag,required_scope,status,machine_id,epoch)
        VALUES (${randomUUID()},'o','d','a','instance',${tag},'{}','started-or-unknown',${machineId},'test')`.execute(
        db.db,
      );
      await trackExec(db.db, command, "stopping");
    }
  });
  const ceilings = ceilingWritesOver({ db, txHost: tx });
  const dial = new DialInMachines(
    { invalidate: async () => {} } as never,
    db,
    tx,
    {} as never,
    { publish: async () => {} } as never,
    { warn: () => {} },
    ceilings,
    outbox,
    {} as never,
  );
  const loseKey = () =>
    db
      .updateTable("device_machines")
      .set({ debt_key_unavailable: true })
      .where("org_id", "=", "o")
      .where("id", "=", machineId)
      .execute();
  if (keyLost) await loseKey();
  expect(await dial.logOut({ ...owner, machineId })).toBe(true);
  const fresh = await dial.issue({
    ...owner,
    name: "Test",
    os: "linux",
    arch: "arm64",
    programVersion: "1",
  });
  const offer = (currentBootId: string = bootId, maxFrameBytes = 65536) =>
    tx.run(() =>
      snapshotDebt(db.db, {
        ...owner,
        machineId,
        newMachineId: fresh.machineId,
        currentBootId,
        attempt: randomUUID(),
        maxFrameBytes,
      }),
    );
  const begin = async (currentBootId: string = bootId, maxFrameBytes = 65536) => {
    const snapshot = await offer(currentBootId, maxFrameBytes);
    if (!snapshot) throw Error("Expected a debt challenge");
    return snapshot;
  };
  const proof = (s: DebtSnapshot, work = s.challenge.work, key = privateKey): DebtReceipt => {
    const c = s.challenge;
    const evidence: DebtEvidence = {
      type: "debt.settled",
      machineId,
      attempt: c.attempt,
      ok: true,
      mode: c.work.length ? "exact" : "reboot",
      bootId: c.currentBootId,
      work,
    };
    return { ...evidence, proof: sign(null, debtProofBytes(c, evidence), key).toString("hex") };
  };
  const commit = (s: DebtSnapshot, r: DebtReceipt) => tx.run(() => confirmDebt(db.db, s, r));
  const rows = () =>
    db
      .selectFrom("device_enrollment_debts")
      .selectAll()
      .where("org_id", "=", "o")
      .where("machine_id", "=", machineId)
      .execute();
  const ack = async () =>
    (
      await db
        .selectFrom("sandbox_operation_intents")
        .select("revoke_acknowledged")
        .where("org_id", "=", "o")
        .where("tag", "=", tag)
        .executeTakeFirstOrThrow()
    ).revoke_acknowledged;
  const pending = async () =>
    (
      await db
        .selectFrom("device_private_hosts")
        .select("id")
        .where("org_id", "=", "o")
        .where("kill_acked_at", "is", null)
        .orderBy("id")
        .execute()
    ).map((h) => h.id);
  const replay = (newMachineId: string = fresh.machineId) =>
    tx.run(() => completedDebt(db.db, { ...owner, machineId, newMachineId }));
  return {
    db,
    tx,
    outbox,
    ceilings,
    bootId,
    begin,
    offer,
    loseKey,
    proof,
    commit,
    rows,
    ack,
    tag,
    pending,
    replay,
  };
}
it("accepts only the signed ordered subset on the original boot, then confirms the last tag", () =>
  withOrgScope("o", async () => {
    const { begin, proof, commit, rows, ack, bootId, tag, pending } = await logout();
    const s = await begin(bootId.toUpperCase());
    expect(s.challenge.work).toHaveLength(3);
    const treeOnly = s.challenge.work.filter((w) => "treeId" in w);
    expect(await commit(s, proof(s, treeOnly))).toBe(false);
    expect((await rows()).map((r) => r.tree_id)).toEqual([null]);
    expect(await ack()).toBe(false);
    expect(await pending()).toEqual(["original", "unrelated"]);
    expect(await commit(s, proof(s))).toBe(false);
    const next = await begin();
    expect(next.challenge.work).toContainEqual({ tag });
    expect(await commit(next, proof(next))).toBe(true);
    expect(await rows()).toHaveLength(0);
    expect(await ack()).toBe(true);
    expect(await pending()).toEqual(["unrelated"]);
    expect(await commit(next, proof(next))).toBe(false);
  }));
it("requires original continuity and consumes a rejected or expired proof before reboot settlement", () =>
  withOrgScope("o", async () => {
    const { db, begin, proof, commit, rows, ack, pending } = await logout();
    const current = randomUUID();
    const s = await begin(current);
    expect(s.challenge.work).toEqual([]);
    expect(await commit(s, proof(s, [], generateKeyPairSync("ed25519").privateKey))).toBe(false);
    expect(await commit(s, proof(s))).toBe(false);
    const stale = await begin(current);
    await sql`UPDATE capybara.device_machines SET debt_attempt_at=now()-interval '16 seconds' WHERE org_id='o' AND id=${machineId}`.execute(
      db.db,
    );
    expect(await commit(stale, proof(stale))).toBe(false);
    const replaced = await begin(current),
      next = await begin(current);
    expect(await commit(replaced, proof(replaced))).toBe(false);
    expect(await rows()).toHaveLength(2);
    expect(await ack()).toBe(false);
    expect(await pending()).toEqual(["original", "unrelated"]);
    expect(await commit(next, proof(next))).toBe(true);
    expect(await rows()).toEqual([]);
    expect(await ack()).toBe(true);
    expect(await pending()).toEqual(["unrelated"]);
  }));
it("rejects changed locked evidence and rotates bounded work pages across refusals", () =>
  withOrgScope("o", async () => {
    const { db, begin, proof, commit, rows, bootId } = await logout();
    const stale = await begin(randomUUID());
    await sql`UPDATE capybara.device_enrollment_debts SET epoch='changed' WHERE org_id='o' AND machine_id=${machineId}`.execute(
      db.db,
    );
    expect(await commit(stale, proof(stale))).toBe(false);
    expect(await rows()).toHaveLength(2);
    const first = await begin(bootId, 700);
    expect(first.challenge.work.length).toBeLessThan(3);
    expect(
      await commit(first, {
        type: "debt.settled",
        attempt: first.challenge.attempt,
        machineId,
        ok: false,
      }),
    ).toBe(false);
    const second = await begin(bootId, 700);
    expect(second.challenge.work).not.toEqual(first.challenge.work);
    const offPage = first.challenge.work.filter(
      (w) => !second.challenge.work.some((item) => JSON.stringify(item) === JSON.stringify(w)),
    );
    expect(offPage.length).toBeGreaterThan(0);
    expect(() => proof(second, offPage)).toThrow("ordered subset");
    const valid = proof(second);
    expect(valid.ok && (await commit(second, { ...valid, work: offPage }))).toBe(false);
    expect(await rows()).toHaveLength(2);
  }));

it("redelivers a lost final confirmation only to the same replacement without repeating settlement", () =>
  withOrgScope("o", async () => {
    const { db, begin, commit, proof, replay, rows } = await logout();
    const partial = await begin();
    expect(await commit(partial, proof(partial, partial.challenge.work.slice(0, 1)))).toBe(false);
    expect(await replay()).toBeUndefined();
    const last = await begin();
    expect(await commit(last, proof(last))).toBe(true);
    const { attempt, newMachineId } = last.challenge;
    const ack = { type: "debt.complete", attempt, newMachineId, machineId };
    expect(await replay(randomUUID())).toBeUndefined();
    expect(await replay()).toEqual(ack);
    expect(await replay()).toEqual(ack);
    expect(await commit(last, proof(last))).toBe(false);
    expect(await rows()).toEqual([]);
    await sql`INSERT INTO capybara.device_enrollment_debts(org_id,device_id,account_id,id,machine_id,epoch,boot_id,service,placement_id)
 VALUES ('o','d','a','unexpected',${machineId},'test',${last.challenge.bootId},'local-agents.agents','new')`.execute(
      db.db,
    );
    expect(await replay()).toBeUndefined();
    expect(await rows()).toHaveLength(1);
  }));

it("requires the original signature and a new boot after key loss, preserving final replay", () =>
  withOrgScope("o", async () => {
    const { bootId, offer, begin, commit, proof, replay, rows, ack } = await logout(true);
    expect(await offer(bootId.toUpperCase())).toBeUndefined();
    const reboot = randomUUID();
    const wrong = await begin(reboot);
    expect(await commit(wrong, proof(wrong, [], generateKeyPairSync("ed25519").privateKey))).toBe(
      false,
    );
    expect(await ack()).toBe(false);
    expect(await rows()).toHaveLength(2);
    expect(await replay()).toBeUndefined();
    const good = await begin(reboot);
    expect(good.challenge.work).toEqual([]);
    expect(await commit(good, proof(good))).toBe(true);
    expect(await ack()).toBe(true);
    expect(await rows()).toEqual([]);
    expect(await replay()).toEqual({
      type: "debt.complete",
      machineId,
      newMachineId: good.challenge.newMachineId,
      attempt: good.challenge.attempt,
    });
  }));
it("rechecks the locked origin if key loss is recorded after issuing an exact challenge", () =>
  withOrgScope("o", async () => {
    const { begin, commit, proof, loseKey, rows, ack, offer, replay } = await logout();
    const s = await begin();
    const exact = proof(s);
    await loseKey();
    expect(await commit(s, exact)).toBe(false);
    expect(await rows()).toHaveLength(2);
    expect(await ack()).toBe(false);
    expect(await offer()).toBeUndefined();
    expect(await replay()).toBeUndefined();
  }));

it("rejects a stale retirement after exact proof without replacing the confirmed outcome", () =>
  withOrgScope("o", async () => {
    const { db, tx, outbox, ceilings, begin, proof, commit, ack, replay, tag } = await logout();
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
      {} as never,
    );
    const { retirement } = await decisions.list(owner);
    if (!retirement) throw Error("Missing retirement");
    expect(retirement.machineId).toBe(machineId);
    const snapshot = await begin();
    expect(await commit(snapshot, proof(snapshot))).toBe(true);
    expect(await ack()).toBe(true);
    await expect(decisions.retire(owner, retirement)).rejects.toMatchObject({ code: "conflict" });
    expect(await replay()).toMatchObject({ type: "debt.complete", machineId });
    expect(
      await db
        .selectFrom("sandbox_operation_intents")
        .select(["revoke_acknowledged", "owner_acknowledged_uncertain"])
        .where("org_id", "=", "o")
        .where("tag", "=", tag)
        .executeTakeFirstOrThrow(),
    ).toEqual({ revoke_acknowledged: true, owner_acknowledged_uncertain: false });
    expect(
      await db
        .selectFrom("audit_events")
        .select("id")
        .where("org_id", "=", "o")
        .where("action", "=", "device.old_work_retired")
        .execute(),
    ).toEqual([]);
  }));

async function commandSettled({ db, tag }: Awaited<ReturnType<typeof logout>>) {
  const stop = await db
    .selectFrom("device_provider_stop_evidence")
    .select(["settled_at", "retired_at"])
    .where("org_id", "=", "o")
    .where("source_kind", "=", "operation")
    .where("target_id", "=", tag)
    .executeTakeFirstOrThrow();
  expect(stop.retired_at).toBeNull();
  return stop.settled_at !== null;
}

it.each(["exact", "reboot", "partial"])(
  "settles only command stops covered by an original %s receipt",
  (mode) =>
    withOrgScope("o", async () => {
      const f = await logout(false, true);
      expect(await commandSettled(f)).toBe(false);
      const s = await f.begin(mode === "reboot" ? randomUUID() : undefined);
      const work =
        mode === "partial" ? s.challenge.work.filter((w) => "tag" in w) : s.challenge.work;
      expect(await f.commit(s, f.proof(s, work))).toBe(mode !== "partial");
      expect(await f.ack()).toBe(true);
      expect(await commandSettled(f)).toBe(true);
      expect(await f.commit(s, f.proof(s, work))).toBe(false);
      if (mode === "partial") {
        expect(await f.replay()).toBeUndefined();
        const remaining = await f.begin();
        expect(remaining.challenge.work).not.toContainEqual({ tag: f.tag });
        expect(await f.commit(remaining, f.proof(remaining))).toBe(true);
      }
      expect(await f.replay()).toMatchObject({ type: "debt.complete" });
    }),
);

it("keeps an omitted command open and rolls back its journal with the stop receipt", () =>
  withOrgScope("o", async () => {
    const f = await logout(false, true);
    const first = await f.begin();
    expect(
      await f.commit(
        first,
        f.proof(
          first,
          first.challenge.work.filter((w) => !("tag" in w)),
        ),
      ),
    ).toBe(false);
    expect(await f.ack()).toBe(false);
    expect(await commandSettled(f)).toBe(false);
    const s = await f.begin();
    const rollback = new Error("discard proof");
    await expect(
      f.tx.run(async () => {
        expect(await confirmDebt(f.db.db, s, f.proof(s))).toBe(true);
        expect(await commandSettled(f)).toBe(true);
        throw rollback;
      }),
    ).rejects.toBe(rollback);
    expect(await commandSettled(f)).toBe(false);
    expect(await f.ack()).toBe(false);
  }));

it("withholds a historical completion until the original enrollment proves the specific tag again", () =>
  withOrgScope("o", async () => {
    const f = await logout();
    const first = await f.begin();
    expect(await f.commit(first, f.proof(first))).toBe(true);
    expect(await f.replay()).toBeDefined();
    // Reproduce the state left by an older kernel that acknowledged the command only.
    await sql`INSERT INTO capybara.device_provider_stop_evidence
 (org_id,device_id,machine_id,epoch,source_kind,source_id,target_kind,target_id)
 SELECT org_id,device_id,instance_machine_id,'test','operation',operation_id,'tag',tag
 FROM capybara.sandbox_operation_intents WHERE org_id='o' AND tag=${f.tag}`.execute(f.db.db);
    expect(await f.replay()).toBeUndefined();
    const s = await f.begin();
    expect(s.challenge.work).toEqual([{ tag: f.tag }]);
    expect(
      await f.commit(s, f.proof(s, s.challenge.work, generateKeyPairSync("ed25519").privateKey)),
    ).toBe(false);
    expect(await commandSettled(f)).toBe(false);
    const fresh = await f.begin();
    expect(await f.commit(fresh, f.proof(fresh))).toBe(true);
    expect(await commandSettled(f)).toBe(true);
    expect(await f.replay()).toBeDefined();
  }));

it("refuses a stale command proof after execution replacement", () =>
  withOrgScope("o", async () => {
    const f = await logout(false, true);
    const s = await f.begin();
    await sql`UPDATE capybara.sandbox_operation_intents SET execution_id=${randomUUID()} WHERE org_id='o' AND tag=${f.tag}`.execute(
      f.db.db,
    );
    expect(await f.commit(s, f.proof(s))).toBe(false);
    expect(await commandSettled(f)).toBe(false);
    expect(await f.ack()).toBe(false);
  }));

it("never replays a completion or offers a historical tag from a different epoch", () =>
  withOrgScope("o", async () => {
    const f = await logout();
    const first = await f.begin();
    expect(await f.commit(first, f.proof(first))).toBe(true);
    await sql`INSERT INTO capybara.device_provider_stop_evidence
 (org_id,device_id,machine_id,epoch,source_kind,source_id,target_kind,target_id)
 SELECT org_id,device_id,instance_machine_id,'wrong','operation',operation_id,'tag',tag
 FROM capybara.sandbox_operation_intents WHERE org_id='o' AND tag=${f.tag}`.execute(f.db.db);
    expect(await f.replay()).toBeUndefined();
    expect(await f.offer()).toBeUndefined();
    expect(await commandSettled(f)).toBe(false);
  }));

it("leaves the command and its stop untouched if the detached instance changes", () =>
  withOrgScope("o", async () => {
    const f = await logout(false, true);
    const s = await f.begin();
    await f.db
      .updateTable("device_enrollment_debts")
      .set({ instance_id: "another-instance" })
      .where("org_id", "=", "o")
      .where("tag", "=", f.tag)
      .returning("id")
      .executeTakeFirstOrThrow();
    expect(await f.commit(s, f.proof(s))).toBe(false);
    expect(await f.offer(randomUUID())).toBeUndefined();
    expect(await f.ack()).toBe(false);
    expect(await commandSettled(f)).toBe(false);
  }));

it.each([true, false])(
  "keeps other actors in the debt set and never infers owner evidence (stop %s)",
  (withStop) =>
    withOrgScope("o", async () => {
      const f = await logout(false, withStop);
      await sql`UPDATE capybara.sandbox_operation_intents SET account_id='delegate' WHERE org_id='o' AND tag=${f.tag}`.execute(
        f.db.db,
      );
      if (withStop) {
        expect(await f.offer()).toBeUndefined();
        expect(await commandSettled(f)).toBe(false);
      } else {
        const s = await f.begin();
        expect(s.challenge.work).toContainEqual({ tag: f.tag });
        expect(
          await f.commit(
            s,
            f.proof(
              s,
              s.challenge.work.filter((w) => !("tag" in w)),
            ),
          ),
        ).toBe(false);
      }
      expect(await f.ack()).toBe(false);
      expect(await f.replay()).toBeUndefined();
    }),
);

it("does not restore or complete an erased historical journal", () =>
  withOrgScope("o", async () => {
    const f = await logout(false, true);
    await sql`UPDATE capybara.sandbox_operation_intents SET revoke_acknowledged=true WHERE org_id='o' AND tag=${f.tag}`.execute(
      f.db.db,
    );
    const s = await f.begin();
    await sql`DELETE FROM capybara.sandbox_operation_intents WHERE org_id='o' AND tag=${f.tag}`.execute(
      f.db.db,
    );
    expect(await f.commit(s, f.proof(s))).toBe(false);
    expect(await f.offer()).toBeUndefined();
    expect(await f.replay()).toBeUndefined();
    expect(await commandSettled(f)).toBe(false);
  }));

it.each(["placement", "tree", "reboot", "wrong epoch", "wrong placement", "invalid proof"])(
  "records only an exact enrollment stop for local recovery (%s)",
  (mode) =>
    withOrgScope("o", async () => {
      const { db, begin, proof, commit } = await logout(false, false, true);
      if (mode === "wrong epoch" || mode === "wrong placement")
        await db
          .updateTable("device_enrollment_debts")
          .set(mode === "wrong epoch" ? { epoch: "other" } : { placement_id: randomUUID() })
          .where("org_id", "=", "o")
          .where("id", "=", `placement-${placementId}`)
          .execute();
      const s = await begin(mode === "reboot" ? randomUUID() : undefined);
      const subset = s.challenge.work.filter(
        (w) => "placementId" in w && Boolean(w.treeId) === (mode === "tree"),
      );
      expect(subset).toHaveLength(mode === "reboot" ? 0 : 1);
      const key = mode === "invalid proof" ? generateKeyPairSync("ed25519").privateKey : undefined;
      expect(await commit(s, proof(s, subset, key))).toBe(mode === "reboot");
      const p = await db
        .selectFrom("device_service_placements")
        .selectAll()
        .where("org_id", "=", "o")
        .where("placement_id", "=", placementId)
        .executeTakeFirstOrThrow();
      expect(p.status).toBe("stopped");
      if (mode === "placement")
        expect(p.next_spec).toHaveProperty("recovery.stoppedPlacement", placementId);
      else expect(p.next_spec).not.toHaveProperty("recovery.stoppedPlacement");
    }),
);
