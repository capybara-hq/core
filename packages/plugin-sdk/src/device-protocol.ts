/**
 * The device protocol: the WebSocket frames between the kernel and a `capybara-device` program
 * (a connected machine that serves as a device). Pure types and hand-written guards.
 *
 * The bodies of the dial-in envelope are parsed by `parseDeviceFrame` (second half of this file);
 * the per-operation argument and result guards of the first half are its value guards.
 */

import { INSTANCE_GENERATION_RE } from "./device-generation.js";
import {
  parseSandboxBrowseScope,
  parseSandboxExecutionRef,
  parseSandboxOperationRef,
  parseSandboxOperationScope,
  parseSandboxPreparationScope,
  type SandboxOperationScope,
  type SandboxPermissionSupport,
} from "./device-operation.js";
import {
  type ExecResult,
  isDeviceProjectName,
  MAX_DEVICE_LIST_ENTRIES,
  MAX_DEVICE_PROJECT_NAME_LENGTH,
  MAX_DEVICE_SCAN_DEPTH,
  MAX_DEVICE_SCAN_RESULTS,
  parseExecWriteMerge,
  type SandboxActor,
  type SandboxLimits,
  type SandboxRoots,
  validateAllowHost,
  validateSandboxPathShape,
} from "./device-provider.js";
import {
  type ExecNetworkReport,
  MACHINE_CONSENT_EPOCH_RE,
  MACHINE_CONSENT_MAX_REVISION,
  type MachineConsent,
  parseExecNetworkReport,
  parseMachineConsent,
} from "./device-rules.js";
import {
  APPROVAL_KINDS,
  type ApprovalKind,
  type DeviceSignedOp,
  type DeviceSignedResult,
  KEY_FINGERPRINT_RE,
  parseDeviceSignedOp,
  parseDeviceSignedResult,
  SIGNING_KEY_ID_RE,
  type SignedAdmissionReason,
  STATEMENT_DIGEST_ID_RE,
  VERIFY_REASONS,
} from "./device-signed-approval.js";

/**
 * The major version of {@link DEVICE_DIAL_IN_PROTOCOL}. Protocol 7 carries the operation's rules
 * in every operation scope and the machine's consent in the hello. Protocol 8 adds signed
 * approvals: the pinned keys in the hello and the `keys` event, signed approvals in the rules, the
 * `signed` operation and the `signature.refused` event. No reader of an older major is kept, so a
 * machine of an older protocol signs in again.
 */
export const DEVICE_PROTOCOL_VERSION = 8;

/**
 * The dial-in protocol `capybara-device` speaks (`<name>/<major>`, see `DIAL_IN_PROTOCOL_RE`): the
 * value of the `X-Capybara-Device-Protocol` header, of the hello envelope's `protocol` and of the
 * sign-in's `protocol`. The provider serving its devices declares it as `permissions.dialIn`.
 * The kernel checks only the envelope (`DialInMachineFrame`); the bodies the envelope carries are
 * this module's ({@link parseDeviceFrame}).
 */
export const DEVICE_DIAL_IN_PROTOCOL = `capybara-device/${DEVICE_PROTOCOL_VERSION}` as const;

/**
 * The WebSocket close code the kernel sends a connected machine when the device's provider was
 * switched off for the device's organization or for the whole deployment (or when the machine
 * connects while it is off). Not a network drop. The contract for the program: it must stop
 * every host service it runs (the kernel has marked their stops owed) and keep reconnecting with
 * backoff, without exiting, so that once the provider is on again it gets the owed stops on that
 * connection and confirms them. Unused by every other close: the kernel sends 4001, 4002, 4003,
 * 4400 and 4409, the machine 4400 and 4401.
 */
export const DEVICE_CLOSE_PROVIDER_OFF = 4004;

/** The operations the kernel asks a device to run. */
export type DeviceOp =
  | "create"
  | "exec"
  | "readFile"
  | "writeFile"
  | "stat"
  | "killTagged"
  | "killAll"
  | "stop"
  | "list"
  | "scan";

/**
 * Optional capabilities a device announces in its hello: `networkReport` means exec results may
 * carry `network` ({@link ExecNetworkReport}); `projects` means the device serves `list` and `scan`
 * (the provider never sends `list` or `scan` to a device that did not announce `projects`);
 * `hostServices` means the device runs host services (`service.ensure` with `host`) outside its
 * sandbox.
 */
export type DeviceFeature = "networkReport" | "projects" | "hostServices";
const DEVICE_FEATURES: readonly DeviceFeature[] = ["networkReport", "projects", "hostServices"];

/**
 * A directory a `scan` found that looks like a project (it holds `.git` or `AGENTS.md`): a
 * suggestion, not a project. `path` is absolute ({@link validateSandboxPathShape});
 * `suggestedName` is a guess from its basename ({@link isDeviceProjectName}) the owner may change.
 */
export interface DeviceProjectCandidate {
  path: string;
  suggestedName: string;
}

/**
 * The most blocked hosts an exec result of a device without an owner reports
 * (`ExecResult.network.blocked`).
 */
export const MAX_NETWORK_BLOCKED_HOSTS = 20;

/**
 * The identity of a host's OS boot or of a program run: 1 to 128 characters of letters, digits,
 * `.`, `_`, `:` and `-`.
 */
export const DEVICE_BOOT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

/** Whether `v` is a well-formed boot or program-run identity ({@link DEVICE_BOOT_ID_RE}). */
export function isDeviceBootId(v: unknown): v is string {
  return typeof v === "string" && DEVICE_BOOT_ID_RE.test(v);
}

/** Error kinds a device reports for a failed request. */
export type DeviceErrorKind = "gone" | "fs_gone" | "policy" | "error";

export interface DeviceExecArgs {
  command: string;
  cwd?: string;
  env?: Record<string, string>;
  timeoutMs: number;
  maxOutputBytes: number;
  tag: string;
  actor: SandboxActor;
}
/**
 * An exec result of a device with an owner: its `network` is the private-network report
 * ({@link ExecNetworkReport}), present only on a device that announced `networkReport`.
 */
export type DeviceExecResult = Omit<ExecResult, "network"> & { network?: ExecNetworkReport };
export interface DeviceReadFileArgs {
  path: string;
  maxBytes: number;
}
export type DeviceReadFileResult = { dataB64: string; truncated: boolean } | null;
export interface DeviceWriteFileArgs {
  path: string;
  dataB64: string;
}
export type DeviceWriteFileResult = null;
export interface DeviceStatArgs {
  path: string;
}
export type DeviceStatResult = { size: number; isDir: boolean } | null;
export interface DeviceKillTaggedArgs {
  tags: string[];
}
export type DeviceKillAllArgs = Record<string, never>;
export interface DeviceCreateArgs {
  limits: SandboxLimits;
}
export interface DeviceCreateResult {
  roots: SandboxRoots;
}
export interface DeviceStopArgs {
  reason: "revoked" | "deleted";
}
/**
 * Lists one directory (absolute `path`, {@link validateSandboxPathShape}): at most `limit` entries
 * (at most {@link MAX_DEVICE_LIST_ENTRIES}), read within the operation's scope. See
 * `DeviceProvider.list` for the semantics.
 */
export interface DeviceListArgs {
  path: string;
  limit: number;
}
/**
 * One entry of a listed directory: `name` is never empty, `.` or `..` and holds no `/`. `isDir`
 * follows symbolic links (stat semantics): a link to a directory is `true`, a dangling link `false`,
 * and so is a link whose target the request's mode cannot reach.
 */
export interface DeviceListEntry {
  name: string;
  isDir: boolean;
}
/**
 * The directory's entries sorted by code unit, `truncated` when more than `limit` exist; null only
 * when the path does not exist and the request's mode could reach it (like `stat` / `readFile`).
 * A file, an unreadable directory, or a path the request's mode cannot reach is an error (the
 * latter a `policy` refusal), never null.
 */
export type DeviceListResult = { entries: DeviceListEntry[]; truncated: boolean } | null;
/**
 * Looks for project-like directories under `base` (absolute, {@link validateSandboxPathShape}),
 * read within the operation's scope. A `base` that does not exist answers `[]`; a `base` that is a
 * file, unreadable, or outside the request's scope is an error. See `DeviceProvider.scan` for the
 * traversal.
 */
export interface DeviceScanArgs {
  base: string;
}
/**
 * `base` itself and the directories at most {@link MAX_DEVICE_SCAN_DEPTH} levels below it that
 * hold a `.git` entry or an `AGENTS.md` file, sorted by `path` in code-unit order and cut to the
 * first {@link MAX_DEVICE_SCAN_RESULTS}. Never file contents. See `DeviceProvider.scan`.
 */
export type DeviceScanResult = DeviceProjectCandidate[];

/** A frame that is not valid device protocol (or came from the wrong side). */
export class DeviceProtocolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DeviceProtocolError";
  }
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function str(o: Record<string, unknown>, k: string): string {
  const v = o[k];
  if (typeof v !== "string") throw new DeviceProtocolError(`field "${k}" must be a string`);
  return v;
}

function nonEmptyStr(o: Record<string, unknown>, k: string): string {
  const v = str(o, k);
  if (v === "") throw new DeviceProtocolError(`field "${k}" must not be empty`);
  return v;
}

function posInt(o: Record<string, unknown>, k: string): number {
  const v = o[k];
  if (typeof v !== "number" || !Number.isInteger(v) || v <= 0) {
    throw new DeviceProtocolError(`field "${k}" must be a positive integer`);
  }
  return v;
}

function obj(v: unknown, what: string): Record<string, unknown> {
  if (!isRecord(v)) throw new DeviceProtocolError(`${what} must be an object`);
  return v;
}

function bool(o: Record<string, unknown>, k: string): boolean {
  const v = o[k];
  if (typeof v !== "boolean") throw new DeviceProtocolError(`field "${k}" must be a boolean`);
  return v;
}

function strArray(o: Record<string, unknown>, k: string, label: string = k): string[] {
  const v = o[k];
  if (!Array.isArray(v) || v.some((x) => typeof x !== "string")) {
    throw new DeviceProtocolError(`field "${label}" must be an array of strings`);
  }
  return v as string[];
}

/**
 * The exec `limits`: resources and the outer network (no mode: protocol 4 removed it). Unknown
 * keys are refused, so a stale `mode` (or any field the device would ignore) is never accepted.
 */
function parseLimits(v: unknown): SandboxLimits {
  const o = strictRecord(v, ["cpu", "memoryMb", "diskMb", "network"], 'field "limits"');
  const network = strictRecord(o.network, ["kind", "hosts"], 'field "network"');
  const kind = oneOf(network, "kind", ["open-public", "allowlist"] as const);
  const hosts = strArray(network, "hosts", "network.hosts");
  for (const h of hosts) {
    const problems = validateAllowHost(h);
    if (problems.length > 0) {
      throw new DeviceProtocolError(`invalid network host "${h}": ${problems.join("; ")}`);
    }
  }
  return {
    cpu: num(o, "cpu"),
    memoryMb: num(o, "memoryMb"),
    diskMb: num(o, "diskMb"),
    network: { kind, hosts },
  };
}

function oneOf<T extends string>(o: Record<string, unknown>, k: string, values: readonly T[]): T {
  const v = str(o, k);
  if (!(values as readonly string[]).includes(v)) {
    throw new DeviceProtocolError(`unknown ${k} "${v}"`);
  }
  return v as T;
}

function num(o: Record<string, unknown>, k: string): number {
  const v = o[k];
  if (typeof v !== "number" || !Number.isFinite(v)) {
    throw new DeviceProtocolError(`field "${k}" must be a number`);
  }
  return v;
}

function parseRoots(v: unknown): SandboxRoots {
  if (!isRecord(v)) throw new DeviceProtocolError('field "roots" must be an object');
  const roots = {} as Record<string, string>;
  for (const k of ["workspace", "skills", "tmp"] as const) {
    const p = str(v, k);
    if (!p.startsWith("/")) {
      throw new DeviceProtocolError(`root "${k}" must be an absolute path`);
    }
    // the kernel builds paths as `${root}/…` and checks membership by prefix: a root must be a
    // clean absolute directory path
    const shape = validateSandboxPathShape(p);
    if (shape.length > 0) throw new DeviceProtocolError(`root "${k}": ${shape.join("; ")}`);
    if (p.endsWith("/")) {
      throw new DeviceProtocolError(`root "${k}" must not end with a slash`);
    }
    roots[k] = p;
  }
  return roots as unknown as SandboxRoots;
}

/** A bounded array field of a result or summary, refused when it is longer than `max`. */
function boundedArray(v: unknown, label: string, max: number, what: string): unknown[] {
  if (!Array.isArray(v)) {
    throw new DeviceProtocolError(`field "${label}" must be an array of ${what}`);
  }
  if (v.length > max) {
    throw new DeviceProtocolError(`field "${label}" must have at most ${max} entries`);
  }
  return v;
}

/** A project name field (see {@link isDeviceProjectName}), named by `what` in the message. */
function projectName(v: unknown, what: string): string {
  if (!isDeviceProjectName(v)) {
    throw new DeviceProtocolError(
      `${what} must be a non-empty name of at most ${MAX_DEVICE_PROJECT_NAME_LENGTH} UTF-16 code units, not "." or "..", without "/", control characters or leading or trailing whitespace`,
    );
  }
  return v;
}

/** An absolute path field ({@link validateSandboxPathShape}), named by `what` in the message. */
function absolutePath(v: unknown, what: string): string {
  if (typeof v !== "string") throw new DeviceProtocolError(`${what} must be a string`);
  const problems = validateSandboxPathShape(v);
  if (problems.length > 0) throw new DeviceProtocolError(`${what}: ${problems.join("; ")}`);
  return v;
}

/** A `list` result: null, or at most {@link MAX_DEVICE_LIST_ENTRIES} named entries. */
function parseListResult(result: unknown): DeviceListResult {
  if (result === null) return null;
  const r = obj(result, "list result");
  const entries = boundedArray(r.entries, "entries", MAX_DEVICE_LIST_ENTRIES, "entries").map(
    (e, i) => {
      const what = `field "entries[${i}]"`;
      if (!isRecord(e)) throw new DeviceProtocolError(`${what} must be an object`);
      const name = e.name;
      if (
        typeof name !== "string" ||
        name === "" ||
        name === "." ||
        name === ".." ||
        name.includes("/")
      ) {
        throw new DeviceProtocolError(
          `${what}.name must be a non-empty string without "/", other than "." and ".."`,
        );
      }
      return { name, isDir: bool(e, "isDir") };
    },
  );
  return { entries, truncated: bool(r, "truncated") };
}

/** A `scan` result: at most {@link MAX_DEVICE_SCAN_RESULTS} candidates. */
function parseScanResult(v: unknown): DeviceScanResult {
  const label = "scan result";
  return boundedArray(v, label, MAX_DEVICE_SCAN_RESULTS, "candidates").map((e, i) => {
    const what = `field "${label}[${i}]"`;
    if (!isRecord(e)) throw new DeviceProtocolError(`${what} must be an object`);
    return {
      path: absolutePath(e.path, `${what}.path`),
      suggestedName: projectName(e.suggestedName, `${what}.suggestedName`),
    };
  });
}

/** Optional hello fields: malformed values are dropped, unknown features ignored. */
function optionalHelloFields(o: Record<string, unknown>): Pick<DeviceHello, "features" | "home"> {
  const out: Pick<DeviceHello, "features" | "home"> = {};
  if (Array.isArray(o.features)) {
    out.features = DEVICE_FEATURES.filter((f) => (o.features as unknown[]).includes(f));
  }
  if (typeof o.home === "string" && validateSandboxPathShape(o.home).length === 0) {
    out.home = o.home;
  }
  return out;
}

function validateArgs(op: DeviceOp, a: Record<string, unknown>): void {
  switch (op) {
    case "exec": {
      nonEmptyStr(a, "command");
      posInt(a, "timeoutMs");
      posInt(a, "maxOutputBytes");
      str(a, "tag");
      const actor = obj(a.actor, 'field "actor"');
      str(actor, "accountId");
      str(actor, "conversationId");
      if (actor.runId !== undefined) str(actor, "runId");
      if (a.cwd !== undefined) str(a, "cwd");
      if (a.env !== undefined) {
        const env = obj(a.env, 'field "env"');
        for (const k of Object.keys(env)) str(env, k);
      }
      return;
    }
    case "readFile": {
      str(a, "path");
      const m = a.maxBytes;
      if (typeof m !== "number" || !Number.isInteger(m) || m < 0) {
        throw new DeviceProtocolError('field "maxBytes" must be a non-negative integer');
      }
      return;
    }
    case "writeFile":
      str(a, "path");
      str(a, "dataB64");
      return;
    case "stat":
      str(a, "path");
      return;
    case "killTagged":
      strArray(a, "tags");
      return;
    case "killAll":
      return;
    case "create":
      parseLimits(a.limits);
      return;
    case "stop": {
      const r = str(a, "reason");
      if (r !== "revoked" && r !== "deleted") {
        throw new DeviceProtocolError(`unknown stop reason "${r}"`);
      }
      return;
    }
    case "list": {
      absolutePath(a.path, 'field "path"');
      const limit = posInt(a, "limit");
      if (limit > MAX_DEVICE_LIST_ENTRIES) {
        throw new DeviceProtocolError(`field "limit" must be at most ${MAX_DEVICE_LIST_ENTRIES}`);
      }
      return;
    }
    case "scan":
      absolutePath(a.base, 'field "base"');
      return;
  }
}

/** Result type per op. */
export interface DeviceOpResults {
  create: DeviceCreateResult;
  exec: DeviceExecResult;
  readFile: DeviceReadFileResult;
  writeFile: DeviceWriteFileResult;
  stat: DeviceStatResult;
  killTagged: null;
  killAll: null;
  stop: null;
  list: DeviceListResult;
  scan: DeviceScanResult;
}

/** Validates the `result` of a successful `res` for `op`; throws {@link DeviceProtocolError}. */
export function parseOpResult<Op extends DeviceOp>(op: Op, result: unknown): DeviceOpResults[Op];
export function parseOpResult(op: DeviceOp, result: unknown): DeviceOpResults[DeviceOp] {
  switch (op) {
    case "exec": {
      const r = obj(result, "exec result");
      const exitCode = r.exitCode;
      if (exitCode !== null && (typeof exitCode !== "number" || !Number.isFinite(exitCode))) {
        throw new DeviceProtocolError('field "exitCode" must be a number or null');
      }
      const out: DeviceExecResult = {
        exitCode: exitCode as number | null,
        stdout: str(r, "stdout"),
        stderr: str(r, "stderr"),
        truncated: bool(r, "truncated"),
        timedOut: bool(r, "timedOut"),
      };
      // an optional report: a malformed one is dropped, never failing the command's result
      if (r.network !== undefined) {
        try {
          out.network = parseExecNetworkReport(r.network);
        } catch {
          // dropped
        }
      }
      // the paths a device kept from the machine, the ones the merge left as they were and a
      // merge that failed: a report, so one bad entry is dropped, never failing the result
      return { ...out, ...parseExecWriteMerge(r) };
    }
    case "readFile": {
      if (result === null) return null;
      const r = obj(result, "readFile result");
      return { dataB64: str(r, "dataB64"), truncated: bool(r, "truncated") };
    }
    case "stat": {
      if (result === null) return null;
      const r = obj(result, "stat result");
      return { size: num(r, "size"), isDir: bool(r, "isDir") };
    }
    case "create":
      return { roots: parseRoots(obj(result, "create result").roots) };
    case "list":
      return parseListResult(result);
    case "scan":
      return parseScanResult(result);
    default:
      if (result !== null) throw new DeviceProtocolError(`${op} result must be null`);
      return null;
  }
}

// ---- Protocol 7: scope-bearing operations ----

/**
 * The operations the kernel asks a protocol 8 device to run: every user operation carries its
 * admitted scope, with the operation's rules; there is no broad kill (`killTagged` / `killAll`).
 * The owner's consent changes only on the machine, which reports it ({@link DeviceConsentChanged}),
 * or through a recorded signed statement the kernel delivers (`signed`, {@link DeviceSignedOp}:
 * its result is a {@link DeviceSignedResult}).
 */
export type DeviceOperation =
  | Exclude<DeviceOp, "killTagged" | "killAll">
  | "prepareReadFile"
  | "prepareWriteFile"
  | "prepareStat"
  | "browseStat"
  | "browseList"
  | "browseScan"
  | "backgroundStart"
  | "backgroundStatus"
  | "backgroundTail"
  | "backgroundReadOutput"
  | "backgroundStop"
  | "revokeOperation"
  | "bindInstance"
  | "settings"
  | "signed";
/** Why a device refused a project path: the `refusal` of a `project_refused` outcome. */
export type DeviceProjectRefusal = "other-connection" | "denied";
/**
 * An event body (the envelope's `event`): the machine's owner changed the consent while connected.
 */
export interface DeviceConsentChanged {
  type: "consent";
  consent: MachineConsent;
}
/** The most keys a machine pins ({@link DeviceHello.keys}). */
export const DEVICE_PINNED_KEYS_MAX = 32;
/** A key a machine pinned, as it reports it: the key's id and its fingerprint (`keyFingerprint`). */
export interface DevicePinnedKeyReport {
  keyId: string;
  fingerprint: string;
}
/**
 * The revision of a machine's pinned keys: `epoch` names one enrollment (a new `login` or
 * `keys add` starts a new one, a clean slate), `revision` grows with every key added or removed
 * within it (at most `MACHINE_CONSENT_MAX_REVISION`). Same shapes as the consent's.
 */
export interface DeviceKeysRevision {
  epoch: string;
  revision: number;
}
/** An event body: the machine's pinned keys changed while connected. */
export interface DeviceKeysChanged {
  type: "keys";
  keys: DevicePinnedKeyReport[];
  keysRevision: DeviceKeysRevision;
}
/**
 * An event body: the machine refused a signed approval (or a widening part without one,
 * `missing`) for an operation or a recorded statement; the kernel audits it. `digest` names the
 * statement (`statementDigestId`), absent when there is none to name.
 */
export interface DeviceSignatureRefused {
  type: "signature.refused";
  kind: ApprovalKind;
  reason: SignedAdmissionReason;
  digest?: string;
}
/** When the machine keeps itself awake: never, while operations run, or while connected. */
export type DeviceKeepAwake = "off" | "while-busy" | "connected";
/** The {@link DeviceKeepAwake} values. */
export const DEVICE_KEEP_AWAKE_MODES: readonly DeviceKeepAwake[] = Object.freeze([
  "off",
  "while-busy",
  "connected",
]);
/**
 * The `settings` request's arguments: the device's settings without security meaning, set on the
 * device page and sent by the kernel after the hello and on every change (best effort). The
 * machine applies them and answers `null`.
 */
export interface DeviceSettings {
  keepAwake: DeviceKeepAwake;
}
/**
 * The hello body (the envelope's `hello` carries the program facts: protocol, program version,
 * os, arch, boot and run identities, frame capacity). `consent` is the machine owner's consent for
 * this connection, read by the provider serving the device.
 */
export interface DeviceHello {
  roots: SandboxRoots;
  sessionIsolation: boolean;
  /** Optional capabilities (unknown entries are dropped by the parser). */
  features?: DeviceFeature[];
  /**
   * The owner's home directory, an absolute path (a local device; the base of an auto-mode
   * project's relative path). A malformed value is dropped by the parser.
   */
  home?: string;
  permissionSupport: SandboxPermissionSupport;
  consent: MachineConsent;
  instanceGeneration: string | null;
  /** Absent until the program can attest actual installed runtime/helper/environment bytes. */
  runtimeIdentity?: DeviceRuntimeIdentity;
  /** The keys the machine pinned; absent when it has none (before enrollment, after `logout`). */
  keys?: DevicePinnedKeyReport[];
  /** The revision of the pinned keys ({@link DeviceKeysRevision}). */
  keysRevision: DeviceKeysRevision;
}
/** A verified installed runtime/helper/environment identity bound to one instance generation. */
export interface DeviceRuntimeIdentity {
  runtimeHash: string;
  helperHash: string;
  imageFingerprint: string;
  instanceGeneration: string;
}
/**
 * Private lifecycle request (permission runtime cutover B4): binds the kernel's committed instance
 * generation to the device after commit. It carries no path, policy or manifest.
 */
export interface BindInstanceRequest {
  instanceId: string;
  instanceGeneration: string;
  bindingId: string;
  expectedPreviousGeneration: string | null;
}
export interface BindInstanceResult {
  instanceId: string;
  instanceGeneration: string;
  bindingId: string;
  runtimeIdentity: DeviceRuntimeIdentity;
  permissionSupport: SandboxPermissionSupport;
}
export interface BackgroundReadOutputRequest {
  offset: number;
  maxBytes: number;
}
export type BackgroundReadOutputResult =
  | { dataB64: string; offset: number; nextOffset: number; totalBytes: number }
  | { unavailable: "lost" | "expired" };

/** A request body (the envelope's `req`): one operation and its arguments. */
export interface DeviceRequestBody {
  op: DeviceOperation;
  args: Readonly<Record<string, unknown>>;
}
/** A request as the device serves it: its body with the envelope's `id` and `deadlineMs`. */
export interface KernelRequest extends DeviceRequestBody {
  type: "req";
  id: string;
  deadlineMs: number;
}
/** A response body (the envelope's `res`): the result, or the typed failure. */
export type DeviceResponseBody =
  | { ok: true; result: unknown }
  | {
      ok: false;
      error: {
        /**
         * The typed failure: `denied`, `unsupported`, `unknown` and `invalid` carry the SDK's
         * scope denial, unsupported permission, unknown outcome and scope validation errors.
         * `invalid` never proves the operation had no effect (a skewed device may have parsed
         * part of it): it must never join the not-run refusals (`isRefusal`, `failureKindOf`).
         */
        kind:
          | "gone"
          | "fs_gone"
          | "policy"
          | "error"
          | "denied"
          | "unsupported"
          | "unsettled"
          | "unknown"
          | "invalid"
          | "project_refused";
        message: string;
        /** Present on `project_refused` only: why the project path was refused. */
        refusal?: DeviceProjectRefusal;
      };
    };
/** A response as the device produces it: its body with the envelope's `id`. */
export type DeviceResponse = { type: "res"; id: string } & DeviceResponseBody;
/** The bodies of protocol 8, by the envelope frame that carries them. */
export interface DeviceBodies {
  hello: DeviceHello;
  req: DeviceRequestBody;
  res: DeviceResponseBody;
  event: DeviceConsentChanged | DeviceKeysChanged | DeviceSignatureRefused;
}
const object = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new DeviceProtocolError("Expected an object");
  return value as Record<string, unknown>;
};
/** The merge report fields ({@link parseExecWriteMerge}) an exited background status may carry. */
const WRITE_MERGE_FIELDS = [
  "dropped",
  "droppedCount",
  "conflicts",
  "conflictCount",
  "mergeError",
] as const;
function keys(value: Record<string, unknown>, allowed: readonly string[]): void {
  for (const key of Object.keys(value))
    if (!allowed.includes(key)) throw new DeviceProtocolError(`Unknown field ${key}`);
}
function string(value: unknown, max = 128): string {
  if (typeof value !== "string" || !value.length || value.length > max)
    throw new DeviceProtocolError("Expected a bounded nonempty string");
  return value;
}
function integer(value: unknown, min = 0, max = Number.MAX_SAFE_INTEGER): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max)
    throw new DeviceProtocolError("Expected a bounded integer");
  return value;
}
function path(value: unknown): void {
  if (typeof value !== "string" || validateSandboxPathShape(value).length)
    throw new DeviceProtocolError("Expected an absolute filesystem path");
}
function freeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const v of Object.values(value)) freeze(v);
    Object.freeze(value);
  }
  return value;
}
/**
 * A strict copy of a wire object for the protocol shapes: a plain object of own data properties
 * only (no accessor is ever invoked, so a value cannot change between check and use), each key in
 * `allowed`. Nested values are copied by the caller's own checks.
 */
function strictRecord(value: unknown, allowed: readonly string[], what: string) {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new DeviceProtocolError(`Invalid ${what}: expected an object`);
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null)
    throw new DeviceProtocolError(`Invalid ${what}: expected a plain object`);
  const out: Record<string, unknown> = Object.create(null);
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== "string" || !allowed.includes(key))
      throw new DeviceProtocolError(`Invalid ${what}: unknown field ${String(key)}`);
    const d = Object.getOwnPropertyDescriptor(value, key);
    if (!d || !("value" in d))
      throw new DeviceProtocolError(`Invalid ${what}: accessor fields are not allowed`);
    if (d.value !== undefined) out[key] = d.value;
  }
  return out;
}
function strictBoolean(o: Record<string, unknown>, key: string, what: string): boolean {
  const v = o[key];
  if (typeof v !== "boolean")
    throw new DeviceProtocolError(`Invalid ${what}: ${key} must be a boolean`);
  return v;
}

/**
 * Strictly parses a runtime permission report, version 2 (the protocol 4 `permissionSupport`, also
 * the shape a cloud provider reports), and returns a frozen copy; throws {@link DeviceProtocolError}.
 * Restricted support is all four claims or `null`; per-operation hosts need the allowlist; an
 * operation boundary without restricted support claims no sandbox network at all. An
 * instance boundary is the whole instance: it claims no restricted per-operation scope, no
 * outside-sandbox escalation and no per-operation hosts (a host joins the device's list instead).
 */
export function parseSandboxPermissionSupport(value: unknown): SandboxPermissionSupport {
  const what = "runtime permission report";
  const o = strictRecord(
    value,
    [
      "version",
      "boundary",
      "restricted",
      "network",
      "outsideSandbox",
      "background",
      "unavailableReason",
    ],
    what,
  );
  if (o.version !== 2) throw new DeviceProtocolError(`Invalid ${what}: expected version 2`);
  if (o.boundary !== "operation" && o.boundary !== "instance")
    throw new DeviceProtocolError(`Invalid ${what}: boundary must be operation or instance`);
  let restricted: SandboxPermissionSupport["restricted"] = null;
  if (o.restricted !== null) {
    const claims = ["filesystem", "network", "native", "concurrentScopes"] as const;
    const r = strictRecord(o.restricted, claims, `${what} restricted claims`);
    if (claims.some((k) => r[k] !== true))
      throw new DeviceProtocolError(`Invalid ${what}: restricted support needs all four claims`);
    restricted = { filesystem: true, network: true, native: true, concurrentScopes: true };
  }
  const n = strictRecord(
    o.network,
    ["openPublic", "allowlist", "perOperationHosts", "loopbackPorts"],
    `${what} network`,
  );
  const network: {
    openPublic: boolean;
    allowlist: boolean;
    perOperationHosts: boolean;
    loopbackPorts?: boolean;
  } = {
    openPublic: strictBoolean(n, "openPublic", what),
    allowlist: strictBoolean(n, "allowlist", what),
    perOperationHosts: strictBoolean(n, "perOperationHosts", what),
  };
  // Absent means false: a provider built on an earlier SDK still parses.
  if (n.loopbackPorts !== undefined)
    network.loopbackPorts = strictBoolean(n, "loopbackPorts", what);
  if (
    o.boundary === "operation" &&
    restricted === null &&
    (network.openPublic || network.allowlist || network.perOperationHosts)
  )
    throw new DeviceProtocolError(
      `Invalid ${what}: without restricted support an operation boundary has no sandbox network`,
    );
  if (network.perOperationHosts && !network.allowlist)
    throw new DeviceProtocolError(`Invalid ${what}: per-operation hosts need the allowlist`);
  const outsideSandbox = strictBoolean(o, "outsideSandbox", what);
  const background = strictBoolean(o, "background", what);
  if (
    o.boundary === "instance" &&
    (restricted !== null || outsideSandbox || network.perOperationHosts)
  )
    throw new DeviceProtocolError(
      `Invalid ${what}: an instance boundary claims no restricted scope, outside escalation or per-operation hosts`,
    );
  if (network.loopbackPorts === true && (o.boundary !== "operation" || !outsideSandbox))
    throw new DeviceProtocolError(
      `Invalid ${what}: loopbackPorts needs outsideSandbox on an operation boundary`,
    );
  if (o.unavailableReason !== undefined) string(o.unavailableReason, 4096);
  return freeze({
    version: 2,
    boundary: o.boundary,
    restricted,
    network,
    outsideSandbox,
    background,
    ...(o.unavailableReason !== undefined
      ? { unavailableReason: o.unavailableReason as string }
      : {}),
  });
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
function generation(value: unknown): string {
  if (typeof value !== "string" || !INSTANCE_GENERATION_RE.test(value))
    throw new DeviceProtocolError("Expected an instance generation");
  return value;
}
function bindRequest(a: Record<string, unknown>): BindInstanceRequest {
  string(a.instanceId);
  generation(a.instanceGeneration);
  if (typeof a.bindingId !== "string" || !UUID.test(a.bindingId))
    throw new DeviceProtocolError("Expected a binding id");
  if (a.expectedPreviousGeneration !== null) {
    generation(a.expectedPreviousGeneration);
    if (BigInt(a.expectedPreviousGeneration as string) >= BigInt(a.instanceGeneration as string))
      throw new DeviceProtocolError("Previous generation must precede the bound generation");
  }
  return a as unknown as BindInstanceRequest;
}
function identity(value: unknown): DeviceRuntimeIdentity {
  const o = object(value);
  keys(o, ["runtimeHash", "helperHash", "imageFingerprint", "instanceGeneration"]);
  for (const key of ["runtimeHash", "helperHash", "imageFingerprint"])
    if (typeof o[key] !== "string" || !/^[a-f0-9]{64}$/.test(o[key] as string))
      throw new DeviceProtocolError("Incomplete runtime identity");
  string(o.instanceGeneration);
  return o as unknown as DeviceRuntimeIdentity;
}
const natives = ["exec", "readFile", "writeFile", "stat", "list", "scan"];
/** The machine lifecycle operations, checked by the protocol 2 argument guards. */
const lifecycle = ["create", "stop"];
function requestBody(value: unknown): DeviceRequestBody {
  const o = object(value);
  keys(o, ["op", "args"]);
  const op = string(o.op),
    a = object(o.args);
  if (lifecycle.includes(op)) {
    validateArgs(op as DeviceOp, a);
    return freeze({ op: op as DeviceOperation, args: a });
  }
  if (op === "signed") {
    let signed: DeviceSignedOp;
    try {
      signed = parseDeviceSignedOp(a);
    } catch (e) {
      if (e instanceof TypeError)
        throw new DeviceProtocolError(`Invalid signed operation: ${e.message}`);
      throw e;
    }
    return freeze({ op: "signed", args: signed });
  }
  if (op === "settings") {
    keys(a, ["keepAwake"]);
    if (!(DEVICE_KEEP_AWAKE_MODES as readonly unknown[]).includes(a.keepAwake))
      throw new DeviceProtocolError("keepAwake must be off, while-busy or connected");
    return freeze({ op: "settings", args: a });
  }
  if (op === "bindInstance") {
    keys(a, ["instanceId", "instanceGeneration", "bindingId", "expectedPreviousGeneration"]);
    bindRequest(a);
  } else if (op === "revokeOperation") {
    keys(a, ["ref"]);
    a.ref = parseSandboxOperationRef(a.ref);
  } else if (
    ["backgroundStatus", "backgroundTail", "backgroundReadOutput", "backgroundStop"].includes(op)
  ) {
    keys(a, [
      "ref",
      ...(op === "backgroundReadOutput" ? ["offset", "maxBytes"] : []),
      ...(op === "backgroundTail" ? ["maxBytes"] : op === "backgroundStop" ? ["graceMs"] : []),
    ]);
    a.ref = parseSandboxExecutionRef(a.ref);
    if (op === "backgroundTail" || op === "backgroundReadOutput") integer(a.maxBytes, 0, 65536);
    if (op === "backgroundReadOutput") integer(a.offset);
    if (op === "backgroundStop") integer(a.graceMs, 0, 60000);
  } else {
    const preparation = op.startsWith("prepare"),
      browsing = op.startsWith("browse"),
      background = op === "backgroundStart";
    const method = background ? "exec" : preparation ? op.slice(7) : browsing ? op.slice(6) : op;
    const native = method[0]?.toLowerCase() + method.slice(1);
    if (
      !natives.includes(native) ||
      (preparation && !["readFile", "writeFile", "stat"].includes(native)) ||
      (browsing && !["stat", "list", "scan"].includes(native))
    )
      throw new DeviceProtocolError("Unknown operation");
    a.scope = preparation
      ? parseSandboxPreparationScope(a.scope)
      : browsing
        ? parseSandboxBrowseScope(a.scope)
        : withRules(parseSandboxOperationScope(a.scope));
    const fields =
      native === "exec"
        ? ["command", "cwd", "env", "timeoutMs", "maxOutputBytes"]
        : native === "readFile"
          ? ["path", "maxBytes"]
          : native === "writeFile"
            ? ["path", "dataB64"]
            : native === "stat"
              ? ["path"]
              : native === "list"
                ? ["path", "limit"]
                : ["base"];
    keys(a, ["scope", ...fields, ...(background ? ["taskId", "outputPath", "retainUntilMs"] : [])]);
    if (native !== "exec") path(a[native === "scan" ? "base" : "path"]);
    const validated = { ...a };
    delete validated.scope;
    if (native === "exec") {
      const scope = a.scope as SandboxOperationScope;
      validated.tag = scope.tag;
      validated.actor = scope.actor;
      if (background) {
        string(a.taskId);
        path(a.outputPath);
        integer(a.retainUntilMs, scope.admitBeforeMs);
        delete validated.taskId;
        delete validated.outputPath;
        delete validated.retainUntilMs;
      }
    }
    // Reuse the legacy pure value guards on the native fields.
    validateArgs(native as DeviceOp, validated);
    if (native === "writeFile" && (typeof a.dataB64 !== "string" || !isBase64(a.dataB64)))
      throw new DeviceProtocolError("Invalid base64 payload");
  }
  return freeze({ op: op as DeviceOperation, args: a });
}
/**
 * A device with an owner works only under the operation's rules: a scope without them is refused,
 * and so are the rules of a device without an owner (instance write roots would mean the whole
 * machine; a device with an owner keeps the public network open, never an allowlist).
 */
function withRules(scope: SandboxOperationScope): SandboxOperationScope {
  if (scope.rules === undefined)
    throw new DeviceProtocolError("An operation scope must carry the operation's rules");
  if (scope.rules.writeRoots === "instance")
    throw new DeviceProtocolError("A device with an owner takes write roots, never the instance");
  if (scope.rules.publicNetwork !== "open")
    throw new DeviceProtocolError("A device with an owner keeps the public network open");
  return scope;
}
/**
 * Padded standard base64: whole quartets of `A-Z a-z 0-9 + /`, the last one possibly ending in
 * `=` or `==`. One linear pass: a regex with a repeated group exhausts the engine's backtracking
 * stack on payloads of a few megabytes.
 */
function isBase64(value: string): boolean {
  if (value.length % 4 !== 0) return false;
  const padding = value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0;
  for (let i = 0; i < value.length - padding; i++) {
    const c = value.charCodeAt(i);
    if (
      !(
        (c >= 65 && c <= 90) ||
        (c >= 97 && c <= 122) ||
        (c >= 48 && c <= 57) ||
        c === 43 ||
        c === 47
      )
    )
      return false;
  }
  return true;
}
const RESPONSE_KINDS: readonly string[] = [
  "gone",
  "fs_gone",
  "policy",
  "error",
  "denied",
  "unsupported",
  "unsettled",
  "unknown",
  "invalid",
  "project_refused",
];
const PROJECT_REFUSALS: readonly string[] = ["other-connection", "denied"];
function helloBody(value: unknown): DeviceHello {
  const o = object(value);
  keys(o, [
    "roots",
    "sessionIsolation",
    "features",
    "home",
    "permissionSupport",
    "consent",
    "instanceGeneration",
    "runtimeIdentity",
    "keys",
    "keysRevision",
  ]);
  if (typeof o.sessionIsolation !== "boolean")
    throw new DeviceProtocolError('field "sessionIsolation" must be a boolean');
  const permissionSupport = parseSandboxPermissionSupport(o.permissionSupport);
  if (
    o.instanceGeneration === null &&
    (o.runtimeIdentity !== undefined ||
      permissionSupport.restricted !== null ||
      permissionSupport.outsideSandbox ||
      permissionSupport.network.openPublic ||
      permissionSupport.network.allowlist ||
      permissionSupport.network.perOperationHosts ||
      permissionSupport.background ||
      !permissionSupport.unavailableReason)
  )
    throw new DeviceProtocolError("Unbound hello cannot advertise runtime capability");
  let runtimeIdentity: DeviceHello["runtimeIdentity"];
  if (o.runtimeIdentity !== undefined) {
    runtimeIdentity = identity(o.runtimeIdentity);
    if (runtimeIdentity.instanceGeneration !== string(o.instanceGeneration))
      throw new DeviceProtocolError("Runtime identity generation mismatch");
  }
  const optional = optionalHelloFields({ features: o.features, home: o.home });
  return freeze({
    roots: parseRoots(o.roots),
    sessionIsolation: o.sessionIsolation,
    ...(optional.features && { features: optional.features }),
    ...(optional.home !== undefined && { home: optional.home }),
    permissionSupport,
    consent: consent(o.consent),
    instanceGeneration: o.instanceGeneration === null ? null : string(o.instanceGeneration),
    ...(runtimeIdentity && { runtimeIdentity }),
    ...(o.keys !== undefined && { keys: pinnedKeys(o.keys) }),
    keysRevision: keysRevision(o.keysRevision),
  });
}
/** The pinned keys a machine reports: at most {@link DEVICE_PINNED_KEYS_MAX}, ids unique. */
function pinnedKeys(value: unknown): DevicePinnedKeyReport[] {
  if (!Array.isArray(value) || value.length > DEVICE_PINNED_KEYS_MAX)
    throw new DeviceProtocolError(`keys must be an array of at most ${DEVICE_PINNED_KEYS_MAX}`);
  const out = value.map((k) => {
    const o = object(k);
    keys(o, ["keyId", "fingerprint"]);
    if (typeof o.keyId !== "string" || !SIGNING_KEY_ID_RE.test(o.keyId))
      throw new DeviceProtocolError("A pinned key needs a key id");
    if (typeof o.fingerprint !== "string" || !KEY_FINGERPRINT_RE.test(o.fingerprint))
      throw new DeviceProtocolError("A pinned key needs a fingerprint");
    return { keyId: o.keyId, fingerprint: o.fingerprint };
  });
  if (new Set(out.map((k) => k.keyId)).size !== out.length)
    throw new DeviceProtocolError("Pinned key ids must be unique");
  return out;
}
function keysRevision(value: unknown): DeviceKeysRevision {
  const o = object(value);
  keys(o, ["epoch", "revision"]);
  if (typeof o.epoch !== "string" || !MACHINE_CONSENT_EPOCH_RE.test(o.epoch))
    throw new DeviceProtocolError("keysRevision.epoch is malformed");
  return { epoch: o.epoch, revision: integer(o.revision, 0, MACHINE_CONSENT_MAX_REVISION) };
}
function responseBody(value: unknown): DeviceResponseBody {
  const o = object(value);
  if (o.ok === true) {
    keys(o, ["ok", "result"]);
    return freeze({ ok: true, result: o.result });
  }
  if (o.ok !== false) throw new DeviceProtocolError('field "ok" must be a boolean');
  keys(o, ["ok", "error"]);
  const e = object(o.error);
  keys(e, e.kind === "project_refused" ? ["kind", "message", "refusal"] : ["kind", "message"]);
  if (!RESPONSE_KINDS.includes(String(e.kind)))
    throw new DeviceProtocolError("Unknown outcome kind");
  let refusal: DeviceProjectRefusal | undefined;
  if (e.kind === "project_refused") {
    if (!PROJECT_REFUSALS.includes(String(e.refusal)))
      throw new DeviceProtocolError("A project_refused outcome needs a known refusal");
    refusal = e.refusal as DeviceProjectRefusal;
  }
  return freeze({
    ok: false,
    error: {
      kind: e.kind as Extract<DeviceResponseBody, { ok: false }>["error"]["kind"],
      message: string(e.message, 8192),
      ...(refusal && { refusal }),
    },
  });
}
function eventBody(value: unknown): DeviceBodies["event"] {
  const o = object(value);
  if (o.type === "keys") {
    keys(o, ["type", "keys", "keysRevision"]);
    return freeze({
      type: "keys",
      keys: pinnedKeys(o.keys),
      keysRevision: keysRevision(o.keysRevision),
    });
  }
  if (o.type === "signature.refused") {
    keys(o, ["type", "kind", "reason", "digest"]);
    if (!APPROVAL_KINDS.includes(o.kind as ApprovalKind))
      throw new DeviceProtocolError("Unknown approval kind");
    if (o.reason !== "missing" && !VERIFY_REASONS.includes(o.reason as never))
      throw new DeviceProtocolError("Unknown signature refusal reason");
    if (
      o.digest !== undefined &&
      (typeof o.digest !== "string" || !STATEMENT_DIGEST_ID_RE.test(o.digest))
    )
      throw new DeviceProtocolError("A refused statement's digest is malformed");
    return freeze({
      type: "signature.refused",
      kind: o.kind as ApprovalKind,
      reason: o.reason as SignedAdmissionReason,
      ...(o.digest !== undefined && { digest: o.digest as string }),
    });
  }
  if (o.type !== "consent") throw new DeviceProtocolError("Unknown event type");
  keys(o, ["type", "consent"]);
  return freeze({ type: "consent", consent: consent(o.consent) });
}
/** The machine's consent, a consent `TypeError` turned into a protocol error. */
function consent(value: unknown): MachineConsent {
  try {
    return parseMachineConsent(value);
  } catch (e) {
    if (e instanceof TypeError) throw new DeviceProtocolError(`Invalid consent: ${e.message}`);
    throw e;
  }
}

/**
 * Strictly parses one protocol 8 body, as carried by the dial-in envelope frame of type `kind`
 * (`hello`, `event` and `res` from the device, `req` from the kernel), and returns a frozen copy;
 * throws {@link DeviceProtocolError}. The envelope (its ids, deadline and size bound) is checked
 * before: `parseDialInMachineFrame` on the kernel, `parseDialInKernelFrame` on the machine.
 */
export function parseDeviceFrame<K extends keyof DeviceBodies>(
  body: unknown,
  kind: K,
): DeviceBodies[K];
export function parseDeviceFrame(
  body: unknown,
  kind: keyof DeviceBodies,
): DeviceBodies[keyof DeviceBodies] {
  // a JSON snapshot: plain data only (no accessor runs twice, no prototype), never aliasing the
  // caller's objects, which the parsed copy freezes
  let copy: unknown;
  try {
    copy = JSON.parse(JSON.stringify(body));
  } catch {
    throw new DeviceProtocolError("Body is not JSON data");
  }
  switch (kind) {
    case "hello":
      return helloBody(copy);
    case "req":
      return requestBody(copy);
    case "res":
      return responseBody(copy);
    case "event":
      return eventBody(copy);
    default:
      throw new DeviceProtocolError(`Unknown body kind ${String(kind)}`);
  }
}
export function parseOperationResult(
  op: DeviceOperation,
  result: unknown,
  request?: BackgroundReadOutputRequest | BindInstanceRequest,
): unknown {
  if (op === "bindInstance") {
    if (!request || !("bindingId" in request))
      throw new DeviceProtocolError("Binding validation requires the exact request");
    const o = object(result);
    keys(o, [
      "instanceId",
      "instanceGeneration",
      "bindingId",
      "runtimeIdentity",
      "permissionSupport",
    ]);
    const runtimeIdentity = identity(o.runtimeIdentity);
    if (
      o.instanceId !== request.instanceId ||
      o.instanceGeneration !== request.instanceGeneration ||
      o.bindingId !== request.bindingId ||
      runtimeIdentity.instanceGeneration !== request.instanceGeneration
    )
      throw new DeviceProtocolError("Binding answer belongs to another instance generation");
    return freeze({
      instanceId: request.instanceId,
      instanceGeneration: request.instanceGeneration,
      bindingId: request.bindingId,
      runtimeIdentity,
      permissionSupport: parseSandboxPermissionSupport(o.permissionSupport),
    } satisfies BindInstanceResult);
  }
  if (op === "backgroundReadOutput") {
    if (!request || !("offset" in request))
      throw new DeviceProtocolError("Output validation requires the exact request bounds");
    const offset = integer(request.offset),
      maxBytes = integer(request.maxBytes, 0, 65536);
    const o = object(result);
    if ("unavailable" in o) {
      keys(o, ["unavailable"]);
      if (o.unavailable !== "lost" && o.unavailable !== "expired")
        throw new DeviceProtocolError("Invalid output outcome");
      return freeze(o) as BackgroundReadOutputResult;
    }
    keys(o, ["dataB64", "offset", "nextOffset", "totalBytes"]);
    const total = integer(o.totalBytes),
      next = integer(o.nextOffset);
    if (
      integer(o.offset) !== offset ||
      typeof o.dataB64 !== "string" ||
      o.dataB64.length > 87384 ||
      !isBase64(o.dataB64)
    )
      throw new DeviceProtocolError("Invalid output range or base64");
    const decoded = atob(o.dataB64);
    if (
      btoa(decoded) !== o.dataB64 ||
      decoded.length !== Math.min(maxBytes, Math.max(total - offset, 0)) ||
      !Number.isSafeInteger(offset + decoded.length) ||
      next !== offset + decoded.length
    )
      throw new DeviceProtocolError("Inconsistent output range; retry from the same offset");
    return freeze(o) as BackgroundReadOutputResult;
  }
  if (op === "backgroundStart") return parseSandboxExecutionRef(result);
  if (op === "backgroundStatus") {
    const o = object(result);
    keys(o, ["state", "exitCode", "timedOut", ...WRITE_MERGE_FIELDS]);
    if (o.state === "running" || o.state === "lost") return freeze({ state: o.state });
    if (
      o.state !== "exited" ||
      (o.exitCode !== null && !Number.isInteger(o.exitCode)) ||
      typeof o.timedOut !== "boolean"
    )
      throw new DeviceProtocolError("Invalid execution status");
    // a background command's merge report, as an exec result carries it (a report: bad entries
    // dropped, never failing the status)
    return freeze({
      state: o.state,
      exitCode: o.exitCode,
      timedOut: o.timedOut,
      ...parseExecWriteMerge(o),
    });
  }
  if (op === "backgroundTail") {
    if (result && typeof result === "object" && "unavailable" in result) {
      const o = object(result);
      keys(o, ["unavailable"]);
      if (o.unavailable !== "lost" && o.unavailable !== "expired")
        throw new DeviceProtocolError("Invalid output outcome");
      return freeze(o);
    }
    return parseOpResult("readFile", result);
  }
  if (op === "backgroundStop") {
    const o = object(result);
    keys(o, ["outcome", "exitCode", "timedOut", ...WRITE_MERGE_FIELDS]);
    if (!["already-exited", "stopped", "cancel-pending", "lost"].includes(String(o.outcome)))
      throw new DeviceProtocolError("Invalid stop outcome");
    if (o.outcome !== "already-exited") {
      // a natural exit and a stopped (killed) command report their merge; nothing else does
      const rest: Record<string, unknown> = { ...o };
      for (const f of WRITE_MERGE_FIELDS) delete rest[f];
      return freeze(o.outcome === "stopped" ? { ...rest, ...parseExecWriteMerge(o) } : rest);
    }
    if ((o.exitCode !== null && !Number.isInteger(o.exitCode)) || typeof o.timedOut !== "boolean")
      throw new DeviceProtocolError("Invalid stopped execution status");
    return freeze({
      outcome: o.outcome,
      exitCode: o.exitCode,
      timedOut: o.timedOut,
      ...parseExecWriteMerge(o),
    });
  }
  if (op === "signed") {
    try {
      return parseDeviceSignedResult(result) satisfies DeviceSignedResult;
    } catch (e) {
      if (e instanceof TypeError)
        throw new DeviceProtocolError(`Invalid signed result: ${e.message}`);
      throw e;
    }
  }
  if (op === "revokeOperation" || op === "settings") {
    if (result !== null) throw new DeviceProtocolError(`${op} result must be null`);
    return null;
  }
  const raw = op.startsWith("prepare") ? op.slice(7) : op.startsWith("browse") ? op.slice(6) : op;
  const native = raw.charAt(0).toLowerCase() + raw.slice(1);
  if (!natives.includes(native) && !lifecycle.includes(native))
    throw new DeviceProtocolError(`Unknown operation ${op}`);
  return parseOpResult(native as DeviceOp, result);
}
