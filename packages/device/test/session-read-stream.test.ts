import {
  LOCAL_SESSION_READ_MAX_FRAME_BYTES as cap,
  encodeLocalSessionReadReplyFrame,
  type LocalSessionReadReply,
} from "@capybara-hq/plugin-sdk";
import { expect, it } from "vitest";
import { SessionReadStream } from "../src/services/session-read-stream.js";

const id = (n: number) => `abcdef0${n}-abcd-4000-8000-0123456789ab`;
const launch = { placementId: id(1), launchId: id(2), readConnectionId: id(3) };
const ready = { ...launch, kind: "ready", digest: `sha256:${"a".repeat(64)}` } as const;
const echo = {
  ...launch,
  treeId: id(4),
  requestId: id(5),
  turnId: null,
  revision: id(6),
  method: "readLocalCommands",
} as const;
const result = {
  ...echo,
  kind: "result",
  observation: {
    state: "reported",
    source: "acp",
    commands: [{ name: "run", description: "é🎯" }],
  },
} as const;
const checked = { ...echo, kind: "checked", current: false } as const;
function encode(reply: LocalSessionReadReply) {
  const bytes = encodeLocalSessionReadReplyFrame(reply, cap);
  if (!bytes) throw Error("Invalid fixture");
  return Buffer.from(bytes);
}
function header(n: number) {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n);
  return b;
}
function reader(max = cap) {
  const received: LocalSessionReadReply[] = [];
  const stream = new SessionReadStream(max, (reply) => {
    received.push(reply);
    return true;
  });
  return { stream, received };
}

it("copies fragments across every byte boundary, including UTF-8 and split headers", () => {
  const { stream, received } = reader();
  for (const byte of encode(result)) {
    const source = Uint8Array.of(33, byte, 34);
    expect(stream.push(source.subarray(1, 2))).toBe(true);
    source.fill(0);
  }
  expect(received).toStrictEqual([result]);
  expect(stream.end()).toBe(true);
  expect(stream.push(encode(result))).toBe(false);
});
it("forwards coalesced replies once in order and retains only the incomplete suffix", () => {
  const { stream, received } = reader();
  const last = encode(checked);
  expect(stream.push(Buffer.concat([encode(ready), encode(result), last.subarray(0, 6)]))).toBe(
    true,
  );
  expect(received).toStrictEqual([ready, result]);
  expect(stream.push(last.subarray(6))).toBe(true);
  expect(received).toStrictEqual([ready, result, checked]);
  expect(stream.end()).toBe(true);
});
it("includes the header in negotiated capacity and rejects excessive lengths at the header", () => {
  const frame = encode(ready);
  expect(reader(frame.length).stream.push(frame)).toBe(true);
  for (const [limit, n] of [
    [frame.length - 1, frame.length - 4],
    [cap + 1, cap - 3],
    [cap, 0],
    [cap, 0xffffffff],
    [NaN, 10],
  ] as const) {
    const { stream, received } = reader(limit);
    expect(stream.push(header(n))).toBe(false);
    expect(stream.push(frame)).toBe(false);
    expect(received).toEqual([]);
  }
});
it("refuses truncated headers or bodies at EOF and cannot be resumed", () => {
  const frame = encode(ready);
  for (const n of [1, 3, 4, frame.length - 1]) {
    const { stream, received } = reader();
    expect(stream.push(frame.subarray(0, n))).toBe(true);
    expect(stream.end()).toBe(false);
    expect(stream.push(frame.subarray(n))).toBe(false);
    expect(received).toEqual([]);
  }
});
it("stops at malformed data without resynchronizing or affecting another reader", () => {
  const good = encode(ready);
  for (const body of [
    Buffer.from([255]),
    Buffer.from("{}"),
    Buffer.from(JSON.stringify(ready).replace("{", '{"kind":"ready",')),
  ]) {
    const { stream, received } = reader();
    expect(stream.push(Buffer.concat([good, header(body.length), body, good]))).toBe(false);
    expect(received).toStrictEqual([ready]);
    expect(stream.push(good)).toBe(false);
    expect(stream.end()).toBe(false);
    expect(reader().stream.push(good)).toBe(true);
  }
});
it("limits each synchronous push to four replies without queueing overflow", () => {
  const replies = Array.from({ length: 4 }, () => encode(result));
  const { stream, received } = reader();
  expect(stream.push(Buffer.concat(replies))).toBe(true);
  expect(received).toHaveLength(4);
  const flood = reader();
  expect(flood.stream.push(Buffer.concat([...replies, ...replies]))).toBe(false);
  expect(flood.received.length).toBeLessThanOrEqual(4);
  expect(flood.stream.push(encode(result))).toBe(false);
});
it("retires the reader on rejection, throw or reentrant input and drops trailing bytes", () => {
  const frame = encode(ready);
  for (const action of ["reject", "throw", "push", "end"]) {
    let calls = 0;
    let nested: boolean | undefined;
    const stream: SessionReadStream = new SessionReadStream(cap, () => {
      ++calls;
      if (action === "reject") return false;
      if (action === "throw") throw Error("private");
      nested = action === "push" ? stream.push(frame) : stream.end();
      return true;
    });
    expect(stream.push(Buffer.concat([frame, frame]))).toBe(false);
    expect(stream.push(frame)).toBe(false);
    expect(calls).toBe(1);
    if (action === "push" || action === "end") expect(nested).toBe(false);
  }
});

it("accepts an exact SDK-sized frame split at the last byte and rejects a detached chunk", () => {
  const json = Buffer.from(JSON.stringify(ready));
  const frame = Buffer.concat([header(cap - 4), json, Buffer.alloc(cap - 4 - json.length, 32)]);
  const { stream, received } = reader();
  expect(stream.push(frame.subarray(0, -1))).toBe(true);
  expect(received).toEqual([]);
  expect(stream.push(frame.subarray(-1))).toBe(true);
  expect(received).toStrictEqual([ready]);
  const detached = new Uint8Array(1);
  structuredClone(detached, { transfer: [detached.buffer] });
  expect(stream.push(detached)).toBe(false);
  expect(stream.push(encode(ready))).toBe(false);
});

it("refuses even a partial fifth frame after four complete replies in one push", () => {
  const reply = encode(result);
  for (const bytes of [1, 2, 3]) {
    const { stream, received } = reader();
    const chunk = Buffer.concat([reply, reply, reply, reply, reply.subarray(0, bytes)]);
    expect(stream.push(chunk)).toBe(false);
    expect(received).toHaveLength(4);
    expect(stream.push(reply.subarray(bytes))).toBe(false);
    expect(stream.end()).toBe(false);
  }
});
