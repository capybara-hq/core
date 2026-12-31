import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { expect, it, vi } from "vitest";
import type { LocalReadSlot } from "../../src/conversations/external/service/local-read-slot.js";
import { createKeyring } from "../../src/ctx/secrets.js";
import { acceptReadHop, prepareReadHop, serveReadHop } from "../../src/dial-in/session-read-hop.js";
import { pair } from "./read-hop-pair.js";
import { permit } from "./session-read-request.js";

function fixture() {
  const ring = createKeyring(randomBytes(32), []);
  const address = "http://127.0.0.1:9876";
  const slot: LocalReadSlot = {
    orgId: randomUUID(),
    deviceId: randomUUID(),
    conversationId: randomUUID(),
    accountId: randomUUID(),
    ownerStamp: "f".repeat(64),
    method: "readLocalGoal",
    sequence: "9007199254740993",
    requestId: randomUUID(),
    expiresAt: Date.now() + 30000,
  };
  const sessionId = randomUUID();
  const guard = permit();
  const offer = prepareReadHop(ring, address, slot, sessionId, guard);
  if (!offer) throw Error("missing offer");
  const accepted = acceptReadHop(ring, address, offer.header);
  if (!accepted) throw Error("missing admission");
  const ready = {
    kind: "ready" as const,
    digest: `sha256:${"a".repeat(64)}`,
    launchId: randomUUID(),
    placementId: randomUUID(),
    readConnectionId: randomUUID(),
  };
  const route = {
    ready,
    epoch: "old",
    connectionId: randomUUID(),
    consentRevision: 1,
    machineId: randomUUID(),
  };
  const key = randomUUID();
  const check = vi.fn(async () => true);
  const result = {
    kind: "result" as const,
    method: "readLocalGoal" as const,
    observation: { state: "absent" as const },
    revision: randomUUID(),
    requestId: slot.requestId,
    treeId: randomUUID(),
    turnId: null,
    launchId: ready.launchId,
    placementId: ready.placementId,
    readConnectionId: ready.readConnectionId,
  };
  const dispatch = vi.fn(async () => ({ result, check }));
  const close = vi.fn();
  const open = vi.fn(async () => ({ route, dispatch, close }));
  return {
    ring,
    address,
    slot,
    sessionId,
    guard,
    offer,
    accepted,
    route,
    key,
    check,
    result,
    dispatch,
    open,
    close,
  };
}
it("binds the offer to one internal address, keyring and short deadline", () => {
  const f = fixture();
  expect(acceptReadHop(f.ring, `${f.address}/x`, f.offer.header)).toBeUndefined();
  expect(acceptReadHop(f.ring, f.address, `${f.offer.header}!`)).toBeUndefined();
  expect(
    acceptReadHop(createKeyring(randomBytes(32), []), f.address, f.offer.header),
  ).toBeUndefined();
  const now = Date.now();
  const spy = vi.spyOn(Date, "now").mockReturnValue(now + 5100);
  try {
    expect(acceptReadHop(f.ring, f.address, f.offer.header)).toBeUndefined();
  } finally {
    spy.mockRestore();
  }
});
it("exchanges one private route, result and revision check across loopback", async () => {
  const f = fixture();
  await pair(f, async (client, server, wire) => {
    const done = serveReadHop(server, f.accepted, f.open);
    const handle = await f.offer.connect(client);
    expect(handle?.route).toEqual(f.route);
    if (!handle) throw Error("no route");
    const answer = await handle.dispatch(f.key);
    expect(answer?.result).toEqual(f.result);
    expect(await handle.dispatch(f.key)).toBeUndefined();
    expect(await answer?.check()).toBe(true);
    expect(await answer?.check()).toBe(false);
    await done;
    expect(f.open).toHaveBeenCalledWith(f.slot, f.sessionId, expect.anything());
    expect(f.dispatch).toHaveBeenCalledWith(f.key);
    expect(f.check).toHaveBeenCalledOnce();
    expect(f.close).toHaveBeenCalledOnce();
    expect(wire).toHaveLength(7);
    for (const value of [
      f.slot.orgId,
      f.slot.deviceId,
      f.slot.ownerStamp,
      f.sessionId,
      f.key,
      f.result.revision,
      "absent",
    ]) {
      expect(Buffer.concat(wire).includes(value)).toBe(false);
      expect(f.offer.header).not.toContain(value);
    }
  });
});

it("rejects replaying a captured opening on a new challenge", async () => {
  const f = fixture();
  const opening = await pair(f, async (client, server, wire) => {
    const done = serveReadHop(server, f.accepted, f.open);
    const handle = await f.offer.connect(client);
    if (!handle) throw Error("missing route");
    handle.close();
    await done;
    return wire[1];
  });
  if (!opening) throw Error("missing opening");
  await pair(f, async (client, server) => {
    const done = serveReadHop(server, f.accepted, f.open);
    await once(client, "message");
    client.send(opening);
    await done;
  });
  expect(f.open).toHaveBeenCalledOnce();
  expect(f.dispatch).not.toHaveBeenCalled();
});
it.each(["text", "large", "duplicate"])("rejects %s input before dispatch", async (kind) => {
  const f = fixture();
  await pair(f, async (client, server, wire) => {
    const done = serveReadHop(server, f.accepted, f.open);
    const h = await f.offer.connect(client);
    if (!h || !wire[1]) throw Error("missing registration");
    client.send(kind === "text" ? "{}" : kind === "large" ? Buffer.alloc(51000) : wire[1]);
    await done;
    expect(f.dispatch).not.toHaveBeenCalled();
    expect(f.close).toHaveBeenCalledOnce();
  });
});
it("does not release a mismatched result", async () => {
  const f = fixture();
  f.result.requestId = randomUUID();
  await pair(f, async (client, server) => {
    const done = serveReadHop(server, f.accepted, f.open);
    const h = await f.offer.connect(client);
    expect(await h?.dispatch(f.key)).toBeUndefined();
    await done;
    expect(f.dispatch).toHaveBeenCalledOnce();
    expect(f.check).not.toHaveBeenCalled();
  });
});
it("closes on a withdrawn caller before forwarding the permit", async () => {
  const f = fixture();
  await pair(f, async (client, server) => {
    const done = serveReadHop(server, f.accepted, f.open);
    const h = await f.offer.connect(client);
    if (!h) throw Error("missing route");
    f.guard.confirm = async () => false;
    expect(await h.dispatch(f.key)).toBeUndefined();
    await done;
    expect(f.dispatch).not.toHaveBeenCalled();
  });
});

it.each(["acp", "claude", "codex"] as const)(
  "returns the exact %s catalog separate from the goal",
  async (source) => {
    const f = fixture();
    const slot = { ...f.slot, method: "readLocalCommands" as const };
    const offer = prepareReadHop(f.ring, f.address, slot, f.sessionId, f.guard);
    const accepted = acceptReadHop(f.ring, f.address, offer?.header);
    if (!offer || !accepted) throw Error("missing offer");
    const hint = "private command usage";
    const observation =
      source === "codex"
        ? { state: "reported" as const, source, controls: ["goal.read"] as const }
        : {
            state: "reported" as const,
            source,
            commands: [{ name: "project:note", hint, acceptsInput: true }],
          };
    const result = { ...f.result, method: slot.method, observation };
    await pair(f, async (client, server, wire) => {
      const done = serveReadHop(server, accepted, async () => ({
        route: f.route,
        close: f.close,
        dispatch: async () => ({ result, check: f.check }),
      }));
      const handle = await offer.connect(client);
      const reply = await handle?.dispatch(f.key);
      expect(reply?.result.observation).toEqual(observation);
      expect(await reply?.check()).toBe(true);
      await done;
      expect(Buffer.concat(wire).includes(hint)).toBe(false);
    });
  },
);

it("delivers unknown without granting a revision check", async () => {
  const f = fixture();
  const result = { ...f.result, revision: null, observation: { state: "unknown" as const } };
  await pair(f, async (client, server) => {
    const done = serveReadHop(server, f.accepted, async () => ({
      route: f.route,
      close: f.close,
      dispatch: async () => ({ result, check: f.check }),
    }));
    const handle = await f.offer.connect(client);
    const reply = await handle?.dispatch(f.key);
    expect(reply?.result).toEqual(result);
    expect(await reply?.check()).toBe(false);
    await done;
    expect(f.check).not.toHaveBeenCalled();
  });
});

it("does not issue an offer on expiry or exhausted transit allowance", () => {
  const f = fixture();
  for (const ms of [NaN, 100, 0, -1, 2.5]) {
    f.guard.remaining = () => ms;
    expect(prepareReadHop(f.ring, f.address, f.slot, f.sessionId, f.guard)).toBeUndefined();
  }
  f.guard.remaining = () => 5000;
  expect(
    prepareReadHop(f.ring, f.address, { ...f.slot, expiresAt: Date.now() }, f.sessionId, f.guard),
  ).toBeUndefined();
});

it("drops an in-flight result on cancellation without sending a cancellation frame", async () => {
  const f = fixture();
  await pair(f, async (client, server, wire) => {
    const done = serveReadHop(server, f.accepted, async () => ({
      route: f.route,
      close: f.close,
      async dispatch() {
        f.guard.control.abort();
        return { result: f.result, check: f.check };
      },
    }));
    const h = await f.offer.connect(client);
    if (!h) throw Error("missing route");
    expect(await h.dispatch(f.key)).toBeUndefined();
    await done;
    expect(wire).toHaveLength(4);
    expect(f.check).not.toHaveBeenCalled();
  });
});

it.each([50, 500])(
  "preserves a caller transit requirement of %i ms and the gateway floor",
  async (transitMs) => {
    const f = fixture();
    f.guard.transitMs = transitMs;
    const offer = prepareReadHop(f.ring, f.address, f.slot, f.sessionId, f.guard);
    const admission = acceptReadHop(f.ring, f.address, offer?.header);
    if (!offer || !admission) throw Error("missing admission");
    await pair(f, async (client, server) => {
      const done = serveReadHop(server, admission, f.open);
      const h = await offer.connect(client);
      h?.close();
      await done;
      expect(f.open).toHaveBeenCalledWith(
        f.slot,
        f.sessionId,
        expect.objectContaining({ transitMs: Math.max(100, transitMs) }),
      );
    });
  },
);

it("cannot forward a short budget that would exhaust the device transit bound", async () => {
  const f = fixture();
  f.guard.transitMs = 500;
  let left = 5000;
  f.guard.remaining = () => left;
  const offer = prepareReadHop(f.ring, f.address, f.slot, f.sessionId, f.guard);
  const admission = acceptReadHop(f.ring, f.address, offer?.header);
  if (!offer || !admission) throw Error("missing admission");
  await pair(f, async (client, server) => {
    const done = serveReadHop(server, admission, f.open);
    const h = await offer.connect(client);
    if (!h) throw Error("missing route");
    left = 300;
    expect(await h.dispatch(f.key)).toBeUndefined();
    await done;
    expect(f.dispatch).not.toHaveBeenCalled();
  });
});

it("refuses invalid device transit bounds before creating the offer", () => {
  const f = fixture();
  for (const transitMs of [0, -1, 0.5, NaN, Infinity, 5000, 5001]) {
    f.guard.transitMs = transitMs;
    expect(prepareReadHop(f.ring, f.address, f.slot, f.sessionId, f.guard)).toBeUndefined();
  }
});
