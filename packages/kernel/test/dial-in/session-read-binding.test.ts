import { randomUUID } from "node:crypto";
import type { LocalSessionReadRequest } from "@capybara-hq/plugin-sdk";
import { expect, it, vi } from "vitest";
import { captureSessionReadOffer } from "../../src/dial-in/gateway/session-read-binding.js";
import { restartSocket } from "./restart-binding-fixture.js";
import { permit, sessionEcho, sessionRequest } from "./session-read-request.js";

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

function pendingFrame<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { resolve, promise };
}

function connected() {
  const s = offer();
  const lane = s.bind?.(s.ready);
  lane?.register(registration());
  const snapshot = lane?.snapshot();
  if (!lane || !snapshot) throw Error("No session");
  const req = sessionRequest(snapshot.ready, s.conn.identity);
  const access = permit();
  const first = pendingFrame<LocalSessionReadRequest>();
  const second = pendingFrame<LocalSessionReadRequest>();
  const sent = vi.fn((text: string) => {
    const { body } = JSON.parse(text);
    if (body.kind === "read") first.resolve(body);
    else second.resolve(body);
  });
  s.conn.socket.send = sent;
  const result = {
    ...sessionEcho(req),
    kind: "result",
    observation: { state: "reported", source: "codex", controls: ["goal.read"] },
  } as const;
  return { ...s, lane, snapshot, req, access, first, second, sent, result };
}

it("binds one private read and one revision check to the same deadline, even if the caller mutates its input", async () => {
  const s = connected();
  const input = { ...s.req };
  const read = s.snapshot.read(input, s.access);
  Object.assign(input, { conversationId: randomUUID() });
  const first = await s.first.promise;
  expect(first).toEqual({ ...s.req, remainingMs: expect.any(Number) });
  expect(first.remainingMs).toBeLessThanOrEqual(4950);
  expect(s.lane.receive(s.result)).toBe(true);
  const reply = await read;
  expect(reply?.result).toEqual(s.result);
  if (!reply) throw Error("No response");
  const check = reply.check();
  expect(await reply.check()).toBe(false);
  const second = await s.second.promise;
  expect(second).toEqual({
    ...first,
    kind: "check",
    revision: s.result.revision,
    remainingMs: expect.any(Number),
  });
  expect(second.remainingMs).toBeLessThanOrEqual(first.remainingMs);
  expect(
    s.lane.receive({
      ...sessionEcho(s.req),
      kind: "checked",
      revision: s.result.revision,
      current: true,
    }),
  ).toBe(true);
  expect(await check).toBe(true);
  expect(await s.snapshot.read(s.req, s.access)).toBeUndefined();
  expect(s.sent).toHaveBeenCalledTimes(2);
});

it("drops a late result after cancellation without consuming another session's reply", async () => {
  const s = connected();
  const read = s.snapshot.read(s.req, s.access);
  await s.first.promise;
  s.access.control.abort();
  expect(await read).toBeUndefined();
  expect(s.lane.receive(s.result)).toBe(true);
  expect(s.lane.receive(s.result)).toBe(false);
  expect(s.sent).toHaveBeenCalledOnce();
});

it.each([
  "accountId",
  "orgId",
  "deviceId",
  "launchId",
  "placementId",
  "readConnectionId",
  "digest",
] as const)("rejects changed %s before sending", async (key) => {
  const s = connected();
  expect(
    await s.snapshot.read(
      { ...s.req, [key]: key === "digest" ? `sha256:${"b".repeat(64)}` : randomUUID() },
      s.access,
    ),
  ).toBeUndefined();
  expect(s.sent).not.toHaveBeenCalled();
});

it.each([
  "abort",
  "socket",
  "lease",
  "replacement",
  "wrong turn",
  "wrong source",
  "revoked",
] as const)("invalidates an outstanding read on %s", async (fault) => {
  const s = connected();
  const read = s.snapshot.read(s.req, s.access);
  await s.first.promise;
  switch (fault) {
    case "abort":
      s.access.control.abort();
      break;
    case "socket":
      s.conn.ended.abort();
      break;
    case "lease":
      s.lease.abort();
      break;
    case "replacement":
      s.lane.register(registration());
      break;
    case "wrong turn":
      expect(s.lane.receive({ ...s.result, turnId: randomUUID() })).toBe(false);
      break;
    case "wrong source":
      expect(
        s.lane.receive({
          ...s.result,
          observation: { state: "reported", source: "claude", commands: [] },
        }),
      ).toBe(false);
      break;
    case "revoked":
      s.access.check = () => false;
      s.lane.receive(s.result);
      break;
  }
  expect(await read).toBeUndefined();
  expect(s.sent).toHaveBeenCalledOnce();
});

it("will not wait for busy trees or enqueue a fifth request", async () => {
  const s = connected();
  const work = Array.from({ length: 4 }, () =>
    s.snapshot.read(sessionRequest(s.snapshot.ready, s.conn.identity), s.access),
  );
  await s.first.promise;
  expect(await s.snapshot.read(s.req, s.access)).toBeUndefined();
  s.access.control.abort();
  expect(await Promise.all(work)).toEqual([undefined, undefined, undefined, undefined]);
  expect(s.sent.mock.calls.length).toBeLessThanOrEqual(4);
});

it("includes authority waits in the budget and drops a late permit", async () => {
  vi.useFakeTimers();
  try {
    const s = connected();
    const pending = pendingFrame<boolean>();
    s.access.confirm = () => pending.promise;
    const read = s.snapshot.read(s.req, s.access);
    await vi.advanceTimersByTimeAsync(5001);
    expect(await read).toBeUndefined();
    pending.resolve(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(s.sent).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

it("does not write if the last synchronous permission check cancels the request", async () => {
  const reference = connected();
  const count = vi.fn(() => true);
  reference.access.check = count;
  const first = reference.snapshot.read(reference.req, reference.access);
  await reference.first.promise;
  const last = count.mock.calls.length;
  reference.access.control.abort();
  await first;
  const s = connected();
  let calls = 0;
  s.access.check = () => {
    if (++calls === last) s.access.control.abort();
    return true;
  };
  expect(await s.snapshot.read(s.req, s.access)).toBeUndefined();
  expect(calls).toBe(last);
  expect(s.sent).not.toHaveBeenCalled();
});

it("refuses another request on the same tree even when three slots are free", async () => {
  const s = connected();
  const first = s.snapshot.read(s.req, s.access);
  await s.first.promise;
  expect(await s.snapshot.read({ ...s.req, requestId: randomUUID() }, permit())).toBeUndefined();
  expect(s.sent).toHaveBeenCalledOnce();
  s.access.control.abort();
  await first;
});

it("does not publish a stale check or allow a second check after a revision mismatch", async () => {
  const s = connected();
  const read = s.snapshot.read(s.req, s.access);
  await s.first.promise;
  expect(s.lane.receive(s.result)).toBe(true);
  const answer = await read;
  if (!answer) throw Error("Missing result");
  const current = answer.check();
  await s.second.promise;
  expect(s.lane.receive({ ...sessionEcho(s.req), kind: "checked", current: true })).toBe(false);
  expect(await current).toBe(false);
  expect(await answer.check()).toBe(false);
  expect(s.sent).toHaveBeenCalledTimes(2);
});

it("never sends through backpressure or with an exhausted transit budget", async () => {
  const s = connected();
  s.conn.socket.bufferedAmount = 1;
  expect(await s.snapshot.read(s.req, s.access)).toBeUndefined();
  s.conn.socket.bufferedAmount = 0;
  expect(
    await s.snapshot.read({ ...s.req, requestId: randomUUID(), remainingMs: 49 }, s.access),
  ).toBeUndefined();
  expect(s.sent).not.toHaveBeenCalled();
});

it("keeps the original deadline while the provider processes a read", async () => {
  vi.useFakeTimers();
  try {
    const s = connected();
    const read = s.snapshot.read(s.req, s.access);
    await s.first.promise;
    expect(s.lane.receive(s.result)).toBe(true);
    const result = await read;
    await vi.advanceTimersByTimeAsync(4999);
    expect(await result?.check()).toBe(false);
    expect(s.sent).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
});

it("charges a projection pause to the read and the last check", async () => {
  const s = connected();
  let parent = 300;
  const read = s.snapshot.read(s.req, { ...s.access, remaining: () => parent });
  const first = await s.first.promise;
  s.lane.receive(s.result);
  const reply = await read;
  expect(first.remainingMs).toBeLessThanOrEqual(250);
  parent = s.access.transitMs;
  expect(await reply?.check()).toBe(false);
  expect(s.sent).toHaveBeenCalledTimes(1);
});
