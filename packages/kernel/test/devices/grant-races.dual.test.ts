import { fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { SandboxGoneError } from "@capybara-hq/plugin-sdk";
import { sql } from "kysely";
import { expect, it } from "vitest";
import { invalidateDeviceGrant } from "../../src/automations/device-grant.js";
import { changeAuthority, confirmTree, reserveTree } from "../../src/devices/grant-lifecycle.js";
import { GrantWorker } from "../../src/devices/grant-worker.js";
import { liveDelegation } from "../../src/devices/live-delegation.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { waitFor } from "../helpers/runs.js";
import { fixture, id, owner, tree } from "./grant-fixture.js";

const replica = fixture();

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

it("serializes admission, renewal and expiry across processes and fences a refresh overtaken by a shared task edit", () =>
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
        expiresAt: new Date(grant.expiresAt.getTime() + 60000),
      };
      const renew = a.tx.run(async () => {
        await a.db
          .updateTable("device_delegations")
          .set({ revision: 2, expires_at: next.expiresAt })
          .where("org_id", "=", "o")
          .where("id", "=", id)
          .execute();
        await changeAuthority(a.db.db, a.outbox, "o", "delegation", id, "renewed", next);
      });
      await waiting(admission.pid);
      await Promise.all([step("admitted"), renew]);
      const renewal = await step("renewal");
      const worker = new GrantWorker(
        a.db,
        a.tx,
        a.outbox,
        { lock: async () => {} } as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
      );
      const expiry = worker.process({
        ...owner,
        kind: "expiry",
        id,
        revision: 2,
        expiresAt: next.expiresAt.getTime(),
      });
      await waiting(renewal.pid);
      await Promise.all([step("renewed"), expiry]);
      const read = () =>
        a.db
          .selectFrom("device_work_bindings")
          .selectAll()
          .where("org_id", "=", "o")
          .where("id", "=", admission.id)
          .executeTakeFirstOrThrow();
      expect(await read()).toMatchObject({ status: "running", revision: 3, acked_revision: 1 });
      await step("refresh");
      await a.tx.run(async () => {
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
      await step("done");
      expect(await read()).toMatchObject({
        status: "stopping",
        revision: 3,
        acked_revision: 1,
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

it("owes an exact stop for a missing refresh target and fences the remaining tree on task transfer", () =>
  withOrgScope("o", async () => {
    const a = replica(),
      b = replica();
    const grantId = randomUUID();
    await sql`INSERT INTO capybara.accounts(id,display_name) VALUES ('receiver','Receiver');
      INSERT INTO capybara.memberships(org_id,account_id,role) VALUES ('o','receiver','member');
      INSERT INTO capybara.automations(id,org_id,account_id,agent_id,name,prompt,trigger,mode,device_id)
      VALUES ('transfer','o','a','agent','Transfer','Prompt','{"kind":"event"}','new','d')`.execute(
      a.db.db,
    );
    await sql`INSERT INTO capybara.device_delegations(id,org_id,device_id,account_id,task_id,scope,decision,expires_at)
      SELECT ${grantId},org_id,device_id,account_id,'transfer',scope,'{}',date_trunc('milliseconds',now())+interval '10 minutes'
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
    const next = { ...grant, revision: 2, expiresAt: new Date(grant.expiresAt.getTime() + 60000) };
    await a.tx.run(async () => {
      await a.db
        .updateTable("device_delegations")
        .set({ revision: 2, expires_at: next.expiresAt })
        .where("org_id", "=", "o")
        .where("id", "=", grantId)
        .execute();
      await changeAuthority(a.db.db, a.outbox, "o", "delegation", grantId, "renewed", next);
    });
    const worker = new GrantWorker(
      b.db,
      b.tx,
      b.outbox,
      { lock: async () => {} } as never,
      {
        forDevice: () => ({
          impl: {
            declarations: { owner: true },
            refreshDeadline: async () => {
              throw new SandboxGoneError("gone");
            },
          },
        }),
      } as never,
      {} as never,
      {} as never,
      {} as never,
    );
    const read = (binding: string) =>
      a.db
        .selectFrom("device_work_bindings")
        .selectAll()
        .where("org_id", "=", "o")
        .where("id", "=", binding)
        .executeTakeFirstOrThrow();
    await worker.process({ ...owner, id: missing, kind: "refresh", revision: 2 });
    expect(await read(missing)).toMatchObject({
      status: "stopping",
      stop_reason: "refresh_target_gone",
      acked_revision: 1,
    });
    expect(await read(live)).toMatchObject({ status: "running" });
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
        .where(
          "job_id",
          "in",
          [missing, live].map((key) => `device-grant-stop-${key}-2`),
        )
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
  type Stage = { stage: string; pid: number; id: string; expiresAt: number; error?: string };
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
it("expires work admitted on the other replica before the deadline passes", () =>
  withOrgScope("o", async () => {
    const a = replica(),
      grantId = randomUUID();
    await sql`INSERT INTO capybara.automations(id,org_id,account_id,agent_id,name,prompt,trigger,mode,device_id)
 VALUES ('expiry','o','a','agent','Expiry','Prompt','{"kind":"event"}','new','d')`.execute(a.db.db);
    await sql`INSERT INTO capybara.device_delegations(id,org_id,device_id,account_id,task_id,scope,decision,expires_at)
 SELECT ${grantId},org_id,device_id,account_id,'expiry',scope,'{}',date_trunc('milliseconds',now())+interval '10 minutes'
 FROM capybara.device_delegations WHERE org_id='o' AND id=${id}`.execute(a.db.db);
    const { close, step, waiting } = barriers(a);
    try {
      const admission = await step("expiring", { url: a.url, key: tree("two"), expire: true });
      const worker = new GrantWorker(
        a.db,
        a.tx,
        a.outbox,
        { lock: async () => {}, publishLocked: async () => {} } as never,
        {} as never,
        {} as never,
        { invalidate: async () => {} } as never,
        {} as never,
      );
      const expiry = worker.process({
        ...owner,
        id: grantId,
        revision: 1,
        expiresAt: admission.expiresAt,
        kind: "expiry",
      });
      await waiting(admission.pid);
      await Promise.all([step("done"), expiry]);
      expect(
        await a.db
          .selectFrom("device_work_bindings")
          .select(["status", "stop_reason"])
          .where("org_id", "=", "o")
          .where("id", "=", admission.id)
          .executeTakeFirst(),
      ).toMatchObject({ status: "stopping", stop_reason: "expired" });
    } finally {
      await close();
    }
  }));
