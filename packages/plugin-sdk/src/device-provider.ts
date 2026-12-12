import type { SignedApproval } from "./device-signed-approval.js";
/**
 * Device provider contract `device-provider@1`: a multi, brokered, org-scoped extension point
 * (only the kernel's `SandboxService` consumes it; `requires` orders loading and grants no access). The provider implements only the
 * primitives below; the kernel builds `glob` / `grep` / `edit` from `exec` plus `readFile` /
 * `writeFile`.
 *
 * A device separates its **file system** from its **instance**: the file system
 * (`createFileSystem`) lives until the device is deleted (`destroyFileSystem`); instances
 * (`create`) attach to it and come and go (`destroy` drops the instance and keeps the files).
 */

import { createHash } from "node:crypto";
import type {
  SandboxBackground,
  SandboxBrowse,
  SandboxBrowseScope,
  SandboxOperation,
  SandboxOperationRef,
  SandboxOperationScope,
  SandboxPermissionSupport,
  SandboxPreparation,
  SandboxPreparationScope,
} from "./device-operation.js";
import type { ExecNetworkReport } from "./device-rules.js";
import type { DeviceSignedOp, DeviceSignedResult } from "./device-signed-approval.js";
import type { DialInHandler } from "./dial-in.js";
import type { AddressClass } from "./network-classes.js";

/** Device provider extension point ref. */
export const DEVICE_PROVIDER_EXTENSION_POINT = "device-provider@1";

/** The roots inside the sandbox the model may access. */
export const SANDBOX_ROOTS = ["/workspace", "/skills", "/tmp"] as const;

const MAX_PATH_LENGTH = 4096;

/**
 * Sandbox resource and network limits: what lifecycle create and update carry (resources and the
 * outer network only; each operation's scope says how it runs). A provider that ignores `network`
 * still runs: it then behaves as an allowlisted sandbox (the safe direction).
 */
export interface SandboxLimits {
  cpu: number;
  memoryMb: number;
  diskMb: number;
  /**
   * The network the instance (cloud) must enforce, or the allowlist a local device's sandbox
   * intersects with its own list (`open-public` is for cloud instances only). Each entry of
   * `hosts` passes {@link validateAllowHost}.
   */
  network: { kind: "open-public" | "allowlist"; hosts: string[] };
}

/** The absolute roots inside one instance (a device may place them anywhere on its host). */
export interface SandboxRoots {
  workspace: string;
  skills: string;
  tmp: string;
}

/** The roots every container-like provider uses; the same paths as {@link SANDBOX_ROOTS}. */
export const DEFAULT_SANDBOX_ROOTS: Readonly<SandboxRoots> = Object.freeze({
  workspace: "/workspace",
  skills: "/skills",
  tmp: "/tmp",
});

/** The provider's instance handle. */
export interface SandboxHandle {
  /** The provider's instance id. */
  id: string;
  /** The instance's roots; absent means {@link DEFAULT_SANDBOX_ROOTS}. */
  roots?: SandboxRoots;
}

/** The roots of an instance, falling back to {@link DEFAULT_SANDBOX_ROOTS}. */
export function rootsOf(h: SandboxHandle): SandboxRoots {
  return h.roots ?? DEFAULT_SANDBOX_ROOTS;
}

/** The provider's file system handle (a device's files, independent of any instance). */
export interface FileSystemHandle {
  /** The provider's file system id. */
  id: string;
}

/** Who runs an `exec` (informational in phase 1: audit and attribution). */
export interface SandboxActor {
  accountId: string;
  conversationId: string;
  /**
   * The run the command serves. The kernel uses it to route run grants (network hosts allowed
   * for the rest of a run) to a connected device; informational for other providers.
   */
  runId?: string;
}

/**
 * The layer that refused a network host: `device` (the org allows it, the device's local policy
 * does not), `org` (not in the org's effective egress), `address` (an IP literal or a name that
 * points to a private or local address; never grantable), `unknown`.
 */
export type NetworkBlockLayer = "device" | "org" | "address" | "unknown";

/**
 * A host a device service saw refused, with the layer that refused it
 * (`ctx.deviceAccess.reportBlockedHosts`), the refused port and, for a closed address, its class.
 * A `localhost` or loopback literal refused at the `address` layer is what a loopback port ask
 * starts from.
 */
export interface ServiceBlockedHost {
  host: string;
  layer: NetworkBlockLayer;
  /** The refused port; absent: the HTTPS port (443). */
  port?: number;
  /**
   * The closed address class when `layer` is `address` and known (`classifyAddress`, or
   * `loopback` for `localhost`).
   */
  class?: AddressClass;
}

/**
 * The only hosts a loopback port grant reaches (`ctx.deviceAccess.grantLoopbackPort`): the IPv4
 * and IPv6 loopback literals and the name `localhost`, which the device dials without DNS. Every
 * other loopback literal (`127.0.0.2`) and every private, link-local or metadata address stays
 * closed.
 */
export const LOOPBACK_GRANT_HOSTS = Object.freeze(["127.0.0.1", "::1", "localhost"] as const);

/**
 * Whether `host` is one of {@link LOOPBACK_GRANT_HOSTS}: `::1` may also be written `[::1]`, and
 * `localhost` matches case-insensitively. A trailing dot, a subdomain of `localhost` or an
 * IPv4-mapped address is not one.
 */
export function isLoopbackGrantHost(host: string): boolean {
  const h = host.toLowerCase();
  return h === "127.0.0.1" || h === "::1" || h === "[::1]" || h === "localhost";
}

/**
 * Well-known database ports (PostgreSQL, MySQL, Redis, MongoDB): a grant to one is allowed but
 * flagged (`LoopbackGrantView.database`) and named in the approval and review texts.
 */
export const LOOPBACK_DATABASE_PORTS: readonly number[] = Object.freeze([5432, 3306, 6379, 27017]);

/** The most live loopback port grants one device service holds at once. */
export const LOOPBACK_MAX_PORTS_PER_SERVICE = 32;

/**
 * The layer of a refusal by a device's sandbox proxy, read from the reason the proxy gives: the
 * status phrase of its 403 answer to a CONNECT, or the reason in its violation line
 * (`deny network-outbound <host>:<port> (<reason>)`).
 *
 * - `address`: the destination's address is closed (an IP literal in a closed class, or a name
 *   resolving to a private or local address: "address is …", "resolved to …"), or the host is
 *   malformed. No host grant reaches it, only a command run outside the sandbox.
 * - `device`: the host is not on the operation's allowlist ("host is not on the allow list").
 * - `unknown`: any other reason (a proxy that names none, a failed fake-IP lookup).
 */
export function sandboxProxyRefusalLayer(reason: string): NetworkBlockLayer {
  const r = reason.trim().toLowerCase();
  if (r.startsWith("address is ") || r.startsWith("resolved to ") || r === "malformed host")
    return "address";
  if (r === "host is not on the allow list") return "device";
  return "unknown";
}

/**
 * A host a command was refused, as a provider of a device without an owner reports it (a device
 * with an owner reports an {@link ExecNetworkReport} instead).
 */
export interface NetworkBlockedHost {
  /** The host as the proxy saw it (IPv6 literals bracketed). */
  host: string;
  port: number;
  layer: NetworkBlockLayer;
}

/** Result of a command. */
export interface ExecResult {
  /** null on timeout or when aborted while running (`timedOut` is then true / false). */
  exitCode: number | null;
  stdout: string;
  stderr: string;
  truncated: boolean;
  timedOut: boolean;
  /**
   * What the command met on the network (optional for every provider). A device with an owner
   * reports the private hosts it was refused and reached ({@link ExecNetworkReport}). A device
   * without an owner reports its refusals: at most `MAX_NETWORK_BLOCKED_HOSTS` hosts, deduped by
   * host; the kernel recomputes the `org` layer itself and never trusts a provider's word that the
   * org allows a host.
   */
  network?: ExecNetworkReport | { blocked: NetworkBlockedHost[] };
  /**
   * The paths of the command's writes a device with an owner did not copy to the machine (Linux:
   * each sandboxed command writes an overlay, and the device merges only what the macOS rules let a
   * command write: no new `.git`, no `HEAD` outside git's own places, no gitdir `config` or hooks,
   * no protected name such as `.envrc` or `.vscode`, no link into a `.git`). At most
   * {@link EXEC_DROPPED_MAX}; absent when none.
   */
  dropped?: string[];
  /** How many paths were dropped in all (`dropped` lists at most 20). */
  droppedCount?: number;
  /**
   * Paths that changed on the machine while the command ran, which the merge left as they were:
   * the command's version of each file is beside it as `<name>.capybara-conflict-<random>`, and a
   * removal was not applied. At most 20; absent when none.
   */
  conflicts?: string[];
  /** How many conflicts there were in all (`conflicts` lists at most 20). */
  conflictCount?: number;
  /**
   * Why none of the command's writes were copied to the machine (the merge failed closed, for
   * example over its size limit), with where they are kept. Absent when the merge ran.
   */
  mergeError?: string;
}

/** The most paths an {@link ExecResult}'s `dropped` lists. */
export const EXEC_DROPPED_MAX = 20;

/** The longest {@link ExecResult.mergeError} a report keeps (longer ones are clipped). */
export const EXEC_MERGE_ERROR_MAX = 4096;

/** The largest `droppedCount` / `conflictCount` a report keeps (larger ones are clipped to it). */
export const EXEC_MERGE_COUNT_MAX = 1_000_000;

/**
 * What a command's writes became on the machine ({@link ExecResult}'s merge fields): reported by
 * an exec result and, for a background command, by its exited status and its already-exited stop.
 */
export type ExecWriteMerge = Pick<
  ExecResult,
  "dropped" | "droppedCount" | "conflicts" | "conflictCount" | "mergeError"
>;

/**
 * The merge fields of a reported result ({@link ExecWriteMerge}), validated as a report: an entry
 * that is not an absolute path is dropped (never failing the result), at most
 * {@link EXEC_DROPPED_MAX} paths per list are kept, a count stays as reported but never below the
 * paths listed nor above {@link EXEC_MERGE_COUNT_MAX}, and a merge error is clipped to
 * {@link EXEC_MERGE_ERROR_MAX} characters (an empty one is none). Absent fields stay absent.
 */
export function parseExecWriteMerge(r: Readonly<Record<string, unknown>>): ExecWriteMerge {
  const out: ExecWriteMerge = {};
  for (const [list, count] of [
    ["dropped", "droppedCount"],
    ["conflicts", "conflictCount"],
  ] as const) {
    if (Array.isArray(r[list])) {
      const paths = (r[list] as unknown[])
        .filter((p): p is string => typeof p === "string" && !validateSandboxPathShape(p).length)
        .slice(0, EXEC_DROPPED_MAX);
      if (paths.length > 0) out[list] = paths;
    }
    const n = r[count];
    const listed = out[list]?.length ?? 0;
    const reported = typeof n === "number" && Number.isSafeInteger(n) && n > 0 ? n : 0;
    if (Math.max(reported, listed) > 0)
      out[count] = Math.min(Math.max(reported, listed), EXEC_MERGE_COUNT_MAX);
  }
  if (typeof r.mergeError === "string" && r.mergeError.length > 0)
    out.mergeError = r.mergeError.slice(0, EXEC_MERGE_ERROR_MAX);
  return out;
}

/**
 * The instance is definitely gone on the provider's side (container removed, E2B sandbox expired).
 * `exec` / `readFile` / `writeFile` / `stat` must throw it (not a plain Error) when they find the
 * instance gone; the kernel then rebuilds the instance and retries once. A transient connection
 * failure throws a plain error. In a managed operation (`operation()`), a gone instance found
 * **before** the request reached the machine throws a `DeviceRequestNotSentError` with this error
 * as its `cause`: the operation is then recorded as not started rather than as an unknown outcome,
 * and the instance is still rebuilt, so the call can be retried on it.
 */
export class SandboxGoneError extends Error {
  readonly sandboxGone = true as const;

  constructor(message: string, opts?: { cause?: unknown }) {
    super(message, opts && "cause" in opts ? { cause: opts.cause } : undefined);
    this.name = "SandboxGoneError";
  }
}

/** Duck-typed check (not instanceof), so a plugin bundling another plugin-sdk copy still matches. */
export function isSandboxGoneError(e: unknown): e is SandboxGoneError {
  return (
    e instanceof Error &&
    e.name === "SandboxGoneError" &&
    (e as { sandboxGone?: unknown }).sandboxGone === true
  );
}

/**
 * A lifecycle call's fence (device update fencing design §3): the kernel passes it to `update`,
 * `create`, `destroy` and `destroyByName` made under the device's exclusive lease, so a provider
 * can refuse a call from a holder whose lease ended while the call was in flight.
 */
export interface DeviceFence {
  /**
   * The device's fencing generation as the calling holder last wrote it: a non-negative safe
   * integer, strictly higher for every later exclusive holder of the device, never lower for later
   * calls of the same holder.
   */
  readonly token: number;
}

/**
 * Thrown by a lifecycle call whose {@link DeviceFence} token is lower than one the instance
 * already applied: the caller is a stale holder, and nothing was changed. The kernel handles it as
 * a lost lease (never as a reason to recreate). `current` is the token the instance holds, when the
 * provider knows it.
 */
export class StaleFenceError extends Error {
  readonly staleFence = true as const;
  readonly current: number | undefined;

  constructor(message: string, opts?: { cause?: unknown; current?: number }) {
    super(message, opts && "cause" in opts ? { cause: opts.cause } : undefined);
    this.name = "StaleFenceError";
    this.current = opts?.current;
  }
}

/** Duck-typed check (not instanceof), so a plugin bundling another plugin-sdk copy still matches. */
export function isStaleFenceError(e: unknown): e is StaleFenceError {
  return (
    e instanceof Error &&
    e.name === "StaleFenceError" &&
    (e as { staleFence?: unknown }).staleFence === true
  );
}

/**
 * The file system is definitely gone on the provider's side (volume removed, E2B sandbox killed).
 * `create` throws it instead of attaching the instance to a new, empty file system; the kernel then
 * reports the device's files as lost rather than handing out a silently empty workspace.
 */
export class FileSystemGoneError extends Error {
  readonly fileSystemGone = true as const;

  constructor(message: string, opts?: { cause?: unknown }) {
    super(message, opts && "cause" in opts ? { cause: opts.cause } : undefined);
    this.name = "FileSystemGoneError";
  }
}

/** Duck-typed check (not instanceof), so a plugin bundling another plugin-sdk copy still matches. */
export function isFileSystemGoneError(e: unknown): e is FileSystemGoneError {
  return (
    e instanceof Error &&
    e.name === "FileSystemGoneError" &&
    (e as { fileSystemGone?: unknown }).fileSystemGone === true
  );
}

/**
 * A holder tag (`exec` argument `tag`, {@link DeviceProvider.killTagged}): the kernel passes its
 * lease tokens (UUIDs). Providers check tags against it before putting them in a command line or a
 * kill pattern.
 */
export const SANDBOX_TAG_RE = /^[a-z0-9-]{1,64}$/;

/** Text in English with an optional Chinese translation (what a person reads). */
export interface DeviceText {
  en: string;
  zh?: string;
}

/** The device a provider answers about: the kernel's device id, its org and the instance, if any. */
export interface DeviceRef {
  deviceId: string;
  orgId: string;
  /** The current instance, or null when the device has none. */
  handle: SandboxHandle | null;
}

/**
 * One limit line of a {@link DeviceReport} (shown as is; the provider enforces it). `value` is
 * text too: words in it get a Chinese form; pure data (a path, a size) may carry `en` only.
 */
export interface DeviceReportLimit {
  label: DeviceText;
  value: DeviceText;
}

/**
 * What a provider tells about a device ({@link DeviceProvider.report}): shown to people, never
 * used for enforcement. `revision` must change whenever anything that affects what was approved
 * against the report changes (how operations are confined, what the device may reach): a new
 * revision invalidates the approvals, grants and pending admissions bound to the old one.
 * Display-only facts (for example the shared project roots shown as a limit line) may change
 * without a revision change: announce such a change with `ctx.devices.reportChanged`, and the
 * kernel stores the new text without invalidating anything. `home` is the owner's home directory
 * (absolute) or null; `reset` says whether the provider can reset the device's files.
 *
 * `changeHint` (optional) says in the provider's own words who can change the device's limits and
 * how (for a local connection: the machine's owner, with a command on that machine; for a
 * container: the super admin's deployment config of the extension). The device page shows it
 * under the limits, and the kernel appends it to a refusal that cites the report (an escalated
 * call the provider does not allow now), so a person and the model learn the way out. State the
 * mechanism, not advice for one situation.
 */
export interface DeviceReport {
  revision: string;
  description: DeviceText;
  home: string | null;
  limits: DeviceReportLimit[];
  reset: boolean;
  changeHint?: DeviceText;
}

/** Size limits {@link parseDeviceReport} enforces. */
export const DEVICE_REPORT_LIMITS = Object.freeze({
  revisionChars: 128,
  descriptionChars: 300,
  limits: 8,
  limitLabelChars: 60,
  limitValueChars: 60,
  homeChars: 4096,
  changeHintChars: 400,
});

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

function exactKeys(v: Record<string, unknown>, keys: readonly string[], what: string): void {
  for (const k of Object.keys(v)) {
    if (!keys.includes(k)) throw new TypeError(`${what}: unknown key ${k}`);
  }
}

function parseText(v: unknown, max: number, what: string): DeviceText {
  if (!isRecord(v)) throw new TypeError(`${what} must be an object`);
  exactKeys(v, ["en", "zh"], what);
  const { en, zh } = v;
  if (typeof en !== "string" || en === "" || en.length > max) {
    throw new TypeError(`${what}.en must be a non-empty string of at most ${max} characters`);
  }
  if (zh === undefined) return { en };
  if (typeof zh !== "string" || zh === "" || zh.length > max) {
    throw new TypeError(`${what}.zh must be a non-empty string of at most ${max} characters`);
  }
  return { en, zh };
}

/** Checks a provider's report; throws `TypeError` on any other shape, returns a clean copy. */
export function parseDeviceReport(value: unknown): DeviceReport {
  const L = DEVICE_REPORT_LIMITS;
  if (!isRecord(value)) throw new TypeError("device report must be an object");
  exactKeys(
    value,
    ["revision", "description", "home", "limits", "reset", "changeHint"],
    "device report",
  );
  const { revision, home, limits, reset } = value;
  if (typeof revision !== "string" || revision === "" || revision.length > L.revisionChars) {
    throw new TypeError(
      `device report revision must be a non-empty string of at most ${L.revisionChars} characters`,
    );
  }
  const description = parseText(value.description, L.descriptionChars, "device report description");
  if (home !== null) {
    if (typeof home !== "string" || home.length > L.homeChars) {
      throw new TypeError("device report home must be an absolute path or null");
    }
    const errors = validateSandboxPathShape(home);
    if (errors.length > 0) throw new TypeError(`device report home: ${errors.join("; ")}`);
  }
  if (!Array.isArray(limits) || limits.length > L.limits) {
    throw new TypeError(`device report limits must be an array of at most ${L.limits} entries`);
  }
  const parsedLimits = limits.map((raw, i): DeviceReportLimit => {
    const what = `device report limits[${i}]`;
    if (!isRecord(raw)) throw new TypeError(`${what} must be an object`);
    exactKeys(raw, ["label", "value"], what);
    return {
      label: parseText(raw.label, L.limitLabelChars, `${what}.label`),
      value: parseText(raw.value, L.limitValueChars, `${what}.value`),
    };
  });
  if (typeof reset !== "boolean") throw new TypeError("device report reset must be a boolean");
  const changeHint =
    value.changeHint === undefined
      ? undefined
      : parseText(value.changeHint, L.changeHintChars, "device report changeHint");
  return {
    revision,
    description,
    home,
    limits: parsedLimits,
    reset,
    ...(changeHint !== undefined && { changeHint }),
  };
}

/**
 * The provider refuses a project directory (`projects` operations: it lies where the provider
 * will not serve, for example another connection's directory). `reason` is shown to the person.
 * The kernel answers it as `device.project_refused` (422).
 */
export class ProjectPathRefusedError extends Error {
  readonly projectPathRefused = true as const;
  readonly reason: DeviceText;

  constructor(reason: DeviceText, opts?: { cause?: unknown }) {
    super(reason.en, opts && "cause" in opts ? { cause: opts.cause } : undefined);
    this.name = "ProjectPathRefusedError";
    this.reason = reason;
  }
}

/** Duck-typed check (not instanceof), so a plugin bundling another plugin-sdk copy still matches. */
export function isProjectPathRefusedError(e: unknown): e is ProjectPathRefusedError {
  return (
    e instanceof Error &&
    e.name === "ProjectPathRefusedError" &&
    (e as { projectPathRefused?: unknown }).projectPathRefused === true &&
    isRecord((e as { reason?: unknown }).reason)
  );
}

/**
 * A device service name as an extension declares it (`permissions.deviceAccess.services`) and
 * names it in `ctx.deviceAccess`: 1 to 32 characters, a lower-case letter then letters, digits
 * and `-`.
 */
export const DEVICE_SERVICE_NAME_RE = /^[a-z][a-z0-9-]{0,31}$/;

/**
 * A device service id: what a device provider receives as the service's name. The kernel
 * namespaces every extension's service names by the extension (`<extension>.<name>`,
 * {@link deviceServiceId}), so two extensions declaring the same name never start, stop or reach
 * each other's process; the provider keys everything of a service (its state and code
 * directories, its socket, its process) by the id. At most 74 characters, one path segment.
 */
export const DEVICE_SERVICE_ID_RE = /^[a-z][a-z0-9-]{1,40}\.[a-z][a-z0-9-]{0,31}$/;

/**
 * The device service id of an extension's service (`<extension>.<name>`,
 * {@link DEVICE_SERVICE_ID_RE}). Throws a `TypeError` for an extension name that is not one or a
 * service name breaking {@link DEVICE_SERVICE_NAME_RE}.
 */
export function deviceServiceId(extension: string, name: string): string {
  const id = `${extension}.${name}`;
  if (!DEVICE_SERVICE_NAME_RE.test(name) || !DEVICE_SERVICE_ID_RE.test(id))
    throw new TypeError(
      `Invalid device service ${JSON.stringify(name)} of extension ${JSON.stringify(extension)}`,
    );
  return id;
}

/**
 * A long-lived service process in a device ({@link DeviceProvider.ensureService}), started on an
 * extension's behalf. It runs under the device's own sandbox (not under any one conversation's
 * operation scope), writes only in its own state directory (outside every project root; `files`
 * are written before start into its code directory, read only for the service where the provider
 * can separate code from state, else the state directory), reaches the network through the
 * device's network setting, and is killed with the instance on suspend and destroy. It speaks the service socket protocol
 * (`device-service.ts`).
 */
export interface DeviceServiceSpec {
  /**
   * One service per name per device. In `ctx.deviceAccess.ensureService` the extension's service
   * name ({@link DEVICE_SERVICE_NAME_RE}); a provider receives the kernel's service id in its place
   * (`<extension>.<name>`, {@link DEVICE_SERVICE_ID_RE}).
   */
  name: string;
  /** The provider supplies Node 22 or later. */
  runtime: "node";
  /**
   * The script to run: one of the `files` keys. The process runs
   * `node <codeDir ?? stateDir>/<entry>` (the code directory where the provider keeps code apart,
   * else the state directory) with the state directory as its working directory; that exact command passes the command review.
   */
  entry: string;
  args: string[];
  /**
   * Written into the service's code directory before start (read only for the service where the
   * provider separates code from state, else the state directory), keyed by relative path: no
   * absolute path, no `..` or `.` segment, no empty segment, no backslash, no NUL (the kernel
   * refuses a spec that breaks this before any provider call).
   */
  files: Record<string, Uint8Array>;
  /**
   * Extra environment of the process (shown to the command review as `env K=V …`). The kernel
   * refuses `NODE_*`, `PATH`, `SSL_CERT_FILE`, `SSL_CERT_DIR`, `OPENSSL_CONF`, `OPENSSL_ENGINES`,
   * `LD_*`, `DYLD_*`, `CAPYBARA_*` and the proxy variables (`HTTP_PROXY`, `HTTPS_PROXY`,
   * `NO_PROXY`, `ALL_PROXY`, `FTP_PROXY`), any case: they change what runs or what it trusts, or
   * the provider sets them itself.
   */
  env?: Record<string, string>;
  /**
   * The service runs on the owner's personal machine outside the device sandbox (a host service),
   * not in the device's sandbox. Only for a service the extension lists in
   * `permissions.deviceAccess.hostServices`; the kernel refuses it otherwise
   * (`host_not_declared`) and when the machine's owner refused host services on it
   * (`host_consent_missing`).
   */
  host?: true;
}

/** A device service's state ({@link DeviceProvider.ensureService}). */
export interface DeviceServiceStatus {
  /**
   * The name the status was asked for: the service id from a provider, the extension's service
   * name from `ctx.deviceAccess`.
   */
  name: string;
  state: "running" | "stopped";
  /** ISO 8601 time the running process started; null when stopped. */
  startedAt: string | null;
  /**
   * The service's state directory in the device (absolute), also when it is stopped: its working
   * directory and write root (its `files` too, unless the provider keeps code apart). The kernel
   * reviews the launch against it.
   */
  stateDir: string;
  /**
   * The directory the entry runs from (absolute), when the provider keeps the service's code
   * apart from its state (read only for the service); absent: the state directory. Known before
   * the first start like `stateDir`. The kernel's launch review shows
   * `node <codeDir ?? stateDir>/<entry>`, so a provider runs exactly that.
   */
  codeDir?: string;
  /**
   * The {@link deviceServiceFilesDigest} of the files the running process was started from, when
   * the provider knows it (absent when stopped). The kernel compares it with the spec's files: a
   * running service on other files (an upgraded extension) gets a reviewed start, which restarts
   * it on the new files.
   */
  filesDigest?: string;
}

/**
 * The digest of a service's files: `sha256:` and the hex SHA-256 over each file in path order
 * (path, NUL, byte length, NUL, bytes). Providers report it in {@link DeviceServiceStatus} and
 * may send it to a machine instead of the files.
 */
export function deviceServiceFilesDigest(files: Record<string, Uint8Array>): string {
  const cached = digests.get(files);
  if (cached !== undefined) return cached;
  const digest = digestOf(files);
  digests.set(files, digest);
  return digest;
}

/**
 * Digests already computed, by files object: a plugin passes the same `files` object on every
 * call (its service files are read once), and a browser's are megabytes. Callers never mutate a
 * spec's files after building it.
 */
const digests = new WeakMap<Record<string, Uint8Array>, string>();

/**
 * A fixed input and its {@link deviceServiceFilesDigest}, for the tests of every implementation
 * of the digest (the SDK's, capybara-device's, a provider's own): one that disagrees would restart
 * every running service at every ensure.
 */
export const DEVICE_SERVICE_FILES_DIGEST_VECTOR: {
  readonly files: Readonly<Record<string, string>>;
  readonly digest: string;
} = Object.freeze({
  files: Object.freeze({
    "main.js": "console.log(1)\n",
    "lib/a.js": "export const a = 1;\n",
    empty: "",
  }),
  digest: "sha256:7b3959ff2e10237b9f1a255bbecb5dacebd31422fe734b2867403e42913432a5",
});

function digestOf(files: Record<string, Uint8Array>): string {
  const h = createHash("sha256");
  for (const path of Object.keys(files).sort()) {
    const data = files[path] as Uint8Array;
    h.update(`${path}\0${data.byteLength}\0`);
    h.update(data);
  }
  return `sha256:${h.digest("hex")}`;
}

/**
 * A message stream to a device service ({@link DeviceProvider.openStream},
 * `DialInChannel.openStream`): whole messages both ways, flow-controlled by credit.
 */
export interface DeviceStream {
  /** Sends one message; resolves when the peer has credit for it (backpressure). */
  send(message: Uint8Array): Promise<void>;
  /** The peer's messages, in order; ends when the stream closes. */
  readonly messages: AsyncIterable<Uint8Array>;
  /** Closes the stream (idempotent); `reason` reaches the peer. */
  close(reason?: string): void;
  /** Resolves once the stream is closed, by either side, with the reason. */
  readonly closed: Promise<{ reason: string }>;
}

/**
 * The `device-provider@1` implementation (provided by a sandbox plugin such as Docker or E2B).
 *
 * **File systems and instances.** `createFileSystem` makes a device's files; they live until
 * `destroyFileSystem` (the device is deleted). `create` makes an instance attached to an
 * existing file system; `destroy` / `destroyByName` drop the instance only and keep the files, and
 * `suspend` keeps them too. When the file system is gone, `create` must throw
 * {@link FileSystemGoneError} and never create an empty one in its place (a Docker provider checks
 * its volumes exist before mounting them, because Docker would otherwise create empty volumes).
 *
 * **Gone instances.** When the instance is definitely gone: `resume` returns `gone`; `exec` /
 * `readFile` / `writeFile` / `stat` / `killAll` / `killTagged` throw {@link SandboxGoneError};
 * `suspend` / `destroy` succeed as usual.
 *
 * **Auto-start**: when the instance still exists but is stopped or paused (for a reason outside the
 * kernel: host or daemon restart, a process in the sandbox stopping its init, an idle sweep that
 * stopped the instance before recording `suspended`...), `exec` / `readFile` / `writeFile` /
 * `stat` / `killAll` / `killTagged` must start it transparently first (like `resume`, files kept)
 * and then run, never fail: the kernel trusts only the `running` it recorded itself. Auto-start
 * must be idempotent under concurrent calls: two calls that both find the instance stopped both
 * start it without failing.
 *
 * **Time limits apply inside the sandbox too**: besides stopping a command after `timeoutMs` on the
 * provider's side, `exec` must make the command in the sandbox kill itself shortly (a few seconds)
 * after `timeoutMs`. When a kernel replica crashes, the provider-side timer goes with it, and a
 * dropped connection does not end the command; the in-sandbox limit keeps it from running
 * indefinitely next to the next holder's commands.
 *
 * **Abort**: every method must respond to `signal` promptly (fail at once when already aborted, end
 * with the abort reason as soon as possible when aborted mid-way): the kernel relies on it to stop
 * on lock loss, run abort or timeout, and ignoring it may let two holders operate on one instance.
 * An aborted `exec` must kill its running command (and the processes it spawned), not just stop
 * waiting for its output; an `exec` aborted after its command started resolves normally with
 * `exitCode: null`, `timedOut: false` (and the output collected so far), it does not reject. An
 * `exec` called with an already aborted signal rejects at once.
 *
 * **Fencing** (device update fencing design §4): `update`, `create`, `destroy` and
 * `destroyByName` get a {@link DeviceFence} from the kernel. A provider that keeps per-instance
 * state it can update conditionally must store the highest token it applied next to that state,
 * compare and store in one atomic step, and throw {@link StaleFenceError} for a lower token (an
 * equal token is the same holder and is accepted); `create` seeds the new instance's token and
 * should refuse when the instance it would replace carries a higher one; `destroy` /
 * `destroyByName` should refuse an instance carrying a higher token. A provider that cannot (no
 * conditional write in its backend) ignores the token and states the residual race in its README;
 * it should implement {@link DeviceProvider.appliedNetwork}, so the kernel narrows a late stale
 * `update` again at the next lifecycle step.
 * The fence is `undefined` only from an older kernel that sends none: freshness is then unproven,
 * so a provider answers `recreate` to an in-place change it would otherwise fence, seeds 0 at
 * `create` and destroys without a check. `null` (destroy only) means the kernel has no fence for
 * the call (no device record, or the one-off legacy cleanup): destroy without a check.
 *
 * **Concurrent use** (required in `@2`): the sessions of one device share its instance, so the
 * kernel calls `exec`, `readFile`, `writeFile` and `stat` concurrently on one instance. Those four
 * methods must be safe to call concurrently. Each `exec` labels its command with its `tag`, and an
 * aborted `exec` kills only its own command.
 */
export interface DeviceProvider {
  /** Runtime permission support for this instance; does not grant consent or provision an instance. */
  permissionSupport?(h: SandboxHandle, signal: AbortSignal): Promise<SandboxPermissionSupport>;
  /**
   * Fresh immutable grant for one actual method invocation. Lightweight until a method is called;
   * never cache grants on the handle or fall back to raw methods when unsupported.
   */
  operation?(
    h: SandboxHandle,
    scope: SandboxOperationScope,
    signal: AbortSignal,
  ): Promise<SandboxOperation>;
  /** Trusted skill/attachment staging only; never exposed to user operations. */
  prepare?(
    h: SandboxHandle,
    scope: SandboxPreparationScope,
    signal: AbortSignal,
  ): Promise<SandboxPreparation>;
  /** Owner-authenticated metadata browsing without conversation/profile consent. */
  browse?(h: SandboxHandle, scope: SandboxBrowseScope, signal: AbortSignal): Promise<SandboxBrowse>;
  /**
   * Required for permission support: idempotently persist an operation-ID tombstone before
   * cancelling exact owned work. A delayed launch checks it before effects; retain it through
   * admitBeforeMs and any owned execution's lifetime, including across kernel restarts.
   */
  revokeOperation?(h: SandboxHandle, ref: SandboxOperationRef, signal: AbortSignal): Promise<void>;
  /** Exact registered background ownership; missing support must not fall back to shell launch. */
  background?: SandboxBackground;
  /** `exec` / `readFile` / `writeFile` / `stat` may run concurrently on one instance (required). */
  readonly concurrentExec: true;
  /**
   * Declares that the provider enforces `limits.network` allowlists (required, always `true`):
   * a provider that cannot restrict outbound hosts does not implement `device-provider@1`.
   */
  readonly networkAllowlist: true;
  /**
   * What the provider tells about the device: a description, the owner's home, limits and whether
   * files can be reset ({@link DeviceReport}). Shown to people only; the answer passes
   * {@link parseDeviceReport}. Must respond to `signal`.
   */
  report(device: DeviceRef, signal: AbortSignal): Promise<DeviceReport>;
  /**
   * The dial-in side of the provider, for an extension declaring `permissions.dialIn`: the kernel
   * hands it the hellos and unsolicited frames of the machines serving its devices.
   */
  readonly dialIn?: DialInHandler;
  /**
   * Delivers an owed signed operation to the device's machine (device model simplification §5.4):
   * revocations of signed statements, or one recorded statement (a machine consent or its removal,
   * a key added or removed, a project's directory). The machine verifies and applies it and
   * answers `{ applied: true }`, or `{ applied: false, reason }` when it refused it (a refusal is
   * final: the kernel audits it and does not retry). Throws when the machine could not be reached,
   * so the kernel retries the owed operation. The kernel owes signed operations only to a provider
   * that implements this (a device with an owner and enrolled keys).
   */
  deliverSigned?(
    device: DeviceRef,
    op: DeviceSignedOp,
    signal: AbortSignal,
  ): Promise<DeviceSignedResult>;
  /**
   * Whether the provider isolates the sessions of one device from each other inside the
   * instance (a declared capability; absent means false).
   */
  readonly sessionIsolation?: boolean;
  /**
   * Where `create`-time limits are fixed: `instance` (absent; Docker: a new instance applies new
   * limits) or `fileSystem` (E2B: the instance is the file system, so only a file reset applies
   * them without {@link DeviceProvider.update}).
   */
  readonly limitsApplyAt?: "instance" | "fileSystem";
  /**
   * Applies new limits to a running instance without recreating it (optional). `recreate` asks
   * the kernel to destroy the instance and create one on the same files instead.
   *
   * `updated` means the instance now enforces `limits.network`, and no later rebuild of the
   * instance (resume, auto-start, a lost egress component) can enforce a wider network than this
   * one. For a narrowing (a host removed, or a kind that allows less), answer `updated` only once
   * no connection to a removed host survives and no new one can open; otherwise answer `recreate`
   * or throw. A thrown `update` is the kernel's to handle (recreate, or quarantine and retry on the
   * next use), so a repeated call with the same limits must be safe.
   *
   * `fence`: a provider that can must refuse a token lower than the one the instance applied last
   * with {@link StaleFenceError}, checked and stored in the same atomic step as the new limits (see
   * "Fencing" above); an equal or higher token with limits already in force raises the stored
   * token and answers `updated`. Any answer to a call whose token is not lower (`updated` or
   * `recreate`) leaves the stored token at least that high, so an older call arriving later is
   * still refused.
   */
  update?(
    h: SandboxHandle,
    limits: SandboxLimits,
    signal: AbortSignal,
    fence: DeviceFence,
  ): Promise<"updated" | "recreate">;
  /**
   * The network the instance `h` enforces now, as the provider's backend reports it, or null when
   * the provider cannot tell (optional; read only with {@link DeviceProvider.update}). A read
   * only: it must not resume, start or change the instance, and must respond to `signal`.
   *
   * For a provider whose `update` cannot honor the fence (no conditional write in its backend), a
   * stale holder's late `update` can leave the instance wider than the kernel's record. At a
   * lifecycle step under the exclusive lease (a resumed instance, a running one the use holds
   * exclusively, an instance created on kept files whose limits are fixed at the file system)
   * the kernel compares this answer with the limits it recorded and, when it allows more (the
   * open public network over an allowlist, or a host the record does not cover), is null or
   * fails, applies the desired limits again through `update` with its own fence (a provider bound
   * to its file system that cannot apply them is stopped until it can). Equal or narrower changes
   * nothing. Since null forces that `update` at every such step, answer null only for a state the
   * provider really cannot read, never as a routine answer. Shared uses of a running instance read
   * nothing, so a late call that lands while the instance keeps running is narrowed at its next
   * resume or rebuild (at the latest after the kernel's maximum running time).
   */
  appliedNetwork?(h: SandboxHandle, signal: AbortSignal): Promise<SandboxLimits["network"] | null>;
  /**
   * Creates a device's file system. `name` looks like `cap-device-<deviceId>`. If a file
   * system with this name already exists, return it.
   */
  createFileSystem(args: {
    name: string;
    limits: SandboxLimits;
    signal: AbortSignal;
  }): Promise<FileSystemHandle>;
  /** Deletes the file system and its files. Succeeds when it does not exist. */
  destroyFileSystem(fs: FileSystemHandle, signal: AbortSignal): Promise<void>;
  /**
   * Deletes the file system made under `name` by `createFileSystem`; succeeds when there is none.
   * The kernel uses it when it has no handle (`createFileSystem` finished on the provider's side
   * but the kernel stopped before recording the handle), and in its one-off cleanup of
   * per-conversation sandboxes with `cap-<conversationId>` names that a `sandbox@1` provider's
   * `create` made together with their files (Docker: the `cap-<conversationId>-workspace` and
   * `-skills` volumes); a provider removes those under the same call.
   */
  destroyFileSystemByName(name: string, signal: AbortSignal): Promise<void>;
  /**
   * Creates an instance attached to `fileSystem`. Without `image` the provider uses its own
   * published image. Throws {@link FileSystemGoneError} when the file system is gone.
   *
   * `fence`: the new instance starts with this token stored (so a stale `update` is refused
   * against it); a provider should throw {@link StaleFenceError}, leaving everything as it is,
   * when an instance it would replace under `name` carries a higher token.
   */
  create(args: {
    name: string;
    image?: string;
    limits: SandboxLimits;
    fileSystem: FileSystemHandle;
    signal: AbortSignal;
    fence: DeviceFence;
  }): Promise<SandboxHandle>;
  /** `gone` means the provider no longer has this instance. */
  resume(h: SandboxHandle, signal: AbortSignal): Promise<"resumed" | "gone">;
  /** Files must be kept. Succeeds when the instance does not exist. */
  suspend(h: SandboxHandle, signal: AbortSignal): Promise<void>;
  /**
   * Drops the instance only; the file system and its files are kept. Succeeds when it does not
   * exist. `fence`: a provider should throw {@link StaleFenceError} when the instance carries a
   * higher token; `null` when the kernel has no fence for the call (nothing to compare).
   */
  destroy(h: SandboxHandle, signal: AbortSignal, fence: DeviceFence | null): Promise<void>;
  /**
   * Drops the instance made under `name` by `create` (instance only, files kept); succeeds when
   * there is none. The kernel uses it when it has no handle (`create` finished on the provider's
   * side but the kernel stopped before recording the handle), and in its one-off cleanup of
   * per-conversation sandboxes with `cap-<conversationId>` names made by a `sandbox@1` provider's
   * `create`. `fence` as for {@link DeviceProvider.destroy} (`null` in that one-off cleanup,
   * which has no device record).
   */
  destroyByName(name: string, signal: AbortSignal, fence: DeviceFence | null): Promise<void>;
  /**
   * Kills every running command started through `exec` in this instance (and the processes they
   * spawned that did not start their own session). The kernel calls it only when no other holder
   * can be running commands (an instance just resumed from `suspended`, or under the exclusive
   * lease), never while another session may be; to clean up after one crashed holder it uses
   * {@link DeviceProvider.killTagged}. Processes a command put in the background in their own
   * session are not guaranteed to be killed.
   */
  killAll(h: SandboxHandle, signal: AbortSignal): Promise<void>;
  /**
   * Kills every running `exec` command labelled with one of `tags` (and its process tree), leaving
   * other commands running. The kernel calls it for the tags of holders that crashed while live
   * holders keep running commands. Tags match {@link SANDBOX_TAG_RE}. Match whole tags: one tag
   * may be a prefix of another (`ab` of `ab-cd`), and killing `ab` must not touch `ab-cd`'s
   * commands.
   */
  killTagged(h: SandboxHandle, tags: string[], signal: AbortSignal): Promise<void>;
  /**
   * Runs a command. `maxOutputBytes` caps stdout and stderr **combined**; the rest is dropped and
   * `truncated` is true.
   */
  exec(
    h: SandboxHandle,
    args: {
      command: string;
      cwd?: string;
      env?: Record<string, string>;
      timeoutMs: number;
      maxOutputBytes: number;
      signal: AbortSignal;
      /**
       * The holder's tag ({@link SANDBOX_TAG_RE}); label the command with it so
       * {@link DeviceProvider.killTagged} can find it.
       */
      tag: string;
      /** Who runs the command; informational in phase 1 (record it, do not act on it). */
      actor: SandboxActor;
    },
  ): Promise<ExecResult>;
  /**
   * Reads a file (at most `maxBytes`; longer files are truncated and `truncated` is true). Returns
   * null when it does not exist or is a directory.
   */
  readFile(
    h: SandboxHandle,
    path: string,
    opts: { maxBytes: number; signal: AbortSignal },
  ): Promise<{ data: Uint8Array; truncated: boolean } | null>;
  /** Parent directories are created. */
  writeFile(h: SandboxHandle, path: string, data: Uint8Array, signal: AbortSignal): Promise<void>;
  stat(
    h: SandboxHandle,
    path: string,
    signal: AbortSignal,
  ): Promise<{ size: number; isDir: boolean } | null>;
  /**
   * Lists one directory's entries — each entry's `name` and whether it `isDir` — sorted by code
   * unit (locale-independent), at most `limit` of them; `truncated` is true when the directory has
   * more. Entries only: never file contents, never a recursive walk. A `name` is never `.` or `..`;
   * `isDir` follows symbolic links (stat semantics: a link to a directory is `true`, a dangling link
   * `false`, and so is a link whose target the device cannot reach). Returns null only when the
   * path does not exist and the device could reach it; a path it cannot reach throws (a policy
   * refusal), as does a path that is a file or a directory that cannot be read.
   *
   * Optional: a provider without it (or without {@link DeviceProvider.scan}) offers no projects,
   * and its conversations stay in free mode.
   */
  list?(
    h: SandboxHandle,
    path: string,
    opts: { limit: number; signal: AbortSignal },
  ): Promise<{ entries: { name: string; isDir: boolean }[]; truncated: boolean } | null>;
  /**
   * Looks for project-like directories, read as for {@link DeviceProvider.list}. Every provider
   * traverses the same way:
   *
   * - Candidates are `base` itself and the directories at most {@link MAX_DEVICE_SCAN_DEPTH}
   *   levels below it that hold a `.git` entry (directory or file) or an `AGENTS.md` file.
   * - The walk does not follow symbolic links and does not enter hidden directories (names
   *   starting with `.`); a candidate does not stop the descent (a monorepo's sub-projects are
   *   candidates too). It never enters a directory named in {@link DEVICE_SCAN_SKIPPED_DIRS}, at
   *   any depth, nor one named in {@link DEVICE_SCAN_SKIPPED_BASE_DIRS} directly under `base`;
   *   every provider skips exactly these. Paths under `base` the device cannot reach are skipped,
   *   never an error.
   * - A directory whose basename does not satisfy {@link isDeviceProjectName} is not returned as
   *   a candidate (never with a changed name), but it is still traversed.
   * - Directories are visited breadth-first, each level in code-unit order of `path`, `base`
   *   counting as the first visit (visiting a directory reads its entries; one that cannot be read
   *   still counts as a visit); the walk stops after {@link MAX_DEVICE_SCAN_DIRS} visits, so a
   *   huge tree answers what was found by then.
   * - Each candidate is its absolute `path` and its basename as `suggestedName`; the candidates
   *   found are sorted by `path` in code-unit order and cut to the first
   *   {@link MAX_DEVICE_SCAN_RESULTS}.
   *
   * Directory entries only, never file contents. A `base` that does not exist answers `[]`; a
   * `base` that is a file, cannot be read, or lies outside what the device reaches throws.
   * Optional, like `list`.
   */
  scan?(
    h: SandboxHandle,
    base: string,
    opts: { signal: AbortSignal },
  ): Promise<{ path: string; suggestedName: string }[]>;
  /**
   * Starts the named service in the instance, or finds it running (optional, with
   * {@link DeviceProvider.stopService} and {@link DeviceProvider.serviceRequest}). Every service
   * method names the service by its id (`spec.name`, `name`, `target.service`:
   * `<extension>.<name>`, {@link DEVICE_SERVICE_ID_RE}), never by the extension's bare name.
   * It writes `spec.files` into the service's code directory, then runs `spec.entry` with Node, the
   * service socket and state directory named in its environment (`DEVICE_SERVICE_SOCKET_ENV`,
   * `DEVICE_SERVICE_STATE_ENV`). A service already running under the name is kept as is, unless
   * it runs other files than the spec's: then it is stopped and started on them. The kernel has
   * passed the launch through the command review before it calls this.
   *
   * With `opts.ifRunning` it never starts anything and reads only `spec.name` (the kernel sends
   * `{ name, runtime: "node", entry: "", args: [], files: {} }`, which must not be refused): a
   * running service is kept and the device's current network limits are applied to it again,
   * a restart for that runs the spec it was launched with and its stored code (the kernel calls
   * this after the device's allowlist changed, and before reviewing a launch); a stopped one
   * answers its `stopped` status (with `stateDir`, and `codeDir` where kept apart) and stays
   * stopped. A running one answers its `filesDigest` when known, so the kernel reviews a start on
   * new files before calling this without `ifRunning`.
   *
   * `opts.loopbackPorts` is the whole sorted set of the service's live loopback port grants
   * (`DeviceServiceNetwork.loopbackPorts`, at most {@link LOOPBACK_MAX_PORTS_PER_SERVICE}): the
   * service may reach {@link LOOPBACK_GRANT_HOSTS} on exactly these ports and no other loopback
   * port. The kernel sends only a non-empty set, while the device's permission support reports
   * `network.loopbackPorts` or is not known (none, or one naming an `unavailableReason`); on a
   * known refusal the key is absent. A changed set applies like changed network limits (the
   * running service is restarted on it), and an absent or empty set closes every loopback port
   * again.
   */
  ensureService?(
    h: SandboxHandle,
    spec: DeviceServiceSpec,
    signal: AbortSignal,
    opts?: {
      ifRunning?: boolean;
      loopbackPorts?: readonly number[];
      /** Signed authority for a host start, relayed unchanged to the machine. */
      approvals?: readonly SignedApproval[];
    },
  ): Promise<DeviceServiceStatus>;
  /** Stops the named service; succeeds when it is not running. */
  stopService?(h: SandboxHandle, name: string, signal: AbortSignal): Promise<void>;
  /**
   * The named service's state in the instance, without starting it (optional; the kernel's
   * status reads). Whether a launch is reviewed is decided by `ensureService` with
   * `ifRunning`, which is race-free.
   */
  serviceStatus?(h: SandboxHandle, name: string, signal: AbortSignal): Promise<DeviceServiceStatus>;
  /**
   * One `request` connection to the named service's socket: sends `body`, resolves the service's
   * one answer. Throws when the service is not running, on timeout and on abort.
   */
  serviceRequest?(
    h: SandboxHandle,
    name: string,
    body: Uint8Array,
    opts: {
      timeoutMs: number;
      signal: AbortSignal;
      /** Host calls carry these unchanged to the service for verification on its machine. */
      approvals?: readonly SignedApproval[];
    },
  ): Promise<Uint8Array>;
  /**
   * Opens a `stream` connection to the named service's socket (optional; the browser's live view
   * needs it). The target is always a service of the device, never a general port forward.
   * `signal` bounds the opening only; the stream lives until either side closes it.
   */
  openStream?(
    h: SandboxHandle,
    target: { service: string },
    signal: AbortSignal,
  ): Promise<DeviceStream>;
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are exactly what must be blocked
const CONTROL = /[\u0000-\u001f\u007f]/;

/**
 * The most entries a `list` may ask for and its result may carry ({@link DeviceProvider.list}):
 * part of the provider contract, which the device protocol's `list` op also honors.
 */
export const MAX_DEVICE_LIST_ENTRIES = 1000;

/** The longest project name, in UTF-16 code units. */
export const MAX_DEVICE_PROJECT_NAME_LENGTH = 64;

/** The most candidates a `scan` answers ({@link DeviceProvider.scan}). */
export const MAX_DEVICE_SCAN_RESULTS = 50;

/**
 * Directory names a `scan` never enters, at any depth ({@link DeviceProvider.scan}): dependency
 * trees, not projects. Every provider skips exactly these.
 */
export const DEVICE_SCAN_SKIPPED_DIRS: readonly string[] = Object.freeze(["node_modules"]);

/**
 * Directory names a `scan` does not enter directly under its `base` ({@link DeviceProvider.scan}):
 * the owner's macOS `Library` (app data, huge, partly privacy-protected) is not where projects
 * live. Every provider skips exactly these.
 */
export const DEVICE_SCAN_SKIPPED_BASE_DIRS: readonly string[] = Object.freeze(["Library"]);

/** How far below its base a `scan` looks: the base's children and their children. */
export const MAX_DEVICE_SCAN_DEPTH = 2;

/**
 * The most directories one `scan` visits (reads the entries of), its `base` included
 * ({@link DeviceProvider.scan}): breadth-first, each level in code-unit order of path.
 */
export const MAX_DEVICE_SCAN_DIRS = 500;

/**
 * Whether `v` is a valid project name (a project's identity on its device, and a `scan`
 * candidate's `suggestedName`): non-empty, at most {@link MAX_DEVICE_PROJECT_NAME_LENGTH} UTF-16
 * code units, not `.` or `..`, no `/`, no control characters, and no leading or trailing
 * whitespace.
 */
export function isDeviceProjectName(v: unknown): v is string {
  return (
    typeof v === "string" &&
    v !== "" &&
    v !== "." &&
    v !== ".." &&
    v.length <= MAX_DEVICE_PROJECT_NAME_LENGTH &&
    !CONTROL.test(v) &&
    !v.includes("/") &&
    !/^\s|\s$/.test(v)
  );
}

/**
 * The root-independent checks of a path inside an instance (non-empty, at most 4096 characters, no
 * control characters or backslashes, absolute, no empty or `..` segments); returns the errors,
 * empty when valid. {@link validateSandboxPath} adds root membership.
 */
export function validateSandboxPathShape(p: string): string[] {
  if (typeof p !== "string" || p.length === 0) return ["path must be a non-empty string"];
  if (p.length > MAX_PATH_LENGTH) return [`path must be at most ${MAX_PATH_LENGTH} characters`];
  if (CONTROL.test(p)) return ["path must not contain control characters"];
  if (p.includes("\\")) return ["path must not contain backslashes"];
  if (!p.startsWith("/")) return ["path must be absolute"];
  if (p.includes("//")) return ["path must not contain empty segments"];
  for (const seg of p.split("/")) {
    let decoded = seg;
    try {
      decoded = decodeURIComponent(seg);
    } catch {
      // invalid percent-encoding is taken literally
    }
    if (seg === ".." || decoded === ".." || decoded.includes("/") || decoded.includes("\\")) {
      return ["path must not contain '..' segments"];
    }
  }
  return [];
}

/** A structural error after which {@link validateSandboxPath} stops (before the root check). */
const STOPS = new Set([
  "path must be a non-empty string",
  `path must be at most ${MAX_PATH_LENGTH} characters`,
  "path must not contain control characters",
  "path must not contain backslashes",
  "path must be absolute",
  "path must not contain empty segments",
]);

/**
 * Checks a path inside an instance; returns the errors, empty when valid: the
 * {@link validateSandboxPathShape} checks, then root membership. `roots`: the instance's roots
 * ({@link rootsOf}); absent means {@link SANDBOX_ROOTS}. The path must be one of them or under one.
 */
export function validateSandboxPath(p: string, roots?: SandboxRoots): string[] {
  const errors = validateSandboxPathShape(p);
  if (errors.some((e) => STOPS.has(e))) return errors;
  const allowed: readonly string[] =
    roots === undefined ? SANDBOX_ROOTS : [roots.workspace, roots.skills, roots.tmp];
  if (!allowed.some((r) => p === r || p.startsWith(`${r}/`))) {
    errors.push(`path must be under ${allowed.join(", ")}`);
  }
  return errors;
}

const LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

/**
 * Validates an outbound allowlist host name: lowercase, no protocol or port, optional leading `*.`,
 * IDN accepted only as punycode.
 */
export function validateAllowHost(h: string): string[] {
  if (typeof h !== "string" || h.length === 0) return ["host must be a non-empty string"];
  if (h.length > 253) return ["host must be at most 253 characters"];
  const name = h.startsWith("*.") ? h.slice(2) : h;
  if (name.length === 0) return ["wildcard must be followed by a domain"];
  const labels = name.split(".");
  if (labels.every((l) => LABEL.test(l))) {
    const tld = labels[labels.length - 1] as string;
    if (labels.length < 2) return ["host must have at least two labels (no single-label names)"];
    // The last label must start with a letter: this blocks the decimal / octal / hexadecimal
    // spellings of IPv4
    if (!/^[a-z]/.test(tld)) return ["host must not be an IP address literal"];
    if (["local", "internal", "localhost"].includes(tld)) {
      return ["host must not be in an internal-only domain (.local, .internal, .localhost)"];
    }
    return [];
  }
  return [
    "host must be a lowercase hostname without scheme, port or path (optional leading '*.'; IDN as punycode)",
  ];
}
