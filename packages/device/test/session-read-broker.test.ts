import { Socket } from "node:net";
import {
  LOCAL_SESSION_READ_MAX_FRAME_BYTES as cap,
  decodeLocalSessionReadRequestFrame,
  type LocalSessionReadReady,
} from "@capybara-hq/plugin-sdk";
import { afterEach, expect, it, vi } from "vitest";
import { LocalSessionReadBroker } from "../src/services/session-read-broker.js";
import {
  checked,
  digest,
  frame,
  id,
  launch,
  read,
  result,
  revision,
} from "./session-read-fixture.js";

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const close of cleanup.splice(0)) close();
});
function setup() {
  const broker = new LocalSessionReadBroker(digest);
  const attach = (launchId = launch.launchId) => {
    const socket = new Socket();
    const writes: Uint8Array[] = [];
    const send = vi.spyOn(socket, "write").mockImplementation((chunk) => {
      writes.push(Buffer.from(chunk as Uint8Array));
      return true;
    });
    const isCurrent = vi.fn(() => true);
    const detach = broker.attachService({
      socket,
      placementId: launch.placementId,
      digest,
      launchId,
      isCurrent,
    });
    cleanup.push(detach);
    const last = () => {
      const msg = decodeLocalSessionReadRequestFrame(writes.at(-1) ?? new Uint8Array(), cap);
      if (msg?.kind !== "ready") throw Error("Missing challenge");
      return msg;
    };
    const data = (bytes: Uint8Array) => socket.emit("data", Buffer.from(bytes));
    return { socket, detach, send, last, data, isCurrent };
  };
  const connect = (maxBytes = cap) => {
    const controller = new AbortController();
    const register = vi.fn((_ready: LocalSessionReadReady) => true);
    const current = vi.fn(() => true);
    const link = broker.connect({
      signal: controller.signal,
      current,
      register,
      maxBytes,
      transitMs: 10,
    });
    cleanup.push(link.close);
    return { link, current, register, controller };
  };
  return { attach, connect };
}

it("joins in either order and waits for the exact echo before exposing a service", async () => {
  const h = setup();
  const a = h.connect();
  const s = h.attach();
  const r = s.last();
  expect(a.register).not.toHaveBeenCalled();
  const req = { ...read(), readConnectionId: r.readConnectionId };
  const signal = new AbortController().signal;
  expect(await a.link.request(req, signal)).toBeUndefined();
  s.data(frame(r));
  expect(a.register).toHaveBeenCalledExactlyOnceWith(r);
  const p = a.link.request(req, signal);
  s.data(frame({ ...result(), readConnectionId: r.readConnectionId }));
  expect((await p)?.reply).toMatchObject({ revision });
  const t = h.attach(id(9));
  s.detach();
  expect(s.socket.destroyed).toBe(true);
  expect(t.last().launchId).toBe(id(9));
  t.data(frame(t.last()));
  expect(a.register).toHaveBeenCalledTimes(2);
  expect(await a.link.request({ ...req, kind: "check", revision }, signal)).toBeUndefined();
  expect(t.send).toHaveBeenCalledOnce();
});

it.each([1, 9])(
  "preserves framing across reconnect with %i bytes of an obsolete result",
  async (n) => {
    const h = setup();
    const s = h.attach();
    expect(s.send).not.toHaveBeenCalled();
    const a = h.connect();
    const first = s.last();
    s.data(frame(first));
    const signal = new AbortController().signal;
    const pending = a.link.request({ ...read(), readConnectionId: first.readConnectionId }, signal);
    const stale = frame({ ...result(), readConnectionId: first.readConnectionId });
    s.data(stale.subarray(0, n));
    const b = h.connect();
    expect(await pending).toBeUndefined();
    a.controller.abort();
    a.link.close();
    const next = s.last();
    expect(next.readConnectionId).not.toBe(first.readConnectionId);
    expect(next.launchId).toBe(first.launchId);
    s.data(Buffer.concat([stale.subarray(n), frame(next)]));
    expect(b.register).toHaveBeenCalledExactlyOnceWith(next);
    const req = { ...read(), readConnectionId: next.readConnectionId };
    expect(await a.link.request(req, signal)).toBeUndefined();
    const p = b.link.request(req, signal);
    s.data(frame({ ...result(), readConnectionId: next.readConnectionId }));
    expect((await p)?.reply).toMatchObject({ revision });
  },
);

it.each(["owner", "dispatch", "socket", "abort"] as const)(
  "drops a pending read on loss of %s",
  async (loss) => {
    const h = setup();
    const s = h.attach();
    const a = h.connect();
    const r = s.last();
    s.data(frame(r));
    const p = a.link.request(
      { ...read(), readConnectionId: r.readConnectionId },
      new AbortController().signal,
    );
    if (loss === "owner") s.isCurrent.mockReturnValue(false);
    if (loss === "dispatch") a.current.mockReturnValue(false);
    if (loss === "socket") s.socket.emit("end");
    if (loss === "abort") a.controller.abort();
    s.data(frame({ ...result(), readConnectionId: r.readConnectionId }));
    expect(await p).toBeUndefined();
  },
);

it.each(["mismatch", "partial", "write", "registration", "limit"] as const)(
  "fails closed on %s without retries",
  async (reason) => {
    const h = setup();
    const s = h.attach();
    if (reason === "write") s.send.mockReturnValueOnce(false);
    const a = h.connect(reason === "limit" ? 12 : cap);
    if (reason === "registration") a.register.mockReturnValueOnce(false);
    if (reason === "partial") s.data(new Uint8Array(4));
    if (reason === "mismatch") s.data(frame({ ...s.last(), readConnectionId: id(29) }));
    if (reason === "registration") s.data(frame(s.last()));
    expect(s.socket.destroyed).toBe(true);
    expect(s.send.mock.calls.length).toBeLessThanOrEqual(1);
    expect(a.register).toHaveBeenCalledTimes(reason === "registration" ? 1 : 0);
  },
);

it("does not expose a result when the connection is replaced during delivery", async () => {
  const h = setup();
  const s = h.attach();
  const a = h.connect();
  const r = s.last();
  s.data(frame(r));
  const pending = a.link.request(
    { ...read(), readConnectionId: r.readConnectionId },
    new AbortController().signal,
  );
  s.data(frame({ ...result(), readConnectionId: r.readConnectionId }));
  h.connect();
  expect(await pending).toBeUndefined();
});

it("keeps the launch when an obsolete handshake arrives after a disconnect", () => {
  const h = setup();
  const s = h.attach();
  const a = h.connect();
  const r = s.last();
  a.controller.abort();
  s.data(frame(r));
  expect(a.register).not.toHaveBeenCalled();
  const b = h.connect();
  s.data(frame(s.last()));
  expect(b.register).toHaveBeenCalledOnce();
});

it("does not append a second frame to a blocked socket", () => {
  const h = setup();
  const s = h.attach();
  Object.defineProperty(s.socket, "writableLength", { value: 1 });
  h.connect();
  expect(s.send).not.toHaveBeenCalled();
  expect(s.socket.destroyed).toBe(true);
});

it("accepts four superseded replies and the new echo in one socket event", async () => {
  const h = setup();
  const s = h.attach();
  const a = h.connect();
  const first = s.last();
  s.data(frame(first));
  const requests = Array.from({ length: 4 }, (_, i) =>
    a.link.request({ ...read(i), readConnectionId: first.readConnectionId }, a.controller.signal),
  );
  const b = h.connect();
  const next = s.last();
  const replies = Array.from({ length: 4 }, (_, i) =>
    frame({ ...result(i), readConnectionId: first.readConnectionId }),
  );
  s.data(Buffer.concat([...replies, frame(next)]));
  expect(await Promise.all(requests)).toEqual([undefined, undefined, undefined, undefined]);
  expect(b.register).toHaveBeenCalledExactlyOnceWith(next);
  expect(s.socket.destroyed).toBe(false);
});

it("charges the final dispatch check to the original read deadline", async () => {
  vi.useFakeTimers();
  try {
    const h = setup();
    const s = h.attach();
    const a = h.connect();
    const r = s.last();
    s.data(frame(r));
    const p = a.link.request(
      { ...read(), readConnectionId: r.readConnectionId },
      a.controller.signal,
    );
    s.data(frame({ ...result(), readConnectionId: r.readConnectionId }));
    a.current.mockImplementationOnce(() => {
      vi.advanceTimersByTime(5001);
      return true;
    });
    expect(await p).toBeUndefined();
  } finally {
    vi.useRealTimers();
  }
});

it.each([0, 2, 8])(
  "preserves a previous result through two handovers and a smaller limit (%i bytes)",
  async (n) => {
    const h = setup();
    const s = h.attach();
    const a = h.connect();
    const first = s.last();
    s.data(frame(first));
    const p = a.link.request(
      { ...read(), readConnectionId: first.readConnectionId },
      a.controller.signal,
    );
    const old = frame({ ...result(), readConnectionId: first.readConnectionId });
    s.data(old.subarray(0, n));
    h.connect();
    const middle = s.last();
    const b = h.connect(frame(first).byteLength);
    const last = s.last();
    expect(old.length).toBeGreaterThan(frame(last).length);
    s.data(Buffer.concat([old.subarray(n), frame(middle), frame(last)]));
    expect(await p).toBeUndefined();
    expect(b.register).toHaveBeenCalledExactlyOnceWith(last);
  },
);

it("keeps the transport receiver when callbacks live on its prototype", () => {
  const broker = new LocalSessionReadBroker(digest);
  class Link {
    maxBytes = cap;
    transitMs = 10;
    signal = new AbortController().signal;
    registered = false;
    current() {
      return !this.signal.aborted;
    }
    register() {
      this.registered = true;
      return true;
    }
  }
  const link = new Link();
  const conn = broker.connect(link);
  cleanup.push(conn.close);
  const socket = new Socket();
  const send = vi.spyOn(socket, "write").mockReturnValue(true);
  cleanup.push(
    broker.attachService({
      socket,
      placementId: launch.placementId,
      digest,
      launchId: launch.launchId,
      isCurrent: () => true,
    }),
  );
  const msg = decodeLocalSessionReadRequestFrame(send.mock.calls[0]?.[0] as Uint8Array, cap);
  if (msg?.kind !== "ready") throw Error("No handshake");
  socket.emit("data", frame(msg));
  expect(link.registered).toBe(true);
});

it("does not send while a previous write still needs drain", () => {
  const h = setup();
  const s = h.attach();
  Object.defineProperty(s.socket, "writableNeedDrain", { value: true });
  h.connect();
  expect(s.send).not.toHaveBeenCalled();
  expect(s.socket.destroyed).toBe(true);
});

it("drops the original owner's final check when that read is cancelled during delivery", async () => {
  const h = setup();
  const s = h.attach();
  const a = h.connect();
  const r = s.last();
  s.data(frame(r));
  const owner = new AbortController();
  const req = { ...read(), readConnectionId: r.readConnectionId };
  const p = a.link.request(req, owner.signal);
  s.data(frame({ ...result(), readConnectionId: r.readConnectionId }));
  expect((await p)?.reply).toMatchObject({ revision });
  const q = a.link.request({ ...req, kind: "check", revision }, a.controller.signal);
  s.data(frame({ ...checked, readConnectionId: r.readConnectionId }));
  owner.abort();
  expect(await q).toBeUndefined();
});

it("does not tear down a successor when registration replaces its connection", () => {
  const h = setup();
  const s = h.attach();
  const a = h.connect();
  const pending: ReturnType<typeof h.connect>[] = [];
  a.register.mockImplementationOnce(() => {
    pending.push(h.connect());
    return false;
  });
  s.data(frame(s.last()));
  const next = s.last();
  s.data(frame(next));
  expect(pending[0]?.register).toHaveBeenCalledExactlyOnceWith(next);
  expect(s.socket.destroyed).toBe(false);
});

it("never borrows a superseded cap for an oversized current frame", () => {
  const h = setup();
  const s = h.attach();
  h.connect();
  const first = s.last();
  s.data(frame(first));
  const b = h.connect(frame(first).byteLength);
  const next = s.last();
  const challenge = frame(next);
  const padded = Buffer.concat([challenge, Buffer.from(" ")]);
  padded.writeUInt32BE(padded.length - 4);
  s.data(padded);
  expect(b.register).not.toHaveBeenCalled();
  expect(s.socket.destroyed).toBe(true);
});

it("discards a cancelled read and all four following replies across a reconnect", async () => {
  const h = setup();
  const s = h.attach();
  const a = h.connect();
  const r = s.last();
  s.data(frame(r));
  const cancelled = new AbortController();
  const first = a.link.request(
    { ...read(), readConnectionId: r.readConnectionId },
    cancelled.signal,
  );
  cancelled.abort();
  expect(await first).toBeUndefined();
  const active = [1, 2, 3, 4].map((i) =>
    a.link.request({ ...read(i), readConnectionId: r.readConnectionId }, a.controller.signal),
  );
  expect(s.send).toHaveBeenCalledTimes(6);
  const b = h.connect();
  const next = s.last();
  s.data(frame(next));
  for (const i of [0, 1, 2, 3, 4])
    s.data(frame({ ...result(i), readConnectionId: r.readConnectionId }));
  expect(await Promise.all(active)).toEqual([undefined, undefined, undefined, undefined]);
  expect(s.socket.destroyed).toBe(false);
  const p = b.link.request(
    { ...read(), readConnectionId: next.readConnectionId },
    b.controller.signal,
  );
  s.data(frame({ ...result(), readConnectionId: next.readConnectionId }));
  expect((await p)?.reply).toMatchObject({ revision });
});
