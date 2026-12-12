import { expect, it } from "vitest";
import {
  encodeServiceMessage,
  encodeServiceRequestEnvelope,
  encodeServiceVerifiedFrame,
  encodeServiceVerifyFrame,
  parseServiceFrameFromMachine,
  parseServiceFrameFromService,
  parseServiceRequestEnvelope,
  type ServiceVerifyResult,
  type SignedApproval,
  statementDigestId,
} from "../src/index.js";

const approval: SignedApproval = {
  keyId: "key1",
  statement: {
    v: 1,
    origin: "https://example.test",
    orgId: "org1",
    deviceId: "device1",
    keysEpoch: "e1",
    service: "example.local",
    kind: "host-call",
    subject: `sha256:${"0".repeat(64)}`,
    scope: { roots: ["/project"] },
    lifetime: "call",
    nonce: "AAAAAAAAAAAAAAAAAAAAAA",
    issuedAt: 1000,
    expiresAt: 2000,
  },
  signature: { type: "app", signature: "AAAA" },
};

const verify = { op: "verify", id: "request-1", approval } as const;
const digest = await statementDigestId(approval.statement);
const result = {
  digest,
  valid: true,
  kind: "host-call",
  service: "example.local",
  scope: { roots: ["/project"] },
  lifetime: "call",
  issuedAt: 1000,
  expiresAt: 2000,
  conversationId: "conv1",
  keyId: "key1",
  clientName: "Laptop",
} satisfies ServiceVerifyResult;
const verified = { op: "verified", id: "request-1", result } as const;
const refusal = {
  op: "verified",
  id: "request-1",
  result: { valid: false, reason: "malformed", digest },
} as const;
const json = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
const rawFrame = (value: unknown) => encodeServiceMessage(json(value));

it("round-trips verify request and answer frames", () => {
  expect(parseServiceFrameFromService(rawFrame(verify))).toEqual(verify);
  expect(parseServiceFrameFromService(encodeServiceVerifyFrame(verify))).toEqual(verify);
  expect(parseServiceFrameFromMachine(encodeServiceVerifiedFrame(verified))).toEqual(verified);
  expect(parseServiceFrameFromMachine(encodeServiceVerifiedFrame(refusal))).toEqual(refusal);
  const unboundRefusal = { ...refusal, result: { valid: false, reason: "malformed" } } as const;
  expect(parseServiceFrameFromMachine(encodeServiceVerifiedFrame(unboundRefusal))).toEqual(
    unboundRefusal,
  );
  const { scope: _scope, conversationId: _conversationId, ...base } = result;
  const delegated = {
    ...verified,
    result: { ...base, kind: "delegation", lifetime: "device", taskId: "task1" },
  };
  expect(parseServiceFrameFromMachine(rawFrame(delegated))).toEqual(delegated);
});

it("refuses malformed verify requests and answers", () => {
  for (const frame of [
    { ...verify, id: "" },
    { ...verify, id: "request:1" },
    { ...verify, extra: 1 },
    { ...verify, approval: { ...approval, extra: 1 } },
  ]) {
    expect(parseServiceFrameFromService(rawFrame(frame))).toBeNull();
  }
  for (const frame of [
    { ...verified, id: "request:1" },
    { ...verified, result: { ...result, extra: 1 } },
    { ...verified, result: { ...result, digest: undefined } },
    { ...verified, result: { ...result, digest: "no-digest" } },
    { ...verified, result: { ...result, clientName: "a".repeat(201) } },
    { ...verified, result: { ...result, conversationId: "conv:1" } },
    { ...verified, result: { ...result, taskId: "task:1" } },
    { ...verified, result: { ...result, scope: 1.5 } },
    { ...verified, result: { ...result, expiresAt: 999 } },
    { ...verified, result: { ...result, lifetime: "device" } },
    { ...verified, result: { ...result, kind: "host-service" } },
    { ...verified, result: { valid: false, reason: "missing" } },
    { ...refusal, result: { ...refusal.result, scope: null } },
  ]) {
    expect(parseServiceFrameFromMachine(rawFrame(frame))).toBeNull();
  }
});

it("refuses frames from the wrong direction", () => {
  expect(parseServiceFrameFromMachine(rawFrame(verify))).toBeNull();
  expect(parseServiceFrameFromMachine(rawFrame({ seq: 0, body: "" }))).toBeNull();
  expect(parseServiceFrameFromService(rawFrame(verified))).toBeNull();
});

it("refuses malformed lengths and trailing bytes in either direction", () => {
  for (const [parse, frame] of [
    [parseServiceFrameFromService, rawFrame(verify)],
    [parseServiceFrameFromMachine, rawFrame(verified)],
  ] as const) {
    expect(parse(frame.slice(0, -1))).toBeNull();
    const trailing = new Uint8Array(frame.length + 1);
    trailing.set(frame);
    expect(parse(trailing)).toBeNull();
    new DataView(trailing.buffer).setUint32(0, trailing.length - 4);
    expect(parse(trailing)).toBeNull();
  }
});

it("validates a verification answer before encoding it", () => {
  const answer = { ...verified, result: { ...result, scope: "/", expiresAt: 0 } };
  expect(() => encodeServiceVerifiedFrame(answer)).toThrow(TypeError);
  expect(() => encodeServiceVerifiedFrame({ ...verified, id: "request:1" })).toThrow(TypeError);
  expect(() => encodeServiceVerifyFrame({ ...verify, id: "request:1" })).toThrow(TypeError);
});

const largeApproval: SignedApproval = {
  ...approval,
  statement: { ...approval.statement, text: { zh: "汉".repeat(3000), en: "a".repeat(2000) } },
  signature: {
    type: "webauthn",
    credentialId: "AAAA",
    authenticatorData: "A".repeat(4096),
    clientDataJSON: "A".repeat(4096),
    signature: "AAAA",
  },
};

it("applies the full approval and inner statement byte limits independently", () => {
  expect(json(largeApproval).length).toBeGreaterThan(16_384);
  expect(
    parseServiceFrameFromService(rawFrame({ ...verify, approval: largeApproval })),
  ).not.toBeNull();
  const overEnvelope = {
    ...largeApproval,
    statement: {
      ...largeApproval.statement,
      text: { zh: "汉".repeat(3000), en: "a".repeat(3500) },
    },
  };
  expect(json(overEnvelope).length).toBeGreaterThan(20_480);
  expect(parseServiceFrameFromService(rawFrame({ ...verify, approval: overEnvelope }))).toBeNull();
  const overStatement = {
    ...approval,
    statement: { ...approval.statement, text: { zh: "汉".repeat(3000), en: "字".repeat(3000) } },
  };
  expect(json(overStatement).length).toBeLessThan(20_480);
  expect(parseServiceFrameFromService(rawFrame({ ...verify, approval: overStatement }))).toBeNull();
});

it("round-trips the request envelope with approvals", () => {
  const envelope = { kind: "request", approvals: [approval] } as const;
  expect(
    parseServiceRequestEnvelope(
      encodeServiceRequestEnvelope({ ...envelope, approvals: [approval] }),
    ),
  ).toEqual(envelope);
  expect(parseServiceRequestEnvelope(json({ kind: "request" }))).toEqual({ kind: "request" });
});

it("refuses malformed request envelopes", () => {
  for (const envelope of [
    { kind: "stream" },
    { kind: "request", extra: 1 },
    { kind: "request", approvals: null },
    { kind: "request", approvals: [{}] },
  ]) {
    expect(parseServiceRequestEnvelope(json(envelope))).toBeNull();
  }
});

it("limits a request envelope to 32 approvals", () => {
  const envelope = {
    kind: "request" as const,
    approvals: Array<SignedApproval>(32).fill(approval),
  };
  expect(parseServiceRequestEnvelope(encodeServiceRequestEnvelope(envelope))).toEqual(envelope);
  const overLimit = { ...envelope, approvals: [...envelope.approvals, approval] };
  expect(parseServiceRequestEnvelope(json(overLimit))).toBeNull();
  expect(() => encodeServiceRequestEnvelope(overLimit)).toThrow(TypeError);
});
