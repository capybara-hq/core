import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  createFakeAppKey,
  createFakePasskey,
  type FakeAuthenticator,
} from "../../testing/src/fake-authenticator.js";
import {
  CLOCK_SKEW_MS,
  hostCallSubject,
  LIFETIME_MS,
  machineConsentSubject,
  type PinnedKey,
  RECORDED_DELIVERY_MS,
  type SignedStatement,
  verifySignedApproval,
} from "../src/index.js";

/*
 * The WebCrypto verifier of signed approvals (device model simplification §5.4): every check is a
 * test that breaks exactly one byte or field of an otherwise valid approval.
 */

const origin = "https://capy.example.com";
const rpId = "capy.example.com";
const deviceId = "dev-1";
const now = 1_800_000_000_000;

const nonce = () => randomBytes(16).toString("base64url");
const statement = (over: Partial<SignedStatement> = {}): SignedStatement => ({
  v: 1,
  origin,
  orgId: "org-1",
  deviceId,
  kind: "private-host",
  subject: "nas.local",
  lifetime: "device",
  issuedAt: now - 1000,
  expiresAt: now + 3_600_000,
  nonce: nonce(),
  ...over,
});
const opts = (
  keys: PinnedKey[],
  over: Partial<Parameters<typeof verifySignedApproval>[1]> = {},
) => ({
  keys,
  origin,
  rpId,
  deviceId,
  now,
  ...over,
});
const reasonOf = async (
  auth: FakeAuthenticator,
  a: Awaited<ReturnType<FakeAuthenticator["sign"]>>,
  over: Partial<Parameters<typeof verifySignedApproval>[1]> = {},
) => {
  const r = await verifySignedApproval(a, opts([auth.key], over));
  return r.valid ? "valid" : r.reason;
};

describe("verifySignedApproval", () => {
  it("valid passkey assertion verifies", async () => {
    const auth = await createFakePasskey({ rpId, origin });
    const r = await verifySignedApproval(await auth.sign(statement()), opts([auth.key]));
    expect(r).toEqual({
      valid: true,
      keyId: auth.key.keyId,
      clientName: auth.key.clientName,
      newSignCount: 1,
    });
  });

  it("wrong rpIdHash → bad_signature", async () => {
    const auth = await createFakePasskey({ rpId, origin });
    const a = await auth.sign(statement(), { rpId: "evil.example.com" });
    expect(await reasonOf(auth, a)).toBe("bad_signature");
  });

  it("wrong origin → bad_signature", async () => {
    const auth = await createFakePasskey({ rpId, origin });
    const a = await auth.sign(statement(), { origin: "https://evil.example.com" });
    expect(await reasonOf(auth, a)).toBe("bad_signature");
    // the statement names another origin: also not this deployment's signature
    const b = await auth.sign(statement({ origin: "https://other.example.com" }));
    expect(await reasonOf(auth, b)).toBe("bad_signature");
  });

  it("UV flag missing → bad_signature", async () => {
    const auth = await createFakePasskey({ rpId, origin });
    const a = await auth.sign(statement(), { uv: false });
    expect(await reasonOf(auth, a)).toBe("bad_signature");
  });

  it("signCount backwards → bad_signature", async () => {
    const auth = await createFakePasskey({ rpId, origin });
    const a = await auth.sign(statement(), { signCount: 4 });
    const key = { ...auth.key, signCount: 5 };
    const r = await verifySignedApproval(a, opts([key]));
    expect(r).toEqual({ valid: false, reason: "bad_signature" });
    // the same count again is no step back (a remembered approval is checked again)
    expect((await verifySignedApproval(a, opts([{ ...key, signCount: 4 }]))).valid).toBe(true);
    // an authenticator without a counter always reports zero
    const zero = await auth.sign(statement(), { signCount: 0 });
    expect((await verifySignedApproval(zero, opts([key]))).valid).toBe(true);
  });

  it("challenge of another statement → bad_signature", async () => {
    const auth = await createFakePasskey({ rpId, origin });
    const a = await auth.sign(statement(), { challengeOf: statement({ subject: "db.local" }) });
    expect(await reasonOf(auth, a)).toBe("bad_signature");
    // a valid signature moved onto another statement
    const good = await auth.sign(statement());
    const moved = { ...good, statement: { ...good.statement, subject: "db.local" } };
    expect(await reasonOf(auth, moved)).toBe("bad_signature");
  });

  it("deviceId mismatch → wrong_device", async () => {
    const auth = await createFakePasskey({ rpId, origin });
    const a = await auth.sign(statement({ deviceId: "dev-2" }));
    expect(await reasonOf(auth, a)).toBe("wrong_device");
  });

  it("expired → expired", async () => {
    const auth = await createFakePasskey({ rpId, origin });
    const a = await auth.sign(
      statement({ lifetime: "conversation", kind: "directory", subject: "/Users/ann/src" }),
    );
    expect(await reasonOf(auth, a, { now: now + LIFETIME_MS.conversation })).toBe("expired");
  });

  it("issuedAt 3 min ahead → not_yet_valid", async () => {
    const auth = await createFakePasskey({ rpId, origin });
    const a = await auth.sign(statement({ issuedAt: now + 180_000 }));
    expect(await reasonOf(auth, a)).toBe("not_yet_valid");
    // within the clock skew allowance
    const b = await auth.sign(statement({ issuedAt: now + CLOCK_SKEW_MS }));
    expect(await reasonOf(auth, b)).toBe("valid");
  });

  it("unknown keyId → unknown_key", async () => {
    const auth = await createFakePasskey({ rpId, origin });
    const other = await createFakePasskey({ rpId, origin });
    const a = await auth.sign(statement());
    expect(await reasonOf(other, a)).toBe("unknown_key");
  });

  it("float in scope → malformed", async () => {
    const auth = await createFakePasskey({ rpId, origin });
    const a = await auth.sign(
      statement({
        kind: "host-service",
        subject: `sha256:${"a".repeat(64)}`,
        service: "local-agents.cli",
        scope: { ok: 1 },
      }),
    );
    expect(await reasonOf(auth, a)).toBe("valid");
    const bad = { ...a, statement: { ...a.statement, scope: { ratio: 0.5 } } };
    expect(await reasonOf(auth, bad)).toBe("malformed");
  });

  it("recorded kind with expiresAt beyond the delivery window → malformed", async () => {
    const auth = await createFakePasskey({ rpId, origin });
    const subject = machineConsentSubject({ switch: "outside-sandbox" });
    const base = { kind: "machine-consent" as const, subject, lifetime: "device" as const };
    const inside = await auth.sign(
      statement({ ...base, expiresAt: now - 1000 + RECORDED_DELIVERY_MS }),
    );
    expect(await reasonOf(auth, inside)).toBe("valid");
    const beyond = await auth.sign(
      statement({ ...base, expiresAt: now - 1000 + RECORDED_DELIVERY_MS + 1 }),
    );
    expect(await reasonOf(auth, beyond)).toBe("malformed");
  });

  it("issued before revokedBefore → revoked", async () => {
    const auth = await createFakePasskey({ rpId, origin });
    const a = await auth.sign(statement());
    expect(await reasonOf(auth, a, { revokedBefore: () => now - 500 })).toBe("revoked");
    expect(await reasonOf(auth, a, { revokedBefore: () => now - 2000 })).toBe("valid");
    expect(await reasonOf(auth, a, { revokedBefore: () => undefined })).toBe("valid");
  });

  it("issued before enrolledAt → revoked", async () => {
    const auth = await createFakePasskey({ rpId, origin });
    const a = await auth.sign(statement());
    expect(await reasonOf(auth, a, { enrolledAt: now })).toBe("revoked");
    expect(await reasonOf(auth, a, { enrolledAt: now - 1000 })).toBe("valid");
  });

  it("a spent nonce → replayed; a foreign service → wrong_service", async () => {
    const auth = await createFakePasskey({ rpId, origin });
    const a = await auth.sign(statement());
    expect(await reasonOf(auth, a, { seen: (n) => n === a.statement.nonce })).toBe("replayed");
    const call = await auth.sign(
      statement({
        kind: "host-call",
        lifetime: "call",
        service: "local-agents.cli",
        scope: { modes: ["ask"] },
        subject: await hostCallSubject({ modes: ["ask"] }),
        expiresAt: now + LIFETIME_MS.call - 1000,
      }),
    );
    expect(await reasonOf(auth, call, { service: "local-agents.cli" })).toBe("valid");
    expect(await reasonOf(auth, call, { service: "browser.chrome" })).toBe("wrong_service");
  });

  it("an expected subject that differs → bad_signature", async () => {
    const auth = await createFakePasskey({ rpId, origin });
    const a = await auth.sign(statement());
    expect(
      await reasonOf(auth, a, { expect: { kind: "private-host", subject: "nas.local" } }),
    ).toBe("valid");
    expect(await reasonOf(auth, a, { expect: { kind: "private-host", subject: "db.local" } })).toBe(
      "bad_signature",
    );
    expect(await reasonOf(auth, a, { expect: { kind: "directory" } })).toBe("bad_signature");
  });

  it("RS256 and EdDSA keys verify", async () => {
    for (const alg of [-257, -8] as const) {
      const auth = await createFakePasskey({ rpId, origin, alg });
      expect(await reasonOf(auth, await auth.sign(statement())), String(alg)).toBe("valid");
      const a = await auth.sign(statement());
      const moved = { ...a, statement: { ...a.statement, subject: "db.local" } };
      expect(await reasonOf(auth, moved), String(alg)).toBe("bad_signature");
    }
  });

  it("app key ECDSA over digest verifies", async () => {
    const auth = await createFakeAppKey();
    const a = await auth.sign(statement());
    const r = await verifySignedApproval(a, opts([auth.key]));
    expect(r).toEqual({
      valid: true,
      keyId: auth.key.keyId,
      clientName: "Test phone",
      newSignCount: 0,
    });
    const moved = { ...a, statement: { ...a.statement, subject: "db.local" } };
    expect(await reasonOf(auth, moved)).toBe("bad_signature");
    // a passkey's assertion under an app key, and the reverse, never verify
    const passkey = await createFakePasskey({ rpId, origin, keyId: auth.key.keyId });
    expect(await reasonOf(auth, await passkey.sign(statement()))).toBe("bad_signature");
  });
});
