import { generateKeyPairSync, randomUUID, sign } from "node:crypto";
import {
  type DebtEvidence,
  debtProofBytes,
  deviceExecTag,
  LOCAL_AGENT_PLACEMENT_TREE_LIMIT,
  type TreeStop,
} from "@capybara-hq/plugin-sdk";
import { sql } from "kysely";
import { expect, it, onTestFinished, vi } from "vitest";
import { currentTreeAuthority } from "../../src/device-access/host-decisions.js";
import { bindExec } from "../../src/devices/grant-exec.js";
import {
  changeAuthority,
  confirmTree,
  type GrantJob,
  reserveTree,
  sealPlacement,
  stopTreeBinding,
} from "../../src/devices/grant-lifecycle.js";
import { GrantRepair } from "../../src/devices/grant-repair.js";
import { GrantWorker } from "../../src/devices/grant-worker.js";
import { liveDelegation } from "../../src/devices/live-delegation.js";
import { assertWithdrawalComplete, fenceWithdrawal } from "../../src/devices/withdrawal-fence.js";
import { oweConnectedStops } from "../../src/dial-in/connected-stops.js";
import { DialInMachines } from "../../src/dial-in/machines.js";
import { sha256Hex } from "../../src/identity/hash.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { XactLock } from "../../src/infra/database/xact-lock.js";
import {
  ConversationDirectories,
  liveConversationDirectories,
} from "../../src/sandbox/conversation-directories.js";
import { killTag } from "../../src/sandbox/operation-revoke.js";
import { PermissionAuthorityEpochStore } from "../../src/sandbox/permission-authority-epochs.js";
import { PermissionAuthorityLock } from "../../src/sandbox/permission-authority-lock.js";
import { ceilingWritesOver } from "../helpers/identity.js";
import { fixture, id, machineId, owner, placementId, tree } from "./grant-fixture.js";

const replica = fixture(true);
it("rejects partial, unrelated, duplicate, too-old and lost stop receipts", async () => {
  const tag = "01890fea-1234-7890-8123-456789abcdef";
  const signal = new AbortController().signal;
  const handle = { id: "instance" } as Parameters<typeof killTag>[1];
  for (const reply of [
    { killed: [tag], stopped: [] },
    { killed: ["other"], stopped: [tag] },
    { killed: [], stopped: ["other"] },
    { killed: [], stopped: [tag, tag] },
    { state: "too_old" },
    null,
  ]) {
    await expect(
      killTag(
        {
          kill: async () => {
            if (!reply) throw Error("lost");
            return reply as never;
          },
        },
        handle,
        tag,
        signal,
      ),
    ).rejects.toThrow();
  }
  await killTag({ kill: async () => ({ killed: [], stopped: [tag] }) }, handle, tag, signal);
});

it("keeps the same grant and directory active past 15 minutes, a day and 30 days", () =>
  withOrgScope("o", async () => {
    const a = replica();
    const repair = new GrantRepair(
      {} as never,
      {} as never,
      {} as never,
      a.db,
      a.tx,
      a.outbox,
      ceilingWritesOver({ db: a.db, txHost: a.tx }),
    );
    await sql`INSERT INTO capybara.conversation_device_directories(id,org_id,device_id,root_conversation_id,path)
    VALUES ('old','o','d','one','/extra')`.execute(a.db.db);
    const original = await a.grant();
    // Age the persisted rows against the database clock, including the repair sweep.
    for (const age of ["16 minutes", "25 hours", "31 days"]) {
      await sql`UPDATE capybara.device_delegations SET starts_at=now()-${age}::interval WHERE org_id='o' AND id=${id}`.execute(
        a.db.db,
      );
      await sql`UPDATE capybara.conversation_device_directories SET created_at=now()-${age}::interval WHERE org_id='o' AND id='old'`.execute(
        a.db.db,
      );
      await repair.repair("o");
      expect(await a.grant()).toEqual(original);
      expect(
        await liveConversationDirectories(a.db.db, { ...owner, rootConversationId: "one" }),
      ).toEqual([{ id: "old", path: "/extra" }]);
      const timedJobs = await a.db
        .selectFrom("outbox")
        .select("job_id")
        .where("org_id", "=", "o")
        .where("job_name", "=", "device-grant")
        .execute();
      expect(timedJobs).toEqual([]);
    }
  }));

it("waits for the exact last tree receipt before rotation", () =>
  withOrgScope("o", async () => {
    const a = replica(),
      b = replica();
    const retire = vi.fn(async ({ placementId: oldId }: { placementId: string }) => {
        await a.db
          .updateTable("device_service_placements")
          .set({ status: "retired" })
          .where("org_id", "=", "o")
          .where("placement_id", "=", oldId)
          .executeTakeFirstOrThrow();
        return true;
      }),
      replace = vi.fn(async () => true);
    let wrong = true;
    const stopTree = vi.fn(async (_h: unknown, work: TreeStop) => {
      expect(b.tx.current()).toBeUndefined();
      return wrong ? { ...work, placementId: randomUUID() } : work;
    });
    const worker = new GrantWorker(
      b.db,
      b.tx,
      b.outbox,
      { lock: async () => {}, publishLocked: async () => {} } as never,
      {
        forDevice: () => ({ impl: { declarations: { owner: true }, stopTree } }),
      } as never,
      { retire, replace } as never,
    );
    const grant = await a.grant(),
      key = tree("one");
    const person = { ...tree("other"), initiator: "person" as const };
    const pending = await a.tx.run(() => reserveTree(a.db.db, a.outbox, person));
    const abandoned = { ...owner, id: pending.bindingId, revision: 1, kind: "abandoned" as const };
    await worker.process(abandoned);
    const status = async () =>
      (
        await a.db
          .selectFrom("device_work_bindings")
          .select("status")
          .where("org_id", "=", "o")
          .where("id", "=", pending.bindingId)
          .executeTakeFirstOrThrow()
      ).status;
    expect(await status()).toBe("dispatching");
    await a.db
      .updateTable("device_work_bindings")
      .set({ created_at: sql`now()-interval '6 minutes'` })
      .where("org_id", "=", "o")
      .where("id", "=", pending.bindingId)
      .execute();
    await worker.process(abandoned);
    expect(await status()).toBe("stopping");
    expect(await a.tx.run(() => confirmTree(a.db.db, person, 1))).toBe(false);
    wrong = false;
    await worker.process({ ...abandoned, kind: "stop" });
    expect(await status()).toBe("stopped");
    const active = { ...tree("other"), initiator: "person" as const };
    const live = await a.tx.run(async () => {
      const reserved = await reserveTree(a.db.db, a.outbox, active);
      await confirmTree(a.db.db, active, 1);
      return reserved;
    });
    const repair = new GrantRepair(
      {} as never,
      {} as never,
      {} as never,
      a.db,
      a.tx,
      a.outbox,
      ceilingWritesOver({ db: a.db, txHost: a.tx }),
    );
    const check = { ...abandoned, id: live.bindingId };
    const state = () =>
      a.db
        .selectFrom("device_work_bindings")
        .select(["status", "stop_reason"])
        .where("org_id", "=", "o")
        .where("id", "=", live.bindingId)
        .executeTakeFirstOrThrow();
    await sql`UPDATE capybara.device_work_bindings SET updated_at=now()-interval '2 minutes' WHERE org_id='o' AND id=${live.bindingId}`.execute(
      a.db.db,
    );
    await sql`INSERT INTO capybara.device_host_services(org_id,device_id,extension,service,placement_id,stop_owed_at)
      VALUES ('o','d','local-agents','agents','obsolete',now())`.execute(a.db.db);
    await repair.repair("o");
    const owed = () =>
      a.db
        .selectFrom("outbox")
        .select("job_id")
        .where("org_id", "=", "o")
        .where("job_id", "=", `device-grant-abandoned-${live.bindingId}-1`)
        .execute();
    expect(await owed()).toHaveLength(0);
    await sql`UPDATE capybara.device_host_services SET placement_id=${placementId} WHERE org_id='o' AND device_id='d'`.execute(
      a.db.db,
    );
    await repair.repair("o");
    expect(await owed()).toHaveLength(1);
    await worker.process(check);
    expect(await state()).toMatchObject({ status: "stopping", stop_reason: "service_withdrawn" });
    // Restart the same conversation on the same placement under a new binding.
    const occurrence = (id: string) =>
      a.db
        .selectFrom("device_provider_stop_evidence")
        .selectAll()
        .where("org_id", "=", "o")
        .where("source_id", "=", id)
        .executeTakeFirstOrThrow();
    const prior = await occurrence(pending.bindingId);
    expect(prior.settled_at).toBeInstanceOf(Date);
    expect(live.bindingId).not.toBe(pending.bindingId);
    const restarted = await occurrence(live.bindingId);
    expect(restarted.obligation_id).not.toBe(prior.obligation_id);
    expect(restarted.settled_at).toBeNull();
    expect(restarted.stop_owed_at.getTime()).toBeGreaterThanOrEqual(
      prior.settled_at?.getTime() ?? Infinity,
    );
    await worker.process({ ...check, kind: "stop" });
    expect(await occurrence(pending.bindingId)).toEqual(prior);
    expect((await state()).status).toBe("stopped");
    await sql`DELETE FROM capybara.device_host_services WHERE org_id='o' AND device_id='d'`.execute(
      a.db.db,
    );
    stopTree.mockClear();
    wrong = true;
    await a.db
      .updateTable("device_service_placements")
      .set({ reservations: LOCAL_AGENT_PLACEMENT_TREE_LIMIT - 1 })
      .where("org_id", "=", "o")
      .execute();
    const launch = await a.tx.run(async () => {
      const v = await reserveTree(a.db.db, a.outbox, { ...key, grant });
      await confirmTree(a.db.db, key, 1);
      return v;
    });
    await expect(
      b.tx.run(() => reserveTree(b.db.db, b.outbox, { ...tree("two"), grant })),
    ).rejects.toMatchObject({ code: "host_service_restarting" });
    const rotation = {
      ...owner,
      placementId,
      kind: "rotate" as const,
      extension: "local-agents",
      service: "agents",
    };
    await worker.process(rotation);
    expect(retire).not.toHaveBeenCalled();
    const next = { ...grant, revision: 2 };
    await a.tx.run(async () => {
      await a.db
        .updateTable("device_delegations")
        .set({ revision: 2 })
        .where("org_id", "=", "o")
        .where("id", "=", id)
        .execute();
      await changeAuthority(a.db.db, a.outbox, "o", "delegation", id, "changed", next);
    });
    const binding = { ...owner, id: launch.bindingId, revision: 2 };
    expect(stopTree).not.toHaveBeenCalled();
    expect(
      (
        await sql`SELECT job_id FROM capybara.outbox WHERE org_id='o' AND job_id ~ '^device-grant-(expiry|reminder|refresh)-'`.execute(
          a.db.db,
        )
      ).rows,
    ).toHaveLength(0);
    await a.tx.run(() => changeAuthority(a.db.db, a.outbox, "o", "delegation", id, "owner"));
    await worker.process({ ...binding, kind: "stop", deviceId: "wrong" });
    expect(stopTree).not.toHaveBeenCalled();
    const evidence = () => occurrence(binding.id);
    const original = await evidence();
    expect(original).toMatchObject({
      source_kind: "binding",
      target_kind: "tree",
      target_id: JSON.stringify([placementId, key.treeId]),
      machine_id: machineId,
      epoch: "test",
      settled_at: null,
    });
    await expect(worker.process({ ...binding, kind: "stop" })).rejects.toThrow();
    await sql`UPDATE capybara.device_work_bindings SET updated_at=now()-interval '2 minutes' WHERE org_id='o' AND id=${binding.id}`.execute(
      a.db.db,
    );
    await repair.repair("o");
    expect(await evidence()).toEqual(original);
    await worker.process(rotation);
    wrong = false;
    stopTree.mockImplementationOnce(async (_h, work) => {
      await sql`UPDATE capybara.device_instances SET handle='{"id":"new-instance"}' WHERE org_id='o' AND device_id='d'`.execute(
        a.db.db,
      );
      return work;
    });
    await expect(worker.process({ ...binding, kind: "stop" })).rejects.toThrow(/pending/);
    expect(await evidence()).toEqual(original);
    await sql`UPDATE capybara.device_instances SET handle='{"id":"instance"}' WHERE org_id='o' AND device_id='d'`.execute(
      a.db.db,
    );
    await a.tx.run(() => fenceWithdrawal(a.db.db, a.outbox, "o", "device-local"));
    await expect(assertWithdrawalComplete(a.db.db, "device-local", "o")).rejects.toThrow(
      /withdrawn/,
    );
    await worker.process({ ...binding, kind: "stop" });
    await worker.process({ ...binding, kind: "stop" });
    await a.tx.run(() => stopTreeBinding(a.db.db, a.outbox, key, "duplicate"));
    expect(stopTree).toHaveBeenCalledTimes(3);
    expect(await evidence()).toEqual({ ...original, settled_at: expect.any(Date) });
    await worker.process(rotation);
    expect(retire).toHaveBeenCalledOnce();
    expect(replace).toHaveBeenCalledOnce();
    const superseded = randomUUID();
    await a.db
      .updateTable("device_service_placements")
      .set({
        status: "installing",
        placement_id: superseded,
        rotation_from: placementId,
        reservations: 0,
      })
      .where("org_id", "=", "o")
      .execute();
    const current = { ...rotation, placementId: superseded };
    await a.tx.run(() => sealPlacement(a.db.db, a.outbox, current, "digest_changed"));
    await worker.process(rotation);
    expect(retire).toHaveBeenCalledOnce();
    await worker.process(current);
    expect(retire).toHaveBeenLastCalledWith(current);
    expect(replace).toHaveBeenCalledTimes(2);
    await a.db
      .updateTable("device_service_placements")
      .set({ next_spec: JSON.stringify({ digest: "withdrawn" }) })
      .where("org_id", "=", "o")
      .execute();
    await worker.process(current);
    expect(replace).toHaveBeenCalledTimes(2);
  }));

it("delivers ceiling reductions in order and keeps debt on stale enrollment or a mismatched receipt", () =>
  withOrgScope("o", async () => {
    const a = replica();
    const prior = await a.db
      .selectFrom("device_machines")
      .select(["consent", "consent_revision", "pending_ceiling_reductions"])
      .where("org_id", "=", "o")
      .where("id", "=", machineId)
      .executeTakeFirstOrThrow();
    onTestFinished(() =>
      withOrgScope("o", async () => {
        await a.db
          .updateTable("device_machines")
          .set({
            consent: JSON.stringify(prior.consent),
            consent_revision: prior.consent_revision,
            pending_ceiling_reductions: JSON.stringify(prior.pending_ceiling_reductions),
          })
          .where("org_id", "=", "o")
          .where("id", "=", machineId)
          .execute();
      }),
    );
    const first = { epoch: "test", revision: 2, outsideSandbox: false, hostServices: true };
    const second = { ...first, revision: 3, hostServices: false };
    const pending = [
      { lower: { epoch: "test", revision: 2, outsideSandbox: false }, expected: first },
      { lower: { epoch: "test", revision: 3, hostServices: false }, expected: second },
    ];
    await a.db
      .updateTable("device_machines")
      .set({
        consent_revision: 3,
        consent: JSON.stringify(second),
        pending_ceiling_reductions: JSON.stringify(pending),
      })
      .where("org_id", "=", "o")
      .where("id", "=", machineId)
      .execute();
    const head = async () =>
      (
        await a.db
          .selectFrom("device_machines")
          .select("pending_ceiling_reductions")
          .where("org_id", "=", "o")
          .where("id", "=", machineId)
          .executeTakeFirstOrThrow()
      ).pending_ceiling_reductions;
    const lowerCeiling = vi
      .fn()
      .mockResolvedValueOnce(second)
      .mockResolvedValueOnce({ ...first, hostServices: false })
      .mockResolvedValueOnce(first)
      .mockResolvedValueOnce(second);
    const worker = new GrantWorker(
      a.db,
      a.tx,
      a.outbox,
      { lock: async () => {} } as never,
      { forDevice: () => ({ impl: { declarations: { owner: true }, lowerCeiling } }) } as never,
      {} as never,
    );
    const job = { orgId: "o", deviceId: "d", machineId, epoch: "test", revision: 2 };
    await worker.lower({ ...job, epoch: "old" });
    await expect(worker.lower({ ...job, revision: 3 })).rejects.toThrow();
    expect(lowerCeiling).not.toHaveBeenCalled();
    await expect(worker.lower(job)).rejects.toThrow();
    expect(await head()).toEqual(pending);
    await expect(worker.lower(job)).rejects.toThrow();
    expect(await head()).toEqual(pending);
    await worker.lower(job);
    await worker.lower(job);
    expect(await head()).toEqual(pending.slice(1));
    await worker.lower({ ...job, revision: 3 });
    expect(await head()).toEqual([]);
    expect(lowerCeiling).toHaveBeenCalledTimes(4);
  }));

it.each(["-1 hour", "1 hour"])("never adopts dated authority (%s) into untimed work", (age) =>
  withOrgScope("o", async () => {
    const a = replica();
    const key = tree("one");
    const grant = await a.grant();
    const { bindingId } = await a.tx.run(() => reserveTree(a.db.db, a.outbox, { ...key, grant }));
    const treeLive = () =>
      a.db
        .selectFrom("device_work_bindings as b")
        .select("b.id")
        .where("b.org_id", "=", "o")
        .where("b.id", "=", bindingId)
        .where(currentTreeAuthority)
        .executeTakeFirst();
    expect(await treeLive()).toBeDefined();
    await sql`update capybara.device_delegations set starts_at=now()-interval '2 hours', expires_at=now()+${age}::interval where org_id='o' and id=${id}`.execute(
      a.db.db,
    );
    expect(await liveDelegation(a.db.db, { ...owner, taskId: "task" })).toBeUndefined();
    expect(await treeLive()).toBeUndefined();
    await expect(
      a.tx.run(() => reserveTree(a.db.db, a.outbox, { ...tree("two"), grant })),
    ).rejects.toThrow();
  }),
);

it.each(["-1 hour", "1 hour"])(
  "reapproval retires dated directories (%s) and stops the original command",
  (age) =>
    withOrgScope("o", async () => {
      const { tx, db, outbox } = replica();
      const subject = { orgId: "o", deviceId: "d", rootConversationId: "one" };
      const lock = new PermissionAuthorityLock(db, tx, new XactLock(db, tx));
      const directories = new ConversationDirectories(
        db,
        tx,
        new PermissionAuthorityEpochStore(db, tx, lock),
        outbox,
      );
      const approve = () =>
        tx.run(async () => {
          await lock.acquire(subject, { kind: "write", level: "root" });
          return directories.grantLocked({
            ...subject,
            path: "/extra",
            grantedBy: "a",
            approvalId: null,
          });
        });
      const original = await approve();
      const bind = async () => {
        const tag = deviceExecTag(Date.now(), randomUUID());
        const rules = { privateHosts: [], publicNetwork: "open" as const, writeRoots: ["/extra"] };
        await sql`INSERT INTO capybara.sandbox_operation_intents
          (operation_id,org_id,account_id,device_id,root_conversation_id,conversation_id,ordinal,method,input_hash,tag,rules,epochs,
           provider,provider_version,instance_machine_id,instance_id,instance_created_at,deadline,retain_until,state,execution_id)
          VALUES (${randomUUID()},'o','a','d','one','one',0,'exec','input',${tag},${JSON.stringify(rules)}::jsonb,'{}',
          'device-local','1',${machineId},'instance',now(),now()+interval '1 minute',now()+interval '1 day','dispatching',${randomUUID()})`.execute(
          db.db,
        );
        const row = await db
          .selectFrom("sandbox_operation_intents")
          .selectAll()
          .where("org_id", "=", "o")
          .where("tag", "=", tag)
          .executeTakeFirstOrThrow();
        await tx.run(() =>
          bindExec(db.db, row, rules, {
            grant: undefined,
            authoritySource: "once",
            outside: false,
            unattended: false,
            directories: [],
            hosts: [],
          }),
        );
        return () =>
          db
            .selectFrom("device_work_bindings")
            .select("status")
            .where("org_id", "=", "o")
            .where("tag", "=", tag)
            .executeTakeFirst();
      };
      const prior = await bind();
      expect(await prior()).toEqual({ status: "dispatching" });
      await sql`update capybara.conversation_device_directories set expires_at=now()+${age}::interval where org_id='o' and id=${original.id}`.execute(
        db.db,
      );
      expect(await liveConversationDirectories(db.db, subject)).toEqual([]);
      // The same path can occur independently in the base rules.
      expect(await (await bind())()).toBeUndefined();
      const next = await approve();
      expect(next.id).not.toBe(original.id);
      expect(await approve()).toEqual(next);
      expect(await prior()).toEqual({ status: "stopping" });
      expect(await liveConversationDirectories(db.db, subject)).toEqual([next]);
    }),
);

it.each(["receipt", "replacement"])(
  "replays a stopping tree on connect and verifies the %s",
  (scenario) =>
    withOrgScope("o", async () => {
      const a = replica(),
        b = replica();
      const identity = { ...owner, machineId };
      const credential = randomUUID();
      const machines = new DialInMachines(
        {} as never,
        a.db,
        a.tx,
        {} as never,
        {} as never,
        {} as never,
        ceilingWritesOver({ db: a.db, txHost: a.tx }),
        a.outbox,
        {} as never,
      );
      await a.db
        .updateTable("device_machines")
        .set({ credential_hash: sha256Hex(credential) })
        .where("org_id", "=", "o")
        .where("id", "=", machineId)
        .execute();
      const dispatch = () => machines.dispatchGeneration(identity, credential, false);
      expect(await dispatch()).toBeDefined();
      const key = { ...tree("one"), initiator: "person" as const };
      const { bindingId } = await a.tx.run(async () => {
        const reserved = await reserveTree(a.db.db, a.outbox, key);
        expect(await confirmTree(a.db.db, key, 1)).toBe(true);
        await stopTreeBinding(a.db.db, a.outbox, key, "withdrawn");
        return reserved;
      });
      expect(await dispatch()).toBeUndefined();
      expect(await machines.dispatchGeneration(identity, credential, true)).toBeDefined();
      const socket = `node:${randomUUID()}`;
      const replay = (who = identity, conn = socket) =>
        b.tx.run(() => oweConnectedStops(b.db.db, b.outbox, who, conn));
      const jobs = () =>
        a.db
          .selectFrom("outbox")
          .select(["job_id", "data", "run_at"])
          .where("org_id", "=", "o")
          .where("job_name", "=", "device-grant")
          .where("job_id", "like", "%connected%")
          .execute();
      await replay();
      await replay();
      const rows = await jobs();
      expect(rows).toHaveLength(1);
      const job = rows[0];
      if (!job) throw Error("Missing reconnect job");
      expect(job.run_at).toBeNull();
      expect(job.job_id).not.toContain(":");
      expect(job.data).toEqual({
        kind: "stop",
        id: bindingId,
        orgId: "o",
        deviceId: "d",
        revision: 1,
      });
      const stopTree = vi.fn(async (_h: unknown, work: TreeStop) => {
        expect(await dispatch()).toBeUndefined();
        return work;
      });
      const worker = new GrantWorker(
        b.db,
        b.tx,
        b.outbox,
        ceilingWritesOver({ db: b.db, txHost: b.tx }),
        { forDevice: () => ({ impl: { declarations: { owner: true }, stopTree } }) } as never,
        {} as never,
      );
      if (scenario === "replacement") {
        const replacement = { ...owner, machineId: randomUUID() };
        const fresh = randomUUID();
        await sql`UPDATE capybara.device_machines SET consent=jsonb_set(consent,'{epoch}','"other"') WHERE org_id='o' AND id=${machineId}`.execute(
          a.db.db,
        );
        await replay(identity, randomUUID());
        expect(await jobs()).toHaveLength(1);
        const bootId = randomUUID();
        const { privateKey, publicKey } = generateKeyPairSync("ed25519");
        const commitment = publicKey
          .export({ format: "der", type: "spki" })
          .subarray(-32)
          .toString("hex");
        await sql`UPDATE capybara.device_machines SET revoked_at=now(),boot_id=${bootId},debt_commitment=${commitment}
          WHERE org_id='o' AND id=${machineId}`.execute(a.db.db);
        await sql`INSERT INTO capybara.device_machines(id,org_id,device_id,account_id,credential_hash,name,os,arch,consent_revision,consent)
        VALUES (${replacement.machineId},'o','d','a',${sha256Hex(fresh)},'Test','linux','arm64',1,'{"epoch":"test","revision":1,"outsideSandbox":true,"hostServices":true}')`.execute(
          a.db.db,
        );
        await a.db
          .updateTable("device_machines")
          .set({ boot_id: bootId, debt_commitment: "b".repeat(64) })
          .where("org_id", "=", owner.orgId)
          .where("id", "=", replacement.machineId)
          .execute();
        await replay(identity, randomUUID());
        await replay(replacement, randomUUID());
        expect(await jobs()).toHaveLength(1);
        await worker.process(job.data as GrantJob);
        expect(stopTree).not.toHaveBeenCalled();
        expect(await machines.dispatchGeneration(replacement, fresh, true)).toBeDefined();
        const dispatchReplacement = () => machines.dispatchGeneration(replacement, fresh, false);
        expect(await dispatchReplacement()).toBeUndefined();

        // Recover a revocation interrupted before its old work could be detached.
        const repair = new GrantRepair(
          {} as never,
          {} as never,
          {} as never,
          b.db,
          b.tx,
          b.outbox,
          ceilingWritesOver({ db: b.db, txHost: b.tx }),
        );
        await repair.repair(owner.orgId);
        expect(await dispatchReplacement()).toBeUndefined();
        expect(await machines.dispatchGeneration(replacement, fresh, true)).toBeDefined();
        const other = { ...owner, deviceId: "other", machineId: randomUUID() };
        const otherCredential = randomUUID();
        await sql`INSERT INTO capybara.devices(id,org_id,owner_kind,owner_account_id,provider)
          VALUES ('other','o','personal','a','device-local')`.execute(a.db.db);
        await sql`INSERT INTO capybara.device_machines(id,org_id,device_id,account_id,credential_hash,name,os,arch)
          VALUES (${other.machineId},'o','other','a',${sha256Hex(otherCredential)},'Other','linux','arm64')`.execute(
          a.db.db,
        );
        expect(await machines.dispatchGeneration(other, otherCredential, false)).toBeDefined();
        const live = async () => true;
        const snapshot = await machines.challengeDebt(
          replacement,
          fresh,
          machineId,
          bootId,
          65536,
          live,
        );
        if (!snapshot || !("challenge" in snapshot)) throw Error("Expected a debt challenge");
        const { challenge } = snapshot;
        expect(challenge.work).toContainEqual({
          service: key.service,
          placementId,
          treeId: key.treeId,
        });
        const evidence: DebtEvidence = {
          type: "debt.settled",
          machineId,
          bootId,
          mode: "exact",
          attempt: challenge.attempt,
          ok: true,
          work: challenge.work,
        };
        const proof = sign(null, debtProofBytes(challenge, evidence), privateKey).toString("hex");
        expect(
          await machines.acceptDebt(replacement, fresh, snapshot, { ...evidence, proof }, live),
        ).toBe(true);
        expect(await dispatchReplacement()).toBeDefined();
        expect(await dispatch()).toBeUndefined();
        expect(stopTree).not.toHaveBeenCalled();
        return;
      }
      await replay(identity, randomUUID());
      expect(await jobs()).toHaveLength(2);
      await worker.process(job.data as GrantJob);
      await worker.process(job.data as GrantJob);
      expect(stopTree).toHaveBeenCalledOnce();
      expect(stopTree.mock.calls[0]?.[1]).toEqual({
        service: key.service,
        placementId,
        treeId: key.treeId,
      });
      expect(await dispatch()).toBeDefined();
      await replay(identity, randomUUID());
      expect(await jobs()).toHaveLength(2);
    }),
);

it("replays only unacknowledged command stops of the connected enrollment with the current attempt", () =>
  withOrgScope("o", async () => {
    const { db, tx, outbox } = replica();
    const operationId = randomUUID();
    const tag = deviceExecTag(Date.now(), randomUUID());
    await sql`INSERT INTO capybara.sandbox_operation_intents
      (operation_id,org_id,account_id,device_id,root_conversation_id,conversation_id,ordinal,method,input_hash,tag,rules,epochs,
       provider,provider_version,instance_machine_id,instance_id,instance_handle,instance_created_at,deadline,retain_until,state,execution_id,revoke_attempt)
      VALUES (${operationId},'o','a','d','one','one',0,'exec','input',${tag},'{}','{}',
      'device-local','1',${machineId},'instance','{"id":"instance"}',now(),now()+interval '1 minute',now()+interval '1 day','revoked',${randomUUID()},4)`.execute(
      db.db,
    );
    const socket = randomUUID();
    const replay = (conn = socket) =>
      tx.run(() => oweConnectedStops(db.db, outbox, { ...owner, machineId }, conn));
    const jobs = () =>
      db
        .selectFrom("outbox")
        .select(["data", "run_at"])
        .where("org_id", "=", "o")
        .where("job_name", "=", "sandbox-operation-revoke")
        .execute();
    await replay();
    await replay();
    expect(await jobs()).toEqual([{ data: { operationId, orgId: "o", attempt: 4 }, run_at: null }]);
    await sql`INSERT INTO capybara.device_work_bindings
      (id,org_id,device_id,account_id,instance_id,tag,required_scope,status,machine_id,epoch)
      VALUES (${randomUUID()},'o','d','a','instance',${tag},'{}','stopping',${machineId},'wrong')`.execute(
      db.db,
    );
    await replay(randomUUID());
    expect(await jobs()).toHaveLength(1);
    await db
      .updateTable("device_work_bindings")
      .set({ epoch: "test" })
      .where("org_id", "=", "o")
      .where("tag", "=", tag)
      .execute();
    await replay(randomUUID());
    expect(await jobs()).toHaveLength(2);
    for (const patch of [
      { instance_machine_id: randomUUID() },
      { instance_machine_id: machineId, revoke_acknowledged: true },
    ]) {
      await db
        .updateTable("sandbox_operation_intents")
        .set(patch)
        .where("org_id", "=", "o")
        .where("operation_id", "=", operationId)
        .execute();
      await replay(randomUUID());
      expect(await jobs()).toHaveLength(2);
    }
  }));
