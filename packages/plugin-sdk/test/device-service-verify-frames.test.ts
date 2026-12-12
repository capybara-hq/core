import { expect, it } from "vitest";
import {
  encodeServiceMessage,
  encodeServiceRequestEnvelope,
  encodeServiceVerifiedFrame,
  encodeServiceVerifyFrame,
  parseServiceEventFrame,
  parseServiceRequestEnvelope,
  type SignedApproval,
} from "../src/index.js";

const approval: SignedApproval = {
  keyId: "key1",
  statement: {
    v: 1,
    origin: "https://example.test",
    orgId: "org1",
    deviceId: "device1",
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
const result = {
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
} as const;
const verified = { op: "verified", id: "request-1", result } as const;
const refusal = {
  op: "verified",
  id: "request-1",
  result: { valid: false, reason: "malformed" },
} as const;
const json = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
const rawFrame = (value: unknown) => encodeServiceMessage(json(value));

it("round-trips verify request and answer frames", () => {
  expect(parseServiceEventFrame(rawFrame(verify))).toEqual(verify);
  expect(parseServiceEventFrame(encodeServiceVerifyFrame(verify))).toEqual(verify);
  const accepted = { ...verified, result: { ...result, scope: { roots: ["/project"] } } };
  expect(parseServiceEventFrame(encodeServiceVerifiedFrame(accepted))).toEqual(verified);
  expect(parseServiceEventFrame(encodeServiceVerifiedFrame(refusal))).toEqual(refusal);
  const { scope: _scope, conversationId: _conversationId, ...base } = result;
  const delegated = {
    ...verified,
    result: { ...base, kind: "delegation", lifetime: "device", taskId: "task1" },
  };
  expect(parseServiceEventFrame(rawFrame(delegated))).toEqual(delegated);
});

it("refuses malformed verify requests and answers", () => {
  for (const frame of [
    { ...verify, id: "" },
    { ...verify, extra: 1 },
    { ...verify, approval: { ...approval, extra: 1 } },
    { ...verified, result: { ...result, extra: 1 } },
    { ...verified, result: { ...result, scope: 1.5 } },
    { ...verified, result: { ...result, expiresAt: 999 } },
    { ...verified, result: { ...result, lifetime: "device" } },
    { ...verified, result: { ...result, kind: "host-service" } },
    { ...verified, result: { valid: false, reason: "missing" } },
    { ...refusal, result: { ...refusal.result, scope: null } },
  ]) {
    expect(parseServiceEventFrame(rawFrame(frame))).toBeNull();
  }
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
  expect(parseServiceEventFrame(rawFrame({ ...verify, approval: largeApproval }))).not.toBeNull();
  const overEnvelope = {
    ...largeApproval,
    statement: {
      ...largeApproval.statement,
      text: { zh: "汉".repeat(3000), en: "a".repeat(3500) },
    },
  };
  expect(json(overEnvelope).length).toBeGreaterThan(20_480);
  expect(parseServiceEventFrame(rawFrame({ ...verify, approval: overEnvelope }))).toBeNull();
  const overStatement = {
    ...approval,
    statement: { ...approval.statement, text: { zh: "汉".repeat(3000), en: "字".repeat(3000) } },
  };
  expect(json(overStatement).length).toBeLessThan(20_480);
  expect(parseServiceEventFrame(rawFrame({ ...verify, approval: overStatement }))).toBeNull();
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
