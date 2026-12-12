import { createConnection, Socket } from "node:net";
import {
  encodeServiceEventFrame,
  encodeServiceMessage,
  encodeServiceVerifyFrame,
  parseServiceFrameFromMachine,
  ServiceMessageDecoder,
  type SignedApproval,
} from "@capybara-hq/plugin-sdk";
import { afterEach, expect, it, vi } from "vitest";
import { type FakeHostVerifySocket, fakeHostVerifySocket } from "../src/index.js";

let fake: FakeHostVerifySocket | undefined;
afterEach(async () => {
  await fake?.close();
  fake = undefined;
});

const approval: SignedApproval = {
  statement: {
    v: 1,
    origin: "https://cap.example.com",
    orgId: "org-1",
    deviceId: "dev-1",
    keysEpoch: "epoch-1",
    kind: "host-call",
    subject: `sha256:${"0".repeat(64)}`,
    lifetime: "call",
    service: "ext.agents",
    scope: { modes: ["ask"] },
    issuedAt: 1,
    expiresAt: 2,
    nonce: "AAAAAAAAAAAAAAAAAAAAAA",
  },
  keyId: "k-1",
  signature: { type: "app", signature: "AAAA" },
};

it("records events and answers verify requests with the test's verdict", async () => {
  fake = await fakeHostVerifySocket({
    service: "ext.agents",
    answer: (_a, service) => ({
      valid: true,
      digest: "A".repeat(43),
      kind: "host-call",
      service,
      scope: { modes: ["ask"] },
      lifetime: "call",
      issuedAt: 1,
      expiresAt: 2,
      keyId: "k-1",
      clientName: "Laptop",
    }),
  });
  const conn = createConnection(fake.path);
  await new Promise<void>((resolve) => conn.once("connect", () => resolve()));
  const answer = new Promise<unknown>((resolve) => {
    const decoder = new ServiceMessageDecoder();
    conn.on("data", (chunk: Buffer) => {
      for (const m of decoder.push(chunk)) {
        const head = Buffer.alloc(4);
        head.writeUInt32BE(m.byteLength);
        resolve(parseServiceFrameFromMachine(new Uint8Array(Buffer.concat([head, m]))));
      }
    });
  });
  conn.write(encodeServiceEventFrame({ seq: 1, body: new TextEncoder().encode("hi") }));
  conn.write(encodeServiceVerifyFrame({ op: "verify", id: "v1", approval }));
  expect(await answer).toMatchObject({
    op: "verified",
    id: "v1",
    result: { valid: true, service: "ext.agents", scope: { modes: ["ask"] } },
  });
  expect(fake.verifies.map((v) => v.id)).toEqual(["v1"]);
  expect(fake.events).toHaveLength(1);
  expect(fake.env).toEqual({ CAPYBARA_SERVICE_EVENT_SOCKET: fake.path });
  conn.destroy();
});

async function client(fake: FakeHostVerifySocket) {
  const conn = createConnection(fake.path);
  await new Promise<void>((resolve) => conn.once("connect", () => resolve()));
  const answers = new Map<string, unknown>();
  const changed = new Set<() => void>();
  const notify = () => {
    for (const resolve of changed) resolve();
    changed.clear();
  };
  conn.once("close", notify);
  const decoder = new ServiceMessageDecoder();
  conn.on("data", (chunk: Buffer) => {
    for (const m of decoder.push(chunk)) {
      const head = Buffer.alloc(4);
      head.writeUInt32BE(m.byteLength);
      const f = parseServiceFrameFromMachine(new Uint8Array(Buffer.concat([head, m])));
      if (f) answers.set(f.id, f.result);
      notify();
    }
  });
  const until = async (id: string) => {
    while (!answers.has(id) && !conn.destroyed)
      await new Promise<void>((resolve) => changed.add(resolve));
    return answers.get(id);
  };
  return { conn, until };
}

it("answers like the machine: malformed requests and the rate limit", async () => {
  let now = 1_000;
  fake = await fakeHostVerifySocket({ service: "ext.agents", now: () => now });
  const { conn, until } = await client(fake);
  // a request it cannot read is answered, and the connection stays
  conn.write(
    encodeServiceMessage(
      new TextEncoder().encode(JSON.stringify({ op: "verify", id: "bad", approval: {} })),
    ),
  );
  expect(await until("bad")).toEqual({ valid: false, reason: "malformed" });
  for (let i = 0; i < 19; i++)
    conn.write(encodeServiceVerifyFrame({ op: "verify", id: `v${i}`, approval }));
  expect(await until("v18")).toEqual({ valid: false, reason: "unknown_key" });
  conn.write(encodeServiceVerifyFrame({ op: "verify", id: "over", approval }));
  expect(await until("over")).toEqual({ valid: false, reason: "rate_limited" });
  now += 1000;
  conn.write(encodeServiceVerifyFrame({ op: "verify", id: "next", approval }));
  expect(await until("next")).toEqual({ valid: false, reason: "unknown_key" });
  conn.destroy();
});

it("queues verified answers behind a single drain listener", async () => {
  fake = await fakeHostVerifySocket();
  const { conn, until: answerOf } = await client(fake);
  const write = Socket.prototype.write;
  let onBlocked: (socket: Socket) => void;
  const blocked = new Promise<Socket>((resolve) => {
    onBlocked = resolve;
  });
  let writes = 0;
  const spy = vi.spyOn(Socket.prototype, "write").mockImplementation(function (
    this: Socket,
    ...args: Parameters<Socket["write"]>
  ) {
    const chunk = args[0];
    if (
      chunk instanceof Uint8Array &&
      parseServiceFrameFromMachine(chunk)?.id.startsWith("pressure")
    ) {
      writes++;
      if (writes === 1) {
        onBlocked(this);
        return false;
      }
    }
    return Reflect.apply(write, this, args);
  });
  try {
    conn.write(
      Buffer.concat(
        [1, 2, 3].map((i) =>
          encodeServiceMessage(
            new TextEncoder().encode(
              JSON.stringify({ op: "verify", id: `pressure${i}`, approval: {} }),
            ),
          ),
        ),
      ),
    );
    const server = await blocked;
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(server.isPaused()).toBe(true);
    expect(server.listenerCount("drain")).toBe(1);
    expect(writes).toBe(1);
    server.emit("drain");
    expect(await answerOf("pressure3")).toMatchObject({ reason: "malformed" });
    expect(writes).toBe(3);
    expect(server.isPaused()).toBe(false);
  } finally {
    spy.mockRestore();
    conn.destroy();
  }
});

it("closes a connection after five consecutive over-limit windows", async () => {
  let now = 1000;
  fake = await fakeHostVerifySocket({ now: () => now });
  const { conn, until } = await client(fake);
  for (let second = 1; second <= 5; second++) {
    for (let i = 0; i < 21; i++) {
      conn.write(encodeServiceVerifyFrame({ op: "verify", id: `v${second}-${i}`, approval }));
    }
    const last = await until(`v${second}-20`);
    if (second < 5) expect(last).toMatchObject({ reason: "rate_limited" });
    else expect(conn.destroyed).toBe(true);
    now += 1000;
  }
});
