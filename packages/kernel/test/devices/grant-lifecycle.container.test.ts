import { randomUUID } from "node:crypto";
import { deviceExecTag } from "@capybara-hq/plugin-sdk";
import { sql } from "kysely";
import { expect, it } from "vitest";
import { bindExec } from "../../src/devices/grant-exec.js";
import {
  changeAuthority,
  confirmTree,
  reserveTree,
  stopTreeBinding,
} from "../../src/devices/grant-lifecycle.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { fixture, id, machineId, service, tree } from "./grant-fixture.js";

function barrier() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { resolve, promise };
}
const replica = fixture();

it("serializes admission with scope edits, narrows only uncovered work and retains debt after deletion", () =>
  withOrgScope("o", async () => {
    const a = replica(),
      b = replica();
    const one = tree("one"),
      two = tree("two"),
      other = { ...tree("other"), initiator: "person" as const };
    const grant = await a.grant();
    const entered = barrier(),
      release = barrier();
    const admission = a.tx.run(async () => {
      await sql`INSERT INTO capybara.device_person_modes
        (id,org_id,device_id,account_id,conversation_id,agent,mode,root,revision,decision)
        VALUES ('prior','o','d','a','one','codex','full-access','/one',7,'{"takeover":true}')`.execute(
        a.db.db,
      );
      for (const k of [one, two]) {
        const result = await reserveTree(a.db.db, a.outbox, { ...k, grant });
        expect(result).toEqual({ bindingId: expect.any(String) });
        await confirmTree(a.db.db, k, 1);
      }
      await reserveTree(a.db.db, a.outbox, other);
      await confirmTree(a.db.db, other, 1);
      await sql`INSERT INTO capybara.device_owner_consents(id,org_id,device_id,account_id,machine_id,epoch,kind,decision)
        VALUES ('outside','o','d','a',${machineId},'test','outsideSandbox','{}')`.execute(a.db.db);
      for (const mode of ["outside", "host", "baseline"]) {
        const outside = mode === "outside";
        const tag = deviceExecTag(Date.now(), randomUUID());
        const hosts = mode === "host" ? ["10.0.0.1:443"] : [];
        const rules = {
          privateHosts: hosts,
          publicNetwork: "open" as const,
          writeRoots: [],
          ...(outside && { outsideSandbox: true as const }),
        };
        await sql`INSERT INTO capybara.sandbox_operation_intents
          (operation_id,org_id,account_id,device_id,root_conversation_id,conversation_id,ordinal,method,input_hash,tag,rules,epochs,
           provider,provider_version,instance_machine_id,instance_id,instance_created_at,deadline,retain_until,state,execution_id)
          VALUES (${randomUUID()},'o','a','d','one','one',0,'exec','input',${tag},${JSON.stringify(rules)}::jsonb,'{}',
          'device-local','1',${machineId},'instance',now(),now()+interval '1 minute',now()+interval '1 day',${outside ? "dispatching" : "started-or-unknown"},${randomUUID()})`.execute(
          a.db.db,
        );
        const intent = await a.db
          .selectFrom("sandbox_operation_intents")
          .selectAll()
          .where("org_id", "=", "o")
          .where("tag", "=", tag)
          .executeTakeFirstOrThrow();
        await bindExec(a.db.db, intent, rules, {
          grant,
          authoritySource: "auto",
          unattended: true,
          outside,
          directories: [],
          hosts,
        });
      }
      entered.resolve();
      await release.promise;
    });
    await Promise.race([entered.promise, admission]);
    const started = barrier();
    const edit = (narrow: boolean) =>
      b.tx.run(async () => {
        const prior = await b.grant();
        const scope = structuredClone(prior.scope);
        if (narrow) {
          scope.hosts = [];
          Object.assign(scope.serviceScopes[service] as object, { roots: ["/one"] });
        }
        const next = {
          ...prior,
          scope,
          revision: prior.revision + 1,
        };
        started.resolve();
        await b.db
          .updateTable("device_delegations")
          .set({
            revision: next.revision,
            scope: JSON.stringify(scope),
          })
          .where("org_id", "=", "o")
          .where("id", "=", id)
          .execute();
        await changeAuthority(b.db.db, b.outbox, "o", "delegation", id, "changed", next);
      });
    const scopeEdit = edit(false);
    await Promise.race([started.promise, scopeEdit]);
    release.resolve();
    await Promise.all([admission, scopeEdit]);
    const modes = await b.db
      .selectFrom("device_person_modes")
      .select(["conversation_id", "revision", "revoked_at", "revoked_reason", "decision"])
      .where("org_id", "=", "o")
      .orderBy("conversation_id")
      .orderBy("revision")
      .execute();
    expect(modes).toMatchObject([
      { conversation_id: "one", revision: 7, revoked_reason: "delegated" },
      {
        conversation_id: "one",
        revision: 8,
        decision: { delegated: true, treeId: one.treeId, placementId: one.placementId },
      },
      {
        conversation_id: "two",
        revision: 1,
        decision: { delegated: true, treeId: two.treeId, placementId: two.placementId },
      },
    ]);
    expect(modes.every((row) => row.revoked_at !== null)).toBe(true);
    await expect(
      a.tx.run(() =>
        reserveTree(a.db.db, a.outbox, {
          ...tree("one"),
          initiator: "person",
          personModeId: "prior",
        }),
      ),
    ).rejects.toThrow();
    const bindings = () =>
      b.db.selectFrom("device_work_bindings").selectAll().where("org_id", "=", "o").execute();
    expect((await bindings()).filter((r) => r.revision === 2)).toHaveLength(5);
    expect((await bindings()).filter((r) => r.status === "stopping")).toHaveLength(0);
    expect(
      (
        await sql`SELECT binding_id FROM capybara.device_work_dependencies WHERE org_id='o' AND authority_kind='delegation' AND revision=2`.execute(
          a.db.db,
        )
      ).rows,
    ).toHaveLength(5);
    await edit(true);
    const lost = (await bindings()).filter((r) => r.status === "stopping");
    expect(lost).toHaveLength(2);
    const intents = await b.db
      .selectFrom("sandbox_operation_intents")
      .selectAll()
      .where("org_id", "=", "o")
      .execute();
    expect(intents.find((i) => i.rules.privateHosts.length)).toMatchObject({
      state: "revoked",
      revoke_acknowledged: false,
      outcome_unknown: true,
    });
    expect(intents.find((i) => i.rules.outsideSandbox)?.state).toBe("dispatching");
    expect(lost.some((r) => r.tree_id === two.treeId)).toBe(true);
    await b.tx.run(async () => {
      await changeAuthority(b.db.db, b.outbox, "o", "delegation", id, "deleted");
      await b.db
        .deleteFrom("automations")
        .where("org_id", "=", "o")
        .where("id", "=", "task")
        .execute();
    });
    expect((await bindings()).filter((r) => r.status === "stopping")).toHaveLength(5);
    expect((await bindings()).find((r) => r.tree_id === other.treeId)?.status).toBe("running");
    await a.tx.run(() => stopTreeBinding(a.db.db, a.outbox, two, "duplicate"));
    const jobs = await a.db
      .selectFrom("outbox")
      .select("job_id")
      .where("org_id", "=", "o")
      .where("job_id", "like", "device-grant-stop-%")
      .execute();
    expect(jobs).toHaveLength(2);
    const commands = await a.db
      .selectFrom("outbox")
      .select("job_id")
      .where("org_id", "=", "o")
      .where("job_name", "=", "sandbox-operation-revoke")
      .execute();
    expect(commands.map((c) => c.job_id).sort()).toEqual(
      intents.map((i) => `sandbox-operation-revoke-${i.operation_id}`).sort(),
    );
    expect(jobs.every((j) => !j.job_id.includes(":"))).toBe(true);
    await a.tx.run(() =>
      changeAuthority(a.db.db, a.outbox, "o", "service-consent", "service", "consent_superseded"),
    );
    expect((await bindings()).find((r) => r.tree_id === other.treeId)?.status).toBe("stopping");
    await expect(
      a.tx.run(() => reserveTree(a.db.db, a.outbox, { ...tree("one"), grant })),
    ).rejects.toThrow();
  }));
