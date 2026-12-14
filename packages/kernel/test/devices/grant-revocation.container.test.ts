import { sql } from "kysely";
import { expect, it } from "vitest";
import { confirmTree, reserveTree } from "../../src/devices/grant-lifecycle.js";
import { GrantRepair } from "../../src/devices/grant-repair.js";
import { DialInMachines } from "../../src/dial-in/machines.js";
import { AccountsService } from "../../src/identity/accounts.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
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
