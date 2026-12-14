import { fork } from "node:child_process";
import { fileURLToPath } from "node:url";
import { sql } from "kysely";
import { expect, it } from "vitest";
import { invalidateDeviceGrant } from "../../src/automations/device-grant.js";
import { changeAuthority } from "../../src/devices/grant-lifecycle.js";
import { GrantWorker } from "../../src/devices/grant-worker.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { waitFor } from "../helpers/runs.js";
import { fixture, id, owner, tree } from "./grant-fixture.js";

const replica = fixture();

it("serializes admission, renewal and expiry across processes and fences a refresh overtaken by a shared task edit", () =>
  withOrgScope("o", async () => {
    const a = replica();
    const key = tree("one");
    const grant = await a.grant();
    const peer = fork(fileURLToPath(new URL("./grant-replica.ts", import.meta.url)), [], {
      cwd: fileURLToPath(new URL("../../../../", import.meta.url)),
      execArgv: ["--import", "tsx", "--conditions=@capybara-hq/source"],
      env: {
        ...process.env,
        TSX_TSCONFIG_PATH: fileURLToPath(
          new URL("../../../../tsconfig.base.json", import.meta.url),
        ),
      },
    });
    type Stage = { stage: string; pid: number; id: string; error?: string };
    const step = (stage: string, command: object | string = "continue") =>
      new Promise<Stage>((resolve, reject) => {
        const exited = () => reject(new Error(`Grant replica exited before ${stage}`));
        peer.once("exit", exited);
        peer.once("message", (m: Stage) => {
          peer.off("exit", exited);
          if (m.stage !== stage) reject(new Error(m.error ?? m.stage));
          else resolve(m);
        });
        peer.send(command);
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
      if (peer.connected) peer.send("abort");
      peer.unref();
    }
  }));
