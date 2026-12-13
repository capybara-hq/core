/**
 * The device protocol: the WebSocket frames between the kernel and a `capybara-device` program
 * (a connected machine that serves as a device). Pure types and hand-written guards.
 *
 * Protocol 9 is the wire of an owner device's `device-provider@2` calls (only a dial-in provider,
 * which declares `owner`, speaks it), and it is not one to one: the work calls and `create`,
 * `resume`, `suspend` and `destroy` are one request each ({@link DeviceOp}), every work request
 * carrying the call's {@link OperationRules}; `report`, `createFileSystem`,
 * `destroyFileSystem[ByName]`, `destroyByName` and `openStream` have no op (the provider answers
 * them itself or over the service stream); `create` and `destroy` carry no fence, name or image;
 * `service.consent` and `service.event.ack` ({@link DEVICE_SERVICE_OPS}) have no provider method.
 * The provider serving the device (device-local) handles those calls and the fence on its side.
 * The bodies of the dial-in envelope are parsed by {@link parseDeviceFrame}; the per-operation
 * argument and result guards are its value guards.
 */

import {
  DEVICE_BACKGROUND_TAIL_MAX_BYTES,
  DEVICE_BACKGROUND_TAIL_MIN_BYTES,
  type ExecRequest,
  type ExecResult,
  type ExecStatus,
  type ExecTail,
  isDeviceProjectName,
  MAX_DEVICE_LIST_ENTRIES,
  MAX_DEVICE_PROJECT_NAME_LENGTH,
  MAX_DEVICE_SCAN_DEPTH,
  MAX_DEVICE_SCAN_RESULTS,
  parseExecRequest,
  parseExecResult,
  parseExecWriteMerge,
  SANDBOX_TAG_RE,
  type SandboxLimits,
  type SandboxRoots,
  validateSandboxPathShape,
} from "./device-provider.js";
import {
  MACHINE_CONSENT_EPOCH_RE,
  MACHINE_CONSENT_MAX_REVISION,
  type MachineConsent,
  type OperationRules,
  parseExecNetworkReport,
  parseMachineConsent,
  parseOperationRules,
} from "./device-rules.js";
import {
  APPROVAL_KINDS,
  type ApprovalKind,
  type DeviceSignedResult,
  delegationAdmits,
  KEY_FINGERPRINT_RE,
  parseDelegationBody,
  parseDeviceSignedOp,
  parseDeviceSignedResult,
  SIGNED_ADMISSION_REASONS,
  SIGNING_KEY_ID_RE,
  type SignedAdmissionReason,
  STATEMENT_DIGEST_ID_RE,
} from "./device-signed-approval.js";

/**
 * The major version of {@link DEVICE_DIAL_IN_PROTOCOL}. Protocol 9 is `device-provider@2` on the
 * wire: every work request carries its rules, and there are no operation scopes, no instance
 * binding and no permission support report. No reader of an older major is kept, so a machine of
 * an older protocol is refused and must be updated.
 */
export const DEVICE_PROTOCOL_VERSION = 9;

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

/**
 * The operations the kernel asks a device to run, including the separate control operations:
 *
 * - work, carrying the call's rules: `exec`, `backgroundStart`, `readFile`, `writeFile`, `stat`
 *   (`create` and `resume` carry the instance's network baseline the same way);
 * - on commands already started (by tag): `backgroundStatus`, `backgroundTail`, `kill`;
 * - browsing for the project picker: `list`, `scan`;
 * - lifecycle: `create`, `resume`, `suspend`, `destroy`;
 * - control: `signed` for recorded statements and revocations, `settings` for keep-awake preferences.
 *
 * The device services keep their own flat bodies ({@link DEVICE_SERVICE_OPS}).
 */
export type DeviceOp =
  | "exec"
  | "backgroundStart"
  | "backgroundStatus"
  | "backgroundTail"
  | "kill"
  | "readFile"
  | "writeFile"
  | "stat"
  | "list"
  | "scan"
  | "create"
  | "resume"
  | "suspend"
  | "destroy"
  | "signed"
  | "settings";

/**
 * The device service request bodies (`{ op, name, … }`, not `{ op, args }`): parsed by the
 * machine's service op parser, never by {@link parseDeviceFrame}.
 */
export const DEVICE_SERVICE_OPS = Object.freeze([
  "service.ensure",
  "service.consent",
  "service.stop",
  "service.status",
  "service.request",
  "service.event.ack",
] as const);

/** A device service request op ({@link DEVICE_SERVICE_OPS}). */
export type DeviceServiceOp = (typeof DEVICE_SERVICE_OPS)[number];

/** Whether a request body is a device service request ({@link DEVICE_SERVICE_OPS}). */
export function isDeviceServiceOp(body: unknown): body is { op: DeviceServiceOp } {
  return (
    isRecord(body) &&
    typeof body.op === "string" &&
    (DEVICE_SERVICE_OPS as readonly string[]).includes(body.op)
  );
}

/**
 * Optional capabilities a device announces in its hello: `networkReport` means exec results may
 * carry `network` (`ExecNetworkReport`); `projects` means the device serves `list` and `scan`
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

/** The most tags one `kill` names. */
const MAX_KILL_TAGS = 1000;

/** `exec` and `backgroundStart`: the provider's {@link ExecRequest}. */
export type DeviceExecArgs = ExecRequest;
/** `exec`: the provider's {@link ExecResult}. */
export type DeviceExecResult = ExecResult;
export type DeviceBackgroundStartResult = { startedAt: string };
export interface DeviceBackgroundStatusArgs {
  tag: string;
}
export interface DeviceBackgroundTailArgs {
  tag: string;
  fromByte: number;
  maxBytes: number;
}
export interface DeviceKillArgs {
  tags: string[];
}
export interface DeviceKillResult {
  killed: string[];
}
export interface DeviceReadFileArgs {
  path: string;
  maxBytes: number;
  rules: OperationRules;
}
export type DeviceReadFileResult = { dataB64: string; truncated: boolean } | null;
export interface DeviceWriteFileArgs {
  path: string;
  dataB64: string;
  rules: OperationRules;
}
export type DeviceWriteFileResult = null;
export interface DeviceStatArgs {
  path: string;
  rules: OperationRules;
}
export type DeviceStatResult = { size: number; isDir: boolean } | null;
export interface DeviceCreateArgs {
  limits: SandboxLimits;
  rules: OperationRules;
}
export interface DeviceResumeArgs {
  rules: OperationRules;
}
export interface DeviceCreateResult {
  roots: SandboxRoots;
}
export interface DeviceResumeResult {
  state: "resumed" | "gone";
}
/**
 * Lists one directory (absolute `path`, {@link validateSandboxPathShape}): at most `limit` entries
 * (at most {@link MAX_DEVICE_LIST_ENTRIES}). See `DeviceProvider.list` for the semantics.
 */
export interface DeviceListArgs {
  path: string;
  limit: number;
}
/**
 * One entry of a listed directory: `name` is never empty, `.` or `..` and holds no `/`. `isDir`
 * follows symbolic links (stat semantics): a link to a directory is `true`, a dangling link `false`,
 * and so is a link whose target the device cannot reach.
 */
export interface DeviceListEntry {
  name: string;
  isDir: boolean;
}
/**
 * The directory's entries sorted by code unit, `truncated` when more than `limit` exist; null only
 * when the path does not exist and the device could reach it (like `stat` / `readFile`). A file,
 * an unreadable directory, or a path the device cannot reach is an error (the latter a `policy`
 * refusal), never null.
 */
export type DeviceListResult = { entries: DeviceListEntry[]; truncated: boolean } | null;
/**
 * Looks for project-like directories under `base` (absolute, {@link validateSandboxPathShape}). A
 * `base` that does not exist answers `[]`; a `base` that is a file, unreadable, or outside what the
 * device reaches is an error. See `DeviceProvider.scan` for the traversal.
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

/** Result type per op. */
export interface DeviceOpResults {
  exec: DeviceExecResult;
  backgroundStart: DeviceBackgroundStartResult;
  backgroundStatus: ExecStatus;
  backgroundTail: ExecTail;
  kill: DeviceKillResult;
  readFile: DeviceReadFileResult;
  writeFile: DeviceWriteFileResult;
  stat: DeviceStatResult;
  list: DeviceListResult;
  scan: DeviceScanResult;
  create: DeviceCreateResult;
  resume: DeviceResumeResult;
  suspend: null;
  destroy: null;
  signed: DeviceSignedResult;
  settings: null;
}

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

function posInt(o: Record<string, unknown>, k: string): number {
  const v = o[k];
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v <= 0) {
    throw new DeviceProtocolError(`field "${k}" must be a positive integer`);
  }
  return v;
}

function boundedInt(o: Record<string, unknown>, k: string, min: number, max: number): number {
  const v = o[k];
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < min || v > max) {
    throw new DeviceProtocolError(`field "${k}" must be an integer from ${min} to ${max}`);
  }
  return v;
}

function nonNegativeInt(o: Record<string, unknown>, k: string): number {
  return boundedInt(o, k, 0, Number.MAX_SAFE_INTEGER);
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

function num(o: Record<string, unknown>, k: string): number {
  const v = o[k];
  if (typeof v !== "number" || !Number.isFinite(v)) {
    throw new DeviceProtocolError(`field "${k}" must be a number`);
  }
  return v;
}

function keys(value: Record<string, unknown>, allowed: readonly string[]): void {
  for (const key of Object.keys(value))
    if (!allowed.includes(key)) throw new DeviceProtocolError(`Unknown field ${key}`);
}

function string(value: unknown, max = 128): string {
  if (typeof value !== "string" || !value.length || value.length > max)
    throw new DeviceProtocolError("Expected a bounded nonempty string");
  return value;
}

function freeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const v of Object.values(value)) freeze(v);
    Object.freeze(value);
  }
  return value;
}

/** A tag field ({@link SANDBOX_TAG_RE}), named by `what` in the message. */
function tag(v: unknown, what: string): string {
  if (typeof v !== "string" || !SANDBOX_TAG_RE.test(v))
    throw new DeviceProtocolError(`${what} must be 1 to 64 lowercase letters, digits or hyphens`);
  return v;
}

/** A list of tags, at most {@link MAX_KILL_TAGS}. */
function tags(o: Record<string, unknown>, k: string): string[] {
  return boundedArray(o[k], k, MAX_KILL_TAGS, "tags").map((t, i) => tag(t, `field "${k}[${i}]"`));
}

/** A `TypeError` from an SDK parser turned into a protocol error. */
function wire<T>(parse: () => T, context?: string): T {
  try {
    return parse();
  } catch (e) {
    if (e instanceof TypeError)
      throw new DeviceProtocolError(context ? `${context}: ${e.message}` : e.message);
    throw e;
  }
}

/** The lifecycle `limits`: resources only. Unknown keys (a stale `network`) are refused. */
function parseLimits(v: unknown): SandboxLimits {
  const o = obj(v, 'field "limits"');
  keys(o, ["cpu", "memoryMb", "diskMb", "maxCommandSeconds"]);
  return {
    cpu: num(o, "cpu"),
    memoryMb: num(o, "memoryMb"),
    diskMb: num(o, "diskMb"),
    maxCommandSeconds: num(o, "maxCommandSeconds"),
  };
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

/** A bounded array field of a request or result, refused when it is longer than `max`. */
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

/**
 * The rules of a work request. A device with an owner works only under write roots (instance
 * write roots would mean the whole machine) and keeps the public network open, never an allowlist.
 */
function ownerRules(
  v: unknown,
  op: "create" | "resume" | "service.ensure" | "readFile" | "writeFile" | "stat",
): OperationRules {
  if (v === undefined) throw new DeviceProtocolError("A work request must carry its rules");
  const rules = wire(() => parseOperationRules(v));
  checkOwnerRules(rules);
  if (rules.outsideSandbox) throw new DeviceProtocolError(`${op} cannot carry outsideSandbox`);
  if (!rules.approvals) return rules;
  if (op === "create" || op === "resume" || op === "service.ensure")
    throw new DeviceProtocolError(`${op} cannot carry rules.approvals`);

  // Match candidates only. The machine still resolves roots and verifies signatures, time,
  // revocation and the pinned keys. Pending remembers use the separate signed operation.
  for (const { statement, rememberOnly } of rules.approvals) {
    if (rememberOnly) throw new DeviceProtocolError(`${op} cannot carry rememberOnly proofs`);
    const { kind, lifetime, subject } = statement;
    if (kind === "directory" && lifetime === "conversation" && rules.writeRoots.includes(subject))
      continue;
    if (
      kind === "private-host" &&
      (lifetime === "conversation" || lifetime === "device") &&
      rules.privateHosts.includes(subject)
    )
      continue;
    if (kind === "delegation") {
      const body = wire(() => parseDelegationBody(subject), "Invalid file delegation");
      // Check coverage at the start of the declared interval. Only admission reads the clock.
      if (
        rules.writeRoots.some((path) =>
          delegationAdmits(body, { kind: "directory", path }, body.notBefore),
        ) ||
        rules.privateHosts.some((host) =>
          delegationAdmits(body, { kind: "private-host", host }, body.notBefore),
        )
      )
        continue;
    }
    throw new DeviceProtocolError(
      `${op} cannot use this ${kind} approval for its write roots or private hosts`,
    );
  }
  return rules;
}

/**
 * Validates the rules in the machine's flat `service.ensure` body. A service has the instance's
 * network baseline only. Its host-start approvals travel separately in the body's `approvals`.
 */
export function parseDeviceServiceRules(value: unknown): OperationRules {
  return ownerRules(value, "service.ensure");
}

function checkOwnerRules(
  rules: OperationRules,
): asserts rules is OperationRules & { writeRoots: string[] } {
  if (rules.writeRoots === "instance")
    throw new DeviceProtocolError("A device with an owner takes write roots, never the instance");
  if (rules.publicNetwork !== "open")
    throw new DeviceProtocolError("A device with an owner keeps the public network open");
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

/** The arguments of `op`, checked and copied; throws {@link DeviceProtocolError}. */
function parseArgs(op: DeviceOp, a: Record<string, unknown>): Record<string, unknown> {
  switch (op) {
    case "exec":
    case "backgroundStart": {
      const req = wire(() => parseExecRequest(a));
      checkOwnerRules(req.rules);
      if (op === "exec" && req.background)
        throw new DeviceProtocolError("Only backgroundStart accepts background fields");
      if (
        op === "backgroundStart" &&
        req.rules.outsideSandbox &&
        req.rules.approvals &&
        !req.background
      )
        throw new DeviceProtocolError("A signed outside-sandbox start needs background fields");
      return { ...req };
    }
    case "backgroundStatus":
      keys(a, ["tag"]);
      return { tag: tag(a.tag, 'field "tag"') };
    case "backgroundTail":
      keys(a, ["tag", "fromByte", "maxBytes"]);
      return {
        tag: tag(a.tag, 'field "tag"'),
        fromByte: nonNegativeInt(a, "fromByte"),
        maxBytes: boundedInt(
          a,
          "maxBytes",
          DEVICE_BACKGROUND_TAIL_MIN_BYTES,
          DEVICE_BACKGROUND_TAIL_MAX_BYTES,
        ),
      };
    case "kill":
      keys(a, ["tags"]);
      return { tags: tags(a, "tags") };
    case "readFile":
      keys(a, ["path", "maxBytes", "rules"]);
      return {
        path: absolutePath(a.path, 'field "path"'),
        maxBytes: nonNegativeInt(a, "maxBytes"),
        rules: ownerRules(a.rules, op),
      };
    case "writeFile":
      keys(a, ["path", "dataB64", "rules"]);
      if (typeof a.dataB64 !== "string" || !isBase64(a.dataB64))
        throw new DeviceProtocolError("Invalid base64 payload");
      return {
        path: absolutePath(a.path, 'field "path"'),
        dataB64: a.dataB64,
        rules: ownerRules(a.rules, op),
      };
    case "stat":
      keys(a, ["path", "rules"]);
      return { path: absolutePath(a.path, 'field "path"'), rules: ownerRules(a.rules, op) };
    case "list": {
      keys(a, ["path", "limit"]);
      const limit = posInt(a, "limit");
      if (limit > MAX_DEVICE_LIST_ENTRIES) {
        throw new DeviceProtocolError(`field "limit" must be at most ${MAX_DEVICE_LIST_ENTRIES}`);
      }
      return { path: absolutePath(a.path, 'field "path"'), limit };
    }
    case "scan":
      keys(a, ["base"]);
      return { base: absolutePath(a.base, 'field "base"') };
    case "create":
      keys(a, ["limits", "rules"]);
      return { limits: parseLimits(a.limits), rules: ownerRules(a.rules, op) };
    case "resume":
      keys(a, ["rules"]);
      return { rules: ownerRules(a.rules, op) };
    case "signed":
      return wire(() => parseDeviceSignedOp(a), "Invalid signed operation");
    case "settings":
      keys(a, ["keepAwake"]);
      if (!(DEVICE_KEEP_AWAKE_MODES as readonly unknown[]).includes(a.keepAwake))
        throw new DeviceProtocolError("keepAwake must be off, while-busy or connected");
      return a;
    case "suspend":
    case "destroy":
      keys(a, []);
      return {};
  }
}

const DEVICE_OPS: readonly DeviceOp[] = [
  "exec",
  "backgroundStart",
  "backgroundStatus",
  "backgroundTail",
  "kill",
  "readFile",
  "writeFile",
  "stat",
  "list",
  "scan",
  "create",
  "resume",
  "suspend",
  "destroy",
  "signed",
  "settings",
];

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

/** A `backgroundStatus` result ({@link ExecStatus}). */
function parseStatusResult(result: unknown): ExecStatus {
  const r = obj(result, "backgroundStatus result");
  keys(r, [
    "state",
    "exitCode",
    "network",
    "dropped",
    "droppedCount",
    "conflicts",
    "conflictCount",
    "mergeError",
  ]);
  if (
    r.state !== "running" &&
    r.state !== "exited" &&
    r.state !== "unknown" &&
    r.state !== "too_old"
  )
    throw new DeviceProtocolError('field "state" must be running, exited, unknown or too_old');
  const out: ExecStatus = { state: r.state };
  if (r.exitCode !== undefined) {
    if (r.state !== "exited")
      throw new DeviceProtocolError('field "exitCode" is only for an exited command');
    if (r.exitCode !== null && !Number.isSafeInteger(r.exitCode))
      throw new DeviceProtocolError('field "exitCode" must be an integer or null');
    out.exitCode = r.exitCode as number | null;
  }
  if (r.network !== undefined) out.network = wire(() => parseExecNetworkReport(r.network));
  return r.state === "exited" ? { ...out, ...parseExecWriteMerge(r) } : out;
}

/**
 * Validates the `result` of a successful `res` for `op`; throws {@link DeviceProtocolError}. It
 * checks the result alone: the caller holds the request and checks the rest (the kernel keeps only
 * the `killed` tags it asked to kill, and checks that a tail's `nextByte` lies from the requested
 * `fromByte` to `fromByte + maxBytes`).
 */
export function parseOpResult<Op extends DeviceOp>(op: Op, result: unknown): DeviceOpResults[Op];
export function parseOpResult(op: DeviceOp, result: unknown): DeviceOpResults[DeviceOp] {
  switch (op) {
    case "exec":
      return wire(() => parseExecResult(result));
    case "backgroundStart": {
      const r = obj(result, "backgroundStart result");
      keys(r, ["startedAt"]);
      const startedAt = str(r, "startedAt");
      if (Number.isNaN(Date.parse(startedAt)) || !/^\d{4}-\d{2}-\d{2}T/.test(startedAt))
        throw new DeviceProtocolError('field "startedAt" must be an ISO 8601 time');
      return { startedAt };
    }
    case "backgroundStatus":
      return parseStatusResult(result);
    case "backgroundTail": {
      const r = obj(result, "backgroundTail result");
      keys(r, ["stdout", "stderr", "nextByte", "truncated"]);
      return {
        stdout: str(r, "stdout"),
        stderr: str(r, "stderr"),
        nextByte: nonNegativeInt(r, "nextByte"),
        truncated: bool(r, "truncated"),
      };
    }
    case "kill": {
      const r = obj(result, "kill result");
      keys(r, ["killed"]);
      return { killed: tags(r, "killed") };
    }
    case "readFile": {
      if (result === null) return null;
      const r = obj(result, "readFile result");
      keys(r, ["dataB64", "truncated"]);
      const dataB64 = str(r, "dataB64");
      if (!isBase64(dataB64)) throw new DeviceProtocolError('field "dataB64" must be base64');
      return { dataB64, truncated: bool(r, "truncated") };
    }
    case "stat": {
      if (result === null) return null;
      const r = obj(result, "stat result");
      keys(r, ["size", "isDir"]);
      return { size: nonNegativeInt(r, "size"), isDir: bool(r, "isDir") };
    }
    case "create": {
      const r = obj(result, "create result");
      keys(r, ["roots"]);
      return { roots: parseRoots(r.roots) };
    }
    case "resume": {
      const r = obj(result, "resume result");
      keys(r, ["state"]);
      if (r.state !== "resumed" && r.state !== "gone")
        throw new DeviceProtocolError('field "state" must be resumed or gone');
      return { state: r.state };
    }
    case "list":
      return parseListResult(result);
    case "scan":
      return parseScanResult(result);
    case "signed":
      return wire(() => parseDeviceSignedResult(result), "Invalid signed result");
    case "settings":
    case "writeFile":
    case "suspend":
    case "destroy":
      if (result !== null) throw new DeviceProtocolError(`${op} result must be null`);
      return null;
    default:
      throw new DeviceProtocolError(`Unknown operation ${String(op)}`);
  }
}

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
  /**
   * Read by no provider (capybara-device always sends `false`); kept on the wire until the
   * device update that drops it.
   */
  sessionIsolation: boolean;
  /** Optional capabilities (unknown entries are dropped by the parser). */
  features?: DeviceFeature[];
  /**
   * The owner's home directory, an absolute path (a local device; the base of an auto-mode
   * project's relative path). A malformed value is dropped by the parser.
   */
  home?: string;
  consent: MachineConsent;
  /** The keys the machine pinned; absent when it has none (before enrollment, after `logout`). */
  keys?: DevicePinnedKeyReport[];
  /** The revision of the pinned keys ({@link DeviceKeysRevision}). */
  keysRevision: DeviceKeysRevision;
}

/** A request body (the envelope's `req`): one operation and its arguments. */
export interface DeviceRequestBody {
  op: DeviceOp;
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
         * The typed failure: `denied` carries the SDK's scope denial (`SandboxScopeDeniedError`),
         * `unsettled` its unsettled work refusal, `unknown` its unknown outcome. `invalid` (the
         * device refused a malformed request) never proves the operation had no effect (a skewed
         * device may have parsed part of it): it must never join the not-run refusals.
         */
        kind:
          | "gone"
          | "fs_gone"
          | "policy"
          | "error"
          | "denied"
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
/** The bodies of protocol 9, by the envelope frame that carries them. */
export interface DeviceBodies {
  hello: DeviceHello;
  req: DeviceRequestBody;
  res: DeviceResponseBody;
  event: DeviceConsentChanged | DeviceKeysChanged | DeviceSignatureRefused;
}

function requestBody(value: unknown): DeviceRequestBody {
  const o = obj(value, "request body");
  keys(o, ["op", "args"]);
  const op = string(o.op);
  if (!(DEVICE_OPS as readonly string[]).includes(op))
    throw new DeviceProtocolError(`Unknown operation ${op}`);
  const args = parseArgs(op as DeviceOp, obj(o.args, 'field "args"'));
  return freeze({ op: op as DeviceOp, args });
}

const RESPONSE_KINDS: readonly string[] = [
  "gone",
  "fs_gone",
  "policy",
  "error",
  "denied",
  "unsettled",
  "unknown",
  "invalid",
  "project_refused",
];
const PROJECT_REFUSALS: readonly string[] = ["other-connection", "denied"];

function helloBody(value: unknown): DeviceHello {
  const o = obj(value, "hello body");
  keys(o, ["roots", "sessionIsolation", "features", "home", "consent", "keys", "keysRevision"]);
  if (typeof o.sessionIsolation !== "boolean")
    throw new DeviceProtocolError('field "sessionIsolation" must be a boolean');
  // optional fields: malformed values are dropped, unknown features ignored
  const features = Array.isArray(o.features)
    ? DEVICE_FEATURES.filter((f) => (o.features as unknown[]).includes(f))
    : undefined;
  const home =
    typeof o.home === "string" && validateSandboxPathShape(o.home).length === 0
      ? o.home
      : undefined;
  return freeze({
    roots: parseRoots(o.roots),
    sessionIsolation: o.sessionIsolation,
    ...(features && { features }),
    ...(home !== undefined && { home }),
    consent: consent(o.consent),
    ...(o.keys !== undefined && { keys: pinnedKeys(o.keys) }),
    keysRevision: keysRevision(o.keysRevision),
  });
}

/** The pinned keys a machine reports: at most {@link DEVICE_PINNED_KEYS_MAX}, ids unique. */
function pinnedKeys(value: unknown): DevicePinnedKeyReport[] {
  if (!Array.isArray(value) || value.length > DEVICE_PINNED_KEYS_MAX)
    throw new DeviceProtocolError(`keys must be an array of at most ${DEVICE_PINNED_KEYS_MAX}`);
  const out = value.map((k) => {
    const o = obj(k, "pinned key");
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
  const o = obj(value, "keysRevision");
  keys(o, ["epoch", "revision"]);
  if (typeof o.epoch !== "string" || !MACHINE_CONSENT_EPOCH_RE.test(o.epoch))
    throw new DeviceProtocolError("keysRevision.epoch is malformed");
  return { epoch: o.epoch, revision: boundedInt(o, "revision", 0, MACHINE_CONSENT_MAX_REVISION) };
}

function responseBody(value: unknown): DeviceResponseBody {
  const o = obj(value, "response body");
  if (o.ok === true) {
    keys(o, ["ok", "result"]);
    if (!("result" in o)) throw new DeviceProtocolError("A successful response needs a result");
    return freeze({ ok: true, result: o.result });
  }
  if (o.ok !== false) throw new DeviceProtocolError('field "ok" must be a boolean');
  keys(o, ["ok", "error"]);
  const e = obj(o.error, 'field "error"');
  keys(e, e.kind === "project_refused" ? ["kind", "message", "refusal"] : ["kind", "message"]);
  if (typeof e.kind !== "string" || !RESPONSE_KINDS.includes(e.kind))
    throw new DeviceProtocolError("Unknown outcome kind");
  let refusal: DeviceProjectRefusal | undefined;
  if (e.kind === "project_refused") {
    if (typeof e.refusal !== "string" || !PROJECT_REFUSALS.includes(e.refusal))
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
  const o = obj(value, "event body");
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
    if (!SIGNED_ADMISSION_REASONS.includes(o.reason as SignedAdmissionReason))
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
 * Strictly parses one protocol 9 body, as carried by the dial-in envelope frame of type `kind`
 * (`hello`, `event` and `res` from the device, `req` from the kernel), and returns a frozen copy;
 * throws {@link DeviceProtocolError}. The envelope (its ids, deadline and size bound) is checked
 * before: `parseDialInMachineFrame` on the kernel, `parseDialInKernelFrame` on the machine. A
 * device service body ({@link isDeviceServiceOp}) is not a `req` body here.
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
