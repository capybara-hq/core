import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

/**
 * Caller authentication (the coordinator's ruling on #2304): only a holder of the per-deployment
 * caller secret (`sandbox.engineGuard.callerSecret`: the kernel replicas and the guard, never a
 * lane or a sandbox) can attest.
 *
 * Per connection: `GET /_capybara/challenge` answers a fresh 32-byte nonce, bound to that
 * connection, single-use and valid for 10 s. The attest then carries
 * `x-capybara-caller: hex(HMAC-SHA256(secret, "cap engine caller v1" ‖ nonce ‖ request line))`,
 * where the request line is `GET /_capybara/attest HTTP/1.1`.
 */
export const CHALLENGE_PATH = "/_capybara/challenge";
export const CALLER_HEADER = "x-capybara-caller";
export const CALLER_DOMAIN = "cap engine caller v1";
export const CALLER_NONCE_BYTES = 32;
export const CALLER_NONCE_TTL_MS = 10_000;
export const MIN_CALLER_SECRET_BYTES = 32;

/** The proof a caller sends; the kernel's attest client computes the same (C3). */
export function callerProof(secret: string, nonce: Buffer, requestLine: string): Buffer {
  return createHmac("sha256", secret)
    .update(CALLER_DOMAIN)
    .update(nonce)
    .update(requestLine)
    .digest();
}

export interface Challenge {
  nonce: Buffer;
  issuedAt: number;
}

export function issueChallenge(now: number): Challenge {
  return { nonce: randomBytes(CALLER_NONCE_BYTES), issuedAt: now };
}

/**
 * Whether `header` proves the secret over this connection's pending nonce. The caller consumes
 * the challenge before calling, so a nonce is never checked twice. Missing, expired, malformed and
 * wrong proofs are all one answer: false.
 */
export function verifyCaller(
  secret: string,
  challenge: Challenge | undefined,
  header: readonly string[] | undefined,
  requestLine: string,
  now: number,
): boolean {
  if (!challenge || now - challenge.issuedAt > CALLER_NONCE_TTL_MS) return false;
  const proof = header?.length === 1 ? header[0] : undefined;
  if (proof === undefined || !/^[0-9a-f]{64}$/.test(proof)) return false;
  return timingSafeEqual(
    Buffer.from(proof, "hex"),
    callerProof(secret, challenge.nonce, requestLine),
  );
}
