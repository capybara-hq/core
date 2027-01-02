import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import * as intent from "../../src/device-access/restart/intent.js";
import { DeviceTargets } from "../../src/dial-in/targets.js";
import { ApiTokenService } from "../../src/identity/api-tokens.js";
import { ACCESS_COOKIE } from "../../src/identity/cookies.js";
import { SessionService } from "../../src/identity/sessions.js";
import { asUser, cookieJar } from "../helpers/http.js";
import {
  host,
  obligations,
  owner,
  preparationRoute,
  run,
  secondReplica,
  withVisibleCursor,
} from "./restart-snapshot-fixture.js";

withVisibleCursor();

it("requires an interactive owner to prepare or abandon and never trusts a client readiness claim", async () => {
  const adminId = randomUUID();
  const route = await run(async () => {
    await host.db.db
      .insertInto("accounts")
      .values({ id: adminId, display_name: "Test admin", email: null })
      .execute();
    await host.db.db
      .insertInto("memberships")
      .values({ org_id: owner.orgId, account_id: adminId, role: "admin" })
      .execute();
    return preparationRoute();
  });
  const before = await obligations();
  const peer = await secondReplica();
  const { app, http } = peer.replica;
  const target = vi.spyOn(app.get(DeviceTargets), "restart").mockResolvedValue(null);
  const enabled = vi.spyOn(intent, "ownerRestartEnabled");
  try {
    const url = `/api/v1/orgs/${owner.orgId}/devices/${owner.deviceId}/local-restart`;
    async function browser(accountId: string) {
      const issued = await app.get(SessionService).create(accountId, {});
      return asUser(http, cookieJar({ [ACCESS_COOKIE]: issued.accessToken }));
    }
    const req = await browser(owner.accountId);
    const admin = await browser(adminId);
    const { token } = await app
      .get(ApiTokenService)
      .createPersonal(owner.accountId, { name: "fixture" });
    const prepare = { method: "POST", url: `${url}/prepare`, payload: {} } as const;
    const status = () => req({ method: "GET", url });
    target.mockResolvedValue(route);
    expect((await status()).json()).toEqual({ state: "none" });
    expect((await req(prepare)).statusCode).toBe(409);
    expect(target).not.toHaveBeenCalled();
    target.mockResolvedValue(null);
    enabled.mockReturnValue(true);
    const source = randomUUID();
    await run(() =>
      host.db.db
        .insertInto("device_provider_stop_evidence")
        .values({
          org_id: owner.orgId,
          device_id: owner.deviceId,
          machine_id: route.machineId,
          epoch: "test",
          source_kind: "operation",
          source_id: source,
          target_kind: "tag",
          target_id: randomUUID(),
        })
        .execute(),
    );
    expect((await status()).json()).toEqual({ state: "commandBlocked" });
    expect((await admin({ method: "GET", url })).json()).toEqual({ state: "none" });
    expect(target).not.toHaveBeenCalled();
    await run(() =>
      host.db.db
        .updateTable("device_provider_stop_evidence")
        .set({ settled_at: new Date() })
        .where("org_id", "=", owner.orgId)
        .where("source_id", "=", source)
        .execute(),
    );
    expect((await status()).json()).toEqual({ state: "eligible", count: 3 });
    expect((await admin({ method: "GET", url })).json()).toEqual({ state: "none" });
    expect(target).not.toHaveBeenCalled();
    expect((await req(prepare)).statusCode).toBe(409);
    target.mockResolvedValue(route);
    const started = await req(prepare);
    expect(started.statusCode).toBe(202);
    const { snapshotId } = started.json();
    expect(started.json()).toEqual({ state: "preparing", snapshotId: expect.any(String) });
    expect((await status()).json()).toEqual({
      state: "preparing",
      snapshotId,
      expiresAt: expect.any(Number),
    });
    const check = { method: "POST", url: `${url}/check`, payload: { snapshotId } } as const;
    const abandon = {
      method: "POST",
      url: `${url}/abandon`,
      payload: { snapshotId, acknowledged: true },
    } as const;
    const retry = {
      method: "POST",
      url: `${url}/recheck`,
      payload: { snapshotId, phase: "prepare" },
    } as const;
    for (const action of [prepare, check, abandon, retry]) {
      expect((await req({ ...action, csrf: false })).statusCode).toBe(403);
      expect(
        (await req({ ...action, payload: { ...action.payload, bootId: route.bootId } })).statusCode,
      ).toBe(400);
      expect([404, 409]).toContain((await admin(action)).statusCode);
      const denied = await http.inject({
        ...action,
        headers: { authorization: `Bearer ${token}` },
      });
      expect(denied.json().error.code).toBe("auth.session_required");
    }
    expect((await req(retry)).statusCode).toBe(204);
    expect((await status()).json().state).toBe("preparing");
    expect((await req(check)).statusCode).toBe(409);
    expect((await req({ ...abandon, payload: { snapshotId } })).statusCode).toBe(400);
    expect(
      (await req({ ...abandon, payload: { snapshotId, acknowledged: false } })).statusCode,
    ).toBe(400);
    expect(
      (await req({ ...abandon, payload: { snapshotId: randomUUID(), acknowledged: true } }))
        .statusCode,
    ).toBe(409);
    target.mockResolvedValue(null);
    expect((await req(abandon)).statusCode).toBe(204);
    expect((await req(abandon)).statusCode).toBe(409);
    expect(await obligations()).toEqual(before);
  } finally {
    enabled.mockRestore();
    target.mockRestore();
    await peer.close();
  }
});
