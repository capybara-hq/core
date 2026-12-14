import { describe, expect, it } from "vitest";
import { approve, askForHost, DB, pendingAsk, post, scene } from "../helpers/revocation-scene.js";
import { waitFor, waitForTerminal } from "../helpers/runs.js";

/**
 * Revoking a remembered private host across replicas (device model simplification design §6.2
 * "Remembered private hosts"): replica A (api + gateway, holding the machine) takes the owner's
 * revoke, whose transaction bumps the device epoch, revokes the device's running commands and
 * owes `device-private-host-revoke`; replica B (the only worker) delivers the job, which kills
 * those commands on the machine by their exec tags; a new admission no longer carries the host.
 */

describe("private host revoke (dual replica)", () => {
  it("revoke on replica A kills running commands through replica B's job and new admissions see it at once", async () => {
    const s = await scene();
    const conv = s.conversationId;
    const decided = await approve(s, await askForHost(s, conv));
    expect(decided.status, JSON.stringify(decided.json)).toBe(200);
    await waitForTerminal(s.db, conv, 1, 60_000);
    const host = await s.db
      .selectFrom("device_private_hosts")
      .select(["id", "host"])
      .where("device_id", "=", s.deviceId)
      .where("revoked_at", "is", null)
      .executeTakeFirstOrThrow();
    expect(host.host).toBe(DB);

    // a long command runs on the device
    expect((await post(s, conv, { command: "sleep 600", description: "Wait" })).status).toBe(202);
    const sleeping = await waitFor(
      async () => s.execs.find((x) => x.command.startsWith("sleep")) ?? null,
      30_000,
      "the long command on the machine",
    );
    const tag = sleeping.tag;
    expect(sleeping.rules.privateHosts).toContain(DB);
    const binding = await s.db
      .selectFrom("device_work_bindings as b")
      .innerJoin("device_work_dependencies as d", "d.binding_id", "b.id")
      .select("b.id")
      .where("b.device_id", "=", s.deviceId)
      .where("b.tag", "=", tag)
      .where("d.authority_kind", "=", "private-host")
      .where("d.authority_id", "=", host.id)
      .executeTakeFirstOrThrow();

    // revoked through replica A: the row, the audit, the command's intent revoked at once
    const revoked = await s.call(
      0,
      "DELETE",
      `/api/v1/orgs/${s.orgId}/devices/${s.deviceId}/private-hosts/${host.id}`,
    );
    expect(revoked.status, JSON.stringify(revoked.json)).toBe(204);
    const row = await s.db
      .selectFrom("device_private_hosts")
      .select("revoked_at")
      .where("id", "=", host.id)
      .executeTakeFirstOrThrow();
    expect(row.revoked_at).not.toBeNull();
    const intent = await s.db
      .selectFrom("sandbox_operation_intents")
      .select("state")
      .where("device_id", "=", s.deviceId)
      .where("tag", "=", tag)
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
    await waitFor(async () => s.killed.includes(tag), 30_000, "the tag killed");
    // the acknowledgement is stored: the kill is owed no more
    await waitFor(
      async () =>
        (
          await s.db
            .selectFrom("device_private_hosts")
            .select("kill_acked_at")
            .where("id", "=", host.id)
            .executeTakeFirstOrThrow()
        ).kill_acked_at !== null,
      30_000,
      "the kill acknowledged",
    );
    await waitFor(
      async () => {
        const work = await s.db
          .selectFrom("device_work_bindings")
          .select(["status", "stop_reason"])
          .where("id", "=", binding.id)
          .executeTakeFirstOrThrow();
        return work.status === "stopped" && work.stop_reason === "host_withdrawn";
      },
      30000,
      "the dependent command stopped",
    );
    await waitForTerminal(s.db, conv, 2, 60_000);

    // a new admission no longer carries the host: the next command, posted through replica B,
    // asks again
    expect((await post(s, conv, { command: `curl ${DB}`, description: "Fetch" }, 1)).status).toBe(
      202,
    );
    await pendingAsk(s, conv);
    const last = s.execs.filter((x) => x.command.startsWith("curl")).at(-1);
    expect(last?.rules.privateHosts).not.toContain(DB);
  });
});
