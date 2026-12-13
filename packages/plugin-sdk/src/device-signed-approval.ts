/**
 * Signed approvals (device model simplification design §5.4 and §6.10): the statements a person
 * signs with a key of their own (a WebAuthn passkey or the mobile app's key), their canonical form
 * and digest, the subjects each kind names, delegations, and the head of the machine's refusal.
 * The verifier is `verifySignedApproval` (`device-webauthn-verify.ts`). WebCrypto only, so that a
 * browser, the mobile app, the kernel and `capybara-device` share one implementation.
 */

import { canonicalHost } from "./canonical-host.js";
import type { DeviceExecArgs } from "./device-protocol.js";
import { DEVICE_SERVICE_ID_RE, isSandboxScopeDeniedError } from "./device-provider.js";
import { MACHINE_CONSENT_EPOCH_RE, validatePrivateHost } from "./device-rules.js";
import { base64url, fromBase64url, hex, sha256Bytes, utf8 } from "./device-signing-bytes.js";
import { sortedJson } from "./sorted-json.js";
import type { JsonValue } from "./ui.js";

/** What a signed statement approves. */
export type ApprovalKind =
  | "outside-sandbox"
  | "private-host"
  | "directory"
  | "host-service"
  | "host-call"
  | "machine-consent"
  | "machine-consent-remove"
  | "delegation"
  | "key-add"
  | "key-remove";

/** The {@link ApprovalKind} values. */
export const APPROVAL_KINDS: readonly ApprovalKind[] = Object.freeze([
  "outside-sandbox",
  "private-host",
  "directory",
  "host-service",
  "host-call",
  "machine-consent",
  "machine-consent-remove",
  "delegation",
  "key-add",
  "key-remove",
]);

/**
 * How long a statement holds: `call` (15 minutes, used once), `conversation` (24 hours) or
 * `device` (until revoked; a recorded statement only within its delivery window).
 */
export type Lifetime = "call" | "conversation" | "device";
const LIFETIMES: readonly Lifetime[] = ["call", "conversation", "device"];

/**
 * A statement a person signs. Every number is an integer (a float throws); times are epoch
 * milliseconds; `nonce` is 16 random bytes in base64url. `subject` names what is approved, per
 * kind:
 *
 * - `outside-sandbox`: {@link outsideSandboxSubject} of the exec as sent;
 * - `private-host`: the host (`validatePrivateHost`);
 * - `directory`: the absolute, normalized path;
 * - `host-service`: {@link hostServiceStartSubject} of the start's files and arguments, with
 *   `service` (lifetime `call`: spent once, by the start's admission);
 * - `host-call`: {@link hostCallSubject} of `scope`, with `service`;
 * - `machine-consent` and `machine-consent-remove`: {@link machineConsentSubject};
 * - `delegation`: {@link delegationSubject} of the {@link DelegationBody};
 * - `key-add`: {@link signingKeySubject} of the added key; `key-remove`: the removed key's id.
 *
 * `service` and `scope` belong to `host-service` and `host-call` only (§6.10); `text` is what the
 * signer was shown. `keysEpoch` is the machine's keys epoch (`DeviceKeysRevision.epoch`, which
 * the kernel mirrors from the hello): a statement holds only for the enrollment it names, so a
 * new `login` or `keys add` refuses everything signed before it, with no clock involved.
 */
export interface SignedStatement {
  v: 1;
  origin: string;
  orgId: string;
  deviceId: string;
  keysEpoch: string;
  kind: ApprovalKind;
  subject: string;
  lifetime: Lifetime;
  service?: string;
  scope?: JsonValue;
  text?: { zh: string; en: string };
  conversationId?: string;
  toolCallId?: string;
  issuedAt: number;
  expiresAt: number;
  nonce: string;
}

/**
 * A machine consent question a signed statement answers remotely (§5.4, amendments of
 * 2026-12-12): the outside-sandbox switch; the host-services switch together with a service's
 * first start (the machine's combined dialog); or a service's start or "updated" files. `digest`
 * is the kernel's `deviceServiceFilesDigest` of the start's files, `entry` the start's entry and
 * `argsDigest` the {@link hostServiceArgsDigest} of its arguments.
 */
export type MachineConsentSubject =
  | { switch: "outside-sandbox" }
  | { switch: "host-services"; service: string; digest: string; entry: string; argsDigest: string }
  | { service: string; digest: string; entry: string; argsDigest: string };

/** The kinds a delegation may grant. */
export type DelegationKind = "outside-sandbox" | "directory" | "private-host" | "host-service";
const DELEGATION_KINDS: readonly DelegationKind[] = [
  "outside-sandbox",
  "directory",
  "private-host",
  "host-service",
];

/**
 * What a delegation grants (its statement's subject is {@link delegationSubject} of it): the
 * kinds, directories inside the listed roots only, the listed private hosts and services, and
 * per service the plugin's claims (enforced by the service, §6.10). Bound to exactly one
 * conversation or automation task; at most {@link DELEGATION_MAX_MS} long.
 */
export interface DelegationBody {
  deviceId: string;
  kinds: DelegationKind[];
  directories?: string[];
  hosts?: string[];
  services?: string[];
  serviceScopes?: Record<string, JsonValue>;
  conversationId?: string;
  taskId?: string;
  notBefore: number;
  expiresAt: number;
}

/** A WebAuthn assertion over the statement digest; every field in base64url. */
export type WebAuthnSignature = {
  type: "webauthn";
  credentialId: string;
  authenticatorData: string;
  clientDataJSON: string;
  signature: string;
};

/**
 * A mobile app key's signature: ECDSA P-256 with SHA-256 over the 32 digest bytes, DER-encoded
 * (X9.62, as the Secure Enclave and Android Keystore produce), in base64url.
 */
export type AppKeySignature = { type: "app"; signature: string };

/** A signed statement with the id of the pinned key that signed it. */
export interface SignedApproval {
  /** Transport only. Verify and remember before dispatch, never use as authority for this operation. */
  rememberOnly?: true;
  statement: SignedStatement;
  keyId: string;
  signature: WebAuthnSignature | AppKeySignature;
}

/**
 * A signing key a machine pins: a passkey (`webauthn`, COSE algorithm ES256 -7, RS256 -257 or
 * EdDSA -8) or the mobile app key (`app`, always -7). `publicKeySpki` is the DER SPKI in
 * base64url; `signCount` the last WebAuthn sign count seen (0 for an app key).
 */
export interface PinnedKey {
  keyId: string;
  kind: "webauthn" | "app";
  alg: -7 | -257 | -8;
  publicKeySpki: string;
  clientName: string;
  signCount: number;
}

/**
 * Why a signed approval was refused (§6.10): the signature or the assertion does not hold, or does
 * not cover this operation (`bad_signature`); the key is not pinned (`unknown_key`); another
 * device or service; outside its time; a spent nonce; revoked, or issued before a revocation or
 * the enrollment; or not a well-formed statement (`malformed`).
 */
export type VerifyReason =
  | "bad_signature"
  | "unknown_key"
  | "wrong_device"
  | "wrong_service"
  | "expired"
  | "not_yet_valid"
  | "replayed"
  | "revoked"
  | "malformed";
/** The {@link VerifyReason} values. */
export const VERIFY_REASONS: readonly VerifyReason[] = Object.freeze([
  "bad_signature",
  "unknown_key",
  "wrong_device",
  "wrong_service",
  "expired",
  "not_yet_valid",
  "replayed",
  "revoked",
  "malformed",
]);

/**
 * Why the machine refused a widening part: a verify reason, no approval at all (`missing`), or
 * a valid approval the machine cannot remember because it already remembers as many as it can
 * (`full`: the person revokes some remembered approvals on the device page), or a host service
 * asking the machine to verify more often than it may (`rate_limited`, reported once a second).
 */
export type SignedAdmissionReason = VerifyReason | "missing" | "full" | "rate_limited";
/** The {@link SignedAdmissionReason} values. */
export const SIGNED_ADMISSION_REASONS: readonly SignedAdmissionReason[] = Object.freeze([
  ...VERIFY_REASONS,
  "missing",
  "full",
  "rate_limited",
]);
const ADMISSION_REASONS: readonly string[] = SIGNED_ADMISSION_REASONS;

/**
 * An owed signed operation the kernel delivers to a machine (the `signed` device operation):
 * statement digests to revoke ({@link statementDigestId}), a deferred approval to verify without
 * spending its nonce, or one recorded statement to apply
 * ({@link isRecordedStatement}: `machine-consent`, `machine-consent-remove`, `key-add`,
 * `key-remove`, a project's `directory`).
 */
export type DeviceSignedOp =
  | { type: "revocations"; digests: string[] }
  | { type: "remember"; approval: SignedApproval }
  | { type: "record"; approval: SignedApproval };

/**
 * The machine's answer to a {@link DeviceSignedOp}: applied, or refused with a verify reason,
 * `full` (no room to remember a verification), or
 * `never` (a machine consent the owner answered `never` on the machine; only the machine changes
 * it).
 */
export type DeviceSignedResult =
  | { applied: true }
  | { applied: false; reason: VerifyReason | "never" | "full" };

/** Lifetimes in milliseconds: `call` 15 minutes, `conversation` 24 hours. */
export const LIFETIME_MS = Object.freeze({ call: 900_000, conversation: 86_400_000 });
/** A recorded statement's delivery window: `expiresAt` at most this long after `issuedAt`. */
export const RECORDED_DELIVERY_MS = 900_000;
/** The longest delegation: 24 hours for a conversation, 30 days for an automation task. */
export const DELEGATION_MAX_MS = Object.freeze({ conversation: 86_400_000, task: 2_592_000_000 });
/** The largest scope ({@link scopeIssue}), in UTF-8 bytes of its canonical JSON. */
export const SIGNED_SCOPE_MAX_BYTES = 4096;

const NONCE_RE = /^[A-Za-z0-9_-]{21}[AQgw]$/;
/** A pinned key's id. */
export const SIGNING_KEY_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
/** A statement digest on the wire ({@link statementDigestId}): 32 bytes in base64url. */
export const STATEMENT_DIGEST_ID_RE = /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/;
const SHA256_SUBJECT_RE = /^sha256:[0-9a-f]{64}$/;
const STATEMENT_FIELDS = [
  "v",
  "origin",
  "orgId",
  "deviceId",
  "keysEpoch",
  "kind",
  "subject",
  "lifetime",
  "service",
  "scope",
  "text",
  "conversationId",
  "toolCallId",
  "issuedAt",
  "expiresAt",
  "nonce",
];
const MAX_SUBJECT = 32_768;
const MAX_TEXT = 4000;
const MAX_ID = 128;
const MAX_SCOPE_DEPTH = 32;

// ---------------------------------------------------------------------------------------------
// shapes

function plain(v: unknown, what: string): Record<string, unknown> {
  if (typeof v !== "object" || v === null || Array.isArray(v))
    throw new TypeError(`${what} must be an object`);
  const proto = Object.getPrototypeOf(v);
  if (proto !== Object.prototype && proto !== null)
    throw new TypeError(`${what} must be a plain object`);
  return v as Record<string, unknown>;
}

/** Own data properties only, each key in `allowed`; undefined values count as absent. */
function fields(v: unknown, allowed: readonly string[], what: string): Record<string, unknown> {
  const o = plain(v, what);
  const out: Record<string, unknown> = {};
  for (const key of Reflect.ownKeys(o)) {
    if (typeof key !== "string" || !allowed.includes(key))
      throw new TypeError(`${what} has an unknown field ${String(key)}`);
    const d = Object.getOwnPropertyDescriptor(o, key);
    if (!d || !("value" in d)) throw new TypeError(`${what}.${key} must be a data property`);
    if (d.value !== undefined) out[key] = d.value;
  }
  return out;
}

function str(v: unknown, what: string, max = MAX_ID): string {
  if (typeof v !== "string" || v.length === 0 || v.length > max)
    throw new TypeError(`${what} must be a string of 1 to ${max} characters`);
  return v;
}

function int(v: unknown, what: string): number {
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 0)
    throw new TypeError(`${what} must be a non-negative integer`);
  return v;
}

function list(v: unknown, max: number, what: string): unknown[] {
  if (!Array.isArray(v) || v.length > max)
    throw new TypeError(`${what} must be an array of at most ${max} entries`);
  return Array.from({ length: v.length }, (_, i) => {
    const d = Object.getOwnPropertyDescriptor(v, i);
    if (!d || !("value" in d)) throw new TypeError(`${what}[${i}] must be an array entry`);
    return d.value;
  });
}

function oneOf<T extends string>(v: unknown, values: readonly T[], what: string): T {
  if (!values.includes(v as T)) throw new TypeError(`${what} must be one of ${values.join(", ")}`);
  return v as T;
}

/** The problem of a JSON value with integers only, at most `depth` levels deep, or null. */
function jsonIssue(v: unknown, depth: number): string | null {
  if (depth > MAX_SCOPE_DEPTH) return `must be at most ${MAX_SCOPE_DEPTH} levels deep`;
  if (v === null || typeof v === "string" || typeof v === "boolean") return null;
  if (typeof v === "number")
    return Number.isSafeInteger(v) ? null : "numbers must be integers (no floats)";
  if (Array.isArray(v)) {
    for (let i = 0; i < v.length; i++) {
      const d = Object.getOwnPropertyDescriptor(v, i);
      if (!d || !("value" in d)) return "arrays must be dense";
      const issue = jsonIssue(d.value, depth + 1);
      if (issue) return issue;
    }
    return null;
  }
  if (typeof v === "object") {
    const proto = Object.getPrototypeOf(v);
    if (proto !== Object.prototype && proto !== null) return "objects must be plain";
    for (const key of Reflect.ownKeys(v)) {
      if (typeof key !== "string") return "keys must be strings";
      const d = Object.getOwnPropertyDescriptor(v, key);
      if (!d || !("value" in d) || d.value === undefined) return "values must be JSON data";
      const issue = jsonIssue(d.value, depth + 1);
      if (issue) return issue;
    }
    return null;
  }
  return "must be JSON data";
}

/**
 * The problem of a plugin scope (§6.10), or null when it is one: JSON data with integers only (no
 * floats), at most {@link SIGNED_SCOPE_MAX_BYTES} UTF-8 bytes of canonical JSON.
 */
export function scopeIssue(scope: JsonValue): string | null {
  if (scope === undefined) return "scope must be JSON data";
  const issue = jsonIssue(scope, 0);
  if (issue) return `scope ${issue}`;
  if (utf8(sortedJson(scope)).length > SIGNED_SCOPE_MAX_BYTES)
    return `scope must be at most ${SIGNED_SCOPE_MAX_BYTES} bytes of canonical JSON`;
  return null;
}

function copyJson<T>(v: T): T {
  return JSON.parse(sortedJson(v)) as T;
}

function deepFreeze<T>(v: T): T {
  if (v !== null && typeof v === "object") {
    for (const x of Object.values(v)) deepFreeze(x);
    Object.freeze(v);
  }
  return v;
}

/** The statement's fields checked and copied; throws a `TypeError` naming the field. */
function statementFields(s: unknown): SignedStatement {
  const o = fields(s, STATEMENT_FIELDS, "statement");
  if (o.v !== 1) throw new TypeError("statement.v must be 1");
  const out: SignedStatement = {
    v: 1,
    origin: str(o.origin, "statement.origin", 2048),
    orgId: str(o.orgId, "statement.orgId"),
    deviceId: str(o.deviceId, "statement.deviceId"),
    keysEpoch: str(o.keysEpoch, "statement.keysEpoch", 64),
    kind: oneOf(o.kind, APPROVAL_KINDS, "statement.kind"),
    subject: str(o.subject, "statement.subject", MAX_SUBJECT),
    lifetime: oneOf(o.lifetime, LIFETIMES, "statement.lifetime"),
    issuedAt: int(o.issuedAt, "statement.issuedAt"),
    expiresAt: int(o.expiresAt, "statement.expiresAt"),
    nonce: str(o.nonce, "statement.nonce", 22),
  };
  if (!NONCE_RE.test(out.nonce))
    throw new TypeError("statement.nonce must be 16 bytes in base64url");
  // "none" is the epoch a machine without keys reports: nothing is ever signed for it
  if (!MACHINE_CONSENT_EPOCH_RE.test(out.keysEpoch) || out.keysEpoch === "none")
    throw new TypeError("statement.keysEpoch must be a machine's keys epoch");
  if (o.service !== undefined) {
    out.service = str(o.service, "statement.service");
    if (!DEVICE_SERVICE_ID_RE.test(out.service))
      throw new TypeError("statement.service must be a device service id (<extension>.<name>)");
  }
  if (o.scope !== undefined) {
    const issue = scopeIssue(o.scope as JsonValue);
    if (issue) throw new TypeError(`statement.${issue}`);
    out.scope = copyJson(o.scope as JsonValue);
  }
  if (o.text !== undefined) {
    const t = fields(o.text, ["zh", "en"], "statement.text");
    out.text = {
      zh: str(t.zh, "statement.text.zh", MAX_TEXT),
      en: str(t.en, "statement.text.en", MAX_TEXT),
    };
  }
  if (o.conversationId !== undefined)
    out.conversationId = str(o.conversationId, "statement.conversationId");
  if (o.toolCallId !== undefined) out.toolCallId = str(o.toolCallId, "statement.toolCallId");
  return out;
}

/**
 * The canonical form of a statement: its sorted JSON (`sortedJson`), which the digest covers.
 * Throws a `TypeError` on an unknown field, a float or any malformed field.
 */
export function canonicalStatement(s: SignedStatement): string {
  return sortedJson(statementFields(s));
}

/** The SHA-256 of the statement's canonical form in UTF-8: the WebAuthn challenge. */
export async function statementDigest(s: SignedStatement): Promise<Uint8Array> {
  return sha256Bytes(utf8(canonicalStatement(s)));
}

/**
 * The digest as the wire names a statement (a revocation, a refusal event): base64url of
 * {@link statementDigest} ({@link STATEMENT_DIGEST_ID_RE}).
 */
export async function statementDigestId(s: SignedStatement): Promise<string> {
  return base64url(await statementDigest(s));
}

/**
 * The first 8 bytes of the SHA-256 of a key's DER SPKI (given in base64url or as bytes), as four
 * groups of four lowercase hex characters (`0a1b-2c3d-4e5f-6a7b`): what the machine prints and a
 * client shows, so a person can compare them.
 */
export async function keyFingerprint(spki: string | Uint8Array): Promise<string> {
  const bytes = typeof spki === "string" ? fromBase64url(spki) : new Uint8Array(spki);
  if (bytes === null || bytes.length === 0) throw new TypeError("spki must be base64url bytes");
  return (hex((await sha256Bytes(bytes)).slice(0, 8)).match(/.{4}/g) as string[]).join("-");
}

/** The shape of a {@link keyFingerprint}. */
export const KEY_FINGERPRINT_RE = /^[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}$/;

// ---------------------------------------------------------------------------------------------
// subjects

/**
 * Which fields of an exec, as sent on the wire, an `outside-sandbox` signature binds
 * ({@link outsideSandboxSubject}). Outside the sandbox nothing else limits what the command does,
 * so every field that changes an effect on the machine is bound:
 *
 * - `command`, `cwd`, `env`: what runs, where and with which environment;
 * - `timeoutMs`: how long it may run (a short approved check must not become a long-running one);
 * - background `outputPath`: where the machine writes the output (outside the sandbox the
 *   artifact root is `/`, so it decides which file is written);
 * - background `retainUntilMs`: how long the machine keeps the run's record and output.
 *
 * Not bound, because they change no effect on the machine: `maxOutputBytes` (how much output
 * returns to the kernel, capped by the machine), `tag` (the kernel's label to stop its own
 * commands), `actor` (who asked, for the log), `rules` (authority, verified separately) and the
 * background `taskId` (the run's name for its status and stop calls).
 *
 * The map is checked against `DeviceExecArgs` at compile time: a field added there fails to
 * compile until it is classified here, and a bound one joins the subject in the same change.
 */
export const OUTSIDE_SANDBOX_EXEC_FIELDS = Object.freeze({
  command: "bound",
  cwd: "bound",
  env: "bound",
  timeoutMs: "bound",
  background: "bound",
  maxOutputBytes: "unbound",
  tag: "unbound",
  actor: "unbound",
  rules: "unbound",
  // Kernel execution deadlines are installed independently of this retired signing surface.
  deadline: "unbound",
} as const satisfies Record<keyof DeviceExecArgs, "bound" | "unbound">);

/** The background start's own fields ({@link OUTSIDE_SANDBOX_EXEC_FIELDS}). */
export const OUTSIDE_SANDBOX_BACKGROUND_FIELDS = Object.freeze({
  outputPath: "bound",
  retainUntilMs: "bound",
  taskId: "unbound",
} as const satisfies Record<keyof NonNullable<DeviceExecArgs["background"]>, "bound" | "unbound">);

/**
 * The subject of an `outside-sandbox` statement: `sha256:` and the hex SHA-256 of the canonical
 * bound fields of the exec as sent on the wire ({@link OUTSIDE_SANDBOX_EXEC_FIELDS}:
 * `{ command, cwd, env, timeoutMs }`, plus `background: { outputPath, retainUntilMs }` for a
 * background start). Any change to them needs a new signature, so the kernel fixes these values
 * before it asks for the signature and sends exactly them.
 */
export async function outsideSandboxSubject(args: {
  command: string;
  cwd?: string;
  env?: Record<string, string>;
  timeoutMs: number;
  background?: { outputPath: string; retainUntilMs: number };
}): Promise<string> {
  const subject = {
    command: args.command,
    ...(args.cwd !== undefined && { cwd: args.cwd }),
    ...(args.env !== undefined && { env: args.env }),
    timeoutMs: args.timeoutMs,
    ...(args.background && {
      background: {
        outputPath: args.background.outputPath,
        retainUntilMs: args.background.retainUntilMs,
      },
    }),
  };
  const issue = jsonIssue(subject, 0);
  if (issue) throw new TypeError(`exec ${issue}`);
  return `sha256:${hex(await sha256Bytes(utf8(sortedJson(subject))))}`;
}

/**
 * The digest of a host service start's arguments: `sha256:` and the hex SHA-256 of their canonical
 * JSON (an empty array when there are none). A signature over a start binds its arguments with
 * it, so other arguments need a new signature.
 */
export async function hostServiceArgsDigest(args: readonly string[]): Promise<string> {
  if (!Array.isArray(args) || args.some((a) => typeof a !== "string"))
    throw new TypeError("host service arguments must be an array of strings");
  return `sha256:${hex(await sha256Bytes(utf8(sortedJson([...args]))))}`;
}

/**
 * The subject of a `host-service` statement (a start): `sha256:` and the hex SHA-256 of the
 * canonical `{ files, args }`: the start's `deviceServiceFilesDigest` and its
 * {@link hostServiceArgsDigest}.
 */
export async function hostServiceStartSubject(start: {
  filesDigest: string;
  argsDigest: string;
}): Promise<string> {
  for (const d of [start.filesDigest, start.argsDigest])
    if (!SHA256_SUBJECT_RE.test(d)) throw new TypeError("a start digest must be sha256:<hex>");
  return `sha256:${hex(
    await sha256Bytes(utf8(sortedJson({ files: start.filesDigest, args: start.argsDigest }))),
  )}`;
}

/** The subject of a `host-call` statement: `sha256:` and the hex SHA-256 of its canonical scope. */
export async function hostCallSubject(scope: JsonValue): Promise<string> {
  const issue = scopeIssue(scope);
  if (issue) throw new TypeError(issue);
  return `sha256:${hex(await sha256Bytes(utf8(sortedJson(scope))))}`;
}

/** Parses `subject` as canonical JSON (its sorted form), or throws a `TypeError`. */
function canonicalJson(subject: string, what: string): unknown {
  let v: unknown;
  try {
    v = JSON.parse(subject);
  } catch {
    throw new TypeError(`${what} must be canonical JSON`);
  }
  if (sortedJson(v) !== subject) throw new TypeError(`${what} must be canonical JSON`);
  return v;
}

function machineConsentFields(v: unknown): MachineConsentSubject {
  const o = fields(
    v,
    ["switch", "service", "digest", "entry", "argsDigest"],
    "machine consent subject",
  );
  if (o.switch === "outside-sandbox") {
    if (Object.keys(o).length !== 1)
      throw new TypeError("the outside-sandbox switch takes no other field");
    return { switch: "outside-sandbox" };
  }
  if (o.switch !== undefined && o.switch !== "host-services")
    throw new TypeError("machine consent switch must be outside-sandbox or host-services");
  const service = str(o.service, "machine consent service");
  if (!DEVICE_SERVICE_ID_RE.test(service))
    throw new TypeError("machine consent service must be a device service id");
  const digest = str(o.digest, "machine consent digest");
  if (!SHA256_SUBJECT_RE.test(digest))
    throw new TypeError("machine consent digest must be a files digest (sha256:<hex>)");
  const entry = str(o.entry, "machine consent entry", 1024);
  if (entry.includes("\0")) throw new TypeError("machine consent entry must not contain NUL");
  const argsDigest = str(o.argsDigest, "machine consent argsDigest");
  if (!SHA256_SUBJECT_RE.test(argsDigest))
    throw new TypeError("machine consent argsDigest must be an arguments digest (sha256:<hex>)");
  return o.switch === "host-services"
    ? { switch: "host-services", service, digest, entry, argsDigest }
    : { service, digest, entry, argsDigest };
}

/**
 * The subject of a `machine-consent` or `machine-consent-remove` statement: the canonical JSON of
 * the question. Throws a `TypeError` for an extra field or a malformed one.
 */
export function machineConsentSubject(subject: MachineConsentSubject): string {
  return sortedJson(machineConsentFields(subject));
}

/** The question a machine consent subject names; throws a `TypeError` unless canonical. */
export function parseMachineConsentSubject(subject: string): MachineConsentSubject {
  return machineConsentFields(canonicalJson(subject, "machine consent subject"));
}

/** A key a `key-add` statement adds: a {@link PinnedKey} without its sign count. */
export type SigningKeySubject = Omit<PinnedKey, "signCount">;

function signingKeyFields(v: unknown): SigningKeySubject {
  const o = fields(v, ["keyId", "kind", "alg", "publicKeySpki", "clientName"], "key subject");
  const keyId = str(o.keyId, "key subject keyId");
  if (!SIGNING_KEY_ID_RE.test(keyId)) throw new TypeError("key subject keyId is malformed");
  const kind = oneOf(o.kind, ["webauthn", "app"] as const, "key subject kind");
  const alg = o.alg;
  if (alg !== -7 && alg !== -257 && alg !== -8)
    throw new TypeError("key subject alg must be -7, -257 or -8");
  if (kind === "app" && alg !== -7) throw new TypeError("an app key is ECDSA P-256 (-7)");
  const publicKeySpki = str(o.publicKeySpki, "key subject publicKeySpki", 4096);
  if (fromBase64url(publicKeySpki) === null)
    throw new TypeError("key subject publicKeySpki must be base64url");
  return {
    keyId,
    kind,
    alg,
    publicKeySpki,
    clientName: str(o.clientName, "key subject clientName"),
  };
}

/**
 * The subject of a `key-add` statement: the canonical JSON of the key (a `key-remove` statement's
 * subject is the removed key's id).
 */
export function signingKeySubject(key: SigningKeySubject): string {
  return sortedJson(signingKeyFields(key));
}

/** The key a `key-add` subject names; throws a `TypeError` unless canonical. */
export function parseSigningKeySubject(subject: string): SigningKeySubject {
  return signingKeyFields(canonicalJson(subject, "key subject"));
}

/**
 * An absolute path normalized (`.` and empty segments dropped, `..` applied, never above `/`), or
 * null when it is not absolute or holds NUL.
 */
function normalizePath(p: unknown): string | null {
  if (typeof p !== "string" || !p.startsWith("/") || p.includes("\0") || p.length > 4096)
    return null;
  const out: string[] = [];
  for (const seg of p.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") out.pop();
    else out.push(seg);
  }
  return `/${out.join("/")}`;
}

function normalizedPath(v: unknown, what: string): string {
  const p = str(v, what, 4096);
  if (normalizePath(p) !== p) throw new TypeError(`${what} must be an absolute, normalized path`);
  return p;
}

function uniqueList<T>(v: unknown, max: number, what: string, each: (x: unknown, w: string) => T) {
  const out = list(v, max, what).map((x, i) => each(x, `${what}[${i}]`));
  if (new Set(out).size !== out.length) throw new TypeError(`${what} must not repeat an entry`);
  return out;
}

function delegationFields(v: unknown): DelegationBody {
  const o = fields(
    v,
    [
      "deviceId",
      "kinds",
      "directories",
      "hosts",
      "services",
      "serviceScopes",
      "conversationId",
      "taskId",
      "notBefore",
      "expiresAt",
    ],
    "delegation",
  );
  const body: DelegationBody = {
    deviceId: str(o.deviceId, "delegation.deviceId"),
    kinds: uniqueList(o.kinds, DELEGATION_KINDS.length, "delegation.kinds", (x, w) =>
      oneOf(x, DELEGATION_KINDS, w),
    ),
    notBefore: int(o.notBefore, "delegation.notBefore"),
    expiresAt: int(o.expiresAt, "delegation.expiresAt"),
  };
  if (body.kinds.length === 0) throw new TypeError("delegation.kinds must not be empty");
  // each list belongs to its kind: a list without its kind would grant nothing and hide a mistake
  for (const [list, kind] of [
    ["directories", "directory"],
    ["hosts", "private-host"],
    ["services", "host-service"],
  ] as const)
    if (o[list] !== undefined && !body.kinds.includes(kind))
      throw new TypeError(`delegation.${list} needs the ${kind} kind`);
  if (o.directories !== undefined)
    body.directories = uniqueList(o.directories, 64, "delegation.directories", normalizedPath);
  if (o.hosts !== undefined)
    body.hosts = uniqueList(o.hosts, 256, "delegation.hosts", (x, w) => {
      const h = str(x, w, 261);
      const problems = validatePrivateHost(h);
      if (problems.length > 0) throw new TypeError(`${w}: ${problems.join("; ")}`);
      return h;
    });
  if (o.services !== undefined)
    body.services = uniqueList(o.services, 64, "delegation.services", (x, w) => {
      const s = str(x, w);
      if (!DEVICE_SERVICE_ID_RE.test(s)) throw new TypeError(`${w} must be a device service id`);
      return s;
    });
  if (o.serviceScopes !== undefined) {
    const scopes = fields(o.serviceScopes, body.services ?? [], "delegation.serviceScopes");
    for (const [service, scope] of Object.entries(scopes)) {
      const issue = scopeIssue(scope as JsonValue);
      if (issue) throw new TypeError(`delegation.serviceScopes.${service}: ${issue}`);
    }
    body.serviceScopes = copyJson(scopes) as Record<string, JsonValue>;
  }
  if ((o.conversationId === undefined) === (o.taskId === undefined))
    throw new TypeError("a delegation names exactly one of conversationId and taskId");
  if (o.conversationId !== undefined)
    body.conversationId = str(o.conversationId, "delegation.conversationId");
  if (o.taskId !== undefined) body.taskId = str(o.taskId, "delegation.taskId");
  if (body.expiresAt <= body.notBefore)
    throw new TypeError("delegation.expiresAt must follow notBefore");
  const max = body.taskId !== undefined ? DELEGATION_MAX_MS.task : DELEGATION_MAX_MS.conversation;
  if (body.expiresAt - body.notBefore > max)
    throw new TypeError(`a delegation lasts at most ${max} ms`);
  return body;
}

/**
 * The subject of a `delegation` statement: the canonical JSON of its body. Throws a `TypeError`
 * for a malformed body (exactly one of `conversationId` and `taskId`; at most 24 hours for a
 * conversation and 30 days for a task; `directories`, `hosts` and `services` only with their kind;
 * `serviceScopes` only for listed services).
 */
export function delegationSubject(body: DelegationBody): string {
  return sortedJson(delegationFields(body));
}

/** The body a delegation's subject names; throws a `TypeError` unless canonical and well formed. */
export function parseDelegationBody(subject: string): DelegationBody {
  return delegationFields(canonicalJson(subject, "delegation subject"));
}

/**
 * Whether a delegation admits a request at `now`: inside its time, of a delegated kind, and for a
 * directory inside one of its roots after normalization (`/a/b` covers `/a/b/c`, never `/a/bc`),
 * a listed private host or a listed service. The device, the signature and revocation are the
 * verifier's ({@link verifySignedApproval}).
 */
export function delegationAdmits(
  body: DelegationBody,
  request: { kind: DelegationKind; path?: string; host?: string; service?: string },
  now: number,
): boolean {
  if (now < body.notBefore || now >= body.expiresAt) return false;
  if (!body.kinds.includes(request.kind)) return false;
  switch (request.kind) {
    case "outside-sandbox":
      return true;
    case "directory": {
      const p = normalizePath(request.path);
      if (p === null) return false;
      return (body.directories ?? []).some((root) => {
        const r = normalizePath(root);
        return r !== null && (p === r || p.startsWith(r === "/" ? "/" : `${r}/`));
      });
    }
    case "private-host":
      return (
        request.host !== undefined &&
        request.host === canonicalHost(request.host) &&
        (body.hosts ?? []).includes(request.host)
      );
    case "host-service":
      return request.service !== undefined && (body.services ?? []).includes(request.service);
    default:
      return false;
  }
}

// ---------------------------------------------------------------------------------------------
// statement rules

/**
 * Whether a statement is recorded (§5.4, amendment of 2026-12-12): a machine consent or its
 * removal, a key added or removed, or a project's directory (`lifetime: device`). The kernel
 * delivers it once as an owed operation within {@link RECORDED_DELIVERY_MS}; the machine records
 * the result and keeps its nonce spent until `logout`.
 */
export function isRecordedStatement(s: Pick<SignedStatement, "kind" | "lifetime">): boolean {
  return (
    s.kind === "machine-consent" ||
    s.kind === "machine-consent-remove" ||
    s.kind === "key-add" ||
    s.kind === "key-remove" ||
    (s.kind === "directory" && s.lifetime === "device")
  );
}

/**
 * The problem of a well-shaped statement against the rules of its kind, or null. Synchronous
 * part; the `host-call` subject is checked by the verifier.
 */
export function statementIssue(s: SignedStatement): string | null {
  if (s.expiresAt <= s.issuedAt) return "expiresAt must follow issuedAt";
  const serviceKind = s.kind === "host-service" || s.kind === "host-call";
  if (!serviceKind && (s.service !== undefined || s.scope !== undefined))
    return `a ${s.kind} statement carries no service or scope`;
  if (serviceKind && s.service === undefined) return `a ${s.kind} statement names its service`;
  const lifetimes: Partial<Record<ApprovalKind, readonly Lifetime[]>> = {
    "outside-sandbox": ["call"],
    "host-call": ["call"],
    // a host start is approved per start: spent once, by the start's admission or §6.10 verify
    "host-service": ["call"],
    "private-host": ["conversation", "device"],
    directory: ["conversation", "device"],
    "machine-consent": ["device"],
    "machine-consent-remove": ["device"],
    "key-add": ["device"],
    "key-remove": ["device"],
  };
  const allowed = lifetimes[s.kind];
  if (allowed && !allowed.includes(s.lifetime))
    return `a ${s.kind} statement has lifetime ${allowed.join(" or ")}`;
  const span = s.expiresAt - s.issuedAt;
  if (isRecordedStatement(s)) {
    if (span > RECORDED_DELIVERY_MS)
      return `a recorded statement expires within ${RECORDED_DELIVERY_MS} ms`;
  } else if (s.kind !== "delegation" && s.lifetime !== "device") {
    const max = LIFETIME_MS[s.lifetime];
    if (span > max) return `a ${s.lifetime} statement expires within ${max} ms`;
  }
  try {
    switch (s.kind) {
      case "outside-sandbox":
      case "host-service":
      case "host-call":
        if (!SHA256_SUBJECT_RE.test(s.subject)) return "subject must be sha256:<hex>";
        if (s.kind === "host-call" && s.scope === undefined) return "a host-call carries a scope";
        break;
      case "private-host":
        if (validatePrivateHost(s.subject).length > 0) return "subject must be a private host";
        break;
      case "directory":
        normalizedPath(s.subject, "subject");
        break;
      case "machine-consent":
      case "machine-consent-remove":
        parseMachineConsentSubject(s.subject);
        break;
      case "key-add":
        parseSigningKeySubject(s.subject);
        break;
      case "key-remove":
        if (!SIGNING_KEY_ID_RE.test(s.subject)) return "subject must be a key id";
        break;
      case "delegation": {
        const body = parseDelegationBody(s.subject);
        if (body.deviceId !== s.deviceId) return "the delegation names another device";
        if (body.expiresAt !== s.expiresAt) return "the delegation expires with its statement";
        const max =
          body.taskId !== undefined ? DELEGATION_MAX_MS.task : DELEGATION_MAX_MS.conversation;
        if (s.expiresAt - s.issuedAt > max) return `a delegation expires within ${max} ms of issue`;
        if (body.notBefore - s.issuedAt > max)
          return `a delegation starts within ${max} ms of issue`;
        const lifetime = body.taskId !== undefined ? "device" : "conversation";
        if (s.lifetime !== lifetime)
          return `a delegation for a ${body.taskId !== undefined ? "task" : "conversation"} has lifetime ${lifetime}`;
        break;
      }
    }
  } catch (e) {
    return e instanceof TypeError ? e.message : "malformed subject";
  }
  return null;
}

/**
 * Strictly parses a {@link SignedApproval} and returns a deeply frozen copy; throws a `TypeError`
 * naming the field. Checks the shapes only (the statement's canonical fields, base64url signature
 * fields); the rules of its kind and the signature are the verifier's.
 */
export function parseSignedApproval(x: unknown): SignedApproval {
  const o = fields(x, ["statement", "keyId", "signature", "rememberOnly"], "approval");
  const statement = statementFields(o.statement);
  const keyId = str(o.keyId, "approval.keyId");
  if (!SIGNING_KEY_ID_RE.test(keyId)) throw new TypeError("approval.keyId is malformed");
  const sig = plain(o.signature, "approval.signature");
  const b64 = (v: unknown, what: string, max: number) => {
    const s = str(v, what, max);
    if (fromBase64url(s) === null) throw new TypeError(`${what} must be base64url`);
    return s;
  };
  let signature: SignedApproval["signature"];
  if (sig.type === "webauthn") {
    const w = fields(
      sig,
      ["type", "credentialId", "authenticatorData", "clientDataJSON", "signature"],
      "approval.signature",
    );
    signature = {
      type: "webauthn",
      credentialId: b64(w.credentialId, "approval.signature.credentialId", 1368),
      authenticatorData: b64(w.authenticatorData, "approval.signature.authenticatorData", 4096),
      clientDataJSON: b64(w.clientDataJSON, "approval.signature.clientDataJSON", 4096),
      signature: b64(w.signature, "approval.signature.signature", 1024),
    };
  } else if (sig.type === "app") {
    const a = fields(sig, ["type", "signature"], "approval.signature");
    signature = { type: "app", signature: b64(a.signature, "approval.signature.signature", 1024) };
  } else throw new TypeError("approval.signature.type must be webauthn or app");
  if (o.rememberOnly !== undefined) {
    if (o.rememberOnly !== true || !isDeferredStatement(statement))
      throw new TypeError("Only deferred approvals may be bundled");
    return deepFreeze({ statement, keyId, signature, rememberOnly: true });
  }
  return deepFreeze({ statement, keyId, signature });
}

/** A delegation or extension approval whose first use can follow another assertion. */
export function isDeferredStatement(s: Pick<SignedStatement, "kind">): boolean {
  return s.kind === "delegation" || s.kind === "host-call" || s.kind === "host-service";
}

/**
 * Strictly parses a {@link DeviceSignedOp} and returns a deeply frozen copy; throws a `TypeError`.
 * A `remember` carries a deferred approval only ({@link isDeferredStatement}).
 * A `record` carries a recorded statement only ({@link isRecordedStatement}); `revocations` 1 to
 * 256 statement digests ({@link STATEMENT_DIGEST_ID_RE}).
 */
export function parseDeviceSignedOp(x: unknown): DeviceSignedOp {
  const t = plain(x, "signed operation").type;
  if (t === "revocations") {
    const o = fields(x, ["type", "digests"], "signed operation");
    const digests = uniqueList(o.digests, 256, "digests", (d, w) => {
      if (typeof d !== "string" || !STATEMENT_DIGEST_ID_RE.test(d))
        throw new TypeError(`${w} must be a statement digest`);
      return d;
    });
    if (digests.length === 0) throw new TypeError("digests must not be empty");
    return deepFreeze({ type: "revocations", digests });
  }
  if (t === "record" || t === "remember") {
    const o = fields(x, ["type", "approval"], "signed operation");
    const approval = parseSignedApproval(o.approval);
    if (approval.rememberOnly) throw new TypeError("Unexpected bundled approval");
    if (t === "remember") {
      if (!isDeferredStatement(approval.statement))
        throw new TypeError("remember requires a deferred approval");
      return deepFreeze({ type: "remember", approval });
    }
    if (!isRecordedStatement(approval.statement))
      throw new TypeError("a record carries a recorded statement only");
    return deepFreeze({ type: "record", approval });
  }
  throw new TypeError("signed operation type must be revocations, remember or record");
}

/** Strictly parses a {@link DeviceSignedResult}; throws a `TypeError`. */
export function parseDeviceSignedResult(x: unknown): DeviceSignedResult {
  const o = plain(x, "signed result");
  if (o.applied === true) {
    fields(o, ["applied"], "signed result");
    return Object.freeze({ applied: true });
  }
  if (o.applied !== false) throw new TypeError("signed result applied must be a boolean");
  const f = fields(o, ["applied", "reason"], "signed result");
  const reason = oneOf(
    f.reason,
    [...VERIFY_REASONS, "never", "full"] as const,
    "signed result reason",
  );
  return Object.freeze({ applied: false, reason });
}

// ---------------------------------------------------------------------------------------------
// refusal head

const REFUSAL_RE = /^approval_signature_invalid\[([a-z_]+) kind=([a-z-]+)\]: /;

/**
 * The message of a scope denial for a widening part the machine refused for its signature: a
 * machine-readable head (`approval_signature_invalid[expired kind=directory]: `) before the
 * machine's own `text`. Every provider relays it unchanged; the kernel reads only the head
 * ({@link signedApprovalRefusalOf}) and writes its own text.
 */
export function signedApprovalRefusalMessage(
  r: { reason: SignedAdmissionReason; kind: ApprovalKind },
  text: string,
): string {
  return `approval_signature_invalid[${r.reason} kind=${r.kind}]: ${text}`;
}

/**
 * The signature refusal a scope denial carries in its message's head
 * ({@link signedApprovalRefusalMessage}), or undefined for any other error: only a known reason
 * and kind are read.
 */
export function signedApprovalRefusalOf(
  e: unknown,
): { reason: SignedAdmissionReason; kind: ApprovalKind } | undefined {
  if (!isSandboxScopeDeniedError(e)) return undefined;
  const m = REFUSAL_RE.exec(e.message);
  if (!m || !ADMISSION_REASONS.includes(m[1] as string)) return undefined;
  if (!APPROVAL_KINDS.includes(m[2] as ApprovalKind)) return undefined;
  return { reason: m[1] as SignedAdmissionReason, kind: m[2] as ApprovalKind };
}
