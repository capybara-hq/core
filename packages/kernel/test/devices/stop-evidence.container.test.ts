import { randomUUID } from "node:crypto";
import { deviceExecTag } from "@capybara-hq/plugin-sdk";
import { sql } from "kysely";
import { beforeAll, expect, it, vi } from "vitest";
import { BackgroundTaskFinisher } from "../../src/background/finish.js";
import { BackgroundTaskStopper } from "../../src/background/stop.js";
import type { BackgroundTaskRow } from "../../src/background/store.js";
import { trackExec } from "../../src/devices/grant-exec.js";
import { stopBinding } from "../../src/devices/grant-lifecycle.js";
import { attemptStopControl } from "../../src/devices/stop-control.js";
import { readStopClock, tagStopTarget } from "../../src/devices/stop-evidence.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { SandboxOperationIntents } from "../../src/sandbox/operation-intents.js";
import { SandboxOperationReconcileJob } from "../../src/sandbox/operation-reconcile.job.js";
import { ceilingWritesOver } from "../helpers/identity.js";
import { fixture, machineId, owner } from "./grant-fixture.js";

const replica = fixture(true);
let writer: ReturnType<typeof replica>;
let reader: ReturnType<typeof replica>;
beforeAll(() => {
  writer = replica();
  reader = replica();
});
function journal({ db, tx, outbox }: ReturnType<typeof replica>) {
  return new SandboxOperationIntents(
    db,
    tx,
    {} as never,
    {} as never,
    {} as never,
    outbox,
    {} as never,
  );
}
async function command(background = false) {
  const a = writer;
  const { db, tx, outbox } = a;
  const intents = journal(a);
  const id = randomUUID(),
    tag = deviceExecTag(Date.now(), randomUUID());
  await sql`INSERT INTO capybara.sandbox_operation_intents
 (operation_id,org_id,account_id,device_id,root_conversation_id,conversation_id,ordinal,method,input_hash,tag,rules,epochs,
 provider,provider_version,instance_machine_id,instance_id,instance_handle,instance_created_at,deadline,retain_until,state,execution_id,execution_ref)
 VALUES (${id},'o','a','d','one','one',0,${background ? "background" : "exec"},'input',${tag},'{}','{}',
 'device-local','1',${machineId},'instance','{"id":"instance"}',date_trunc('milliseconds',now()),now()+interval '1 minute',now()+interval '1 day',${background ? "background-running" : "dispatching"},${randomUUID()},${background ? JSON.stringify({ instanceId: "instance", tag, startedAt: null }) : null}::jsonb)`.execute(
    db.db,
  );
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
      status: background ? "background-running" : "dispatching",
    })
    .returningAll()
    .executeTakeFirstOrThrow();
  const evidence = () =>
    db
      .selectFrom("device_provider_stop_evidence")
      .selectAll()
      .where("org_id", "=", "o")
      .where("source_id", "=", id)
      .executeTakeFirstOrThrow();
  const fence = () => stopBinding(db.db, outbox, binding, "withdrawn");
  return { db, tx, outbox, intents, id, tag, evidence, fence, binding };
}
it.each(["binding", "abandon", "ceiling", "lost background"])(
  "indexes the original tagged stop transaction via %s",
  (route) =>
    withOrgScope("o", async () => {
      const { db, tx, outbox, intents, id, tag, evidence, fence } = await command(
        route === "lost background",
      );
      if (route === "binding") {
        await expect(
          tx.run(async () => {
            await fence();
            throw Error("rollback");
          }),
        ).rejects.toThrow("rollback");
        expect((await intents.read(id)).state).toBe("dispatching");
        await expect(evidence()).rejects.toThrow();
        await tx.run(fence);
      } else if (route === "abandon") await intents.abandon(await intents.read(id));
      else if (route === "ceiling") {
        const ceilings = ceilingWritesOver({ db, txHost: tx });
        await tx.run(async () => {
          await ceilings.lock(owner, "device");
          await ceilings.publishLocked(owner, "device");
        });
      } else {
        const finish = new BackgroundTaskFinisher(
          { finish: async () => ({ cancel_requested_by: null }) as never },
          { appendIn: async () => [], publishChanged: async () => {} } as never,
          { emit: async () => {} } as never,
          tx,
          outbox,
          db,
        );
        await finish.finish(
          {
            operationId: id,
            orgId: "o",
            id: "task",
            conversationId: "one",
            startedAt: new Date(),
          } as never,
          { status: "lost" },
          "",
          true,
        );
      }
      expect((await intents.read(id)).state).toBe("revoked");
      expect(await evidence()).toMatchObject({
        device_id: "d",
        machine_id: machineId,
        epoch: "test",
        source_kind: "operation",
        target_kind: "tag",
        target_id: tag,
        stop_owed_at: expect.any(Date),
        settled_at: null,
      });
      expect(
        await db
          .selectFrom("outbox")
          .select("job_id")
          .where("org_id", "=", "o")
          .where("job_id", "=", `sandbox-operation-revoke-${id}`)
          .execute(),
      ).toHaveLength(1);
    }),
);
it("keeps the original obligation through failed deliveries and settles only the exact stopped tag", () =>
  withOrgScope("o", async () => {
    const { tx, id, tag, evidence, fence, intents } = await command();
    await tx.run(fence);
    const first = await evidence();
    const kill = vi
      .fn()
      .mockResolvedValueOnce({ killed: [tag], stopped: [] })
      .mockResolvedValueOnce({ state: "too_old" })
      .mockRejectedValueOnce(Error("unknown"))
      .mockResolvedValueOnce({ killed: [], stopped: [tag] });
    const worker = () =>
      new SandboxOperationReconcileJob(
        journal(reader),
        { forDevice: () => ({ plugin: "device-local", impl: { kill } }) as never },
        {} as never,
        {} as never,
        {} as never,
      );
    for (let attempt = 0; attempt < 3; attempt++) {
      await worker().revoke(id, attempt, "o");
      expect((await intents.read(id)).revoke_attempt).toBe(attempt + 1);
      expect(await evidence()).toEqual(first);
    }
    await worker().revoke(id, 3, "o");
    expect((await intents.read(id)).revoke_acknowledged).toBe(true);
    expect(await evidence()).toEqual({ ...first, settled_at: expect.any(Date) });
    await worker().revoke(id, 3, "o");
    expect(kill).toHaveBeenCalledTimes(4);
  }));
it.each(["retired", "epoch", "unproven", "rollback"])(
  "does not manufacture a receipt for %s",
  (mode) =>
    withOrgScope("o", async () => {
      const { db, tx, id, evidence, fence, intents } = await command();
      await tx.run(fence);
      const row = await intents.read(id);
      if (mode === "retired")
        await db
          .updateTable("sandbox_operation_intents")
          .set({ owner_acknowledged_uncertain: true })
          .where("org_id", "=", "o")
          .where("operation_id", "=", id)
          .execute();
      if (mode === "epoch")
        await sql`UPDATE capybara.device_machines SET consent=jsonb_set(consent,'{epoch}','"new"') WHERE org_id='o' AND id=${machineId}`.execute(
          db.db,
        );
      if (mode === "rollback") {
        await expect(
          intents.acknowledgeRevocation(row, "stopped", async () => {
            throw Error("rollback");
          }),
        ).rejects.toThrow("rollback");
      } else if (mode === "epoch")
        await expect(intents.acknowledgeRevocation(row, "stopped")).rejects.toThrow("enrollment");
      else if (mode === "unproven") await intents.acknowledgeRevocation(row);
      else await intents.acknowledgeRevocation(row, "stopped");
      expect((await evidence()).settled_at).toBeNull();
      expect((await intents.read(id)).revoke_acknowledged).toBe(mode === "unproven");
    }),
);

it("keeps the original control cutoff across conflict and takeover and never reads a retired target", () =>
  withOrgScope("o", async () => {
    const { db, tx, id, evidence, fence, intents, binding } = await command();
    const target = tagStopTarget(binding, await intents.read(id));
    if (!target) throw Error("missing original target");
    await db
      .insertInto("device_provider_stop_evidence")
      .values({ ...target, stop_owed_at: sql<Date>`clock_timestamp()-interval '1 minute'` })
      .execute();
    const first = await evidence();
    await tx.run(fence);
    await intents.defer(await intents.read(id), true);
    expect(await evidence()).toEqual(first);
    const clock = await readStopClock(reader.db.db, target);
    if (!clock) throw Error("missing original clock");
    const control = vi.fn();
    expect(await attemptStopControl(clock, Infinity, control)).toBe("direct");
    expect(control).not.toHaveBeenCalled();
    expect(await readStopClock(reader.db.db, { ...target, epoch: "new" })).toBeUndefined();
    await db
      .updateTable("device_provider_stop_evidence")
      .set({ retired_at: sql`now()` })
      .where("org_id", "=", "o")
      .where("source_id", "=", id)
      .execute();
    await intents.acknowledgeRevocation(await intents.read(id), "stopped");
    expect((await evidence()).settled_at).toBeNull();
    expect(await readStopClock(reader.db.db, target)).toBeUndefined();
  }));

it("does not backfill a pre-upgrade obligation during duplicate stop or receipt", () =>
  withOrgScope("o", async () => {
    const { db, tx, id, evidence, fence, intents } = await command();
    await tx.run(fence);
    await db
      .deleteFrom("device_provider_stop_evidence")
      .where("org_id", "=", "o")
      .where("source_id", "=", id)
      .execute();
    const row = await intents.read(id);
    await tx.run(async () => {
      await fence();
      await trackExec(db.db, row, "stopping");
    });
    await intents.acknowledgeRevocation(row, "stopped");
    expect((await intents.read(id)).revoke_acknowledged).toBe(true);
    await expect(evidence()).rejects.toThrow("no result");
  }));

it("returns the finished task and keeps the revoke owed when enrollment changes after an exact stop", () =>
  withOrgScope("o", async () => {
    const { db, tx, id, tag, evidence, fence, intents } = await command(true);
    await tx.run(fence);
    const original = await intents.read(id);
    const handle = original.instance_handle;
    if (!handle) throw Error("missing original instance");
    const task = {
      id: "task",
      orgId: "o",
      deviceId: "d",
      status: "running",
      cancelRequestedBy: "person",
      operationId: id,
      taskTag: tag,
      executionRef: original.execution_ref,
      instanceId: original.instance_id,
      instanceGeneration: String(original.instance_created_at?.getTime()),
      sandboxCreatedAt: original.instance_created_at,
    } as BackgroundTaskRow;
    const warn = vi.fn();
    const finish = vi.fn(async (_task: BackgroundTaskRow, to: { status: "stopped" }) => {
      task.status = to.status;
      // Another replica changes enrollment after verifyReply and before receipt commit.
      await sql`UPDATE capybara.device_machines SET consent=jsonb_set(consent,'{epoch}','"new"') WHERE org_id='o' AND id=${machineId}`.execute(
        reader.db.db,
      );
      return true;
    });
    const stopper = new BackgroundTaskStopper(
      {
        claimStop: async () => true,
        get: async () => task,
        oweCancel: async () => {},
        noteCancelAttempt: async () => {},
      } as never,
      { finish } as never,
      {
        ifRunning: async (_device, _instance, fn, signal) => ({
          kind: "ran" as const,
          value: await fn(
            { kill: async () => ({ killed: [], stopped: [tag] }) } as never,
            handle,
            signal ?? new AbortController().signal,
          ),
        }),
      },
      db,
      { warn },
      intents,
    );
    await expect(stopper.stop(task, "person")).resolves.toMatchObject({ status: "stopped" });
    expect(finish).toHaveBeenCalledOnce();
    expect(warn.mock.calls).toEqual([
      ["Background task finished but its stop receipt remains pending", { taskId: task.id }],
    ]);
    expect((await intents.read(id)).revoke_acknowledged).toBe(false);
    expect((await evidence()).settled_at).toBeNull();
    expect(
      await db
        .selectFrom("outbox")
        .select("job_id")
        .where("org_id", "=", "o")
        .where("job_id", "=", `sandbox-operation-revoke-${id}`)
        .execute(),
    ).toHaveLength(1);
  }));
