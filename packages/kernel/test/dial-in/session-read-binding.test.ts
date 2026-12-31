import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { captureSessionReadOffer } from "../../src/dial-in/gateway/session-read-binding.js";
import { restartSocket } from "./restart-binding-fixture.js";

function registration() {
  return {
    kind: "ready" as const,
    placementId: randomUUID(),
    launchId: randomUUID(),
    readConnectionId: randomUUID(),
    digest: `sha256:${"a".repeat(64)}`,
  };
}
function offer() {
  const s = restartSocket();
  s.features.splice(1, 1, "localSessionReadV1");
  const bind = captureSessionReadOffer(s.conn, s.hello);
  s.start();
  const ready = { ...s.ready, localSessionReadV1: true as const };
  return { ...s, ready, bind };
}
it("requires the original session read offer and exact ready echo", () => {
  const s = offer();
  s.features.pop();
  expect(captureSessionReadOffer(s.conn, s.hello)).toBeUndefined();
  expect(s.bind?.(s.start())).toBeUndefined();
  expect(s.bind?.({ ...s.ready, connectionId: randomUUID() })).toBeUndefined();
  expect(s.bind?.({ ...s.ready, machineId: randomUUID() })).toBeUndefined();
  expect(s.bind?.(s.ready)).toBeDefined();
});
it("pins a fresh supervisor registration and retires a replay", async () => {
  const s = offer();
  const lane = s.bind?.(s.ready);
  const a = registration();
  lane?.register(a);
  const first = lane?.snapshot();
  expect(first?.ready).toEqual(a);
  expect(first?.ready).not.toBe(a);
  expect(await first?.current()).toBe(true);
  lane?.register(registration());
  expect(await first?.current()).toBe(false);
  const next = lane?.snapshot();
  expect(await next?.current()).toBe(true);
  lane?.register(a);
  expect(await next?.current()).toBe(false);
  expect(lane?.snapshot()).toBeUndefined();
});
it("rechecks the original socket and registration after awaiting the lease", async () => {
  const s = offer();
  const lane = s.bind?.(s.ready);
  lane?.register(registration());
  const snapshot = lane?.snapshot();
  expect(await snapshot?.current()).toBe(true);
  s.conn.ownsLease = async () => {
    lane?.register(registration());
    return true;
  };
  expect(await snapshot?.current()).toBe(false);
  s.conn.ownsLease = async () => {
    s.lease.abort();
    return true;
  };
  expect(await lane?.snapshot()?.current()).toBe(false);
  expect(lane?.snapshot()).toBeUndefined();
});

it("pins consent and connection before normalization, independent of readConnectionId", () => {
  const s = offer();
  const body = s.hello.body as { consent: { revision: number } };
  body.consent.revision++;
  const lane = s.bind?.(s.ready);
  const r = registration();
  lane?.register(r);
  expect(lane?.snapshot()).toMatchObject({
    ready: r,
    connectionId: s.ready.connectionId,
    consentRevision: 1,
    epoch: "epoch-1",
  });
  expect(s.bind?.(s.ready)).toBeUndefined();
});

it("retires only the private lane on a failed lease check", async () => {
  const s = offer();
  const lane = s.bind?.(s.ready);
  lane?.register(registration());
  const hint = lane?.snapshot();
  s.conn.ownsLease = async () => false;
  expect(await hint?.current()).toBe(false);
  s.conn.ownsLease = async () => true;
  expect(await hint?.current()).toBe(false);
  expect(lane?.snapshot()).toBeUndefined();
  expect(s.conn.ended.signal.aborted).toBe(false);
});

it.each(["launchId", "readConnectionId"] as const)(
  "retires reused %s even on a different placement",
  (key) => {
    const s = offer();
    const lane = s.bind?.(s.ready);
    const old = registration();
    lane?.register(old);
    lane?.register({ ...registration(), [key]: old[key] });
    expect(lane?.snapshot()).toBeUndefined();
  },
);

it("bounds registration history without evicting replay protection", () => {
  const s = offer();
  const lane = s.bind?.(s.ready);
  for (let n = 0; n < 64; n++) lane?.register(registration());
  expect(lane?.snapshot()).toBeDefined();
  lane?.register(registration());
  expect(lane?.snapshot()).toBeUndefined();
});

type Fixture = ReturnType<typeof offer>;
it.each([
  [
    "socket",
    (s: Fixture) => {
      s.conn.socket = { ...s.conn.socket };
    },
  ],
  [
    "lease",
    (s: Fixture) => {
      s.conn.lease = { lost: new AbortController().signal };
    },
  ],
  [
    "epoch",
    (s: Fixture) => {
      s.conn.helloEpoch = "replacement";
    },
  ],
  [
    "machine",
    (s: Fixture) => {
      s.conn.identity.machineId = randomUUID();
    },
  ],
  [
    "provider",
    (s: Fixture) => {
      s.conn.accepted.plugin = "other";
    },
  ],
  [
    "run",
    (s: Fixture) => {
      s.conn.programRunId = randomUUID();
    },
  ],
  [
    "account",
    (s: Fixture) => {
      s.conn.identity.accountId = "another";
    },
  ],
  [
    "connection",
    (s: Fixture) => {
      s.conn.connectionId = randomUUID();
    },
  ],
  [
    "capacity",
    (s: Fixture) => {
      s.conn.gw.maxFrameBytes = () => 1024;
    },
  ],
] as const)("invalidates on a changed %s during shared lease verification", async (_, change) => {
  const s = offer();
  const lane = s.bind?.(s.ready);
  lane?.register(registration());
  const hint = lane?.snapshot();
  s.conn.ownsLease = async () => {
    change(s);
    return true;
  };
  expect(await hint?.current()).toBe(false);
  expect(lane?.snapshot()).toBeUndefined();
});
