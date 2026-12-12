import { randomBytes, type webcrypto } from "node:crypto";
import { describe, expect, it } from "vitest";
// The one cross-package import of the SDK's tests: the fake authenticator lives in
// @capybara-hq/testing, which the SDK may not depend on (it depends on no @capybara-hq/* package),
// so the tests import its source file directly.
import {
  createFakeAppKey,
  createFakePasskey,
  type FakeAuthenticator,
} from "../../testing/src/fake-authenticator.js";
import {
  CLOCK_SKEW_MS,
  delegationSubject,
  type ExpectedSubject,
  hostCallSubject,
  LIFETIME_MS,
  machineConsentSubject,
  type PinnedKey,
  RECORDED_DELIVERY_MS,
  type SignedApproval,
  type SignedStatement,
  signingKeySubject,
  type VerifyBinding,
  type VerifyContext,
  type VerifyOptions,
  verifySignedApproval,
  verifyWebAuthnAssertion,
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
const keysEpoch = "epoch-1";
const statement = (over: Partial<SignedStatement> = {}): SignedStatement => ({
  v: 1,
  origin,
  orgId: "org-1",
  deviceId,
  keysEpoch,
  kind: "private-host",
  subject: "nas.local",
  lifetime: "device",
  issuedAt: now - 1000,
  expiresAt: now + 3_600_000,
  nonce: nonce(),
  ...over,
});
type Over = Partial<VerifyContext> & {
  expect?: ExpectedSubject;
  service?: string;
  recorded?: true;
};
/** The options for `a`: bound to its own statement unless `over` names a binding. */
const opts = (keys: PinnedKey[], a: SignedApproval, over: Over = {}): VerifyOptions => {
  const { expect: e, service, recorded, ...context } = over;
  const s = a.statement;
  const binding: VerifyBinding =
    e !== undefined
      ? { expect: e }
      : service !== undefined
        ? { service }
        : recorded
          ? { recorded }
          : {
              expect:
                s.kind === "delegation"
                  ? { kind: "delegation" }
                  : { kind: s.kind, subject: s.subject, lifetime: s.lifetime },
            };
  return {
    keys,
    origin,
    rpId,
    orgId: "org-1",
    deviceId,
    now,
    keysEpoch,
    ...context,
    ...binding,
  } as VerifyOptions;
};
const reasonOf = async (auth: FakeAuthenticator, a: SignedApproval, over: Over = {}) => {
  const r = await verifySignedApproval(a, opts([auth.key], a, over));
  return r.valid ? "valid" : r.reason;
};

describe("verifySignedApproval", () => {
  it("valid passkey assertion verifies", async () => {
    const auth = await createFakePasskey({ rpId, origin });
    const a = await auth.sign(statement());
    const r = await verifySignedApproval(a, opts([auth.key], a));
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
    const r = await verifySignedApproval(a, opts([key], a));
    expect(r).toEqual({ valid: false, reason: "bad_signature" });
    // the same count again is no step back (a remembered approval is checked again)
    expect((await verifySignedApproval(a, opts([{ ...key, signCount: 4 }], a))).valid).toBe(true);
    // an authenticator without a counter always reports zero
    const zero = await auth.sign(statement(), { signCount: 0 });
    expect((await verifySignedApproval(zero, opts([key], zero))).valid).toBe(true);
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
        lifetime: "call",
        expiresAt: now + 60_000,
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
    const at = a.statement.issuedAt;
    expect(await reasonOf(auth, a, { revokedBefore: () => at + 500 })).toBe("revoked");
    // within the clock skew after the revocation still counts as before it
    expect(await reasonOf(auth, a, { revokedBefore: () => at - CLOCK_SKEW_MS + 1 })).toBe(
      "revoked",
    );
    expect(await reasonOf(auth, a, { revokedBefore: () => at - CLOCK_SKEW_MS })).toBe("valid");
    expect(await reasonOf(auth, a, { revokedBefore: () => undefined })).toBe("valid");
  });

  it("a statement dated up to the skew ahead, signed before a revocation, is revoked", async () => {
    // issued 119 s in the future (accepted by the skew), the revocation 30 s from now
    const auth = await createFakePasskey({ rpId, origin });
    const a = await auth.sign(statement({ issuedAt: now + 119_000, expiresAt: now + 600_000 }));
    expect(await reasonOf(auth, a, { revokedBefore: () => now + 30_000 })).toBe("revoked");
  });

  it("another keys epoch → revoked; the current one verifies right after enrollment", async () => {
    const auth = await createFakePasskey({ rpId, origin });
    const a = await auth.sign(statement());
    // a new login or keys add started another enrollment: exact, no clock involved
    expect(await reasonOf(auth, a, { keysEpoch: "epoch-2" })).toBe("revoked");
    // signed a moment after the enrollment, for that enrollment: no dead zone
    expect(await reasonOf(auth, a, { enrolledAt: a.statement.issuedAt })).toBe("valid");
    // "none" (a machine without keys) is never an epoch a statement names
    await expect(auth.sign(statement({ keysEpoch: "none" }))).rejects.toThrow(/keysEpoch/);
  });

  it("issued before enrolledAt → revoked", async () => {
    const auth = await createFakePasskey({ rpId, origin });
    const a = await auth.sign(statement());
    const at = a.statement.issuedAt;
    expect(await reasonOf(auth, a, { enrolledAt: at + 1 })).toBe("revoked");
    // no clock-skew margin here: the keys epoch binds the enrollment exactly
    expect(await reasonOf(auth, a, { enrolledAt: at })).toBe("valid");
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
      await reasonOf(auth, a, {
        expect: { kind: "private-host", subject: "nas.local", lifetime: "device" },
      }),
    ).toBe("valid");
    expect(
      await reasonOf(auth, a, {
        expect: { kind: "private-host", subject: "db.local", lifetime: "device" },
      }),
    ).toBe("bad_signature");
    expect(
      await reasonOf(auth, a, {
        expect: { kind: "directory", subject: "nas.local", lifetime: "device" },
      }),
    ).toBe("bad_signature");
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
    const r = await verifySignedApproval(a, opts([auth.key], a));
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

  it("host-service is a call: device lifetime or a long span → malformed", async () => {
    const auth = await createFakePasskey({ rpId, origin });
    const base = {
      kind: "host-service" as const,
      subject: `sha256:${"a".repeat(64)}`,
      service: "local-agents.cli",
    };
    const call = await auth.sign(
      statement({ ...base, lifetime: "call", expiresAt: now - 1000 + LIFETIME_MS.call }),
    );
    expect(await reasonOf(auth, call)).toBe("valid");
    // a start statement does not cover a running service's calls (§6.10: host-call, delegation)
    expect(await reasonOf(auth, call, { service: "local-agents.cli" })).toBe("wrong_service");
    const device = await auth.sign(statement({ ...base, lifetime: "device" }));
    expect(await reasonOf(auth, device)).toBe("malformed");
    const long = await auth.sign(
      statement({ ...base, lifetime: "call", expiresAt: now - 1000 + LIFETIME_MS.call + 1 }),
    );
    expect(await reasonOf(auth, long)).toBe("malformed");
  });

  it("every verification is bound: none, or the wrong one, refuses", async () => {
    const auth = await createFakePasskey({ rpId, origin });
    const a = await auth.sign(statement());
    const { expect: _, ...unbound } = opts([auth.key], a);
    // a caller outside the types that names no binding fails closed
    expect(await verifySignedApproval(a, unbound as unknown as VerifyOptions)).toEqual({
      valid: false,
      reason: "bad_signature",
    });
    // a private host is not a recorded statement, nor any service's
    expect(await reasonOf(auth, a, { recorded: true })).toBe("bad_signature");
    expect(await reasonOf(auth, a, { service: "local-agents.cli" })).toBe("wrong_service");
    const consent = await auth.sign(
      statement({
        kind: "machine-consent",
        subject: machineConsentSubject({ switch: "outside-sandbox" }),
        expiresAt: now + 60_000,
      }),
    );
    expect(await reasonOf(auth, consent, { recorded: true })).toBe("valid");
  });

  it("orgId mismatch → wrong_device", async () => {
    const auth = await createFakePasskey({ rpId, origin });
    const a = await auth.sign(statement({ orgId: "org-2" }));
    expect(await reasonOf(auth, a)).toBe("wrong_device");
  });

  it("the configured origin is normalized", async () => {
    const auth = await createFakePasskey({ rpId, origin });
    const a = await auth.sign(statement());
    expect(await reasonOf(auth, a, { origin: "https://capy.example.com/" })).toBe("valid");
    expect(await reasonOf(auth, a, { origin: "https://CAPY.example.com:443/x" })).toBe("valid");
    expect(await reasonOf(auth, a, { origin: "https://capy.example.com:8443" })).toBe(
      "bad_signature",
    );
    await expect(reasonOf(auth, a, { origin: "not a url" })).rejects.toThrow(TypeError);
  });

  it("delegation spans are bounded from issue", async () => {
    const auth = await createFakePasskey({ rpId, origin });
    const day = 86_400_000;
    const delegation = (issuedAt: number, notBefore: number, expiresAt: number) =>
      statement({
        kind: "delegation",
        lifetime: "conversation",
        issuedAt,
        expiresAt,
        subject: delegationSubject({
          deviceId,
          kinds: ["outside-sandbox"],
          conversationId: "conv-1",
          notBefore,
          expiresAt,
        }),
      });
    const ok = await auth.sign(delegation(now - 1000, now - 1000, now + day - 2000));
    expect(await reasonOf(auth, ok)).toBe("valid");
    // a body of 24 hours issued long before it starts
    const late = await auth.sign(delegation(now - 1000, now + 2 * day, now + 3 * day - 1));
    expect(await reasonOf(auth, late)).toBe("malformed");
  });

  it("key-add needs a key that imports under its alg, RSA at least 2048 bits", async () => {
    const auth = await createFakePasskey({ rpId, origin });
    const added = await createFakePasskey({ rpId, origin, alg: -8 });
    const keyAdd = (key: Omit<PinnedKey, "signCount">) =>
      auth.sign(
        statement({
          kind: "key-add",
          subject: signingKeySubject(key),
          expiresAt: now + 60_000,
        }),
      );
    const { signCount: _, ...key } = added.key;
    expect(await reasonOf(auth, await keyAdd(key), { recorded: true })).toBe("valid");
    // an Ed25519 key declared as ES256
    expect(await reasonOf(auth, await keyAdd({ ...key, alg: -7 }), { recorded: true })).toBe(
      "malformed",
    );
    const weak = (await globalThis.crypto.subtle.generateKey(
      {
        name: "RSASSA-PKCS1-v1_5",
        modulusLength: 1024,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: "SHA-256",
      },
      true,
      ["sign", "verify"],
    )) as webcrypto.CryptoKeyPair;
    const spki = Buffer.from(
      await globalThis.crypto.subtle.exportKey("spki", weak.publicKey),
    ).toString("base64url");
    expect(
      await reasonOf(auth, await keyAdd({ ...key, alg: -257, publicKeySpki: spki }), {
        recorded: true,
      }),
    ).toBe("malformed");
    // the bad key is never reached before the signature: an unpinned or forged key-add is refused
    // for its signature, not for its key
    const bad = await keyAdd({ ...key, alg: -7 });
    expect(await reasonOf(added, bad, { recorded: true })).toBe("unknown_key");
    const forged = { ...bad, statement: { ...bad.statement, nonce: "AQEBAQEBAQEBAQEBAQEBAQ" } };
    expect(await reasonOf(auth, forged, { recorded: true })).toBe("bad_signature");
  });

  it("an ES256 signature with a high S verifies as its low-S twin; S out of range does not", async () => {
    const auth = await createFakePasskey({ rpId, origin });
    const a = await auth.sign(statement());
    if (a.signature.type !== "webauthn") throw new Error("expected a passkey");
    const der = Buffer.from(a.signature.signature, "base64url");
    const rLen = der[3] as number;
    const r = der.subarray(4, 4 + rLen);
    const s = BigInt(`0x${der.subarray(6 + rLen).toString("hex")}`);
    const withS = (value: bigint) => {
      const hex = value.toString(16).padStart(64, "0");
      const bytes = Buffer.from(hex, "hex");
      const sInt = (bytes[0] as number) & 0x80 ? Buffer.concat([Buffer.from([0]), bytes]) : bytes;
      const body = Buffer.concat([
        Buffer.from([0x02, r.length]),
        r,
        Buffer.from([0x02, sInt.length]),
        sInt,
      ]);
      const sig = Buffer.concat([Buffer.from([0x30, body.length]), body]).toString("base64url");
      return { ...a, signature: { ...a.signature, signature: sig } };
    };
    expect(await reasonOf(auth, withS(P256_N - s))).toBe("valid");
    expect(await reasonOf(auth, withS(P256_N))).toBe("bad_signature");
  });
});

/** The order of the P-256 group. */
const P256_N = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;

/*
 * External vectors: the W3C WebAuthn Level 3 test vectors (§16.2 "ES256 Credential with No
 * Attestation" and §16.3 "ES256 Credential with Self Attestation", authentication ceremonies),
 * https://w3c.github.io/webauthn/#sctn-test-vectors. The public keys are the COSE x and y of their
 * registration's attestation object, as an uncompressed P-256 SPKI. Their authenticator data has
 * UP but not UV, so they verify only with requireUserVerification false; 16.2 signs with a high S.
 */
const P256_SPKI_PREFIX = "3059301306072a8648ce3d020106082a8648ce3d030107034200";
const W3C = [
  {
    name: "16.2 none.ES256",
    x: "afefa16f97ca9b2d23eb86ccb64098d20db90856062eb249c33a9b672f26df61",
    y: "930a56b87a2fca66334b03458abf879717c12cc68ed73290af2e2664796b9220",
    challenge: "39c0e7521417ba54d43e8dc95174f423dee9bf3cd804ff6d65c857c9abf4d408",
    authenticatorData: "bfabc37432958b063360d3ad6461c9c4735ae7f8edd46592a5e0f01452b2e4b51900000000",
    clientDataJSON:
      "7b2274797065223a22776562617574686e2e676574222c226368616c6c656e6765223a224f63446e55685158756c5455506f334a5558543049393770767a7a59425039745a63685879617630314167222c226f726967696e223a2268747470733a2f2f6578616d706c652e6f7267222c2263726f73734f726967696e223a66616c73657d",
    signature:
      "3046022100f50a4e2e4409249c4a853ba361282f09841df4dd4547a13a87780218deffcd380221008480ac0f0b93538174f575bf11a1dd5d78c6e486013f937295ea13653e331e87",
  },
  {
    name: "16.3 packed-self.ES256",
    x: "eb151c8176b225cc651559fecf07af450fd85802046656b34c18f6cf193843c5",
    y: "927b8aa427a2be1b8834d233a2d34f61f13bfd44119c325d5896e183fee484f2",
    challenge: "4478a10b1352348dd160c1353b0d469b5db19eb91c27f7dfa6fed39fe26af20b",
    authenticatorData: "bfabc37432958b063360d3ad6461c9c4735ae7f8edd46592a5e0f01452b2e4b50900000000",
    clientDataJSON:
      "7b2274797065223a22776562617574686e2e676574222c226368616c6c656e6765223a225248696843784e534e493352594d45314f7731476d3132786e726b634a5f6666707637546e2d4a71386773222c226f726967696e223a2268747470733a2f2f6578616d706c652e6f7267222c2263726f73734f726967696e223a66616c73652c22657874726144617461223a22636c69656e74446174614a534f4e206d617920626520657874656e6465642077697468206164646974696f6e616c206669656c647320696e20746865206675747572652c207375636820617320746869733a206754623533727a36456853576f6d58477a696d433151227d",
    signature:
      "304402203310b9431903c401f1be2bdc8d23a4007682dbbddcf846994947b7f465daf84002204e94dd00047b316061b3b99772b7efd95994a83ef584b3b6b825ea3550251b66",
  },
];

describe("verifyWebAuthnAssertion", () => {
  it("W3C WebAuthn ES256 test vectors verify", async () => {
    const b64 = (h: string) => Buffer.from(h, "hex").toString("base64url");
    for (const v of W3C) {
      const key = { alg: -7 as const, publicKeySpki: b64(`${P256_SPKI_PREFIX}04${v.x}${v.y}`) };
      const signature = {
        type: "webauthn" as const,
        credentialId: "AA",
        authenticatorData: b64(v.authenticatorData),
        clientDataJSON: b64(v.clientDataJSON),
        signature: b64(v.signature),
      };
      const at = {
        challenge: new Uint8Array(Buffer.from(v.challenge, "hex")),
        origin: "https://example.org",
        rpId: "example.org",
      };
      expect(
        await verifyWebAuthnAssertion(signature, key, { ...at, requireUserVerification: false }),
        v.name,
      ).toEqual({ valid: true, signCount: 0 });
      // no UV in the vectors: a signed approval would refuse them
      expect(await verifyWebAuthnAssertion(signature, key, at), v.name).toEqual({ valid: false });
      // another challenge or relying party
      const other = { ...at, requireUserVerification: false };
      expect(
        await verifyWebAuthnAssertion(signature, key, { ...other, rpId: "example.com" }),
      ).toEqual({ valid: false });
      expect(
        await verifyWebAuthnAssertion(signature, key, {
          ...other,
          challenge: new Uint8Array(32),
        }),
      ).toEqual({ valid: false });
    }
  });
});
