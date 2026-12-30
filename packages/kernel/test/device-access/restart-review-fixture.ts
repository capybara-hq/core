import { randomUUID } from "node:crypto";
import { sql } from "kysely";
import { vi } from "vitest";
import type { Principal } from "../../src/identity/principal.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import {
  gatewayHost,
  host,
  limit,
  mustReserve,
  observe,
  owner,
  run,
} from "./restart-snapshot-fixture.js";

export async function principal() {
  const sessionId = randomUUID();
  const session = await run(() =>
    host.db.db
      .insertInto("sessions")
      .values({
        id: sessionId,
        account_id: owner.accountId,
        refresh_hash: randomUUID(),
        expires_at: sql<Date>`clock_timestamp()+interval '1 hour'`,
      })
      .returning("expires_at")
      .executeTakeFirstOrThrow(),
  );
  const account = {
    id: owner.accountId,
    displayName: "Owner",
    email: null,
    status: "active",
    isSuperAdmin: false,
    mustChangePassword: false,
    createdAt: new Date(),
  } as const;
  const user = { kind: "user", via: "session", account, sessionId } as const satisfies Principal;
  return { user, expiresAt: session.expires_at };
}

export async function observed() {
  const { user } = await principal();
  const first = await run(async () => {
    const snapshot = await mustReserve();
    await observe(snapshot);
    return snapshot;
  });
  const id = first.scope.snapshotId;
  const facts = await run(() =>
    host.db.db
      .selectFrom("device_restart_challenges as c")
      .innerJoin("device_machines as m", (j) =>
        j.onRef("m.device_id", "=", "c.device_id").on("m.id", "=", first.machineId),
      )
      .select(["c.connection_id", "m.program_run_id"])
      .where("c.org_id", "=", owner.orgId)
      .where("m.org_id", "=", owner.orgId)
      .where("c.snapshot_id", "=", id)
      .where("c.phase", "=", "observe")
      .executeTakeFirstOrThrow(),
  );
  if (!facts.program_run_id) throw Error("Missing fixture run");
  const link = {
    connectionId: facts.connection_id,
    maxFrameBytes: limit,
    programRunId: facts.program_run_id,
  };
  const cleanup = vi.fn(async (_device: string, _machine: string) => ({ ...link }));
  return { user, first, id, link, cleanup, ctx: { ...gatewayHost(), targets: { cleanup } } };
}

export const asOwner = <T>(fn: () => Promise<T>) => withOrgScope(owner.orgId, fn);
export const reviews = () =>
  run(() =>
    host.db.db
      .selectFrom("device_restart_reviews")
      .selectAll()
      .where("org_id", "=", owner.orgId)
      .execute(),
  );
