import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import * as intent from "../../src/device-access/restart/intent.js";
import { DeviceTargets } from "../../src/dial-in/targets.js";
import { ApiTokenService } from "../../src/identity/api-tokens.js";
import { ACCESS_COOKIE } from "../../src/identity/cookies.js";
import { SessionService } from "../../src/identity/sessions.js";
import { asUser, cookieJar } from "../helpers/http.js";
import { createOrg } from "../helpers/runs.js";
import { observed, reviews } from "./restart-review-fixture.js";
import {
  hint,
  host,
  obligations,
  owner,
  run,
  secondReplica,
  withVisibleCursor,
} from "./restart-snapshot-fixture.js";

withVisibleCursor();

it("reads saved progress without a relay and binds review decisions to the browser that opened them", async () => {
  const adminId = randomUUID();
  await run(async () => {
    await host.db.db
      .insertInto("accounts")
      .values({ id: adminId, display_name: "Test admin", email: null })
      .execute();
    await host.db.db
      .insertInto("memberships")
      .values({ org_id: owner.orgId, account_id: adminId, role: "admin" })
      .execute();
  });
  const { link, first } = await observed();
  const { boot_id } = await run(() =>
    host.db.db
      .selectFrom("device_machines")
      .select("boot_id")
      .where("org_id", "=", owner.orgId)
      .where("id", "=", first.machineId)
      .executeTakeFirstOrThrow(),
  );
  if (!boot_id) throw Error("missing boot");
  const peer = await secondReplica();
  const { app, http } = peer.replica;
  const route = vi
    .spyOn(app.get(DeviceTargets), "restart")
    .mockResolvedValue({ ...link, machineId: first.machineId, bootId: boot_id, hint });
  const target = vi.spyOn(app.get(DeviceTargets), "cleanup").mockResolvedValue(link);
  const enabled = vi.spyOn(intent, "ownerRestartEnabled");
  try {
    const url = `/api/v1/orgs/${owner.orgId}/devices/${owner.deviceId}/local-restart`;
    async function browser(accountId = owner.accountId) {
      const issued = await app.get(SessionService).create(accountId, {});
      return asUser(http, cookieJar({ [ACCESS_COOKIE]: issued.accessToken }));
    }
    const req = await browser();
    const other = await browser();
    const admin = await browser(adminId);
    enabled.mockReturnValue(true);
    const secondOrg = await createOrg(req, "Second");
    const before = await obligations();
    expect(before).toHaveLength(3);
    const status = await req({ method: "GET", url });
    expect(status.statusCode).toBe(200);
    expect(status.headers["cache-control"]).toContain("no-store");
    expect(status.json()).toEqual({
      state: "observationRecorded",
      snapshotId: first.scope.snapshotId,
      expiresAt: first.scope.expiresAt,
    });
    expect(target).not.toHaveBeenCalled();
    expect(await reviews()).toHaveLength(0);
    const retry = {
      method: "POST",
      url: `${url}/recheck`,
      payload: { snapshotId: first.scope.snapshotId, phase: "observe" },
    } as const;
    expect((await req({ ...retry, csrf: false })).statusCode).toBe(403);
    expect(
      (await req({ ...retry, payload: { ...retry.payload, proof: "client" } })).statusCode,
    ).toBe(400);
    expect(
      (await req({ ...retry, payload: { ...retry.payload, phase: "confirm" } })).statusCode,
    ).toBe(400);
    expect((await req(retry)).statusCode).toBe(409);
    const review = { method: "POST", url: `${url}/review`, payload: {} } as const;
    expect((await req({ ...review, csrf: false })).statusCode).toBe(403);
    expect((await req({ ...review, payload: { machineId: first.machineId } })).statusCode).toBe(
      400,
    );
    expect(await reviews()).toHaveLength(0);
    const opened = await req(review);
    expect(opened.statusCode).toBe(200);
    const { reviewId, conversations } = opened.json();
    expect(opened.headers["cache-control"]).toContain("no-store");
    expect(Object.keys(opened.json()).sort()).toEqual([
      "conversations",
      "deadline",
      "deviceId",
      "deviceName",
      "reviewId",
      "service",
    ]);
    expect(conversations).toHaveLength(3);
    expect((await req(review)).json()).toEqual(opened.json());
    const confirm = { method: "POST", url: `${url}/confirm`, payload: { reviewId } } as const;
    const cancel = { ...confirm, url: `${url}/cancel` };
    for (const [request, path] of [
      [admin, url],
      [req, `/api/v1/orgs/${secondOrg}/devices/${owner.deviceId}/local-restart`],
    ] as const) {
      const hidden = await request({ method: "GET", url: path });
      expect(hidden.json()).toEqual({ state: "none" });
      for (const action of [review, confirm, cancel, retry]) {
        const denied = await request({ ...action, url: action.url.replace(url, path) });
        expect([404, 409]).toContain(denied.statusCode);
        expect(denied.body).not.toContain(reviewId);
      }
    }
    expect((await req(review)).json()).toEqual(opened.json());
    const { token } = await app
      .get(ApiTokenService)
      .createPersonal(owner.accountId, { name: "fixture" });
    for (const action of [{ method: "GET", url } as const, review, confirm, cancel, retry]) {
      const result = await http.inject({
        ...action,
        headers: { authorization: `Bearer ${token}` },
      });
      expect(result.json().error.code).toBe("auth.session_required");
    }
    expect((await other(confirm)).statusCode).toBe(409);
    expect((await other(cancel)).statusCode).toBe(409);
    expect((await req({ ...confirm, payload: { reviewId, proof: "client" } })).statusCode).toBe(
      400,
    );
    expect((await req({ ...cancel, payload: { reviewId: randomUUID() } })).statusCode).toBe(409);
    expect((await req(confirm)).statusCode).toBe(202);
    expect((await req(confirm)).statusCode).toBe(409);
    expect((await req(cancel)).statusCode).toBe(204);
    expect((await reviews())[0]?.invalidated_at).toBeInstanceOf(Date);
    expect((await req({ method: "GET", url })).json().state).toBe("observationNeeded");
    const requested = await req(retry);
    expect(requested.statusCode).toBe(204);
    expect(requested.headers["cache-control"]).toContain("no-store");
    expect(await obligations()).toEqual(before);
  } finally {
    enabled.mockRestore();
    route.mockRestore();
    target.mockRestore();
    await peer.close();
  }
});
