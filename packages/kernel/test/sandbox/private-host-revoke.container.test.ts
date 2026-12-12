import { describe, expect, it } from "vitest";
import { approvalSigningRequests } from "../helpers/device-signing.js";
import { DB, killed, post, type Scene, scene } from "../helpers/revocation-scene.js";
import { eventsOf, waitFor } from "../helpers/runs.js";

/**
 * Revoking a remembered private host across replicas (device model simplification design §6.2
 * "Remembered private hosts"): replica A (api + gateway, holding the machine) takes the owner's
 * revoke, whose transaction bumps the device epoch, revokes the device's running commands and
 * owes `device-private-host-revoke`; replica B (the only worker) delivers the job, which kills
 * those commands on the machine by their exec tags; a new admission no longer carries the host.
 */

const pendingAsk = (s: Scene, conv: string) =>
  waitFor(
    async () =>
      s.db
        .selectFrom("approvals")
        .select("id")
        .where("conversation_id", "=", conv)
        .where("kind", "=", "network")
        .where("status", "=", "pending")
        .executeTakeFirst(),
    30_000,
    "a pending network ask",
  );

const terminals = (s: Scene, conv: string, n: number) =>
  waitFor(
    async () => {
      const e = await eventsOf(s.db, conv);
      const t = e.filter((x) => ["run_finished", "run_failed", "run_aborted"].includes(x.type));
      return t.length >= n ? e : null;
    },
    60_000,
    `${n} finished run(s)`,
  );

describe("private host revoke (dual replica)", () => {
  it("revoke on replica A kills running commands through replica B's job and new admissions see it at once", async () => {
    const s = await scene();
    const conv = s.conversationId;
    // the owner allows DB on the device from a conversation
    expect((await post(s, conv, { command: `curl ${DB}`, description: "Fetch" })).status).toBe(202);
    const ask = await pendingAsk(s, conv);
    const detail = await s.db
      .selectFrom("approvals")
      .select("detail")
      .where("id", "=", ask.id)
      .executeTakeFirstOrThrow();
    for (const request of approvalSigningRequests(detail.detail)) {
      const asserted = await s.call(
        0,
        "POST",
        `/api/v1/orgs/${s.orgId}/signing-requests/${request.id}/assertion`,
        await s.signing.sign(request.statement),
      );
      expect(asserted.status, JSON.stringify(asserted.json)).toBe(204);
    }
    const decided = await s.call(
      1,
      "POST",
      `/api/v1/orgs/${s.orgId}/approvals/${ask.id}/decision`,
      {
        decision: "approve",
        scope: "always",
      },
    );
    expect(decided.status, JSON.stringify(decided.json)).toBe(200);
    await terminals(s, conv, 1);
    const [host] = await s.db
      .selectFrom("device_private_hosts")
      .select(["id", "host"])
      .where("device_id", "=", s.deviceId)
      .where("revoked_at", "is", null)
      .execute();
    expect(host?.host).toBe(DB);

    // a long command runs on the device
    expect((await post(s, conv, { command: "sleep 600", description: "Wait" })).status).toBe(202);
    const sleeping = await waitFor(
      async () => s.execs.find((x) => x.command.startsWith("sleep")) ?? null,
      30_000,
      "the long command on the machine",
    );
    const tag = sleeping.scope?.tag;
    expect(tag).toBeTruthy();

    // revoked through replica A: the row, the audit, the command's intent revoked at once
    const revoked = await s.call(
      0,
      "DELETE",
      `/api/v1/orgs/${s.orgId}/devices/${s.deviceId}/private-hosts/${host?.id}`,
    );
    expect(revoked.status, JSON.stringify(revoked.json)).toBe(204);
    const row = await s.db
      .selectFrom("device_private_hosts")
      .select("revoked_at")
      .where("id", "=", host?.id as string)
      .executeTakeFirstOrThrow();
    expect(row.revoked_at).not.toBeNull();
    const intent = await s.db
      .selectFrom("sandbox_operation_intents")
      .select("state")
      .where("operation_id", "=", tag as string)
      .executeTakeFirstOrThrow();
    expect(intent.state).toBe("revoked");
    const audits = await s.db
      .selectFrom("audit_events")
      .select("detail")
      .where("action", "=", "device.private_host_revoked")
      .where("target", "=", s.deviceId)
      .execute();
    expect(audits).toMatchObject([{ detail: { host: DB, killed: 1 } }]);

    // replica B (the only worker) delivers the owed job: the machine kills the command's tag
    await waitFor(async () => killed.includes(tag as string), 30_000, "the tag killed");
    // the acknowledgement is stored: the kill is owed no more
    await waitFor(
      async () =>
        (
          await s.db
            .selectFrom("device_private_hosts")
            .select("kill_acked_at")
            .where("id", "=", host?.id as string)
            .executeTakeFirstOrThrow()
        ).kill_acked_at !== null,
      30_000,
      "the kill acknowledged",
    );
    await terminals(s, conv, 2);

    // a new admission no longer carries the host: the next command, posted through replica B,
    // asks again
    expect((await post(s, conv, { command: `curl ${DB}`, description: "Fetch" }, 1)).status).toBe(
      202,
    );
    await pendingAsk(s, conv);
    const last = s.execs.filter((x) => x.command.startsWith("curl")).at(-1);
    expect(last?.scope?.rules?.privateHosts ?? []).not.toContain(DB);
  });
});
