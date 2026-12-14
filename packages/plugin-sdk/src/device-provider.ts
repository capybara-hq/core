/**
 * Device provider contract `device-provider@2` (device model simplification design, §6.4): a
 * multi, brokered, org-scoped extension point (only the kernel's `SandboxService` consumes it;
 * `requires` orders loading and grants no access). The provider implements only the primitives
 * below; the kernel builds `glob` / `grep` / `edit` from `exec` plus `readFile` / `writeFile`.
 *
 * A device separates its **file system** from its **instance**: the file system
 * (`createFileSystem`) lives until the device is deleted (`destroyFileSystem`); instances
 * (`create`) attach to it and come and go (`destroy` drops the instance and keeps the files).
 *
 * Every work call carries the {@link OperationRules} the kernel computed for it; the provider
 * enforces them inside its fixed rules and states what it can enforce in its static
 * {@link DeviceProviderDeclarations}.
 */

import { createHash } from "node:crypto";
import {
  type Deadline,
  type HostServiceStop,
  parseDeadline,
  type Refresh,
  type RefreshAck,
  type ServicePlacement,
  type TreeStop,
} from "./device-controls.js";
import {
  type ExecNetworkReport,
  type LowerCeiling,
  type MachineConsent,
  type OperationRules,
  parseExecNetworkReport,
  parseOperationRules,
} from "./device-rules.js";
import type { ServiceAdmission } from "./device-service.js";
import type { DialInHandler } from "./dial-in.js";
import type { AddressClass } from "./network-classes.js";
import type {
  ServiceNetworkAck,
  ServiceNetworkRoute,
  ServiceNetworkSnapshot,
} from "./service-network.js";

/** Device provider extension point ref. */
export const DEVICE_PROVIDER_EXTENSION_POINT = "device-provider@2";

/** The roots inside the sandbox the model may access. */
export const SANDBOX_ROOTS = ["/workspace", "/skills", "/tmp"] as const;

const MAX_PATH_LENGTH = 4096;

/**
 * The resource limits lifecycle calls carry (`createFileSystem`, `create`). There is no network
 * here: what a command may reach comes with each call's {@link OperationRules}.
 */
export interface SandboxLimits {
  cpu: number;
  memoryMb: number;
  diskMb: number;
  /**
   * The longest one command may run, in seconds. Every `exec` and background start carries its own
   * `timeoutMs`, at most this; a provider may use it as the instance-wide bound of its in-sandbox
   * time limit.
   */
  maxCommandSeconds: number;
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
  /**
   * Reserved for the kernel. Discard any provider-returned value. On every call carrying
   * rules after creation, the kernel stamps a fresh handle copy with the device generation
   * committed for those rules. Never retag delayed work with a newer generation.
   * Every provider declaring `egressAllowlist` must enforce this fence at publication
   * (see {@link DeviceProvider}). Other providers may ignore it.
   */
  networkFence?: DeviceFence;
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

/**
 * What a provider can enforce, declared once and never changed at run time (design §5.1). The
 * kernel reads them at registration ({@link assertDeviceProviderDeclarations}) and never sends a
 * provider rules it did not declare it can enforce.
 */
export interface DeviceProviderDeclarations {
  /**
   * The device belongs to one person, whose machine it is (a dial-in device). The provider gets
   * write roots, never `"instance"`, and an open public network, never an allowlist.
   *
   * Apply the machine owner's local consent and fixed restrictions to every operation.
   */
  owner: boolean;
  /**
   * The provider can run an approved call outside its sandbox (`rules.outsideSandbox`). Requires
   * `owner`.
   */
  outsideSandbox: boolean;
  /**
   * The provider can admit named private-network hosts (`rules.privateHosts`) and reports the
   * private hosts a command was refused and reached. Without it the kernel sends no private hosts
   * and every private address stays closed.
   */
  privateHosts: boolean;
  /**
   * The provider can hold the public network to an allowlist (`rules.publicNetwork.allowlist`).
   * Declaring this always requires network fencing, even for open rules and test providers.
   * Owner devices get open public networking. A non-owner provider without this capability
   * is unavailable in an org whose device network is an allowlist.
   */
  egressAllowlist: boolean;
  /**
   * The provider can run device services on the owner's machine outside the sandbox
   * (`DeviceServiceSpec.host`). Requires `owner`.
   */
  hostServices: boolean;
}

const DECLARATION_KEYS = [
  "owner",
  "outsideSandbox",
  "privateHosts",
  "egressAllowlist",
  "hostServices",
] as const;

/**
 * Checks a provider's declarations and returns a frozen copy: a plain object with exactly the five
 * keys of {@link DeviceProviderDeclarations}, each a boolean; `outsideSandbox` and `hostServices`
 * require `owner`. Throws a `TypeError` with a sentence naming the broken rule.
 */
export function assertDeviceProviderDeclarations(d: unknown): DeviceProviderDeclarations {
  if (!isRecord(d)) throw new TypeError("device provider declarations must be an object");
  const proto = Object.getPrototypeOf(d);
  if (proto !== Object.prototype && proto !== null)
    throw new TypeError("device provider declarations must be a plain object");
  for (const k of Reflect.ownKeys(d))
    if (!(DECLARATION_KEYS as readonly PropertyKey[]).includes(k))
      throw new TypeError(`device provider declarations: unknown key ${String(k)}`);
  const out = {} as DeviceProviderDeclarations;
  for (const k of DECLARATION_KEYS) {
    const value = Object.getOwnPropertyDescriptor(d, k)?.value;
    if (typeof value !== "boolean")
      throw new TypeError(`device provider declarations: ${k} must be a boolean`);
    out[k] = value;
  }
  if (out.outsideSandbox && !out.owner)
    throw new TypeError(
      "device provider declarations: outsideSandbox requires owner (only a device with an owner runs calls outside its sandbox)",
    );
  if (out.hostServices && !out.owner)
    throw new TypeError(
      "device provider declarations: hostServices requires owner (only a device with an owner runs host services)",
    );
  return Object.freeze(out);
}

/** Who runs an `exec` (audit and attribution; the provider records it and does not act on it). */
export interface ExecActor {
  accountId: string;
  conversationId: string;
  /** The run the command serves. */
  runId?: string;
}

/** The maximum number of milliseconds a command tag may be ahead of the provider clock. */
export const CLOCK_SKEW_MS = 120_000;

/**
 * Grammar for internal labels and tags in status, tail and kill calls. New commands
 * require the stricter UUIDv7 form checked by {@link deviceExecTagTime}.
 */
export const SANDBOX_TAG_RE = /^[a-z0-9-]{1,64}$/;

const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const UUID_V7_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/**
 * Creates one UUIDv7 command tag from Unix time in milliseconds and a fresh UUIDv4
 * (`deviceExecTag(Date.now(), randomUUID())`). The low 74 random bits and RFC variant
 * come from the supplied UUID. Throws TypeError for invalid inputs.
 */
export function deviceExecTag(issuedAtMs: number, randomUuid: string): string {
  if (!Number.isSafeInteger(issuedAtMs) || issuedAtMs < 0 || issuedAtMs >= 2 ** 48)
    throw new TypeError("issuedAtMs must be an unsigned 48-bit integer");
  if (typeof randomUuid !== "string" || !UUID_V4_RE.test(randomUuid))
    throw new TypeError("randomUuid must be a lowercase UUIDv4");
  const time = issuedAtMs.toString(16).padStart(12, "0");
  return `${time.slice(0, 8)}-${time.slice(8)}-7${randomUuid.slice(15)}`;
}

/** Returns the tag's Unix time in milliseconds, or null unless it is a lowercase UUIDv7. */
export function deviceExecTagTime(tag: string): number | null {
  if (typeof tag !== "string" || !UUID_V7_RE.test(tag)) return null;
  return Number.parseInt(tag.slice(0, 8) + tag.slice(9, 13), 16);
}

/**
 * One command ({@link DeviceProvider.exec}, {@link DeviceProvider.startBackground}).
 *
 * - `maxOutputBytes` caps stdout and stderr **combined**; the rest is dropped and `truncated` is
 *   true (for a background command: the output the provider retains for
 *   {@link DeviceProvider.backgroundTail}).
 * - `timeoutMs`: the provider stops the command after it, and the command also kills itself inside
 *   the sandbox shortly (a few seconds) after it, so it ends even when the kernel replica or the
 *   connection that started it is gone.
 * - `tag` is a fresh UUIDv7 from {@link deviceExecTag}. Keep it stable across retries,
 *   status, tail and kill. Never reuse it for another command.
 * - `rules`: what the command may write and reach ({@link OperationRules}).
 */
export interface ExecRequest {
  command: string;
  cwd?: string;
  env?: Record<string, string>;
  timeoutMs: number;
  maxOutputBytes: number;
  tag: string;
  actor: ExecActor;
  /** Required for grant-bound work. Install before launch, independently of the RPC timeout. */
  deadline?: Deadline;
  rules: OperationRules;
  /**
   * Only for a managed background start. Retain output at this path until the deadline.
   * The machine checks that the retention deadline is in the future at admission.
   * The task id (`bt_` then six lowercase base32 characters) is a label. Never derive a path from it.
   */
  background?: { outputPath: string; retainUntilMs: number; taskId: string };
}

/** Result of a command. */
export interface ExecResult {
  /** null on timeout or when aborted while running (`timedOut` is then true / false). */
  exitCode: number | null;
  timedOut: boolean;
  stdout: string;
  stderr: string;
  truncated: boolean;
  /**
   * The private hosts the command was refused and reached ({@link ExecNetworkReport}), from a
   * provider declaring `privateHosts`. The provider deduplicates each list and keeps at most
   * `EXEC_NETWORK_REPORT_MAX` entries per list; metadata is never reported.
   */
  network?: ExecNetworkReport;
  /**
   * The command was refused a write at `path` (outside `rules.writeRoots`), reported when the
   * provider can tell, so a person can be asked about it.
   */
  writeRefused?: { path: string };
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
 * an exec result and, for a background command, by its exited status.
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
      if (paths.length > 0) {
        Object.freeze(paths);
        out[list] = paths;
      }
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

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

function exactKeys(v: Record<string, unknown>, keys: readonly string[], what: string): void {
  for (const k of Object.keys(v)) {
    if (!keys.includes(k)) throw new TypeError(`${what}: unknown key ${k}`);
  }
}

function positiveInteger(v: unknown, what: string): number {
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v <= 0)
    throw new TypeError(`${what} must be a positive integer`);
  return v;
}

/** The most environment variables one {@link ExecRequest} sets. */
export const EXEC_ENV_MAX_ENTRIES = 256;

function boundedId(v: unknown, what: string): string {
  if (typeof v !== "string" || v === "" || v.length > 128)
    throw new TypeError(`${what} must be a non-empty string of at most 128 characters`);
  return v;
}

/**
 * Strictly parses an {@link ExecRequest} and returns a frozen copy; throws a `TypeError` naming the
 * field. `command` is non-empty; `cwd` an absolute path; `env` at most {@link EXEC_ENV_MAX_ENTRIES}
 * entries, each a non-empty name without `=` or NUL and a string value without NUL; `timeoutMs` and
 * `maxOutputBytes` positive integers; `tag` passes {@link deviceExecTagTime}; `rules` passes
 * `parseOperationRules`. Unknown keys are refused.
 */
export function parseExecRequest(x: unknown): ExecRequest {
  if (!isRecord(x)) throw new TypeError("exec request must be an object");
  exactKeys(
    x,
    [
      "command",
      "cwd",
      "env",
      "timeoutMs",
      "maxOutputBytes",
      "tag",
      "actor",
      "rules",
      "deadline",
      "background",
    ],
    "exec request",
  );
  if (typeof x.command !== "string" || x.command === "")
    throw new TypeError("exec request command must be a non-empty string");
  let cwd: string | undefined;
  if (x.cwd !== undefined) {
    const problems = typeof x.cwd === "string" ? validateSandboxPathShape(x.cwd) : ["not a path"];
    if (problems.length > 0) throw new TypeError(`exec request cwd: ${problems.join("; ")}`);
    cwd = x.cwd as string;
  }
  let env: Record<string, string> | undefined;
  if (x.env !== undefined) {
    if (!isRecord(x.env)) throw new TypeError("exec request env must be an object");
    const entries = Object.entries(x.env);
    if (entries.length > EXEC_ENV_MAX_ENTRIES)
      throw new TypeError(`exec request env must have at most ${EXEC_ENV_MAX_ENTRIES} entries`);
    env = Object.create(null) as Record<string, string>;
    for (const [k, v] of entries) {
      if (k === "" || k.includes("=") || k.includes("\0"))
        throw new TypeError("exec request env names must be non-empty, without = or NUL");
      if (typeof v !== "string" || v.includes("\0"))
        throw new TypeError(`exec request env ${k} must be a string without NUL`);
      env[k] = v;
    }
    Object.freeze(env);
  }
  let background: ExecRequest["background"];
  if (x.background !== undefined) {
    if (!isRecord(x.background)) throw new TypeError("exec request background must be an object");
    exactKeys(x.background, ["outputPath", "retainUntilMs", "taskId"], "exec request background");
    const { outputPath, retainUntilMs, taskId } = x.background;
    if (typeof outputPath !== "string" || validateSandboxPathShape(outputPath).length)
      throw new TypeError("exec request background.outputPath must be an absolute path");
    if (typeof taskId !== "string" || !/^bt_[a-z2-7]{6}$/.test(taskId))
      throw new TypeError(
        "exec request background.taskId must be bt_ followed by six lowercase base32 characters",
      );
    background = Object.freeze({
      outputPath,
      retainUntilMs: positiveInteger(retainUntilMs, "exec request background.retainUntilMs"),
      taskId,
    });
  }
  const timeoutMs = positiveInteger(x.timeoutMs, "exec request timeoutMs");
  const maxOutputBytes = positiveInteger(x.maxOutputBytes, "exec request maxOutputBytes");
  if (typeof x.tag !== "string" || deviceExecTagTime(x.tag) === null)
    throw new TypeError("exec request tag must be a lowercase UUIDv7");
  if (!isRecord(x.actor)) throw new TypeError("exec request actor must be an object");
  exactKeys(x.actor, ["accountId", "conversationId", "runId"], "exec request actor");
  const actor: ExecActor = {
    accountId: boundedId(x.actor.accountId, "exec request actor.accountId"),
    conversationId: boundedId(x.actor.conversationId, "exec request actor.conversationId"),
    ...(x.actor.runId !== undefined && {
      runId: boundedId(x.actor.runId, "exec request actor.runId"),
    }),
  };
  let rules: OperationRules;
  try {
    rules = parseOperationRules(x.rules);
  } catch (e) {
    if (e instanceof TypeError) throw new TypeError(`exec request rules: ${e.message}`);
    throw e;
  }
  return Object.freeze({
    command: x.command,
    ...(cwd !== undefined && { cwd }),
    ...(env !== undefined && { env }),
    timeoutMs,
    maxOutputBytes,
    tag: x.tag,
    actor: Object.freeze(actor),
    ...(x.deadline !== undefined && { deadline: parseDeadline(x.deadline) }),
    ...(background && { background }),
    rules,
  });
}

/**
 * Strictly parses an {@link ExecResult} and returns a frozen copy; throws a `TypeError` naming the
 * field. `exitCode` is an integer or null; `network` passes `parseExecNetworkReport` (each list
 * deduplicated, at most `EXEC_NETWORK_REPORT_MAX` entries); `writeRefused.path` is an absolute
 * path. Unknown keys are refused.
 */
export function parseExecResult(x: unknown): ExecResult {
  if (!isRecord(x)) throw new TypeError("exec result must be an object");
  exactKeys(
    x,
    [
      "exitCode",
      "timedOut",
      "stdout",
      "stderr",
      "truncated",
      "network",
      "writeRefused",
      "dropped",
      "droppedCount",
      "conflicts",
      "conflictCount",
      "mergeError",
    ],
    "exec result",
  );
  const { exitCode, timedOut, stdout, stderr, truncated } = x;
  if (exitCode !== null && (typeof exitCode !== "number" || !Number.isSafeInteger(exitCode)))
    throw new TypeError("exec result exitCode must be an integer or null");
  if (typeof timedOut !== "boolean") throw new TypeError("exec result timedOut must be a boolean");
  if (typeof stdout !== "string") throw new TypeError("exec result stdout must be a string");
  if (typeof stderr !== "string") throw new TypeError("exec result stderr must be a string");
  if (typeof truncated !== "boolean")
    throw new TypeError("exec result truncated must be a boolean");
  let network: ExecNetworkReport | undefined;
  if (x.network !== undefined) {
    try {
      network = parseExecNetworkReport(x.network);
    } catch (e) {
      if (e instanceof TypeError) throw new TypeError(`exec result network: ${e.message}`);
      throw e;
    }
  }
  let writeRefused: { path: string } | undefined;
  if (x.writeRefused !== undefined) {
    if (!isRecord(x.writeRefused))
      throw new TypeError("exec result writeRefused must be an object");
    exactKeys(x.writeRefused, ["path"], "exec result writeRefused");
    const p = x.writeRefused.path;
    const problems = typeof p === "string" ? validateSandboxPathShape(p) : ["not a path"];
    if (problems.length > 0)
      throw new TypeError(`exec result writeRefused.path: ${problems.join("; ")}`);
    writeRefused = Object.freeze({ path: p as string });
  }
  return Object.freeze({
    exitCode: exitCode as number | null,
    timedOut,
    stdout,
    stderr,
    truncated,
    ...(network !== undefined && { network }),
    ...(writeRefused !== undefined && { writeRefused }),
    ...parseExecWriteMerge(x),
  });
}

/** The state of a tagged command ({@link DeviceProvider.backgroundStatus}). */
export interface ExecStatus extends ExecWriteMerge {
  /**
   * `running`; `exited` (it ended: finished, timed out, killed or aborted); `unknown` (the provider
   * can prove the tag never started on this instance). `too_old` means the tag falls outside
   * retained history. Its outcome is uncertain. Never rerun it.
   * On a suspended or paused instance a provider
   * that cannot tell may answer `exited` without an exit code (`exitCode: null`): the outcome is
   * unknown, and the call must not be run again.
   */
  state: "running" | "exited" | "unknown" | "too_old";
  /**
   * With `exited`: the exit code, null when it was killed, timed out or aborted, or when its
   * outcome is unknown (a suspended or paused instance).
   */
  exitCode?: number | null;
  /**
   * Only for `exited` with `exitCode: null`, when the provider confirmed that its timeout
   * ended the command. Omit for cancellation, uncertain exits and ordinary exit code 124.
   */
  timedOut?: true;
  /** What the command met on the private network so far ({@link ExecResult.network}). */
  network?: ExecNetworkReport;
}

/** The most bytes one {@link DeviceProvider.backgroundTail} returns. */
export const DEVICE_BACKGROUND_TAIL_MAX_BYTES = 65_536;

/**
 * The fewest bytes a {@link DeviceProvider.backgroundTail} may ask for: one UTF-8 character, so a
 * window that never splits a character always makes progress.
 */
export const DEVICE_BACKGROUND_TAIL_MIN_BYTES = 4;

/** A window of a background command's retained output ({@link DeviceProvider.backgroundTail}). */
export interface ExecTail {
  stdout: string;
  stderr: string;
  /** Where the next window starts: the `fromByte` to ask with next. */
  nextByte: number;
  /** The provider dropped output past the command's `maxOutputBytes`. */
  truncated: boolean;
}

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
 * The layer that refused a network host: `device` (the org allows it, the device's local policy
 * does not), `org` (not in the org's effective egress), `address` (an IP literal or a name that
 * points to a private or local address; never grantable), `unknown`.
 */
export type NetworkBlockLayer = "device" | "org" | "address" | "unknown";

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
 * - `device`: the host is not on the call's allowlist (`rules.publicNetwork.allowlist`: "host is
 *   not on the allow list").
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
 * The instance is definitely gone on the provider's side (container removed, E2B sandbox expired).
 * Work calls throw this error when they find the instance gone. The kernel then rebuilds it.
 * See {@link DeviceProvider.kill} for E2B cancellation after confirmed file system destruction.
 * A transient connection failure throws a plain error. A gone instance
 * found **before** the request reached the machine throws a {@link DeviceRequestNotSentError} with
 * this error as its `cause`: the call is then recorded as not started rather than as an unknown
 * outcome, and the instance is still rebuilt, so the call can be retried on it.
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
 * A provider owns the retirement claim for this instance, but a paused legacy snapshot
 * needs a cold replacement on the same file system. Destruction remains unconfirmed.
 * Only a kernel already replacing this instance under its exclusive lease may proceed
 * to the authorized create. Preserve every pending stop until separately confirmed.
 */
export class DeviceReplacementRequiredError extends Error {
  readonly deviceReplacementRequired = true as const;

  constructor(message: string) {
    super(message);
    this.name = "DeviceReplacementRequiredError";
  }
}

/** Recognizes the error across SDK copies. It carries no authority to select a provider. */
export function isDeviceReplacementRequired(e: unknown): e is DeviceReplacementRequiredError {
  return (
    e instanceof Error &&
    e.name === "DeviceReplacementRequiredError" &&
    (e as { deviceReplacementRequired?: unknown }).deviceReplacementRequired === true
  );
}

/** The permission profile selected for a conversation. */
export type PermissionProfile = "request-approval" | "approve-for-me" | "full-access";

/** Accepts only the supported permission profile names. */
export function isPermissionProfile(value: unknown): value is PermissionProfile {
  return value === "request-approval" || value === "approve-for-me" || value === "full-access";
}

/**
 * Earlier work on the device has not settled, so it refused to start a new call: a definite
 * refusal, nothing ran.
 */
export class SandboxWorkUnsettledError extends Error {
  readonly sandboxWorkUnsettled = true as const;

  constructor(message: string, opts?: ErrorOptions) {
    super(message, opts && "cause" in opts ? { cause: opts.cause } : undefined);
    this.name = "SandboxWorkUnsettledError";
  }
}

/** Recognizes the name and tag across SDK copies without requiring this class's identity. */
export function isSandboxWorkUnsettledError(e: unknown): e is SandboxWorkUnsettledError {
  return (
    e instanceof Error &&
    e.name === "SandboxWorkUnsettledError" &&
    (e as { sandboxWorkUnsettled?: unknown }).sandboxWorkUnsettled === true
  );
}

/**
 * The call is outside its rules (a write outside `rules.writeRoots`, a path the device never
 * serves): a definite refusal, nothing ran.
 */
export class SandboxScopeDeniedError extends Error {
  readonly sandboxScopeDenied = true as const;

  constructor(message: string, opts?: ErrorOptions) {
    super(message, opts && "cause" in opts ? { cause: opts.cause } : undefined);
    this.name = "SandboxScopeDeniedError";
  }
}

/** Recognizes the name and tag across SDK copies without requiring this class's identity. */
export function isSandboxScopeDeniedError(e: unknown): e is SandboxScopeDeniedError {
  return (
    e instanceof Error &&
    e.name === "SandboxScopeDeniedError" &&
    (e as { sandboxScopeDenied?: unknown }).sandboxScopeDenied === true
  );
}

/** The local maximum is disabled, or the machine cannot determine its value. */
export type OutsideSandboxConsentReason = "disabled" | "unreadable";
export interface OutsideSandboxConsentRefusal {
  reason: OutsideSandboxConsentReason;
}

/** A scope denial with a stable prefix for the kernel to recognize. */
export function outsideSandboxConsentMessage(
  refusal: OutsideSandboxConsentRefusal,
  text: string,
): string {
  return `outside_sandbox_refused[${refusal.reason}]: ${text}`;
}

/** Read only the machine's reason. The kernel supplies the message shown to the user. */
export function outsideSandboxConsentOf(e: unknown): OutsideSandboxConsentRefusal | undefined {
  if (!isSandboxScopeDeniedError(e)) return undefined;
  const reason = /^outside_sandbox_refused\[(disabled|unreadable)\]: /.exec(e.message)?.[1];
  return reason === "disabled" || reason === "unreadable" ? { reason } : undefined;
}

/**
 * A request refused because the machine's connection changed before it was sent: the request
 * never reached the machine, so it ran nothing. A scope refusal (it keeps that error's name, so
 * every scope check treats it as the definite pre-effect failure it is) that the kernel records as
 * `not_sent`, never as an unknown outcome ({@link isDeviceRequestNotSent}).
 *
 * A provider throws it too when it finds the instance gone before contacting the machine, with a
 * {@link SandboxGoneError} as its `cause`: nothing ran, and the kernel also rebuilds the instance
 * so a retry of the call runs on the new one. A gone instance found after the request was sent is
 * a bare `SandboxGoneError` (its outcome is unknown).
 */
export class DeviceRequestNotSentError extends SandboxScopeDeniedError {
  readonly notSent = true as const;
}

/** Recognizes {@link DeviceRequestNotSentError} by its scope refusal's name and tags, across SDK copies. */
export function isDeviceRequestNotSent(e: unknown): boolean {
  return isSandboxScopeDeniedError(e) && (e as { notSent?: unknown }).notSent === true;
}

/**
 * The request reached the provider but its outcome is unknown (the relay was lost mid-call).
 * Never retried automatically: the kernel settles it by the tag's status
 * ({@link DeviceProvider.backgroundStatus}).
 */
export class SandboxOperationOutcomeUnknownError extends Error {
  readonly sandboxOperationOutcomeUnknown = true as const;

  constructor(message: string, opts?: ErrorOptions) {
    super(message, opts && "cause" in opts ? { cause: opts.cause } : undefined);
    this.name = "SandboxOperationOutcomeUnknownError";
  }
}

/** Recognizes unknown outcomes across SDK copies; an unknown outcome is not a gone instance. */
export function isSandboxOperationOutcomeUnknownError(
  e: unknown,
): e is SandboxOperationOutcomeUnknownError {
  return (
    e instanceof Error &&
    e.name === "SandboxOperationOutcomeUnknownError" &&
    (e as { sandboxOperationOutcomeUnknown?: unknown }).sandboxOperationOutcomeUnknown === true
  );
}

/**
 * The device generation used for lifecycle calls and {@link SandboxHandle.networkFence}.
 * The kernel passes the lifecycle fence to `create`,
 * `destroy` and `destroyByName` made under the device's exclusive lease, so a provider can refuse a
 * call from a holder whose lease ended while the call was in flight.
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
 * Thrown by a lifecycle or network publication call whose {@link DeviceFence} token is lower than one the instance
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
 * against the report changes (how commands are confined, what the device may reach): a new
 * revision invalidates the approvals, grants and pending admissions bound to the old one.
 * Display-only facts (for example the shared project roots shown as a limit line) may change
 * without a revision change: announce such a change with `ctx.devices.reportChanged`, and the
 * kernel stores the new text without invalidating anything. `home` is the owner's home directory
 * (absolute) or null; `reset` says whether the provider can reset the device's files.
 */
export interface DeviceReport {
  revision: string;
  description: DeviceText;
  home: string | null;
  limits: DeviceReportLimit[];
  reset: boolean;
}

/** Size limits {@link parseDeviceReport} enforces. */
export const DEVICE_REPORT_LIMITS = Object.freeze({
  revisionChars: 128,
  descriptionChars: 300,
  limits: 8,
  limitLabelChars: 60,
  limitValueChars: 60,
  homeChars: 4096,
});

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
  exactKeys(value, ["revision", "description", "home", "limits", "reset"], "device report");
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
  return { revision, description, home, limits: parsedLimits, reset };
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
 * extension's behalf. It runs under the device's own sandbox (not under any one call's write
 * roots) and under the device's network rules (`opts.rules` of `ensureService`, never wider), writes
 * only in its own state directory (outside every project root; `files` are written before start
 * into its code directory, read only for the service where the provider can separate code from
 * state, else the state directory), and is killed with the instance on suspend and destroy. It
 * speaks the service socket protocol (`device-service.ts`).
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
   * not in the device's sandbox. Only from a provider declaring `hostServices`, and only for a
   * service the extension lists in `permissions.deviceAccess.hostServices`; the kernel refuses it
   * otherwise (`host_not_declared`) and when the machine's owner refused host services on it
   * (`host_consent_missing`).
   *
   * Only a reviewed platform plugin may run a host service. It must keep every descendant
   * inside the assigned containment. Never escape through a detached session, double fork
   * or reparenting. The reported containment mode grants no permission.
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
 * The `device-provider@2` implementation (provided by a device plugin such as Docker, E2B or the
 * local machine relay).
 *
 * **Declarations.** {@link DeviceProvider.declarations} says what the provider enforces; the kernel
 * checks it at registration and shapes every call's rules to it.
 *
 * **Rules.** Every work call (`exec`, `startBackground`, `readFile`, `writeFile`, `stat`) carries
 * its {@link OperationRules}, and the provider enforces them: writes only under
 * `rules.writeRoots` (or anywhere in the instance for `"instance"`), the private hosts named in
 * `rules.privateHosts` and no other private address, the public network as `rules.publicNetwork`
 * says. A provider without an owner may refuse string `rules.writeRoots` it cannot enforce (it
 * fails closed with {@link SandboxScopeDeniedError}); the kernel sends such a provider `"instance"`.
 * Whatever the rules say, it closes cloud metadata (`DEVICE_METADATA_CIDRS` and the
 * metadata host names) for the whole instance and keeps loopback open inside the instance, so a
 * listener one command starts is reached from the next. A platform that serves metadata the
 * provider cannot close is an explicit residual the provider documents (for example device-e2b
 * and E2B's MMDS: design §6.5, the documented residual of `denyOut`).
 *
 * Reads are not governed by rules: a device without an owner is readable instance-wide, an owner
 * device as far as the machine's fixed deny list allows. Among the file calls only `readFile`,
 * `writeFile` and `stat` carry rules; `list` and `scan` carry none.
 * File operations reject `outsideSandbox`.
 *
 * **Instance network.** Rules reach the provider with `create`, `resume`, `ensureService` and every
 * work call. The public network must never exceed the rules of the latest committed
 * generation. Arrival order does not establish authority.
 *
 * - Every provider declaring `egressAllowlist: true` MUST require the existing `fence` on
 *   `create` and {@link SandboxHandle.networkFence} on every subsequent rules-bearing call
 *   (`resume`, `ensureService`, `exec`, `startBackground`, `readFile`, `writeFile`, `stat`).
 *   Require a non-negative safe integer token, including when the network is open.
 * - At publication atomically compare the token against the persisted high-water mark for
 *   the device, install the network and advance the mark. Preserve the mark across restarts
 *   and instance replacement. Checking only on receipt cannot fence delayed publication.
 *   Reject a missing or invalid fence and throw {@link StaleFenceError} for a lower token.
 *   Failure must leave both policy and mark unchanged. Never retry unfenced or fail open.
 * - A current narrowing carries the current committed fence. Accept equal tokens so that
 *   rejecting older calls cannot block that narrowing. Providers without `egressAllowlist`,
 *   including fixed-open owner providers, need no network fence.
 *
 * - Timing: `create`, and a `resume` that re-creates the instance, apply `rules` before any process
 *   in the instance (image entrypoints included) can open a connection. After a restart of the
 *   provider's own process, until it receives new rules, it must not widen the network beyond the
 *   last successfully fenced policy. Provider review and the provider's own tests prove the restart
 *   behaviour; the conformance suite does not.
 * - Narrowing the public network cuts open connections: when the call carrying a narrower
 *   `rules.publicNetwork` returns, new connections to destinations no longer allowed are refused,
 *   and established connections to such destinations have been terminated within that same call.
 *   Terminated means both endpoints observe the connection closed (FIN or RST) before the call
 *   returns; silently dropping its packets does not count. This holds for everything already
 *   running in the instance, background commands and device services included. Ending the work
 *   is a valid way to satisfy a narrowing: a provider that cannot narrow what runs in place (a
 *   creation-time allowlist such as E2B's `denyOut`) may end the running commands and services
 *   instead, which then answer `exited`; nothing may reach a destination the narrowing removed.
 * - Private hosts: a provider may apply the union of the `rules.privateHosts` it was sent per tag
 *   or to the whole instance or connection (design §6.2). When a private host is revoked, the
 *   kernel enforces it by `kill({ tags })` of the tags that hold it, so the provider need not cut
 *   connections to it one by one.
 *
 * **File systems and instances.** `createFileSystem` makes a device's files; they live until
 * `destroyFileSystem` (the device is deleted). `create` makes an instance attached to an
 * existing file system; `destroy` / `destroyByName` drop the instance only and keep the files, and
 * `suspend` keeps them too. When the file system is gone, `create` must throw
 * {@link FileSystemGoneError} and never create an empty one in its place (a Docker provider checks
 * its volumes exist before mounting them, because Docker would otherwise create empty volumes).
 *
 * **Gone instances.** When the instance is definitely gone, `resume` returns `gone`.
 * `exec`, `startBackground`, `backgroundStatus`, `backgroundTail`, `readFile`, `writeFile` and
 * `stat` throw {@link SandboxGoneError}. So does {@link DeviceProvider.kill}, except after
 * confirmed destruction of the entire E2B file system. `suspend` and `destroy` succeed as usual.
 *
 * **Auto-start**: when the instance still exists but is stopped or paused (for a reason outside the
 * kernel: host or daemon restart, a process in the sandbox stopping its init, an idle sweep that
 * stopped the instance before recording `suspended`...), `exec`, `startBackground`, `readFile`,
 * `writeFile` and `stat` must start it transparently first (like `resume`, files kept) and then
 * run, never fail: the kernel trusts only the `running` it recorded itself. Auto-start must be
 * idempotent under concurrent calls. `backgroundStatus`, `backgroundTail` and `kill` never start a
 * stopped instance: nothing runs in it.
 *
 * **Time limits apply inside the sandbox too** ({@link ExecRequest}): when a kernel replica
 * crashes, the provider-side timer goes with it, and a dropped connection does not end the
 * command; the in-sandbox limit keeps it from running indefinitely.
 *
 * **Abort**: every method must respond to `signal` promptly (fail at once when already aborted, end
 * with the abort reason as soon as possible when aborted mid-way): the kernel relies on it to stop
 * on lock loss, run abort or timeout. An aborted `exec` must kill its running command (and the
 * processes it spawned), not just stop waiting for its output; an `exec` aborted after its command
 * started resolves normally with `exitCode: null`, `timedOut: false` (and the output collected so
 * far), it does not reject. An `exec` called with an already aborted signal rejects at once.
 * Aborting `startBackground` only stops waiting for the start; the command is stopped by `kill`.
 *
 * **Concurrent use**: the sessions of one device share its instance, so the kernel calls the work
 * methods concurrently on one instance; they must be safe to call concurrently. Each command is
 * labelled with its `tag`, and aborting or killing one tag touches only that tag's command.
 *
 * **Fencing** (device update fencing design §4): `create`, `destroy` and `destroyByName` get a
 * {@link DeviceFence} from the kernel. A provider that keeps per-instance state it can update
 * conditionally must store the highest token it applied next to that state, compare and store in
 * one atomic step, and throw {@link StaleFenceError} for a lower token (an equal token is the same
 * holder and is accepted); `create` seeds the new instance's token and should refuse when the
 * instance it would replace carries a higher one; `destroy` / `destroyByName` should refuse an
 * instance carrying a higher token. A provider that cannot (no conditional write in its backend)
 * states the residual lifecycle race in its README. This exception never permits an
 * `egressAllowlist` provider to skip network fencing. `null` (destroy only) means the
 * kernel has no fence for the call (no device record): destroy without a check.
 */
export interface DeviceProvider {
  /** What the provider enforces (static; passes {@link assertDeviceProviderDeclarations}). */
  readonly declarations: DeviceProviderDeclarations;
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
   * Required for owner devices. On the matching enrollment, persist a reduction at the next
   * revision and stop affected work before replying with the full resulting local maxima.
   * Acknowledge an already applied reduction on retry. Never raise either switch remotely.
   */
  lowerCeiling?(
    device: DeviceRef,
    lower: LowerCeiling,
    signal: AbortSignal,
  ): Promise<MachineConsent>;
  /**
   * Required for owner devices. Refresh only a matching live binding at a newer revision.
   * A retry acknowledges an installed revision without resetting the budget. A terminal stop
   * wins over every delayed start and refresh. Compare the reply with the original request.
   */
  refreshDeadline?(h: SandboxHandle, refresh: Refresh, signal: AbortSignal): Promise<RefreshAck>;
  /**
   * Required for host services. Fence this placement and tree durably against late starts,
   * even when unseen. Track each tree individually. Require receipts for that exact placement
   * and tree proving queued work is cancelled and every descendant has exited before echoing
   * the tree, including on retries. A `tree_ended` notice cannot discharge this stop.
   * Persist exact tombstones across restarts without time or count eviction, even after
   * expiry, idle or deletion. At the placement limit seal against new launches and keep
   * processing stops. Compact only after verified retirement and installation of a new
   * placement. The old placement must durably refuse all launches and still acknowledge
   * repeated stops.
   * Never stop the daemon or infer that descendants exited because the daemon restarted.
   */
  stopTree?(h: SandboxHandle, tree: TreeStop, signal: AbortSignal): Promise<TreeStop>;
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
   * but the kernel stopped before recording the handle).
   */
  destroyFileSystemByName(name: string, signal: AbortSignal): Promise<void>;
  /**
   * Creates an instance attached to `fileSystem`. Without `image` the provider uses its own
   * published image. Throws {@link FileSystemGoneError} when the file system is gone.
   *
   * `rules`: the instance's network baseline (see "Instance network"), so a provider whose egress
   * is fixed at creation applies it from the start. Reject `outsideSandbox`.
   *
   * `fence`: the new instance starts with this token stored; a provider should throw
   * {@link StaleFenceError}, leaving everything as it is, when an instance it would replace under
   * `name` carries a higher token.
   */
  create(args: {
    name: string;
    image?: string;
    limits: SandboxLimits;
    rules: OperationRules;
    fileSystem: FileSystemHandle;
    signal: AbortSignal;
    fence: DeviceFence;
  }): Promise<SandboxHandle>;
  /**
   * Starts a suspended instance again, files kept. `gone` means the provider no longer has this
   * instance. `rules` is the network baseline the restarted instance applies (a resume may restart
   * the instance's egress components, which then apply these rules, never older ones).
   * Enforce the same baseline restrictions as `create`. Reject `outsideSandbox`.
   */
  resume(
    h: SandboxHandle,
    args: { rules: OperationRules },
    signal: AbortSignal,
  ): Promise<"resumed" | "gone">;
  /** Files must be kept. Succeeds when the instance does not exist. */
  suspend(h: SandboxHandle, signal: AbortSignal): Promise<void>;
  /**
   * Drops the instance only; the file system and its files are kept. Succeeds when it does not
   * exist. `fence`: a provider should throw {@link StaleFenceError} when the instance carries a
   * higher token; `null` when the kernel has no fence for the call (nothing to compare).
   * A claimed legacy snapshot that requires cold replacement on the same files throws
   * {@link DeviceReplacementRequiredError}. This leaves destruction and stops unconfirmed.
   */
  destroy(h: SandboxHandle, signal: AbortSignal, fence: DeviceFence | null): Promise<void>;
  /**
   * Drops the instance made under `name` by `create` (instance only, files kept); succeeds when
   * there is none. The kernel uses it when it has no handle (`create` finished on the provider's
   * side but the kernel stopped before recording the handle). `fence` as for
   * {@link DeviceProvider.destroy}.
   */
  destroyByName(name: string, signal: AbortSignal, fence: DeviceFence | null): Promise<void>;
  /** Runs a foreground command and waits for it. Refuse any background fields. */
  exec(
    h: SandboxHandle,
    req: Omit<ExecRequest, "background">,
    signal: AbortSignal,
  ): Promise<ExecResult>;
  /**
   * Starts a command in the background under its rules and returns once it runs, with the ISO 8601
   * time it started. A repeated start of a retained tag that already ran answers the first start's
   * `startedAt` and starts nothing. Follow it with {@link DeviceProvider.backgroundStatus},
   * {@link DeviceProvider.backgroundTail} and {@link DeviceProvider.kill} on the same tag.
   */
  startBackground(
    h: SandboxHandle,
    req: ExecRequest,
    signal: AbortSignal,
  ): Promise<{ startedAt: string }>;
  /**
   * The state of the command run under `tag`, for **any** tag the provider ran on this instance,
   * foreground (`exec`) or background (`startBackground`): the kernel asks it to learn that an
   * aborted command ended and to settle a call whose outcome it lost.
   *
   * For `exec` and `startBackground`, refuse any tag other than a lowercase UUIDv7 and
   * any issue time beyond the provider clock plus {@link CLOCK_SKEW_MS}. Keep records across
   * suspend and resume. Before evicting a completed record, durably advance a monotonic
   * watermark through its issue time in milliseconds. Keep live records. Consult retained
   * records first. For an absent tag issued at or before the watermark, return `too_old`
   * and refuse to start it, even after restart or clock rollback. Return `unknown` only
   * with proof the tag never started. Never rerun a command whose record was evicted.
   * A `too_old` status alone never proves a command stopped.
   *
   * On a suspended or paused instance it may answer
   * `{ state: "exited", exitCode: null }` when it cannot tell more: outcome unknown, never re-run.
   * A gone instance throws {@link SandboxGoneError}. A read only: it never starts or resumes the
   * instance.
   */
  backgroundStatus(
    h: SandboxHandle,
    args: { tag: string },
    signal: AbortSignal,
  ): Promise<ExecStatus>;
  /**
   * A window of a background command's retained output. `fromByte` and `nextByte` count bytes of
   * the combined output (stdout and stderr in the order the provider received them); the window's
   * bytes come back split by stream, at most `maxBytes` of them (from
   * {@link DEVICE_BACKGROUND_TAIL_MIN_BYTES} to {@link DEVICE_BACKGROUND_TAIL_MAX_BYTES}), ending
   * early rather than splitting a UTF-8 character. The bytes are decoded as UTF-8, an invalid
   * sequence replaced by U+FFFD. At or past the end, and for a tag the provider has no record of,
   * both strings are empty, `nextByte` is `fromByte` and `truncated` is false (the kernel tells
   * the two apart with {@link DeviceProvider.backgroundStatus}). A gone instance throws
   * {@link SandboxGoneError}. A read only: it never starts or resumes the instance.
   */
  backgroundTail(
    h: SandboxHandle,
    args: { tag: string; fromByte: number; maxBytes: number },
    signal: AbortSignal,
  ): Promise<ExecTail>;
  /**
   * Stop the requested commands and their process trees, matching whole tags only
   * ({@link SANDBOX_TAG_RE}). Leave unrelated commands running. Serialize cancellation with
   * admission so even a delayed first delivery cannot start a cancelled command.
   *
   * `killed` lists live commands this call actually stopped, for information only. Include a
   * tag in `stopped` only once the command is no longer running and can never start again on
   * this instance. Persist tombstones even for unseen tags until the durable watermark
   * covers them. A retry after a lost reply must acknowledge those tags again in `stopped`.
   * The kernel still owes cancellation for every tag missing from `stopped`.
   *
   * A gone instance throws {@link SandboxGoneError}. E2B alone must return an empty
   * `killed` and exactly the requested tags in `stopped` once it has confirmed destruction
   * of the entire file system and its VM. This holds on every retry, including after a
   * provider restart. A pause, missing binding alone or transient failure proves no stop.
   *
   * Each array holds at most 1,000 tags. Respect negotiated frame limits. The caller checks
   * both arrays are subsets of the request for this authenticated org, device and instance.
   */
  kill(
    h: SandboxHandle,
    args: { tags: string[] },
    signal: AbortSignal,
  ): Promise<{ killed: string[]; stopped: string[] }>;
  /**
   * Reads a file under the call's rules (at most `maxBytes`; longer files are truncated and
   * `truncated` is true). Returns null when it does not exist or is a directory.
   */
  readFile(
    h: SandboxHandle,
    args: { path: string; maxBytes: number; rules: OperationRules },
    signal: AbortSignal,
  ): Promise<{ data: Uint8Array; truncated: boolean } | null>;
  /**
   * Writes a file under the call's rules; parent directories are created. A path outside
   * `rules.writeRoots` throws {@link SandboxScopeDeniedError} and writes nothing.
   */
  writeFile(
    h: SandboxHandle,
    args: { path: string; bytes: Uint8Array; rules: OperationRules },
    signal: AbortSignal,
  ): Promise<void>;
  stat(
    h: SandboxHandle,
    args: { path: string; rules: OperationRules },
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
   * It carries no rules: reads are not governed by rules (see "Rules" above).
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
   * `opts.rules` carries the same network baseline as `create`. Reject `outsideSandbox`.
   * The machine checks this with `parseDeviceServiceRules`. A running
   * service must apply a narrower network at once, restarting if needed. The service never
   * inherits a calling conversation's authority, even when another conversation reuses it.
   *
   * A host start requires the machine's local maximum and server consent for the exact
   * service and files digest. The machine cannot grant server consent. Require the kernel's
   * `opts.placement` on every host start, including retries. Forbid it on sandbox services
   * and with `ifRunning: true`. Relay it as the flat `placement` field of `service.ensure`.
   * Never take it from `spec`, the environment or a service request.
   *
   * Verify the start under the current enrollment and service fence. Persist the generation
   * across restarts and reject stale starts. The same generation requires the same ID and
   * is idempotent. Install a higher generation only with a fresh ID after verified retirement.
   * The supervisor injects the active ID as `DEVICE_SERVICE_PLACEMENT_ENV` at startup.
   *
   * With `opts.ifRunning` it never starts anything and reads only `spec.name` (the kernel sends
   * `{ name, runtime: "node", entry: "", args: [], files: {} }`, which must not be refused): a
   * running service is kept and answers its status (with its `filesDigest` when known, so the
   * kernel reviews a start on new files before calling this without `ifRunning`); a stopped one
   * answers its `stopped` status (with `stateDir`, and `codeDir` where kept apart) and stays
   * stopped.
   */
  ensureService?(
    h: SandboxHandle,
    spec: DeviceServiceSpec,
    opts: { rules: OperationRules; ifRunning?: boolean; placement?: ServicePlacement },
    signal: AbortSignal,
  ): Promise<DeviceServiceStatus>;
  /**
   * Owner providers only. Relay the kernel's full replacement as flat
   * `{ op: "service.network", ...snapshot }` on the authenticated enrollment.
   * Never widen the service baseline. Require a matching receipt after enforcement
   * and teardown. A missing method or uncertain receipt cannot authorize routing.
   */
  syncServiceNetwork?(
    h: SandboxHandle,
    snapshot: ServiceNetworkSnapshot,
    signal: AbortSignal,
  ): Promise<ServiceNetworkAck>;
  /**
   * Relay flat `{op:"service.stopHost", ...stop}` only on the original enrollment.
   * Pin the connection and require an exact receipt after verified exit of that
   * installation or proof of its retirement. Refuse unknown placements.
   */
  stopHostService?(
    h: SandboxHandle,
    stop: HostServiceStop,
    signal: AbortSignal,
  ): Promise<HostServiceStop>;
  /** Stops a sandbox service only. Never use a name alone to stop a host installation. */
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
      /** Kernel-only first-message context, separate from the plugin request body. */
      admission?: ServiceAdmission;
      /** Kernel-only sandbox route. Never combine with host admission or take from body. */
      route?: ServiceNetworkRoute;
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
