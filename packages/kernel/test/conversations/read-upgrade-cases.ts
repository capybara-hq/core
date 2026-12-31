import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import type { Redis } from "ioredis";
import { expect, it, onTestFinished, vi } from "vitest";
import WebSocket from "ws";
import type { LocalReadSlot } from "../../src/conversations/external/service/local-read-slot.js";
import type { Keyring } from "../../src/ctx/secrets.js";
import { DialInGateway } from "../../src/dial-in/gateway.js";
import { deviceHolderAddrKey, deviceLeaseKey } from "../../src/dial-in/keys.js";
import { issueOffer } from "../../src/dial-in/session-read-channel.js";
import { connectSessionRead } from "../../src/dial-in/session-read-client.js";
import { READ_PATH } from "../../src/dial-in/session-read-route.js";
import { ExtensionPointServing } from "../../src/extensions/point-serving.js";
import type { Principal } from "../../src/identity/principal.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { KEYRING, REDIS } from "../../src/infra/tokens.js";
import { permit } from "../dial-in/session-read-request.js";
import type { TestKernel } from "../helpers/runs.js";
import { gatewayTarget, readSocket } from "./gateway-read-fixture.js";

function upgrade(port: number | undefined, headers: Record<string, string>, suffix = "") {
  return new Promise<number>((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}${READ_PATH}${suffix}`, {
      headers,
      perMessageDeflate: false,
      handshakeTimeout: 2000,
    });
    ws.once("open", () => {
      ws.terminate();
      resolve(101);
    });
    ws.once("unexpected-response", (_, res) => {
      resolve(res.statusCode ?? 0);
      res.destroy();
      ws.terminate();
    });
    ws.on("error", reject);
  });
}

export function upgradeCases(
  kernels: () => { a: TestKernel; b: TestKernel },
  setup: () => Promise<{
    slot: LocalReadSlot;
    route: Parameters<typeof readSocket>[0];
    issue: () => Promise<string | null>;
    host: { actor: Principal };
  }>,
) {
  it("refuses browser credentials, query data, missing and replayed offers before upgrade", async () => {
    const { a, b } = kernels();
    const address = `http://127.0.0.1:${b.port}`;
    const valid = () => ({
      authorization: `CapybaraRead ${issueOffer(a.app.get<Keyring>(KEYRING), address, () => 5000).header}`,
    });
    expect(await upgrade(b.port, {})).toBe(404);
    expect(await upgrade(a.port, valid())).toBe(404);
    expect(await upgrade(b.port, { ...valid(), cookie: "s=ignored" })).toBe(404);
    expect(await upgrade(b.port, { ...valid(), origin: "https://example.test" })).toBe(404);
    expect(await upgrade(b.port, valid(), "?data=1")).toBe(404);
    const offer = valid();
    expect(await upgrade(b.port, offer)).toBe(101);
    expect(await upgrade(b.port, offer)).toBe(404);
  });

  it("does not consult the lease outside a matching session, scope and explicit authority", async () => {
    const { a } = kernels();
    const {
      slot,
      host: { actor },
    } = await setup();
    if (actor.kind !== "user" || actor.via !== "session") throw Error("missing session");
    const redis = a.app.get<Redis>(REDIS);
    const ring = a.app.get<Keyring>(KEYRING);
    const lookup = vi.spyOn(redis, "eval");
    try {
      const attempt = (p: Principal, guard = permit()) =>
        connectSessionRead({ actor: p, redis, ring }, slot, guard);
      expect(await attempt(actor)).toBeUndefined();
      expect(await withOrgScope(randomUUID(), () => attempt(actor))).toBeUndefined();
      await withOrgScope(slot.orgId, async () => {
        expect(
          await attempt({
            kind: "user",
            via: "pat",
            account: actor.account,
            tokenId: randomUUID(),
          }),
        ).toBeUndefined();
        expect(
          await attempt({ ...actor, account: { ...actor.account, id: randomUUID() } }),
        ).toBeUndefined();
        const guard = permit();
        guard.confirm = async () => "yes" as never;
        expect(await attempt(actor, guard)).toBeUndefined();
        guard.control.abort();
        expect(await attempt(actor, guard)).toBeUndefined();
      });
      expect(lookup).not.toHaveBeenCalled();
    } finally {
      lookup.mockRestore();
    }
  });

  it("does not follow a redirect or retry a refused upgrade", async () => {
    const { a } = kernels();
    const {
      slot,
      host: { actor },
    } = await setup();
    const redis = a.app.get<Redis>(REDIS);
    const ring = a.app.get<Keyring>(KEYRING);
    const requests: string[] = [];
    const server = createServer();
    server.on("upgrade", (req, socket) => {
      requests.push(req.url ?? "");
      socket.end("HTTP/1.1 302 Found\r\nLocation: /second\r\nConnection: close\r\n\r\n");
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const port = server.address();
    if (!port || typeof port === "string") throw Error("missing listener");
    const token = randomUUID();
    const lease = deviceLeaseKey(slot.deviceId);
    const holder = deviceHolderAddrKey(slot.deviceId);
    try {
      await redis
        .multi()
        .set(lease, token, "PX", 30000)
        .set(
          holder,
          JSON.stringify({ token, address: `http://127.0.0.1:${port.port}` }),
          "PX",
          30000,
        )
        .exec();
      expect(
        await withOrgScope(slot.orgId, () =>
          connectSessionRead({ redis, ring, actor }, slot, permit()),
        ),
      ).toBeUndefined();
      expect(requests).toEqual([READ_PATH]);
    } finally {
      server.close();
      await redis.del(lease, holder);
    }
  });

  it.each(["original", "wrong session", "takeover", "expired", "cancel", "lost after result"])(
    "connects through the advertised gateway with %s",
    async (mode) => {
      const { a, b } = kernels();
      const f = await setup();
      const {
        slot,
        route,
        host: { actor },
      } = f;
      if (actor.kind !== "user" || actor.via !== "session") throw Error("missing session");
      const redis = a.app.get<Redis>(REDIS);
      const ring = a.app.get<Keyring>(KEYRING);
      const gateway = b.app.get(DialInGateway);
      const address = gateway.internalAddress(b.port);
      const lease = deviceLeaseKey(slot.deviceId);
      const holder = deviceHolderAddrKey(slot.deviceId);
      const token = randomUUID();
      const advertise = async (next: string) => {
        await redis
          .multi()
          .set(lease, next, "PX", 30000)
          .set(holder, JSON.stringify({ token: next, address }), "PX", 30000)
          .exec();
      };
      const s = readSocket(route, slot);
      const connections = gateway["connections"];
      const connection = { ...s.conn, deviceId: slot.deviceId, serving: true, token } as never;
      connections.add(connection);
      const spy = vi
        .spyOn(b.app.get(ExtensionPointServing), "pinLocalRead")
        .mockImplementation(gatewayTarget().points.pinLocalRead);
      const policy = permit();
      onTestFinished(async () => {
        policy.control.abort();
        connections.delete(connection);
        spy.mockRestore();
        await redis.del(lease, holder);
      });
      await advertise(token);
      if (mode === "expired") await redis.del(lease);
      await withOrgScope(slot.orgId, async () => {
        const handle = await connectSessionRead(
          {
            redis,
            ring,
            actor: mode === "wrong session" ? { ...actor, sessionId: randomUUID() } : actor,
          },
          slot,
          policy,
        );
        if (mode === "expired" || mode === "wrong session") {
          expect(handle).toBeUndefined();
          expect(s.frames).toEqual([]);
          return;
        }
        expect(handle?.route).toEqual(route);
        const key = await f.issue();
        if (!key || !handle) throw Error("missing permit");
        try {
          if (mode === "takeover") await advertise(randomUUID());
          if (mode === "cancel") policy.control.abort();
          const answer = await handle.dispatch(key);
          if (mode === "takeover" || mode === "cancel") {
            expect(answer).toBeUndefined();
            expect(s.frames).toEqual([]);
            return;
          }
          expect(answer?.result.observation).toEqual({ state: "absent" });
          if (mode === "lost after result") await redis.del(lease);
          expect(await answer?.check()).toBe(mode === "original");
          expect(s.frames.map((x) => x.kind)).toEqual(
            mode === "original" ? ["read", "check"] : ["read"],
          );
        } finally {
          handle.close();
        }
      });
    },
  );
}
