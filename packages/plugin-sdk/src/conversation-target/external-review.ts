import { createHash } from "node:crypto";
import { strictRecord } from "../device-control-fields.js";
import { denseEntries } from "../external-event-fields.js";
import { oneOf, type TargetOption } from "./contract.js";

export type ExternalReviewScope = "once" | "turn" | "session";
export const EXTERNAL_REVIEW_FAILURES = Object.freeze([
  "capture_failed",
  "truncated",
  "too_large",
] as const);

/** Capture evidence only. Always verify the live request and authority separately. */
export type ExternalReview = {
  /** Relevant fields the source did not provide, even when capture was complete. */
  missing: string[];
  /** Actual effects keyed by the exact positive option IDs. */
  scopes: Record<string, ExternalReviewScope>;
} & (
  | { complete: true; text: string; reason: null; digest: string }
  | { complete: false; text: null; reason: (typeof EXTERNAL_REVIEW_FAILURES)[number]; digest: null }
);

export const reviewByteLimit = 65536;

/** UTF-8 bytes after JSON escaping, excluding just the enclosing quotes. */
export function externalReviewTextBytes(text: string): number {
  if (typeof text !== "string" || /\p{Cs}/u.test(text))
    throw new TypeError("review text must be valid Unicode");
  return Buffer.byteLength(JSON.stringify(text)) - 2;
}

function parseScopes(value: unknown, options: readonly TargetOption[]): ExternalReview["scopes"] {
  const positive = options.filter(
    ({ answer }) => answer?.decision === "allow" || answer?.decision === "allow-session",
  );
  if (new Set(options.map((o) => o.id)).size !== options.length)
    throw new TypeError("review requires unique option IDs");
  // Read own data properties directly. Even "__proto__" is a valid option ID.
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    ![null, Object.prototype].includes(Object.getPrototypeOf(value)) ||
    Reflect.ownKeys(value).length !== positive.length
  )
    throw new TypeError("review.scopes must match positive option IDs");
  return Object.fromEntries(
    positive.map(({ id, answer }) => {
      const scope = Object.getOwnPropertyDescriptor(value, id)?.value;
      if (
        answer?.decision === "allow-session"
          ? scope !== "session"
          : scope !== "once" && scope !== "turn"
      )
        throw new TypeError("review.scopes must match the offered decision");
      return [id, scope];
    }),
  );
}

/** Validate evidence against already parsed options. Never infer completeness from absent fields. */
export function parseExternalReview(
  value: unknown,
  options: readonly TargetOption[],
): ExternalReview {
  const fields = ["text", "complete", "reason", "digest", "missing", "scopes"];
  const row = strictRecord(value, fields, "review");
  if (fields.some((key) => !Object.hasOwn(row, key)))
    throw new TypeError("review requires all fields");
  const missing = denseEntries(row.missing, "review.missing", reviewByteLimit).map((name) => {
    if (typeof name !== "string" || !name.trim() || /\p{Cs}/u.test(name))
      throw new TypeError("review.missing requires field names");
    return name;
  });
  const scopes = parseScopes(row.scopes, options);
  const { complete, text, digest, reason } = row;
  if (complete === false && text === null && digest === null)
    return {
      complete,
      text,
      digest,
      reason: oneOf(row, "reason", "review", EXTERNAL_REVIEW_FAILURES),
      missing,
      scopes,
    };
  if (complete !== true || typeof text !== "string" || !text || reason !== null)
    throw new TypeError("review requires complete text or a capture failure");
  if (externalReviewTextBytes(text) > reviewByteLimit)
    throw new TypeError(`review.text exceeds ${reviewByteLimit} encoded bytes`);
  if (typeof digest !== "string" || digest !== createHash("sha256").update(text).digest("hex"))
    throw new TypeError("review.digest must match the SHA-256 of the exact UTF-8 text");
  return { complete, text, digest, reason, missing, scopes };
}
