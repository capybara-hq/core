/**
 * The verifier of signed approvals (device model simplification design §5.4 and §6.10): a
 * WebAuthn assertion or a mobile app key signature over a statement's digest, checked against the
 * keys a machine pinned, then the statement against the operation. WebCrypto only (no dependency),
 * so `capybara-device`, the kernel and the clients share it. Replay, revocation times and the
 * enrollment cutoff are injected: callers own those stores.
 */

import {
  type ApprovalKind,
  CLOCK_SKEW_MS,
  hostCallSubject,
  type Lifetime,
  type PinnedKey,
  parseDelegationBody,
  parseSignedApproval,
  type SignedApproval,
  type SignedStatement,
  statementDigest,
  statementIssue,
  type VerifyReason,
} from "./device-signed-approval.js";
import { base64url, fromBase64url, sha256Bytes } from "./device-signing-bytes.js";

/** What the operation needs the statement to approve: its kind and, when given, subject and lifetime. */
export interface ExpectedSubject {
  kind: ApprovalKind;
  subject?: string;
  lifetime?: Lifetime;
}

/**
 * The verdict on a signed approval: valid, with the signing key and the sign count to store
 * (`newSignCount`: the larger of the pinned and the asserted count; an app key keeps its count),
 * or refused with a {@link VerifyReason}.
 */
export type VerifyResult =
  | { valid: true; keyId: string; clientName: string; newSignCount: number }
  | { valid: false; reason: VerifyReason };

/** The options of {@link verifySignedApproval}. */
export interface VerifyOptions {
  /** The keys the machine pinned. */
  keys: PinnedKey[];
  /** The deployment's origin (`http.publicUrl`). */
  origin: string;
  /** The WebAuthn relying party id: the origin's host. */
  rpId: string;
  /** This device's id. */
  deviceId: string;
  /** The current time in epoch milliseconds. */
  now: number;
  /** What the operation needs approved; a statement for anything else is `bad_signature`. */
  expect?: ExpectedSubject;
  /**
   * The calling host service (`<extension>.<service>`): the statement must be a `host-service` or
   * `host-call` of this service, or a delegation listing it; else `wrong_service`.
   */
  service?: string;
  /** Whether the nonce was spent before (`replayed`). The caller records it. */
  seen?: (nonce: string) => boolean;
  /**
   * The latest revocation time of the statement's subject or key, if any: a statement issued
   * before it is `revoked`.
   */
  revokedBefore?: (s: SignedStatement) => number | undefined;
  /** The keys' enrollment time: every statement issued before it is `revoked`. */
  enrolledAt?: number;
}

const subtle = () => globalThis.crypto.subtle;

/**
 * A DER ECDSA signature (`SEQUENCE { INTEGER r, INTEGER s }`) as the raw `r‖s` WebCrypto takes,
 * or null when it is not one for P-256.
 */
function derToRaw(der: Uint8Array): Uint8Array<ArrayBuffer> | null {
  if (der.length < 8 || der[0] !== 0x30 || der[1] !== der.length - 2) return null;
  const out = new Uint8Array(64);
  let at = 2;
  for (const half of [0, 1]) {
    if (der[at] !== 0x02) return null;
    const len = der[at + 1] as number;
    const start = at + 2;
    if (len < 1 || len > 33 || start + len > der.length) return null;
    let v = der.subarray(start, start + len);
    // a positive DER integer: a leading zero only before a high bit
    if ((v[0] as number) & 0x80) return null;
    if (v.length > 1 && v[0] === 0 && !((v[1] as number) & 0x80)) return null;
    if (v[0] === 0 && v.length > 1) v = v.subarray(1);
    if (v.length > 32) return null;
    out.set(v, half * 32 + 32 - v.length);
    at = start + len;
  }
  return at === der.length ? out : null;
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

/** Whether `signature` (DER for ECDSA) by `key` verifies over `data`. Throws on a bad key. */
async function verifyBytes(
  key: PinnedKey,
  signature: Uint8Array<ArrayBuffer>,
  data: Uint8Array<ArrayBuffer>,
): Promise<boolean> {
  const alg = ALGORITHMS[key.alg];
  if (!alg) return false;
  const spki = fromBase64url(key.publicKeySpki);
  if (spki === null) return false;
  const raw = key.alg === -7 ? derToRaw(signature) : signature;
  if (raw === null) return false;
  const publicKey = await subtle().importKey("spki", spki, alg.importParams, false, ["verify"]);
  return subtle().verify(alg.verifyParams, publicKey, raw, data);
}

const equalBytes = (a: Uint8Array, b: Uint8Array) =>
  a.length === b.length && a.every((x, i) => x === b[i]);

/**
 * Checks a WebAuthn assertion: `rpIdHash` = SHA-256(rpId), UP and UV set, `clientDataJSON` of
 * type `webauthn.get` for `origin` (not cross-origin) whose challenge is the digest, the
 * signature over `authenticatorData ‖ SHA-256(clientDataJSON)`, and a sign count that does not go
 * backwards when it is not zero. Returns the asserted count, or null.
 */
async function webauthnCount(
  a: SignedApproval,
  key: PinnedKey,
  digest: Uint8Array,
  opts: VerifyOptions,
): Promise<number | null> {
  if (a.signature.type !== "webauthn" || key.kind !== "webauthn") return null;
  const authData = fromBase64url(a.signature.authenticatorData);
  const clientData = fromBase64url(a.signature.clientDataJSON);
  const signature = fromBase64url(a.signature.signature);
  if (!authData || !clientData || !signature || authData.length < 37) return null;
  let client: unknown;
  try {
    client = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(clientData));
  } catch {
    return null;
  }
  if (typeof client !== "object" || client === null) return null;
  const c = client as Record<string, unknown>;
  if (c.type !== "webauthn.get" || c.origin !== opts.origin || c.crossOrigin === true) return null;
  if (c.challenge !== base64url(digest)) return null;
  const rpIdHash = await sha256Bytes(new TextEncoder().encode(opts.rpId));
  if (!equalBytes(authData.subarray(0, 32), rpIdHash)) return null;
  const flags = authData[32] as number;
  if (!(flags & 0x01) || !(flags & 0x04)) return null;
  const count = new DataView(authData.buffer, authData.byteOffset).getUint32(33);
  if (count !== 0 && count < key.signCount) return null;
  const signed = new Uint8Array(authData.length + 32);
  signed.set(authData, 0);
  signed.set(await sha256Bytes(clientData), authData.length);
  return (await verifyBytes(key, signature, signed)) ? count : null;
}

/**
 * Verifies a signed approval (§5.4, §6.10). In order: the shape and the rules of its kind
 * (`malformed`), a pinned key (`unknown_key`), the signature or assertion and the statement's
 * origin (`bad_signature`), the device (`wrong_device`), the calling service (`wrong_service`),
 * the expected subject (`bad_signature`: the signature does not cover this operation), the time
 * (`not_yet_valid` past {@link CLOCK_SKEW_MS}, `expired`), revocation and the enrollment cutoff
 * (`revoked`), then the nonce (`replayed`). Only an authentic statement reaches the checks after
 * the signature.
 *
 * The sign count is checked against `key.signCount`: equal is allowed, so a remembered approval
 * can be checked again; a caller stores `newSignCount`.
 */
export async function verifySignedApproval(
  a: SignedApproval,
  opts: VerifyOptions,
): Promise<VerifyResult> {
  const refuse = (reason: VerifyReason): VerifyResult => ({ valid: false, reason });
  let approval: SignedApproval;
  try {
    approval = parseSignedApproval(a);
  } catch {
    return refuse("malformed");
  }
  const s = approval.statement;
  if (statementIssue(s) !== null) return refuse("malformed");
  if (s.kind === "host-call" && s.subject !== (await hostCallSubject(s.scope ?? null)))
    return refuse("malformed");
  const key = opts.keys.find((k) => k.keyId === approval.keyId);
  if (!key) return refuse("unknown_key");
  const digest = await statementDigest(s);
  let count: number | null;
  try {
    if (approval.signature.type === "webauthn")
      count = await webauthnCount(approval, key, digest, opts);
    else {
      const signature = fromBase64url(approval.signature.signature);
      const ok =
        key.kind === "app" &&
        key.alg === -7 &&
        signature !== null &&
        (await verifyBytes(key, signature, new Uint8Array(digest)));
      count = ok ? key.signCount : null;
    }
  } catch {
    count = null;
  }
  if (count === null || s.origin !== opts.origin) return refuse("bad_signature");
  if (s.deviceId !== opts.deviceId) return refuse("wrong_device");
  const delegation = s.kind === "delegation" ? parseDelegationBody(s.subject) : undefined;
  if (opts.service !== undefined) {
    const covers = delegation
      ? (delegation.services ?? []).includes(opts.service)
      : (s.kind === "host-service" || s.kind === "host-call") && s.service === opts.service;
    if (!covers) return refuse("wrong_service");
  }
  const e = opts.expect;
  if (
    e &&
    (e.kind !== s.kind ||
      (e.subject !== undefined && e.subject !== s.subject) ||
      (e.lifetime !== undefined && e.lifetime !== s.lifetime))
  )
    return refuse("bad_signature");
  if (s.issuedAt > opts.now + CLOCK_SKEW_MS) return refuse("not_yet_valid");
  if (delegation && delegation.notBefore > opts.now + CLOCK_SKEW_MS) return refuse("not_yet_valid");
  if (opts.now >= s.expiresAt) return refuse("expired");
  if (opts.enrolledAt !== undefined && s.issuedAt < opts.enrolledAt) return refuse("revoked");
  const revokedAt = opts.revokedBefore?.(s);
  if (revokedAt !== undefined && s.issuedAt < revokedAt) return refuse("revoked");
  if (opts.seen?.(s.nonce)) return refuse("replayed");
  return {
    valid: true,
    keyId: key.keyId,
    clientName: key.clientName,
    newSignCount: Math.max(key.signCount, count),
  };
}
