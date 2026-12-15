import { fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { sql } from "kysely";
import { expect, it } from "vitest";
import { invalidateDeviceGrant } from "../../src/automations/device-grant.js";
import { changeAuthority, confirmTree, reserveTree } from "../../src/devices/grant-lifecycle.js";
import { liveDelegation } from "../../src/devices/live-delegation.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { waitFor } from "../helpers/runs.js";
import { fixture, id, owner, tree } from "./grant-fixture.js";

const replica = fixture(true);

it("closes a paused replica and rolls back its admission on early teardown", () =>
  withOrgScope("o", async () => {
    const a = replica();
    const { step, close } = barriers(a);
    const admission = await step("admission", { url: a.url, key: tree("one") }).finally(close);
    expect(
      await a.db
        .selectFrom("device_work_bindings")
        .select("id")
        .where("org_id", "=", "o")
        .where("id", "=", admission.id)
        .executeTakeFirst(),
    ).toBeUndefined();
  }));

it("serializes admission, consecutive edits and shared task withdrawal across processes", () =>
  withOrgScope("o", async () => {
    const a = replica();
    const key = tree("one");
    const grant = await a.grant();
    const { close, step, waiting } = barriers(a);
    try {
      const admission = await step("admission", { url: a.url, key });
      const next = {
        ...grant,
        revision: 2,
      };
      const edit = a.tx.run(async () => {
        await a.db
          .updateTable("device_delegations")
          .set({ revision: 2 })
          .where("org_id", "=", "o")
          .where("id", "=", id)
          .execute();
        await changeAuthority(a.db.db, a.outbox, "o", "delegation", id, "changed", next);
      });
      await waiting(admission.pid);
      await Promise.all([step("admitted"), edit]);
      const editing = await step("editing");
      const read = () =>
        a.db
          .selectFrom("device_work_bindings")
          .selectAll()
          .where("org_id", "=", "o")
          .where("id", "=", admission.id)
          .executeTakeFirstOrThrow();
      const invalidate = a.tx.run(async () => {
        await sql`INSERT INTO capybara.accounts(id,display_name) VALUES ('editor','Editor')`.execute(
          a.db.db,
        );
        await sql`INSERT INTO capybara.memberships(org_id,account_id,role) VALUES ('o','editor','member')`.execute(
          a.db.db,
        );
        await a.db
          .updateTable("automations")
          .set({ prompt: "Changed by another member" })
          .where("org_id", "=", "o")
          .where("id", "=", "task")
          .execute();
        expect(
          await invalidateDeviceGrant(
            a.db.db,
            a.outbox,
            { invalidate: async () => {} },
            "o",
            "task",
            "editor",
          ),
        ).toBe(true);
      });
      await waiting(editing.pid);
      await Promise.all([step("done"), invalidate]);
      expect(await read()).toMatchObject({
        status: "stopping",
        revision: 3,

        stop_reason: "task_changed",
      });
      expect(
        await a.db
          .selectFrom("outbox")
          .select("job_id")
          .where("org_id", "=", "o")
          .where("job_id", "=", `device-grant-stop-${admission.id}-3`)
          .execute(),
      ).toHaveLength(1);
    } finally {
      await close();
    }
  }));

it("owes an exact stop for a skipped revision and fences the remaining tree on task transfer", () =>
  withOrgScope("o", async () => {
    const a = replica();
    const grantId = randomUUID();
    await sql`INSERT INTO capybara.accounts(id,display_name) VALUES ('receiver','Receiver');
      INSERT INTO capybara.memberships(org_id,account_id,role) VALUES ('o','receiver','member');
      INSERT INTO capybara.automations(id,org_id,account_id,agent_id,name,prompt,trigger,mode,device_id)
      VALUES ('transfer','o','a','agent','Transfer','Prompt','{"kind":"event"}','new','d')`.execute(
      a.db.db,
    );
    await sql`INSERT INTO capybara.device_delegations(id,org_id,device_id,account_id,task_id,scope,decision)
      SELECT ${grantId},org_id,device_id,account_id,'transfer',scope,'{}'
      FROM capybara.device_delegations WHERE org_id='o' AND id=${id}`.execute(a.db.db);
    const lookup = (accountId: string) =>
      liveDelegation(a.db.db, { ...owner, taskId: "transfer", accountId });
    const grant = await lookup("a");
    if (!grant) throw Error("missing transfer grant");
    const start = (conversation: string) =>
      a.tx.run(async () => {
        const key = tree(conversation);
        const reserved = await reserveTree(a.db.db, a.outbox, { ...key, grant });
        expect(await confirmTree(a.db.db, key, 1)).toBe(true);
        return reserved.bindingId;
      });
    const missing = await start("one"),
      live = await start("two");
    await sql`UPDATE capybara.device_work_dependencies SET revision=3 WHERE org_id='o' AND binding_id=${missing} AND authority_kind='delegation'`.execute(
      a.db.db,
    );
    const next = { ...grant, revision: 2 };
    await a.tx.run(async () => {
      await a.db
        .updateTable("device_delegations")
        .set({ revision: 2 })
        .where("org_id", "=", "o")
        .where("id", "=", grantId)
        .execute();
      await changeAuthority(a.db.db, a.outbox, "o", "delegation", grantId, "changed", next);
    });
    const read = (binding: string) =>
      a.db
        .selectFrom("device_work_bindings")
        .selectAll()
        .where("org_id", "=", "o")
        .where("id", "=", binding)
        .executeTakeFirstOrThrow();
    expect(await read(missing)).toMatchObject({
      status: "stopping",
      revision: 1,
      stop_reason: "changed",
    });
    expect(await read(live)).toMatchObject({ status: "running", revision: 2 });
    await a.tx.run(async () => {
      await a.db
        .updateTable("automations")
        .set({ account_id: "receiver" })
        .where("org_id", "=", "o")
        .where("id", "=", "transfer")
        .execute();
      const withdraw = () =>
        invalidateDeviceGrant(
          a.db.db,
          a.outbox,
          { invalidate: async () => {} },
          "o",
          "transfer",
          "a",
        );
      expect(await withdraw()).toBe(true);
      expect(await withdraw()).toBe(false);
    });
    expect(await lookup("a")).toBeUndefined();
    expect(await lookup("receiver")).toBeUndefined();
    expect(await read(live)).toMatchObject({ status: "stopping", stop_reason: "task_changed" });
    expect(
      await a.db
        .selectFrom("outbox")
        .select("job_id")
        .where("org_id", "=", "o")
        .where("job_id", "in", [`device-grant-stop-${missing}-1`, `device-grant-stop-${live}-2`])
        .execute(),
    ).toHaveLength(2);
  }));

function barriers(a: ReturnType<typeof replica>) {
  const peer = fork(fileURLToPath(new URL("./grant-replica.ts", import.meta.url)), [], {
    cwd: fileURLToPath(new URL("../../../../", import.meta.url)),
    execArgv: ["--import", "tsx", "--conditions=@capybara-hq/source"],
    env: {
      ...process.env,
      TSX_TSCONFIG_PATH: fileURLToPath(new URL("../../../../tsconfig.base.json", import.meta.url)),
    },
  });
  // A terminal message follows pool shutdown. The child disconnects immediately
  // afterwards, before peer.connected necessarily reflects the closed pipe.
  const closed = new Promise<void>((resolve) => peer.once("close", () => resolve()));
  let terminal = false;
  const close = async () => {
    try {
      if (!terminal && peer.connected) {
        await new Promise<void>((resolve, reject) => {
          peer.send("abort", (error) => (error ? reject(error) : resolve()));
        });
      }
    } finally {
      await closed;
    }
  };
  type Stage = { stage: string; pid: number; id: string; error?: string };
  const step = (stage: string, command: object | string = "continue") =>
    new Promise<Stage>((resolve, reject) => {
      const exited = () => reject(new Error(`Grant replica exited before ${stage}`));
      peer.once("exit", exited);
      peer.once("message", (m: Stage) => {
        peer.off("exit", exited);
        terminal = m.stage === "done" || m.stage === "error";
        if (m.stage !== stage) reject(new Error(m.error ?? m.stage));
        else resolve(m);
      });
      peer.send(command, (error) => {
        if (error) reject(error);
      });
    });
  const waiting = (pid: number) =>
    waitFor(
      async () => {
        const result = await sql<{ blocked: boolean }>`SELECT EXISTS(SELECT FROM pg_stat_activity
     WHERE datname=current_database() AND ${pid}::int=ANY(pg_blocking_pids(pid))) blocked`.execute(
          a.db.db,
        );
        return result.rows[0]?.blocked;
      },
      10000,
      "a writer blocked behind the other process",
    );
  return { close, step, waiting };
}
it("fences a launch before its late confirmation on another replica", () =>
  withOrgScope("o", async () => {
    const a = replica(),
      key = tree("two");
    const { close, step, waiting } = barriers(a);
    try {
      const admission = await step("admission", { url: a.url, key, queued: true });
      const withdraw = a.tx.run(() =>
        invalidateDeviceGrant(a.db.db, a.outbox, { invalidate: async () => {} }, "o", "task", null),
      );
      await waiting(admission.pid);
      await Promise.all([step("done"), withdraw]);
      expect(await a.tx.run(() => confirmTree(a.db.db, key, 1))).toBe(false);
      expect(
        await a.db
          .selectFrom("device_work_bindings")
          .select("status")
          .where("org_id", "=", "o")
          .where("id", "=", admission.id)
          .executeTakeFirst(),
      ).toEqual({ status: "stopping" });
    } finally {
      await close();
    }
  }));
