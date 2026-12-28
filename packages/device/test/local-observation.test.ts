import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { Socket } from "node:net";
import {
  encodeLocalObservationKernelFrame as ask,
  decodeLocalObservationMachineFrame as decode,
  type LocalObservationMachineFrame,
  encodeLocalObservationMachineFrame as send,
} from "@capybara-hq/plugin-sdk";
import { expect, it, vi } from "vitest";
import { LocalObservationBroker } from "../src/services/local-observation.js";

const limit = 8192;
const digest = `sha256:${"a".repeat(64)}`;
const placementId = randomUUID();
const tree = randomUUID();
function packet(raw: Uint8Array) {
  const header = Buffer.alloc(4);
  header.writeUInt32BE(raw.byteLength);
  return Buffer.concat([header, raw]);
}
function fixture() {
  const broker = new LocalObservationBroker();
  const sent: LocalObservationMachineFrame[] = [];
  const trySend = vi.fn((raw: Uint8Array) => {
    sent.push(decode(raw, limit));
    return true;
  });
  const connect = (maxBytes = limit) => broker.connect({ maxBytes, trySend });
  function attach(isCurrent = () => true) {
    const writes: Buffer[] = [];
    const socket = Object.assign(new EventEmitter(), {
      writableNeedDrain: false,
      destroyed: false,
      write(b: Buffer) {
        writes.push(b);
        return !this.writableNeedDrain;
      },
      destroy() {
        this.destroyed = true;
      },
    });
    const release = broker.attachService({
      socket: socket as unknown as Socket,
      placementId,
      digest,
      isCurrent,
    });
    const echo = writes[0] ?? Buffer.alloc(0);
    const incoming = (...b: Uint8Array[]) => socket.emit("data", Buffer.concat(b));
    const register = () => incoming(echo);
    function ids() {
      const { generation, incarnation } = decode(echo.subarray(4), limit);
      return { generation, incarnation };
    }
    function challenge(challenge = randomUUID(), treeIds: string[] = [tree], index = 0, total = 1) {
      return ask({ type: "challenge", ...ids(), challenge, treeIds, index, total }, limit);
    }
    function report(
      challenge: string,
      seq = 1,
      treeIds: string[] = [tree],
      state: "running" | "idle" | "withdrawn" = "running",
    ) {
      return packet(
        send(
          {
            type: "report",
            ...ids(),
            challenge,
            seq,
            rows: treeIds.map((treeId) => ({ treeId, state })),
          },
          limit,
        ),
      );
    }
    return { writes, socket, release, echo, incoming, register, ids, challenge, report };
  }
  return { connect, attach, sent, trySend };
}

it("requires an exact framed echo and an authenticated connection in either order", () => {
  const { attach, connect, sent } = fixture();
  const a = attach();
  expect(a.echo.readUInt32BE()).toBe(71);
  for (const b of a.echo) a.incoming(Buffer.of(b));
  expect(sent).toEqual([]);
  const lane = connect();
  expect(sent).toEqual([{ type: "register", ...a.ids(), generation: 1, digest, placementId }]);
  const token = randomUUID();
  const request = a.challenge(token);
  lane.challenge(request);
  expect(a.writes[1]).toEqual(packet(request));
  a.incoming(a.report(token), a.report(token, 2, [tree], "withdrawn"), a.report(token, 1));
  expect(sent.map((f) => (f.type === "report" ? f.rows[0]?.state : f.type))).toEqual([
    "register",
    "running",
    "withdrawn",
  ]);
  a.release();
  a.release();
  expect(sent.at(-1)).toEqual({ type: "retire", ...a.ids() });
  expect(sent).toHaveLength(4);
  const b = attach();
  expect(b.ids().generation).toBe(2);
  expect(b.ids().incarnation).not.toBe(a.ids().incarnation);
  expect(sent).toHaveLength(4);
  b.register();
  expect(sent.at(-1)).toMatchObject(b.ids());
});

it("keeps a silent daemon passive and refuses a forged placement or digest", () => {
  const { attach, connect, sent } = fixture();
  const lane = connect();
  const a = attach();
  lane.challenge(a.challenge());
  expect(a.writes).toHaveLength(1);
  for (const change of [
    { digest: `sha256:${"b".repeat(64)}` },
    { placementId: randomUUID() },
    { incarnation: randomUUID() },
    { generation: 9 },
  ]) {
    const b = attach();
    b.incoming(
      packet(send({ type: "register", ...b.ids(), digest, placementId, ...change }, limit)),
    );
    b.register();
    expect(b.socket.destroyed).toBe(true);
  }
  expect(sent).toEqual([]);
});

it("checks the exact owner on replacement, ignores stale callbacks and retires on authority loss", () => {
  const { attach, connect, sent } = fixture();
  const lane = connect();
  const a = attach();
  a.register();
  let current = true;
  const b = attach(() => current);
  b.register();
  a.release();
  a.socket.emit("close");
  a.register();
  const c = attach(() => false);
  expect(c.writes).toHaveLength(0);
  lane.challenge(a.challenge());
  expect(b.writes).toHaveLength(1);
  const id = randomUUID();
  lane.challenge(b.challenge(id));
  current = false;
  b.incoming(b.report(id));
  expect(sent.map((f) => [f.generation, f.type])).toEqual([
    [1, "register"],
    [1, "retire"],
    [2, "register"],
    [2, "retire"],
  ]);
  expect(b.socket.destroyed).toBe(true);
});

it.each(["close", "end", "error"])("retires only the matching service on fd4 %s", (event) => {
  const { attach, connect, sent } = fixture();
  const lane = connect();
  const a = attach();
  a.register();
  a.socket.emit(event);
  lane.challenge(a.challenge());
  a.release();
  expect(a.writes).toHaveLength(1);
  expect(sent.map((f) => f.type)).toEqual(["register", "retire"]);
});

it("keeps the launch across reconnects but rejects stale callbacks, old fragments and old reports", () => {
  const { attach, connect, sent } = fixture();
  const a = attach();
  a.register();
  const first = connect();
  const one = randomUUID(),
    two = randomUUID(),
    three = randomUUID();
  first.challenge(a.challenge(one));
  first.close();
  a.incoming(a.report(one));
  const second = connect();
  first.close();
  first.challenge(a.challenge(two));
  a.incoming(a.report(one));
  second.challenge(a.challenge(two, [tree], 0, 2));
  second.challenge(a.challenge(two, [tree], 0, 2));
  second.challenge(a.challenge(two, [tree], 1, 2));
  a.incoming(a.report(one), a.report(two, 2), a.report(two, 1));
  second.challenge(a.challenge(three));
  second.challenge(a.challenge(two, [randomUUID()], 1, 2));
  a.incoming(a.report(two, 3), a.report(three));
  expect(a.writes).toHaveLength(4);
  expect(sent.map((f) => (f.type === "report" ? [f.challenge, f.seq] : f.type))).toEqual([
    "register",
    "register",
    [two, 2],
    [three, 1],
  ]);
});

it("checks the negotiated limit and delivered selection before forwarding any row", () => {
  const { attach, connect, sent } = fixture();
  const a = attach();
  a.register();
  const lane = connect(1024);
  const selection = Array.from({ length: 58 }, () => randomUUID());
  const id = randomUUID();
  lane.challenge(a.challenge(id, selection));
  expect(a.writes).toHaveLength(1);
  lane.challenge(a.challenge(id, selection.slice(0, 57)));
  a.incoming(
    a.report(id, 1, selection),
    a.report(id, 2, [...selection.slice(0, 1), tree]),
    a.report(id, 3, selection.slice(0, 57)),
  );
  expect(sent).toHaveLength(2);
  expect(sent.at(-1)).toMatchObject({ type: "report", seq: 3 });
});

it("charges malformed reports before decoding, bounds each challenge and recovers on rotation", () => {
  const { attach, connect, sent } = fixture();
  const a = attach();
  a.register();
  const lane = connect();
  const one = randomUUID(),
    two = randomUUID();
  lane.challenge(a.challenge(one));
  const invalid = a.report(one);
  invalid[invalid.length - 1] = 0;
  for (let n = 0; n < 8; n++) a.incoming(invalid);
  a.incoming(a.report(one, 9));
  expect(sent).toHaveLength(1);
  lane.challenge(a.challenge(two));
  a.incoming(a.report(two));
  expect(sent.at(-1)).toMatchObject({ challenge: two });
});

it("isolates invalid framing and truncated bodies from the next launch", () => {
  const { attach, connect, sent } = fixture();
  connect();
  for (const n of [0, 8193, 0xffffffff]) {
    const a = attach();
    a.register();
    const bad = Buffer.alloc(4);
    bad.writeUInt32BE(n);
    a.incoming(bad);
    expect(a.socket.destroyed).toBe(true);
  }
  const b = attach();
  b.incoming(b.echo.subarray(0, -1));
  b.socket.emit("end");
  const c = attach();
  c.register();
  expect(sent.at(-1)).toMatchObject(c.ids());
  expect(sent).toHaveLength(7);
});

it("drops blocked writes without draining, replaying, or promoting a stale report", () => {
  const { attach, connect, sent, trySend } = fixture();
  const a = attach();
  a.register();
  const lane = connect();
  const id = randomUUID();
  a.socket.writableNeedDrain = true;
  lane.challenge(a.challenge());
  a.socket.writableNeedDrain = false;
  lane.challenge(a.challenge(id));
  trySend.mockReturnValueOnce(false);
  a.incoming(a.report(id, 3), a.report(id, 2), a.report(id, 3), a.report(id, 4));
  expect(sent).toHaveLength(2);
  expect(sent.at(-1)).toMatchObject({ seq: 4 });
  expect(a.writes).toHaveLength(2);
});

it("forwards exactly the server-selected fragments in two opposite-order 512-tree windows", () => {
  const { attach, connect, sent } = fixture();
  const a = attach();
  a.register();
  const lane = connect();
  const trees = Array.from({ length: 1024 }, () => randomUUID());
  for (const start of [0, 512]) {
    const id = randomUUID();
    for (let index = 0; index < 8; index++) {
      const offset = start + 64 * index;
      const selection = trees.slice(offset, offset + 64);
      lane.challenge(a.challenge(id, selection, index, 8));
      a.incoming(a.report(id, index + 1, selection.reverse()));
    }
    a.incoming(a.report(id, 9, trees.slice(start, start + 1)));
  }
  const ids = sent.flatMap((f) => (f.type === "report" ? f.rows.map((row) => row.treeId) : []));
  expect(sent).toHaveLength(17);
  expect(new Set(ids)).toEqual(new Set(trees));
});

it("negotiates with an inherited duplex and retires when the fourth descriptor closes", async () => {
  const child = spawn(
    process.execPath,
    [
      "-e",
      `
const peer = new (require("node:net").Socket)({ fd: 4, readable: true, writable: true });
let read = 0;
peer.on("data", bytes => {
  read += bytes.length;
  peer.write(bytes);
  if (read === 75) peer.end();
});
`,
    ],
    { stdio: ["ignore", "ignore", "ignore", "ignore", "pipe"] },
  );
  const socket = child.stdio[4];
  if (!(socket instanceof Socket)) throw Error("Missing fixture fd");
  const exit = once(child, "exit");
  const broker = new LocalObservationBroker();
  const observed: string[] = [];
  broker.connect({
    maxBytes: limit,
    trySend(raw) {
      observed.push(decode(raw, limit).type);
      return true;
    },
  });
  const close = once(socket, "close");
  const release = broker.attachService({ socket, placementId, digest, isCurrent: () => true });
  try {
    await close;
    expect((await exit)[0]).toBe(0);
    expect(observed).toEqual(["register", "retire"]);
  } finally {
    release();
    child.kill();
  }
});

it("rejects delayed first fragments of a prior challenge even after reconnect", () => {
  const { attach, connect, sent } = fixture();
  const a = attach();
  a.register();
  const lane = connect();
  const old = randomUUID(),
    next = randomUUID();
  lane.challenge(a.challenge(old));
  lane.challenge(a.challenge(next));
  lane.challenge(a.challenge(old));
  a.incoming(a.report(old), a.report(next));
  const replacement = connect();
  replacement.challenge(a.challenge(next));
  a.incoming(a.report(next));
  lane.close();
  const fresh = randomUUID();
  replacement.challenge(a.challenge(fresh));
  a.incoming(a.report(fresh));
  expect(sent.flatMap((f) => (f.type === "report" ? [f.challenge] : []))).toEqual([next, fresh]);
});

it("does not accept reports after a service withdraws its registration", () => {
  const { attach, connect, sent } = fixture();
  const a = attach();
  a.register();
  const lane = connect();
  const id = randomUUID();
  lane.challenge(a.challenge(id));
  a.incoming(packet(send({ type: "retire", ...a.ids() }, limit)), a.report(id));
  expect(sent.map((f) => f.type)).toEqual(["register", "retire"]);
});

it("ignores transport exceptions, refuses unfit registrations and handles local overflow", () => {
  const { attach, connect, sent, trySend } = fixture();
  const a = attach();
  a.register();
  connect(70).challenge(a.challenge());
  trySend.mockImplementationOnce(() => {
    throw Error("closed");
  });
  connect().challenge(a.challenge());
  expect(a.writes).toHaveLength(1);
  expect(sent).toEqual([]);
  connect();
  a.incoming(Buffer.alloc(131073));
  expect(a.socket.destroyed).toBe(true);
  expect(sent.map((f) => f.type)).toEqual(["register", "retire"]);
  const b = attach();
  b.register();
  expect(sent.at(-1)).toMatchObject(b.ids());
});

it("never sends a challenge after the ownership proof is unavailable", () => {
  const { attach, connect, sent } = fixture();
  let check = true;
  const a = attach(() => {
    if (!check) throw Error("lost proof");
    return true;
  });
  a.register();
  const lane = connect();
  check = false;
  lane.challenge(a.challenge());
  expect(a.writes).toHaveLength(1);
  expect(sent.map((f) => f.type)).toEqual(["register", "retire"]);
  check = true;
  connect().challenge(a.challenge());
  expect(a.writes).toHaveLength(1);
});

it("charges forged row counts and accepts no stale launch data on a replacement socket", () => {
  const { attach, connect, sent } = fixture();
  const lane = connect();
  const a = attach();
  a.register();
  const b = attach();
  b.register();
  const one = randomUUID(),
    two = randomUUID();
  lane.challenge(b.challenge(one));
  const bad = b.report(one);
  bad[4 + 43] = 255;
  b.incoming(bad, bad, b.report(one, 2), b.report(one, 3), b.report(one, 4));
  expect(sent.at(-1)).toMatchObject({ seq: 3 });
  lane.challenge(b.challenge(two));
  b.incoming(a.report(two), b.report(two));
  expect(sent.at(-1)).toMatchObject({ ...b.ids(), challenge: two });
  expect(sent.filter((f) => f.type === "report")).toHaveLength(3);
});

it.each(["replace", "disconnect", "rotate"])(
  "keeps all eight fresh reports when a full previous window arrives late on %s",
  (mode) => {
    const { attach, connect, sent } = fixture();
    const a = attach();
    a.register();
    const first = connect(1024);
    const old = randomUUID();
    const fresh = randomUUID();
    const groups = Array.from({ length: 8 }, () => Array.from({ length: 57 }, () => randomUUID()));
    for (const [i, ids] of groups.entries()) first.challenge(a.challenge(old, ids, i, 8));
    if (mode === "disconnect") first.close();
    const next = mode === "rotate" ? first : connect(1024);
    if (mode === "replace") first.close();
    for (const [i, ids] of groups.entries()) next.challenge(a.challenge(fresh, ids, i, 8));
    const batch = (id: typeof old) => groups.map((ids, i) => a.report(id, i + 1, ids));
    a.incoming(...batch(old), ...batch(fresh), a.report(fresh, 9, groups[0]));
    expect(sent.filter((f) => f.type === "report").map((f) => [f.challenge, f.seq])).toEqual(
      groups.map((_, i) => [fresh, i + 1]),
    );
  },
);

it("keeps the original sequence and spent quota across the gap before a new challenge", () => {
  const { attach, connect, sent } = fixture();
  const a = attach();
  a.register();
  const first = connect();
  const old = randomUUID(),
    fresh = randomUUID();
  first.challenge(a.challenge(old));
  a.incoming(a.report(old, 1));
  first.close();
  a.incoming(a.report(old, 2));
  const second = connect();
  a.incoming(a.report(old, 3));
  second.challenge(a.challenge(fresh));
  a.incoming(a.report(old, 3));
  // The replay debits both windows. Only four slots remain in the retired budget.
  for (let seq = 4; seq <= 8; seq++) a.incoming(a.report(old, seq));
  for (let seq = 1; seq <= 8; seq++) a.incoming(a.report(fresh, seq));
  expect(sent.filter((f) => f.type === "report").map((f) => [f.challenge, f.seq])).toEqual([
    [old, 1],
    ...Array.from({ length: 6 }, (_, i) => [fresh, i + 1]),
  ]);
});

it("charges unknown, malformed and misattributed traffic to the active window", () => {
  const { attach, connect, sent } = fixture();
  const a = attach();
  a.register();
  const first = connect(1024);
  const old = randomUUID(),
    fresh = randomUUID();
  first.challenge(a.challenge(old));
  const second = connect();
  second.challenge(a.challenge(fresh));
  const corrupt = a.report(old);
  corrupt[corrupt.length - 1] = 0;
  const foreign = a.report(old);
  foreign.writeUInt32BE(7, 4 + 3);
  a.incoming(a.report(randomUUID()), corrupt, foreign, a.report(old, 2, [randomUUID()]));
  a.incoming(a.report(old, 3));
  for (let seq = 1; seq <= 8; seq++) a.incoming(a.report(fresh, seq));
  expect(sent.filter((f) => f.type === "report").map((f) => [f.challenge, f.seq])).toEqual(
    Array.from({ length: 4 }, (_, i) => [fresh, i + 1]),
  );
});

it("uses the original negotiated cap on delayed reports", () => {
  const { attach, connect, sent } = fixture();
  const a = attach();
  a.register();
  const old = randomUUID(),
    fresh = randomUUID();
  const group = Array.from({ length: 64 }, () => randomUUID());
  connect().challenge(a.challenge(old, group));
  connect(1024).challenge(a.challenge(fresh));
  a.incoming(a.report(old, 1, group));
  for (let seq = 1; seq <= 8; seq++) a.incoming(a.report(fresh, seq));
  expect(sent.filter((f) => f.type === "report").map((f) => [f.challenge, f.seq])).toEqual(
    Array.from({ length: 8 }, (_, i) => [fresh, i + 1]),
  );
});

it("expires the retired selection from original receipt even when disconnect comes later", () => {
  const clock = vi.spyOn(performance, "now").mockReturnValue(0);
  try {
    const { attach, connect, sent } = fixture();
    const a = attach();
    a.register();
    const old = randomUUID(),
      fresh = randomUUID();
    connect().challenge(a.challenge(old));
    clock.mockReturnValue(24_999);
    connect().challenge(a.challenge(fresh));
    clock.mockReturnValue(25_000);
    for (let seq = 1; seq <= 8; seq++) a.incoming(a.report(old, seq));
    a.incoming(a.report(fresh));
    expect(sent.filter((f) => f.type === "report")).toHaveLength(0);
  } finally {
    clock.mockRestore();
  }
});

it("charges forged row counts to both matching retired and current budgets", () => {
  const { attach, connect, sent } = fixture();
  const a = attach();
  a.register();
  const old = randomUUID(),
    fresh = randomUUID();
  connect().challenge(a.challenge(old));
  connect().challenge(a.challenge(fresh));
  const invalid = a.report(old);
  invalid[4 + 43] = 255;
  a.incoming(
    invalid,
    invalid,
    a.report(old, 2),
    a.report(fresh, 1),
    a.report(fresh, 2),
    a.report(fresh, 3),
  );
  expect(sent.filter((f) => f.type === "report").map((f) => f.seq)).toEqual([1, 2]);
});

it("retains only one old selection and never carries it to a replacement service", () => {
  const { attach, connect, sent } = fixture();
  const a = attach();
  a.register();
  const oldest = randomUUID(),
    old = randomUUID(),
    fresh = randomUUID();
  connect().challenge(a.challenge(oldest));
  connect().challenge(a.challenge(old));
  const lane = connect();
  lane.challenge(a.challenge(fresh));
  a.incoming(a.report(oldest), a.report(old));
  for (let i = 1; i <= 8; i++) a.incoming(a.report(fresh, i));
  const b = attach();
  b.register();
  const replacement = randomUUID();
  lane.challenge(b.challenge(replacement));
  b.incoming(a.report(old, 2));
  for (let i = 1; i <= 8; i++) b.incoming(b.report(replacement, i));
  expect(sent.filter((f) => f.type === "report").map((f) => f.challenge)).toEqual([
    ...Array(7).fill(fresh),
    ...Array(7).fill(replacement),
  ]);
});
