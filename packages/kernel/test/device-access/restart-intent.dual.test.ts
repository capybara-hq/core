import { randomUUID } from "node:crypto";
import { sql } from "kysely";
import { expect, it } from "vitest";
import { prepareRestartIntent } from "../../src/device-access/restart/intent.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { OutboxService } from "../../src/infra/outbox/outbox.service.js";
import {
  gatewayHost,
  host,
  owner,
  preparationRoute,
  run,
  secondReplica,
  waitForRestartWriters,
} from "./restart-snapshot-fixture.js";

function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

it("commits the first cursor separately and defers delivery past an older writer on another replica", async () => {
  const sessionId = randomUUID();
  const account = {
    id: owner.accountId,
    displayName: "Owner",
    email: null,
    status: "active",
    isSuperAdmin: false,
    mustChangePassword: false,
    createdAt: new Date(),
  } as const;
  const user = { kind: "user", via: "session", account, sessionId } as const;
  await run(async () => {
    await host.db.db
      .insertInto("sessions")
      .values({
        id: sessionId,
        account_id: owner.accountId,
        refresh_hash: randomUUID(),
        expires_at: sql<Date>`clock_timestamp()+interval '1 hour'`,
      })
      .execute();
    expect(
      await host.db.db
        .selectFrom("device_restart_cursors")
        .select("machine_id")
        .where("org_id", "=", owner.orgId)
        .execute(),
    ).toEqual([]);
  });
  const route = await run(preparationRoute);
  const peer = await secondReplica();
  const prepare = (base: ReturnType<typeof gatewayHost>) =>
    withOrgScope(owner.orgId, () =>
      prepareRestartIntent(
        {
          ...base,
          outbox: new OutboxService(base.transactions, base.db, async () => {}),
          targets: { restart: async () => route },
        },
        user,
        owner.deviceId,
      ),
    );
  const active = () =>
    run(() =>
      host.db.db
        .selectFrom("device_restart_attempts")
        .select("phase")
        .where("org_id", "=", owner.orgId)
        .execute(),
    );
  const started = gate();
  const finish = gate();
  try {
    const writer = peer.run(async () => {
      await sql`SELECT pg_current_xact_id()`.execute(peer.host.db.db);
      started.resolve();
      await finish.promise;
    });
    try {
      await Promise.race([started.promise, writer]);
      expect(await prepare(gatewayHost())).toBeUndefined();
      expect(await active()).toEqual([]);
    } finally {
      finish.resolve();
      await writer;
    }
    await waitForRestartWriters();
    const other = { ...peer.host, transactions: peer.transactions };
    const [first, second] = await Promise.all([prepare(other), prepare(gatewayHost())]);
    expect(first).toEqual({ state: "preparing", snapshotId: expect.any(String) });
    expect(second).toEqual(first);
    expect(await active()).toEqual([{ phase: "preparing" }]);
  } finally {
    await peer.close();
  }
});
