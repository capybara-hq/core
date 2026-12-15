import { sql } from "kysely";
import { expect, it, vi } from "vitest";
import { oweHostServicesStopOfProvider } from "../../src/device-access/host-service-stop.js";
import { Delegations } from "../../src/devices/delegations.service.js";
import { confirmTree, reserveTree } from "../../src/devices/grant-lifecycle.js";
import { GrantRepair } from "../../src/devices/grant-repair.js";
import { GrantWorker } from "../../src/devices/grant-worker.js";
import { liveDelegation } from "../../src/devices/live-delegation.js";
import { OwnerLock } from "../../src/devices/owner-lock.js";
import { withdrawAuthority, withdrawPage } from "../../src/devices/withdraw-authority.js";
import {
  assertDeviceAvailable,
  assertWithdrawalComplete,
  fenceWithdrawal,
  oweWithdrawalPage,
  type WithdrawalPage,
} from "../../src/devices/withdrawal-fence.js";
import { MachineConsents } from "../../src/dial-in/machine-consent.js";
import { DialInMachines } from "../../src/dial-in/machines.js";
import { AccountsService } from "../../src/identity/accounts.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { LOCKED_JOB_BODY, type LockedJobBody } from "../../src/infra/schedule/locked-tick.js";
import { ceilingWritesOver } from "../helpers/identity.js";
import { fixture, machineId, owner, tree } from "./grant-fixture.js";

const replica = fixture(true);
it.each([
  "password_changed",
  "signed_out",
  "disabled",
  "replacement",
  "abandon",
  "logout",
  "orphan",
  "sweep",
] as const)("detaches running work on %s and releases the original slot", (route) =>
  withOrgScope("o", async () => {
    const { db, tx, outbox, grant } = replica();
    const ceilings = ceilingWritesOver({ db, txHost: tx });
    const accounts = new AccountsService(
      db,
      tx,
      { lockAndAuthorize: async () => {} } as never,
      {} as never,
      ceilings,
      undefined,
      outbox,
    );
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
    const key = tree("one");
    await tx.run(async () => {
      await reserveTree(db.db, outbox, { ...key, grant: await grant() });
      expect(await confirmTree(db.db, key, 1)).toBe(true);
    });
    const issue = () =>
      dial.issue({ ...owner, name: "Test", os: "linux", arch: "arm64", programVersion: "1" });
    switch (route) {
      case "password_changed":
      case "signed_out":
        await tx.run(() => accounts.revokeMachines("a", route));

        break;
      case "disabled":
        await accounts.updateAccount("a", { status: "disabled" }, "a");

        break;
      case "replacement":
        await issue();
        break;
      case "abandon":
        expect(await dial.revokeMachine(machineId)).toBe(true);
        break;
      case "logout":
        expect(await dial.logOut({ ...owner, machineId })).toBe(true);
        break;
      case "orphan":
      case "sweep":
        await sql`UPDATE capybara.device_machines SET revoked_at=now() WHERE org_id='o' AND id=${machineId}`.execute(
          db.db,
        );
        if (route === "orphan") expect(await dial.revokeActive("d", "deleted")).toBeNull();
        else
          await new GrantRepair(
            {} as never,
            {} as never,
            {} as never,
            db,
            tx,
            outbox,
            ceilings,
          ).repair("o");
        break;
    }
    expect(
      await db
        .selectFrom("device_enrollment_debts")
        .select("tree_id")
        .where("org_id", "=", "o")
        .where("machine_id", "=", machineId)
        .execute(),
    ).toEqual(expect.arrayContaining([{ tree_id: key.treeId }, { tree_id: null }]));
    expect(
      await db.selectFrom("device_work_bindings").select("id").where("org_id", "=", "o").execute(),
    ).toEqual([]);
    expect(
      await db
        .selectFrom("device_service_placements")
        .select("status")
        .where("org_id", "=", "o")
        .execute(),
    ).toEqual([{ status: "stopped" }]);
    if (route === "password_changed" || route === "signed_out")
      expect((await issue()).machineId).not.toBe(machineId);
    if (route === "disabled") expect(await dial.revokeActive("d", "deleted")).toBeNull();
    if (route !== "sweep")
      expect(
        await db
          .selectFrom("device_delegations")
          .select("id")
          .where("org_id", "=", "o")
          .where("revoked_at", "is", null)
          .execute(),
      ).toEqual([]);
  }),
);

it("leaves permissions, grants and the authority epoch alone if no machine or stranded work remains", () =>
  withOrgScope("o", async () => {
    const { db, tx, outbox } = replica();
    const ceilings = ceilingWritesOver({ db, txHost: tx });
    await sql`UPDATE capybara.device_service_placements SET status='stopped' WHERE org_id='o';
 UPDATE capybara.device_machines SET revoked_at=now() WHERE org_id='o';
 INSERT INTO capybara.device_private_hosts(id,org_id,device_id,host,granted_by) VALUES ('h','o','d','10.0.0.1:443','a')`.execute(
      db.db,
    );
    const dial = new DialInMachines(
      {} as never,
      db,
      tx,
      {} as never,
      undefined as never,
      { warn: () => {} },
      ceilings,
      outbox,
      {} as never,
    );
    const epoch = () =>
      db
        .selectFrom("permission_authority_epochs")
        .select("revision")
        .where("kind", "=", "device")
        .where("id", "=", "d")
        .execute();
    const before = await epoch();
    expect(await dial.revokeActive("d", "deleted")).toBeNull();
    expect(
      await db
        .selectFrom("device_delegations")
        .select("revoked_at")
        .where("org_id", "=", "o")
        .execute(),
    ).toEqual([{ revoked_at: null }]);
    expect(
      await db
        .selectFrom("device_private_hosts")
        .select("revoked_at")
        .where("org_id", "=", "o")
        .execute(),
    ).toEqual([{ revoked_at: null }]);
    expect(await epoch()).toEqual(before);
  }));

it.each(["off", "archived", "conversation_deleted", "purged"] as const)(
  "withdraws directories on %s and never transfers old dependencies",
  (reason) =>
    withOrgScope("o", async () => {
      const { db, tx, outbox } = replica();
      const key = { ...tree("two"), initiator: "person" as const };
      await sql`UPDATE capybara.conversations SET parent_conversation_id='one' WHERE id='two' AND org_id='o';
 INSERT INTO capybara.conversation_device_directories(id,org_id,device_id,root_conversation_id,path)
 VALUES ('old','o','d','one','/extra');
 INSERT INTO capybara.device_person_modes(id,org_id,device_id,account_id,conversation_id,agent,mode,root,revision,decision)
 VALUES ('mode','o','d','a','two','codex','full-access','/two',1,'{}')`.execute(db.db);
      await tx.run(() => reserveTree(db.db, outbox, { ...key, personModeId: "mode" }));
      const target = { orgId: "o", rootConversationId: "one", autoOnly: reason === "off" };
      for (let n = 0; n < 2; n++)
        await tx.run(() => withdrawAuthority(db.db, outbox, target, reason));
      const oldDirectory = await db
        .selectFrom("conversation_device_directories")
        .selectAll()
        .where("org_id", "=", "o")
        .where("id", "=", "old")
        .executeTakeFirstOrThrow();
      expect(oldDirectory.revoked_at).not.toBeNull();
      const reapproved = await db
        .insertInto("conversation_device_directories")
        .values({
          ...oldDirectory,
          id: "fresh",
          revoked_at: null,
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      expect(reapproved.id).not.toBe(oldDirectory.id);
      const mode = await db
        .selectFrom("device_person_modes")
        .select("revoked_at")
        .where("org_id", "=", "o")
        .where("id", "=", "mode")
        .executeTakeFirstOrThrow();
      expect(mode.revoked_at === null).toBe(reason === "off");
      const stops = await db
        .selectFrom("outbox")
        .select("id")
        .where("org_id", "=", "o")
        .where("job_name", "=", "device-grant")
        .execute();
      expect(stops).toHaveLength(reason === "off" ? 0 : 1);
    }),
);

it("fences each provider org through duplicate and resumed pages while keeping stop delivery owed", () =>
  withOrgScope("o", async () => {
    const first = replica(),
      second = replica();
    const { db, tx, outbox, grant } = first;
    const key = tree("one");
    await tx.run(async () => {
      await reserveTree(db.db, outbox, { ...key, grant: await grant() });
      await confirmTree(db.db, key, 1);
    });
    await sql`INSERT INTO capybara.orgs(id,slug,name) VALUES ('other','other','Other');
 INSERT INTO capybara.devices(id,org_id,owner_kind,owner_account_id,provider) VALUES ('z','o','personal','a','device-local'),('foreign','other','personal','a','device-local');
 INSERT INTO capybara.device_machines(org_id,device_id,account_id,credential_hash,name,os,arch)
 VALUES ('other','foreign','a','foreign-hash','Foreign','linux','arm64');
 INSERT INTO capybara.device_owner_consents(id,org_id,device_id,account_id,machine_id,epoch,kind,decision)
 SELECT 'foreign-host',org_id,device_id,account_id,id,'test','hostServices','{}'
 FROM capybara.device_machines WHERE org_id='other' AND device_id='foreign'`.execute(db.db);
    await tx.run(() =>
      oweHostServicesStopOfProvider(db.db, outbox, null, "device-local", "disabled"),
    );
    const foreign = () =>
      withOrgScope("other", async () => ({
        gate: await db
          .selectFrom("device_withdrawals")
          .selectAll()
          .where("org_id", "=", "other")
          .executeTakeFirstOrThrow(),
        consent: await db
          .selectFrom("device_owner_consents")
          .selectAll()
          .where("org_id", "=", "other")
          .where("id", "=", "foreign-host")
          .executeTakeFirstOrThrow(),
      }));
    const untouched = await foreign();
    expect(untouched).toMatchObject({ gate: { state: "pending" }, consent: { revoked_at: null } });
    const pending = () =>
      db.selectFrom("device_withdrawals").selectAll().where("org_id", "=", "o").executeTakeFirst();
    const page = async (r: typeof first) => {
      const job = await r.db
        .selectFrom("outbox")
        .select(["job_id", "data"])
        .where("org_id", "=", "o")
        .where("job_name", "=", "device-withdraw")
        .orderBy("id", "desc")
        .executeTakeFirstOrThrow();
      expect(job.job_id).not.toContain(":");
      return job.data as WithdrawalPage;
    };
    const run = (r: typeof first, data: WithdrawalPage) =>
      r.tx.run(() =>
        withdrawPage(r.db.db, r.outbox, ceilingWritesOver({ db: r.db, txHost: r.tx }), data),
      );
    await expect(assertWithdrawalComplete(db.db, "device-local", "o")).rejects.toThrow(/withdrawn/);
    await expect(
      second.tx.run(() =>
        reserveTree(second.db.db, second.outbox, { ...tree("other"), initiator: "person" }),
      ),
    ).rejects.toThrow(/withdrawn/);
    await sql`INSERT INTO capybara.conversation_device_directories(id,org_id,device_id,root_conversation_id,path)
    SELECT 'dir-'||i,'o','d','one','/path/'||i FROM generate_series(1,33) i`.execute(db.db);
    const initial = await page(first);
    expect(initial.scope).toBe("platform-provider");
    const ids: string[] = [];
    const record = (data: WithdrawalPage) =>
      oweWithdrawalPage(
        {
          add: async (job) => {
            ids.push(job.jobId);
            return true;
          },
        },
        data,
      );
    await record(initial);
    await record({ ...initial });
    expect(ids[0]).toBe(ids[1]);
    await record({ ...initial, generation: "next" });
    await record({ ...initial, scope: "org-provider" });
    await record({ ...initial, orgId: "other" });
    expect(new Set(ids).size).toBe(4);
    expect(ids.join("")).not.toContain(":");
    await Promise.all([run(first, initial), run(second, initial)]);
    expect(await pending()).toMatchObject({
      state: "running",
      phase: "directory",
      device_id: "d",
      cursor: expect.any(String),
    });
    const remaining = () =>
      db
        .selectFrom("conversation_device_directories")
        .select("id")
        .where("org_id", "=", "o")
        .where("revoked_at", "is", null)
        .execute();
    expect(await remaining()).toHaveLength(1);
    const next = await page(second);
    await run(second, { ...next, generation: initial.id });
    expect(await remaining()).toHaveLength(1);
    await run(second, next);
    expect(await remaining()).toHaveLength(0);
    expect(await pending()).toMatchObject({
      state: "running",
      device_id: "z",
      phase: "delegation",
    });
    expect(
      await db
        .selectFrom("outbox")
        .select("id")
        .where("org_id", "=", "o")
        .where("job_name", "=", "device-grant")
        .execute(),
    ).toHaveLength(1);
    await run(second, await page(second));
    expect(await pending()).toMatchObject({ state: "complete", phase: "done" });
    expect(await foreign()).toEqual(untouched);
    await assertWithdrawalComplete(db.db, "device-local", "o");
    await expect(assertWithdrawalComplete(db.db, "device-local")).rejects.toThrow(/withdrawn/);
    await expect(grant()).rejects.toThrow(/missing grant/);
  }));

it.each(["local", "remote"] as const)(
  "does not restore a delegation after a %s ceiling reduction",
  (route) =>
    withOrgScope("o", async () => {
      const { db, tx, outbox, grant } = replica();
      const reports = new MachineConsents(
        { publish: async () => {} } as never,
        db,
        tx,
        ceilingWritesOver({ db, txHost: tx }),
        outbox,
      );
      const ceiling = { epoch: "test", revision: 2, outsideSandbox: true, hostServices: false };
      if (route === "local") expect(await reports.record(machineId, ceiling)).toBe(true);
      else
        await tx.run(() =>
          reports.lower(machineId, { epoch: "test", revision: 2, hostServices: false }),
        );
      expect(await reports.record(machineId, { ...ceiling, revision: 3, hostServices: true })).toBe(
        true,
      );
      await expect(grant()).rejects.toThrow(/missing grant/);
      expect(
        await db
          .selectFrom("device_owner_consents")
          .select("id")
          .where("org_id", "=", "o")
          .where("revoked_at", "is", null)
          .execute(),
      ).toEqual([]);
    }),
);

it("keeps overlapping organization and platform withdrawals independent through stale deliveries", () =>
  withOrgScope("o", async () => {
    const { db, tx, outbox } = replica();
    const disable = async (provider: string | null, orgId: string | null) => {
      await tx.run(() => fenceWithdrawal(db.db, outbox, orgId, provider));
      const job = await db
        .selectFrom("outbox")
        .select("data")
        .where("org_id", "=", "o")
        .where("job_name", "=", "device-withdraw")
        .orderBy("id", "desc")
        .executeTakeFirstOrThrow();
      return job.data as WithdrawalPage;
    };
    const deliver = (page: WithdrawalPage) =>
      tx.run(() => withdrawPage(db.db, outbox, ceilingWritesOver({ db, txHost: tx }), page));
    const platform = await disable("device-local", null);
    const orgProvider = await disable("device-local", "o");
    const org = await disable(null, "o");
    expect([platform.scope, orgProvider.scope, org.scope]).toEqual([
      "platform-provider",
      "org-provider",
      "org",
    ]);
    await deliver(org);
    await expect(assertWithdrawalComplete(db.db, "device-local", "o")).rejects.toThrow(/withdrawn/);
    await assertWithdrawalComplete(db.db, "other", "o");
    await db
      .updateTable("device_withdrawals")
      .set({ state: "running", phase: "directory", device_id: "d", cursor: "last" })
      .where("org_id", "=", "o")
      .where("id", "=", orgProvider.id)
      .executeTakeFirstOrThrow();
    const repeated = await disable("device-local", "o");
    expect(repeated.id).toBe(orgProvider.id);
    expect(repeated.generation).not.toBe(orgProvider.generation);
    await deliver(platform);
    await deliver(orgProvider);
    const gate = await db
      .selectFrom("device_withdrawals")
      .selectAll()
      .where("org_id", "=", "o")
      .where("id", "=", orgProvider.id)
      .executeTakeFirstOrThrow();
    expect(gate).toMatchObject({
      generation: repeated.generation,
      state: "pending",
      phase: "delegation",
      device_id: null,
      cursor: null,
    });
    await expect(assertWithdrawalComplete(db.db, "device-local", "o")).rejects.toThrow(/withdrawn/);
    await deliver(repeated);
    await assertWithdrawalComplete(db.db, "device-local", "o");
  }));

it("reports a missing device before checking withdrawal gates", () =>
  withOrgScope("o", async () => {
    const { db } = replica();
    await expect(assertDeviceAvailable(db.db, "o", "missing")).rejects.toMatchObject({
      code: "device.not_found",
    });
  }));

it("rotates a repeated disable fence before locking host services and stopping bindings", () =>
  withOrgScope("o", async () => {
    const { db, tx, outbox, grant } = replica();
    const key = tree("one");
    await tx.run(async () => {
      await reserveTree(db.db, outbox, { ...key, grant: await grant() });
      await confirmTree(db.db, key, 1);
      await sql`INSERT INTO capybara.device_host_services(org_id,device_id,extension,service,placement_id)
        VALUES ('o','d','local-agents','agents',${key.placementId})`.execute(db.db);
      await fenceWithdrawal(db.db, outbox, "o", "device-local");
    });
    const order: string[] = [];
    await tx.run(() =>
      oweHostServicesStopOfProvider(
        db.db,
        {
          add: async (job) => {
            if (job.name === "device-withdraw") {
              const host = await db
                .selectFrom("device_host_services")
                .select("stop_owed_at")
                .where("org_id", "=", "o")
                .where("device_id", "=", "d")
                .executeTakeFirstOrThrow();
              expect(host.stop_owed_at).toBeNull();
            }
            order.push(job.name);
            return outbox.add(job);
          },
        },
        "o",
        "device-local",
        "disabled",
      ),
    );
    expect(order[0]).toBe("device-withdraw");
    expect(order).toContain("device-grant");
  }));

it.each(["sweep", "expiry", "reminder", "refresh"] as const)(
  "withdraws dated authority without waiting for its deadline on %s",
  (kind) =>
    withOrgScope("o", async () => {
      const { db, tx, outbox, grant } = replica();
      const ceilings = ceilingWritesOver({ db, txHost: tx });
      const owners = new OwnerLock(
        {} as never,
        db,
        tx,
        { lockAndAuthorize: async () => {} } as never,
        ceilings,
      );
      const decisions = new Delegations({} as never, db, tx, outbox, {} as never, owners, ceilings);
      const key = tree("one");
      const task = await grant();
      await sql`INSERT INTO capybara.device_delegations(id,org_id,device_id,account_id,conversation_id,scope,decision)
      VALUES ('dated','o','d','a','one',${JSON.stringify(task.scope)}::jsonb,'{}')`.execute(db.db);
      const direct = await liveDelegation(db.db, { ...owner, rootConversationId: "one" });
      if (!direct) throw Error("Missing conversation delegation");
      const { bindingId } = await tx.run(async () => {
        const work = await reserveTree(db.db, outbox, { ...key, grant: direct });
        expect(await confirmTree(db.db, key, 1)).toBe(true);
        return work;
      });
      await sql`UPDATE capybara.device_delegations SET starts_at=now()-interval '2 hours',
        expires_at=now()+${kind === "expiry" ? "-1 hour" : "1 hour"}::interval
        WHERE org_id='o' AND id='dated'`.execute(db.db);
      await sql`UPDATE capybara.conversations SET permission_profile='approve-for-me',permission_revision=3
      WHERE org_id='o' AND id='one'`.execute(db.db);
      await sql`INSERT INTO capybara.conversation_device_directories
      (id,org_id,device_id,root_conversation_id,path,created_at,expires_at)
      SELECT 'dated-'||n,'o','d','one','/old-'||n,now()-interval '2 hours',
          CASE WHEN n%2=0 THEN now()-interval '1 hour' ELSE now()+interval '1 hour' END
      FROM generate_series(1,35) n`.execute(db.db);
      await sql`INSERT INTO capybara.conversation_device_directories(id,org_id,device_id,root_conversation_id,path)
      VALUES ('fresh','o','d','one','/fresh')`.execute(db.db);
      const repair = new GrantRepair(
        {} as never,
        {} as never,
        {
          warn: () => {
            throw Error("Sweep failed");
          },
        } as never,
        db,
        tx,
        outbox,
        ceilings,
      );
      const worker = new GrantWorker(db, tx, outbox, ceilings, {} as never, {} as never);
      const run = async (revision: number) => {
        if (kind === "sweep") {
          const { body } = Reflect.getMetadata(
            LOCKED_JOB_BODY,
            GrantRepair.prototype.sweep,
          ) as LockedJobBody;
          await body.call(repair);
        } else {
          await worker.process({
            orgId: "o",
            deviceId: "d",
            kind,
            id: kind === "refresh" ? bindingId : direct.id,
            revision,
          });
        }
      };
      const state = () =>
        db
          .selectFrom("device_work_bindings")
          .select(["status", "stop_reason"])
          .where("org_id", "=", "o")
          .where("id", "=", bindingId)
          .executeTakeFirstOrThrow();
      if (kind !== "sweep") {
        await run(2);
        expect((await state()).status).toBe("running");
      }
      await run(1);
      await run(1);
      expect(await state()).toEqual({ status: "stopping", stop_reason: "duration_removed" });
      expect(
        await db
          .selectFrom("outbox")
          .select("job_id")
          .where("org_id", "=", "o")
          .where("job_id", "=", `device-grant-stop-${bindingId}-1`)
          .execute(),
      ).toHaveLength(1);
      expect((await decisions.list(owner)).delegations).toContainEqual(
        expect.objectContaining({
          id: direct.id,
          profile: "request-approval",
          profileRevision: 4,
          requiresConfirmation: true,
          stopPending: true,
          revision: 2,
          revokedAt: expect.any(Date),
        }),
      );
      expect(await grant()).toEqual(task);
      const directories = await db
        .selectFrom("conversation_device_directories")
        .select("id")
        .where("org_id", "=", "o")
        .where("revoked_at", "is", null)
        .execute();
      if (kind === "sweep") expect(directories).toEqual([{ id: "fresh" }]);
      else expect(directories).toHaveLength(36);

      // A late duplicate cannot reset the profile after explicit re-confirmation.
      await sql`INSERT INTO capybara.device_delegations(id,org_id,device_id,account_id,conversation_id,scope,decision,revision)
        VALUES ('new','o','d','a','one',${JSON.stringify(task.scope)}::jsonb,'{}',3)`.execute(
        db.db,
      );
      await sql`UPDATE capybara.conversations SET permission_profile='approve-for-me',permission_revision=5
        WHERE org_id='o' AND id='one'`.execute(db.db);
      await run(1);
      expect((await decisions.list(owner)).delegations).toContainEqual(
        expect.objectContaining({
          id: "new",
          profile: "approve-for-me",
          profileRevision: 5,
          revokedAt: null,
        }),
      );
    }),
);

it("skips a failed device, repairs the rest of the org and retries on the next sweep", () =>
  withOrgScope("o", async () => {
    const { db, tx, outbox } = replica();
    await sql`INSERT INTO capybara.devices(id,org_id,owner_kind,owner_account_id,provider)
      VALUES ('later','o','personal','a','device-local');
      UPDATE capybara.conversations SET device_id='later' WHERE org_id='o' AND id='two';
      INSERT INTO capybara.conversation_device_directories
        (id,org_id,device_id,root_conversation_id,path,expires_at)
        VALUES ('first','o','d','one','/first',now()+interval '1 hour'),
               ('second','o','later','two','/second',now()+interval '1 hour');
      INSERT INTO capybara.device_withdrawals(org_id,id,scope,phase,state,created_at)
        VALUES ('o','old','org','done','complete',now()-interval '8 days')`.execute(db.db);
    const ceilings = ceilingWritesOver({ db, txHost: tx });
    const publish = vi
      .spyOn(ceilings, "publishLocked")
      .mockRejectedValueOnce(new Error("rollback"));
    const warn = vi.fn();
    const repair = new GrantRepair(
      {} as never,
      {} as never,
      { warn } as never,
      db,
      tx,
      outbox,
      ceilings,
    );
    const remaining = () =>
      db
        .selectFrom("conversation_device_directories")
        .select("device_id")
        .where("org_id", "=", "o")
        .where("revoked_at", "is", null)
        .execute();
    await repair.repair("o");
    expect(warn).toHaveBeenCalledWith(expect.any(String), { orgId: "o", deviceId: "d" });
    expect(await remaining()).toEqual([{ device_id: "d" }]);
    expect(
      await db
        .selectFrom("device_withdrawals")
        .select("id")
        .where("org_id", "=", "o")
        .where("id", "=", "old")
        .execute(),
    ).toEqual([]);
    await repair.repair("o");
    expect(await remaining()).toEqual([]);
    expect(publish.mock.calls.map(([device]) => device.deviceId)).toEqual(["d", "later", "d"]);
  }));
