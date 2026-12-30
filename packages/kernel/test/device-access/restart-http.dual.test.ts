import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { DeviceTargets } from "../../src/dial-in/targets.js";
import { ApiTokenService } from "../../src/identity/api-tokens.js";
import { ACCESS_COOKIE } from "../../src/identity/cookies.js";
import { SessionService } from "../../src/identity/sessions.js";
import { asUser, cookieJar } from "../helpers/http.js";
import { observed, reviews } from "./restart-review-fixture.js";
import {
  obligations,
  owner,
  secondReplica,
  withVisibleCursor,
} from "./restart-snapshot-fixture.js";

withVisibleCursor();

it("reads saved progress without a relay and binds review decisions to the browser that opened them", async () => {
  const { link, first } = await observed();
  const peer = await secondReplica();
  const { app, http } = peer.replica;
  const target = vi.spyOn(app.get(DeviceTargets), "cleanup").mockResolvedValue(link);
  try {
    const url = `/api/v1/orgs/${owner.orgId}/devices/${owner.deviceId}/local-restart`;
    async function browser() {
      const issued = await app.get(SessionService).create(owner.accountId, {});
      return asUser(http, cookieJar({ [ACCESS_COOKIE]: issued.accessToken }));
    }
    const req = await browser();
    const other = await browser();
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
    const { token } = await app
      .get(ApiTokenService)
      .createPersonal(owner.accountId, { name: "fixture" });
    for (const action of [{ method: "GET", url } as const, review, confirm, cancel]) {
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
    expect(await obligations()).toEqual(before);
  } finally {
    target.mockRestore();
    await peer.close();
  }
});
