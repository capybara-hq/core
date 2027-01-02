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

export type ExternalReviewFailure = (typeof EXTERNAL_REVIEW_FAILURES)[number];

/** Localize these omission keys in English and Chinese. Use a generic explanation for unknown keys. */
export const EXTERNAL_REVIEW_KNOWN_MISSING = Object.freeze([
  "command",
  "cwd",
  "target",
  "diff",
  "scope",
] as const);

/**
 * Capture evidence only. Always verify the live request and authority separately.
 * The digest covers only text. Include omissions and actual option effects in that text.
 * Core must validate against the saved event only, never client-supplied scopes or labels.
 *
 * The event log replaces NUL with U+FFFD for PostgreSQL jsonb. If the source contains NUL,
 * plugins must report complete: false with reason capture_failed. Never replace or delete it.
 *
 * On capture failure, send a request with complete: false, empty scopes and only real deny or
 * cancel options if available. Only when neither exists, omit the request, emit a parameter-free
 * external_notice with code approval_unavailable and cancel via the protocol. If cancellation
 * is unavailable, remain waiting for the user to stop the turn. The notice reports no outcome.
 *
 * Older hosts reject the entire batch on an unknown notice code. Plugins emitting this code
 * must set extension.manifest.sdk and package.json peerDependencies["@capybara-hq/plugin-sdk"]
 * to the same range with a minimum of the first SDK release containing approval_unavailable.
 * Upgrade every serving host to that SDK or later before enabling the plugin.
 */
export type ExternalReview = {
  /** Up to seven distinct source omissions, even when capture was complete. Each key matches ^[a-z][a-z0-9_]{0,31}$. */
  missing: string[];
  /** Actual effects keyed by the exact positive option IDs. */
  scopes: Record<string, ExternalReviewScope>;
} & (
  | { complete: true; text: string; reason: null; digest: string }
  | { complete: false; text: null; reason: ExternalReviewFailure; digest: null }
);

export const reviewByteLimit = 65536;

function validateUnicode(text: string): void {
  if (typeof text !== "string" || /[\0\p{Cs}]/u.test(text))
    throw new TypeError("review text must be valid Unicode without NUL");
}

/** Lowercase SHA-256 over the exact UTF-8 text, before any display annotations. */
export function externalReviewDigest(text: string): string {
  validateUnicode(text);
  return createHash("sha256").update(text).digest("hex");
}

/** UTF-8 bytes after JSON escaping, excluding just the enclosing quotes. */
export function externalReviewTextBytes(text: string): number {
  validateUnicode(text);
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

// Eight maximal keys and eight session scopes would require 1,026 bytes without text.
function parseMissing(value: unknown): string[] {
  const keys = new Set<string>();
  for (const key of denseEntries(value, "review.missing", 7)) {
    if (typeof key !== "string" || !/^[a-z][a-z0-9_]{0,31}$/.test(key) || keys.has(key))
      throw new TypeError("review.missing requires distinct lowercase field keys");
    keys.add(key);
  }
  return [...keys];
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
  const missing = parseMissing(row.missing);
  const scopes = parseScopes(row.scopes, options);
  const { complete, text, digest, reason } = row;
  if (complete === false && text === null && digest === null) {
    if (
      !options.length ||
      options.some(({ answer }) => answer?.decision !== "deny" && answer?.decision !== "cancel")
    )
      throw new TypeError("failed review requires only deny or cancel options");
    return {
      complete,
      text,
      digest,
      reason: oneOf(row, "reason", "review", EXTERNAL_REVIEW_FAILURES),
      missing,
      scopes,
    };
  }
  if (
    complete !== true ||
    typeof text !== "string" ||
    !/[^\s\p{White_Space}\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}]/u.test(text) ||
    reason !== null
  )
    throw new TypeError("review requires complete text or a capture failure");
  if (externalReviewTextBytes(text) > reviewByteLimit)
    throw new TypeError(`review.text exceeds ${reviewByteLimit} encoded bytes`);
  if (typeof digest !== "string" || digest !== externalReviewDigest(text))
    throw new TypeError("review.digest must match the SHA-256 of the exact UTF-8 text");
  return { complete, text, digest, reason, missing, scopes };
}
