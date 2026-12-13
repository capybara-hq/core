/**
 * The verifier of signed approvals (device model simplification design §5.4 and §6.10): a
 * WebAuthn assertion or a mobile app key signature over a statement's digest, checked against the
 * keys a machine pinned, then the statement against the operation. WebCrypto only (no dependency),
 * so `capybara-device`, the kernel and the clients share it. Replay, revocation times and the
 * enrollment cutoff are injected: callers own those stores.
 */

import { CLOCK_SKEW_MS } from "./device-provider.js";
import {
  type ApprovalKind,
  hostCallSubject,
  isRecordedStatement,
  type Lifetime,
  type PinnedKey,
  parseDelegationBody,
  parseSignedApproval,
  parseSigningKeySubject,
  type SignedApproval,
  type SignedStatement,
  statementDigest,
  statementIssue,
  type VerifyReason,
  type WebAuthnSignature,
} from "./device-signed-approval.js";
import { base64url, fromBase64url, sha256Bytes } from "./device-signing-bytes.js";

/**
 * What the operation needs the statement to approve: the exact kind, subject and lifetime, or a
 * delegation (its body is then matched against the request with `delegationAdmits`).
 */
export type ExpectedSubject =
  | { kind: Exclude<ApprovalKind, "delegation">; subject: string; lifetime: Lifetime }
  | { kind: "delegation" };

/**
 * The verdict on a signed approval: valid, with the signing key and the sign count to store
 * (`newSignCount`: the larger of the passed and the asserted count; an app key keeps its count),
 * or refused with a {@link VerifyReason}.
 */
export type VerifyResult =
  | { valid: true; keyId: string; clientName: string; newSignCount: number }
  | { valid: false; reason: VerifyReason };

/** The options every verification takes ({@link VerifyOptions}). */
export interface VerifyContext {
  /**
   * The keys the machine pinned. `signCount` is the count the assertion must not go below: the
   * key's latest stored count for a fresh approval, or, when a remembered approval (a private host
   * or a project directory) is checked again, the count recorded when it was first verified, so a
   * newer signature by the same key does not make an older remembered approval fail.
   */
  keys: PinnedKey[];
  /**
   * The deployment's origin (`http.publicUrl`), normalized here with `new URL(origin).origin`
   * (scheme, host and a non-default port; no path or trailing slash). Throws a `TypeError` when it
   * is not a URL: a configuration error, not a refusal.
   */
  origin: string;
  /** The WebAuthn relying party id: the origin's host. */
  rpId: string;
  /** This device's org. */
  orgId: string;
  /** This device's id. */
  deviceId: string;
  /** The current time in epoch milliseconds. */
  now: number;
  /** Whether the nonce was spent before (`replayed`). The caller records it. */
  seen?: (nonce: string) => boolean;
  /**
   * The latest revocation time of the statement's subject or key, if any: a statement issued
   * before it, or within {@link CLOCK_SKEW_MS} after it, is `revoked`.
   */
  revokedBefore?: (s: SignedStatement) => number | undefined;
  /**
   * The machine's current keys epoch (`DeviceKeysRevision.epoch`): a statement naming another
   * enrollment is `revoked`. Exact, so the person can sign right after a `login` or `keys add`.
   */
  keysEpoch: string;
  /** The keys' enrollment time, if known: a statement issued before it is `revoked`. */
  enrolledAt?: number;
}

/**
 * What the statement must be bound to; every verification names one, so none verifies a
 * signature without checking what it approves:
 *
 * - `expect`: the operation's exact need ({@link ExpectedSubject});
 * - `service`: the calling host service (`<extension>.<service>`, §6.10 `verify`): a `host-call`
 *   of this service, or a delegation listing it; anything else, a `host-service` start statement
 *   included (it approves the start, not the running service's calls), is `wrong_service`;
 * - `recorded`: a recorded statement the kernel delivered (`isRecordedStatement`); the caller then
 *   applies its kind and subject.
 *
 * A statement that does not fit `expect` or `recorded` is `bad_signature`: the signature does not
 * cover this operation.
 */
export type VerifyBinding =
  | { expect: ExpectedSubject; service?: never; recorded?: never }
  | { service: string; expect?: never; recorded?: never }
  | { recorded: true; expect?: never; service?: never };

/** The options of {@link verifySignedApproval}. */
export type VerifyOptions = VerifyContext & VerifyBinding;

const subtle = () => globalThis.crypto.subtle;

/** The order of the P-256 group, and half of it (the low-S bound). */
const P256_N = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;
const P256_HALF_N = P256_N >> 1n;

const toBigInt = (b: Uint8Array) => b.reduce((n, x) => (n << 8n) | BigInt(x), 0n);
function toBytes32(n: bigint): Uint8Array {
  const out = new Uint8Array(32);
  for (let i = 31; i >= 0; i--, n >>= 8n) out[i] = Number(n & 0xffn);
  return out;
}

/**
 * A DER ECDSA signature (`SEQUENCE { INTEGER r, INTEGER s }`, minimal positive integers) as the
 * raw `r‖s` WebCrypto takes, or null when it is not one for P-256 (`r` and `s` in `[1, n-1]`).
 *
 * A high `s` is normalized to `n - s` (low-S), not refused. Both forms are the same valid
 * signature for ECDSA, and authenticators do not normalize: the W3C WebAuthn test vector 16.2
 * signs with a high `s`, so refusing it would refuse real passkeys. Malleability is harmless here:
 * nothing is keyed by signature bytes (replay is the statement nonce's, revocation the digest's).
 */
function derToRaw(der: Uint8Array): Uint8Array<ArrayBuffer> | null {
  if (der.length < 8 || der[0] !== 0x30 || der[1] !== der.length - 2) return null;
  const ints: bigint[] = [];
  let at = 2;
  for (let i = 0; i < 2; i++) {
    if (der[at] !== 0x02) return null;
    const len = der[at + 1] as number;
    const start = at + 2;
    if (len < 1 || len > 33 || start + len > der.length) return null;
    const v = der.subarray(start, start + len);
    // a positive, minimal DER integer: a leading zero only before a high bit
    if ((v[0] as number) & 0x80) return null;
    if (v.length > 1 && v[0] === 0 && !((v[1] as number) & 0x80)) return null;
    ints.push(toBigInt(v));
    at = start + len;
  }
  if (at !== der.length) return null;
  const [r, s] = ints as [bigint, bigint];
  if (r < 1n || r >= P256_N || s < 1n || s >= P256_N) return null;
  const out = new Uint8Array(64);
  out.set(toBytes32(r), 0);
  out.set(toBytes32(s > P256_HALF_N ? P256_N - s : s), 32);
  return out;
}

const ALGORITHMS = {
  [-7]: {
    importParams: { name: "ECDSA", namedCurve: "P-256" },
    verifyParams: { name: "ECDSA", hash: "SHA-256" },
  },
  [-257]: {
    importParams: { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    verifyParams: { name: "RSASSA-PKCS1-v1_5" },
  },
  [-8]: { importParams: { name: "Ed25519" }, verifyParams: { name: "Ed25519" } },
} as const;

/** The smallest RSA modulus a pinned RS256 key may have, in bits. */
export const SIGNING_KEY_MIN_RSA_BITS = 2048;

/** Imports a key's SPKI under its declared algorithm; throws when it is not one. */
async function importKey(key: Pick<PinnedKey, "alg" | "publicKeySpki">) {
  const alg = ALGORITHMS[key.alg];
  const spki = fromBase64url(key.publicKeySpki);
  if (!alg || spki === null) throw new TypeError("the key is not base64url SPKI of a known alg");
  return subtle().importKey("spki", spki, alg.importParams, true, ["verify"]);
}

/**
 * The problem of a key to pin (a `key-add` subject, an enrolled key), or null: its SPKI must
 * import under the declared algorithm (P-256 for -7, Ed25519 for -8, RSA for -257 with a modulus
 * of at least {@link SIGNING_KEY_MIN_RSA_BITS} bits).
 */
export async function signingKeyIssue(
  key: Pick<PinnedKey, "alg" | "publicKeySpki">,
): Promise<string | null> {
  let imported: CryptoKeyLike;
  try {
    imported = (await importKey(key)) as CryptoKeyLike;
  } catch {
    return `publicKeySpki is not a key for alg ${key.alg}`;
  }
  if (key.alg === -257) {
    const bits = (imported.algorithm as { modulusLength?: number }).modulusLength ?? 0;
    if (bits < SIGNING_KEY_MIN_RSA_BITS)
      return `an RSA key has at least ${SIGNING_KEY_MIN_RSA_BITS} bits`;
  }
  return null;
}
type CryptoKeyLike = { algorithm: unknown };

/** Whether `signature` (DER for ECDSA) by `key` verifies over `data`. Throws on a bad key. */
async function verifyBytes(
  key: Pick<PinnedKey, "alg" | "publicKeySpki">,
  signature: Uint8Array<ArrayBuffer>,
  data: Uint8Array<ArrayBuffer>,
): Promise<boolean> {
  const raw = key.alg === -7 ? derToRaw(signature) : signature;
  if (raw === null) return false;
  const publicKey = await importKey(key);
  return subtle().verify(ALGORITHMS[key.alg].verifyParams, publicKey, raw, data);
}

const equalBytes = (a: Uint8Array, b: Uint8Array) =>
  a.length === b.length && a.every((x, i) => x === b[i]);

/**
 * Checks one WebAuthn assertion: `clientDataJSON` of type `webauthn.get` for `origin` (normalized
 * with `new URL(origin).origin`; not cross-origin) whose challenge is base64url of `challenge`,
 * `rpIdHash` = SHA-256(`rpId`), the UP flag and (unless `requireUserVerification` is false) the UV
 * flag, and the signature over `authenticatorData ‖ SHA-256(clientDataJSON)` by `key` (ES256 DER,
 * RS256 or EdDSA). The sign count is returned, not checked: {@link verifySignedApproval} checks
 * it. Signed approvals always require UV; `false` is for checking external vectors.
 *
 * @internal Exported for the external test vectors only; not for verifying approvals. It is a
 * partial check: `requireUserVerification: false` accepts an assertion made without the person's
 * verification, and it checks neither the sign count nor that the key is a passkey (not an app
 * key). Signed approvals go through {@link verifySignedApproval}.
 */
export async function verifyWebAuthnAssertion(
  signature: WebAuthnSignature,
  key: Pick<PinnedKey, "alg" | "publicKeySpki">,
  opts: {
    challenge: Uint8Array;
    origin: string;
    rpId: string;
    requireUserVerification?: boolean;
  },
): Promise<{ valid: true; signCount: number } | { valid: false }> {
  const no = { valid: false } as const;
  const origin = new URL(opts.origin).origin;
  const authData = fromBase64url(signature.authenticatorData);
  const clientData = fromBase64url(signature.clientDataJSON);
  const sig = fromBase64url(signature.signature);
  if (!authData || !clientData || !sig || authData.length < 37) return no;
  let client: unknown;
  try {
    client = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(clientData));
  } catch {
    return no;
  }
  if (typeof client !== "object" || client === null) return no;
  const c = client as Record<string, unknown>;
  if (c.type !== "webauthn.get" || c.origin !== origin || c.crossOrigin === true) return no;
  if (c.challenge !== base64url(opts.challenge)) return no;
  const rpIdHash = await sha256Bytes(new TextEncoder().encode(opts.rpId));
  if (!equalBytes(authData.subarray(0, 32), rpIdHash)) return no;
  const flags = authData[32] as number;
  if (!(flags & 0x01)) return no;
  if (opts.requireUserVerification !== false && !(flags & 0x04)) return no;
  const signed = new Uint8Array(authData.length + 32);
  signed.set(authData, 0);
  signed.set(await sha256Bytes(clientData), authData.length);
  try {
    if (!(await verifyBytes(key, sig, signed))) return no;
  } catch {
    return no;
  }
  return {
    valid: true,
    signCount: new DataView(authData.buffer, authData.byteOffset).getUint32(33),
  };
}

/** Whether a statement fits the binding's `expect` or `recorded` (the service is checked apart). */
function fitsBinding(s: SignedStatement, opts: VerifyBinding): boolean {
  if (opts.recorded === true) return isRecordedStatement(s);
  const e = opts.expect;
  // no binding at all (a caller outside the types): fail closed
  if (e === undefined) return false;
  if (e.kind === "delegation") return s.kind === "delegation";
  return e.kind === s.kind && e.subject === s.subject && e.lifetime === s.lifetime;
}

/**
 * Verifies a signed approval (§5.4, §6.10). In order: the shape and the rules of its kind
 * (`malformed`); a pinned key (`unknown_key`); the signature or assertion, a sign count not below
 * the passed one when not zero, and the statement's origin (`bad_signature`); for a `key-add`, the
 * added key itself, imported only now that the statement is authentic (`malformed`); the org and
 * device (`wrong_device`); the binding ({@link VerifyBinding}:
 * `wrong_service`, or `bad_signature` when the signature does not cover this operation); the time
 * (`not_yet_valid` past {@link CLOCK_SKEW_MS}, `expired`); another keys epoch, the enrollment time
 * and a revocation within the clock skew (`revoked`); then the nonce (`replayed`). Only an authentic statement reaches the checks after
 * the signature.
 *
 * The sign count: equal to `key.signCount` is allowed, so a remembered approval can be checked
 * again; the caller passes the count that applies ({@link VerifyContext.keys}) and stores
 * `newSignCount` only for a fresh approval.
 */
export async function verifySignedApproval(
  a: SignedApproval,
  opts: VerifyOptions,
): Promise<VerifyResult> {
  const refuse = (reason: VerifyReason): VerifyResult => ({ valid: false, reason });
  const origin = new URL(opts.origin).origin;
  let approval: SignedApproval;
  try {
    approval = parseSignedApproval(a);
  } catch {
    return refuse("malformed");
  }
  const s = approval.statement;
  if (approval.rememberOnly || statementIssue(s) !== null) return refuse("malformed");
  if (s.kind === "host-call" && s.subject !== (await hostCallSubject(s.scope ?? null)))
    return refuse("malformed");
  const key = opts.keys.find((k) => k.keyId === approval.keyId);
  if (!key) return refuse("unknown_key");
  const digest = await statementDigest(s);
  let count: number | null = null;
  try {
    const sig = approval.signature;
    if (sig.type === "webauthn") {
      if (key.kind === "webauthn") {
        const r = await verifyWebAuthnAssertion(sig, key, {
          challenge: digest,
          origin,
          rpId: opts.rpId,
        });
        if (r.valid && !(r.signCount !== 0 && r.signCount < key.signCount)) count = r.signCount;
      }
    } else {
      const signature = fromBase64url(sig.signature);
      const ok =
        key.kind === "app" &&
        key.alg === -7 &&
        signature !== null &&
        (await verifyBytes(key, signature, new Uint8Array(digest)));
      if (ok) count = key.signCount;
    }
  } catch {
    count = null;
  }
  if (count === null || s.origin !== origin) return refuse("bad_signature");
  // the added key is imported only for an authentic statement
  if (s.kind === "key-add" && (await signingKeyIssue(parseSigningKeySubject(s.subject))) !== null)
    return refuse("malformed");
  if (s.orgId !== opts.orgId || s.deviceId !== opts.deviceId) return refuse("wrong_device");
  const delegation = s.kind === "delegation" ? parseDelegationBody(s.subject) : undefined;
  if (opts.service !== undefined) {
    const covers = delegation
      ? (delegation.services ?? []).includes(opts.service)
      : s.kind === "host-call" && s.service === opts.service;
    if (!covers) return refuse("wrong_service");
  } else if (!fitsBinding(s, opts)) return refuse("bad_signature");
  if (s.issuedAt > opts.now + CLOCK_SKEW_MS) return refuse("not_yet_valid");
  if (delegation && delegation.notBefore > opts.now + CLOCK_SKEW_MS) return refuse("not_yet_valid");
  if (opts.now >= s.expiresAt) return refuse("expired");
  // the enrollment is bound exactly: the statement names the machine's keys epoch
  if (s.keysEpoch !== opts.keysEpoch) return refuse("revoked");
  if (opts.enrolledAt !== undefined && s.issuedAt < opts.enrolledAt) return refuse("revoked");
  // a revocation of the subject or key refuses what was issued up to the clock skew after it: a
  // statement may carry an `issuedAt` up to CLOCK_SKEW_MS ahead, so one signed before the
  // revocation could otherwise pass (the person signs again a couple of minutes later)
  const revokedAt = opts.revokedBefore?.(s);
  if (revokedAt !== undefined && s.issuedAt < revokedAt + CLOCK_SKEW_MS) return refuse("revoked");
  if (opts.seen?.(s.nonce)) return refuse("replayed");
  return {
    valid: true,
    keyId: key.keyId,
    clientName: key.clientName,
    newSignCount: Math.max(key.signCount, count),
  };
}
