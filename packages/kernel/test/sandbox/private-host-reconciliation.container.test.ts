import { expect, it } from "vitest";
import { browserPrivateHosts } from "../../src/sandbox/private-hosts.js";
import { approve, askForHost, DB, post, scene } from "../helpers/revocation-scene.js";
import { waitFor, waitForTerminal } from "../helpers/runs.js";

it("competing approvals share one host, and withdrawal on A reaches the machine through B without reviving old decisions", async () => {
  const s = await scene();
  const first = s.conversationId;
  const second = await s.newConversation();
  const hosts = (conversationId: string) =>
    browserPrivateHosts(s.db, {
      orgId: s.orgId,
      deviceId: s.deviceId,
      accountId: s.accountId,
      conversationId,
    });

  // Both conversations have an outstanding ask before either owner decision commits.
  const a = await askForHost(s, first);
  const b = await askForHost(s, second);
  const decisions = await Promise.all([approve(s, a, 0), approve(s, b, 1)]);
  for (const result of decisions) expect(result.status, JSON.stringify(result.json)).toBe(200);
  await Promise.all([first, second].map((conv) => waitForTerminal(s.db, conv, 1, 60_000)));
  const live = await s.db
    .selectFrom("device_private_hosts")
    .select(["id", "host"])
    .where("device_id", "=", s.deviceId)
    .where("revoked_at", "is", null)
    .execute();
  expect(live).toEqual([{ id: expect.any(String), host: DB }]);
  const hostId = live[0]?.id;
  if (!hostId) throw new Error("No remembered host");
  for (const conv of [first, second]) expect(await hosts(conv)).toEqual(live);

  expect((await post(s, first, { command: "sleep 60", description: "Wait" })).status).toBe(202);
  const running = await waitFor(
    async () => s.execs.find((x) => x.command === "sleep 60"),
    30000,
    "a dependent command",
  );
  expect(running.rules.privateHosts).toContain(DB);
  const path = `/api/v1/orgs/${s.orgId}/devices/${s.deviceId}/private-hosts/${hostId}`;
  expect((await s.call(0, "DELETE", path)).status).toBe(204);
  for (const conv of [first, second]) expect(await hosts(conv)).toEqual([]);
  await waitFor(
    async () =>
      (
        await s.db
          .selectFrom("device_private_hosts")
          .select("kill_acked_at")
          .where("id", "=", hostId)
          .executeTakeFirstOrThrow()
      ).kill_acked_at !== null,
    30000,
    "worker replica acknowledged the revocation",
  );
  expect(s.killed).toEqual([running.tag]);
  const events = await s.db
    .selectFrom("audit_events")
    .select("detail")
    .where("org_id", "=", s.orgId)
    .where("target", "=", s.deviceId)
    .where("action", "=", "device.private_host_revoked")
    .execute();
  expect(events).toMatchObject([{ detail: { hostId, host: DB, killed: 1 } }]);

  const fresh = await approve(s, await askForHost(s, second));
  expect(fresh.status, JSON.stringify(fresh.json)).toBe(200);
  const replacement = await hosts(second);
  expect(replacement).toEqual([{ id: expect.any(String), host: DB }]);
  expect(replacement[0]?.id).not.toBe(hostId);
  expect(await hosts(first)).toEqual(replacement);
});

it("rejects an approval from an older machine consent revision without remembering the host", async () => {
  const s = await scene();
  const id = await askForHost(s, s.conversationId);
  await s.machine.send({
    type: "consent",
    consent: { epoch: s.enrollment.epoch, revision: 2, outsideSandbox: false, hostServices: false },
  });
  await waitFor(
    async () =>
      (
        await s.db
          .selectFrom("device_machines")
          .select("consent_revision")
          .where("id", "=", s.enrollment.machineId)
          .executeTakeFirstOrThrow()
      ).consent_revision === 2,
    15000,
    "updated machine consent",
  );
  const result = await approve(s, id);
  expect(result.status, JSON.stringify(result.json)).toBe(409);
  expect(
    await s.db
      .selectFrom("device_private_hosts")
      .select("host")
      .where("device_id", "=", s.deviceId)
      .execute(),
  ).toEqual([]);
});
