import { createConnection } from "node:net";
import {
  encodeServiceEventFrame,
  encodeServiceVerifyFrame,
  parseServiceFrameFromMachine,
  ServiceMessageDecoder,
  type SignedApproval,
} from "@capybara-hq/plugin-sdk";
import { afterEach, expect, it } from "vitest";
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
