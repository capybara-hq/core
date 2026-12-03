import { describe, expect, it } from "vitest";
import { signEnvelope, verifyEnvelope } from "../../src/ctx/durable-envelope.js";

const previous = Buffer.alloc(32, 1).toString("base64url");
const current = Buffer.alloc(32, 2).toString("base64url");
const oldRing = { active: "old", keys: { old: previous } };
const newRing = { active: "new", keys: { old: previous, new: current } };
const body = {
  plugin: "test-extension",
  orgId: "org",
  issuedAt: 150,
  causeWindow: { createdAt: 100, expiresAt: 200 },
  payload: { type: "event", subject: "one" },
};

describe("extension outbox envelope", () => {
  it("accepts issuance within the cause window after both handle expiry and rotation", () => {
    const signed = signEnvelope(oldRing, body);
    expect(verifyEnvelope(newRing, signed, 300)).toEqual(body);
    expect(signEnvelope(newRing, body).keyId).toBe("new");
  });

  it("rejects early, expired and future issuance", () => {
    for (const issuedAt of [99, 200]) {
      expect(() =>
        verifyEnvelope(newRing, signEnvelope(newRing, { ...body, issuedAt }), 300),
      ).toThrow("issuance");
    }
    expect(() =>
      verifyEnvelope(
        newRing,
        signEnvelope(newRing, {
          ...body,
          issuedAt: 9000,
          causeWindow: { createdAt: 100, expiresAt: 10000 },
        }),
        300,
      ),
    ).toThrow("issuance");
  });

  it("rejects changes to the signed scope, payload or key ID", () => {
    const signed = signEnvelope(oldRing, body);
    expect(() =>
      verifyEnvelope(newRing, { ...signed, body: { ...body, orgId: "other" } }, 300),
    ).toThrow("signature");
    expect(() => verifyEnvelope(newRing, { ...signed, keyId: "new" }, 300)).toThrow("signature");
    expect(() => verifyEnvelope({ active: "new", keys: { new: current } }, signed, 300)).toThrow(
      "signature",
    );
  });
});
