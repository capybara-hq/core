import { createHash, createHmac, timingSafeEqual } from "node:crypto";

const MAX_ENVELOPE_BYTES = 128 * 1024;
const MAX_DEPTH = 32;
const CLOCK_SKEW_MS = 1000;

export class InvalidExtensionEnvelope extends Error {}

export class ExtensionEnvelopeClockSkew extends Error {}

export interface EnvelopeKeyring {
  active: string;
  keys: Readonly<Record<string, string>>;
}

interface EnvelopeBody {
  issuedAt: number;
  causeWindow?: { createdAt: number; expiresAt: number };
}

export interface SignedEnvelope<T extends EnvelopeBody> {
  keyId: string;
  body: T;
  signature: string;
}

function canonicalize(value: unknown, depth: number): unknown {
  if (depth > MAX_DEPTH) throw new Error("Extension effect is nested too deeply");
  if (value === null || typeof value === "boolean" || typeof value === "string") return value;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (Array.isArray(value)) return value.map((part) => canonicalize(part, depth + 1));
  if (
    typeof value === "object" &&
    value !== null &&
    Object.getPrototypeOf(value) === Object.prototype
  ) {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([, part]) => part !== undefined)
        .sort(([a], [b]) => {
          if (a === b) return 0;
          return a < b ? -1 : 1;
        })
        .map(([key, part]) => [key, canonicalize(part, depth + 1)]),
    );
  }
  throw new Error("Extension effects must use plain JSON values");
}

function canonicalJson(value: unknown): string {
  const result = JSON.stringify(canonicalize(value, 0));
  if (Buffer.byteLength(result) > MAX_ENVELOPE_BYTES) {
    throw new Error("Extension effect exceeds the size limit");
  }
  return result;
}

export function effectHash(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value)).digest("hex");
}

function signatureOf<T extends EnvelopeBody>(
  ring: EnvelopeKeyring,
  keyId: string,
  body: T,
): Buffer {
  const key = Object.hasOwn(ring.keys, keyId)
    ? Buffer.from(ring.keys[keyId] ?? "", "base64url")
    : null;
  if (key?.length !== 32)
    throw new InvalidExtensionEnvelope("Unknown extension effect signature key");
  return createHmac("sha256", key)
    .update("capybara:extension-outbox:v1\0")
    .update(canonicalJson({ keyId, body }))
    .digest();
}

export function signEnvelope<T extends EnvelopeBody>(
  ring: EnvelopeKeyring,
  body: T,
): SignedEnvelope<T> {
  const keyId = ring.active;
  return { keyId, body, signature: signatureOf(ring, keyId, body).toString("base64url") };
}

export function verifyEnvelope<T extends EnvelopeBody>(
  ring: EnvelopeKeyring,
  envelope: SignedEnvelope<T>,
  now = Date.now(),
): T {
  try {
    const expected = signatureOf(ring, envelope.keyId, envelope.body);
    const provided = Buffer.from(envelope.signature, "base64url");
    if (provided.length !== expected.length || !timingSafeEqual(expected, provided)) {
      throw new InvalidExtensionEnvelope("Invalid extension effect signature");
    }
  } catch (error) {
    if (error instanceof InvalidExtensionEnvelope) throw error;
    throw new InvalidExtensionEnvelope("Malformed extension effect signature");
  }
  const { issuedAt, causeWindow } = envelope.body;
  if (
    !Number.isSafeInteger(issuedAt) ||
    issuedAt < 0 ||
    (causeWindow !== undefined &&
      (!Number.isSafeInteger(causeWindow.createdAt) ||
        !Number.isSafeInteger(causeWindow.expiresAt) ||
        issuedAt < causeWindow.createdAt ||
        issuedAt >= causeWindow.expiresAt))
  ) {
    throw new InvalidExtensionEnvelope("Invalid extension effect issuance time");
  }
  if (issuedAt > now + CLOCK_SKEW_MS) {
    throw new ExtensionEnvelopeClockSkew("Extension effect issuance is ahead of the relay clock");
  }
  return envelope.body;
}
