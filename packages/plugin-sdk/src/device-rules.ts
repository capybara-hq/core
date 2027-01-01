/**
 * The rules of a device with an owner (device model simplification design, §6.1 and §6.4): what
 * the kernel sends with every operation ({@link OperationRules}), what a command reports about the
 * private network ({@link ExecNetworkReport}), the owner's consent on the machine
 * ({@link MachineConsent}), and the fixed write refusals the machine applies whatever the kernel
 * sends ({@link machineWriteRootRefusal}). Pure types and parsers; the parsers throw a `TypeError`
 * naming the field.
 */

import { boundedArray, controlRevision, strictRecord } from "./device-control-fields.js";
import { DEVICE_DEFAULT_STATE_PATH, DEVICE_DENIED_SECRET_PATHS } from "./device-denied-paths.js";
import { validateSandboxPathShape } from "./device-provider/paths.js";
import { publicSuffixWildcard } from "./host-rules.js";
import { validateAllowHost, validatePrivateHost } from "./host-validation.js";
import {
  isSandboxHomeWriteDenied,
  isSandboxWriteDenied,
  sandboxFoldName,
  sandboxRuntimeDirectoryOf,
} from "./sandbox-write-denies.js";

/**
 * The rules of one operation on a device, sent by the kernel with the operation and applied by
 * the device inside its fixed rules.
 *
 * - `writeRoots`: the directories the operation may write (absolute, normalized), or `"instance"`
 *   for a device whose whole instance is writable (a device without an owner).
 * - `privateHosts`: the private-network hosts the operation may reach (a hostname, an IP literal
 *   or `host:port`); every other private address stays closed. Metadata is never admitted.
 * - `publicNetwork`: `"open"`, or an allowlist (only for a device without an owner).
 * - `outsideSandbox`: present only on an approved exec or background start, for that call only.
 */
export interface OperationRules {
  writeRoots: string[] | "instance";
  privateHosts: string[];
  publicNetwork: "open" | { allowlist: string[] };
  outsideSandbox?: true;
}

/** The most write roots one {@link OperationRules} carries. */
export const OPERATION_RULES_MAX_WRITE_ROOTS = 64;
/** The most private hosts one {@link OperationRules} carries. */
export const OPERATION_RULES_MAX_PRIVATE_HOSTS = 256;
/** The most allowlist hosts one {@link OperationRules} carries. */
export const OPERATION_RULES_MAX_ALLOWLIST = 100;

/**
 * What a command reports about the private network, per operation: `asks` are the private hosts
 * it was refused (a person may approve them), `privateAccess` the private hosts it reached under
 * an approval. Each list is deduplicated and holds at most {@link EXEC_NETWORK_REPORT_MAX}
 * entries; metadata is never reported.
 */
export interface ExecNetworkReport {
  asks: string[];
  privateAccess: string[];
}

/** The most entries each list of an {@link ExecNetworkReport} holds. */
export const EXEC_NETWORK_REPORT_MAX = 20;

/**
 * The two local maxima at this enrollment and revision. A true switch grants no server
 * permission by itself. Unknown local state denies both capabilities.
 */
export interface MachineConsent {
  epoch: string;
  revision: number;
  outsideSandbox: boolean;
  hostServices: boolean;
}

/** A remote reduction naming the enrollment, next revision and at least one switch to turn off. */
export type LowerCeiling = { epoch: string; revision: number } & (
  | { outsideSandbox: false; hostServices?: false }
  | { outsideSandbox?: false; hostServices: false }
);

/** The largest {@link MachineConsent.revision}: the kernel stores it as a 32-bit integer. */
export const MACHINE_CONSENT_MAX_REVISION = 2 ** 31 - 1;

/** The shape of a {@link MachineConsent.epoch}: 1 to 64 characters of `A-Z a-z 0-9 _ -`. */
export const MACHINE_CONSENT_EPOCH_RE = /^[A-Za-z0-9_-]{1,64}$/;

/** Why the machine refuses a directory as a write root ({@link machineWriteRootRefusal}). */
export type MachineWriteRootRefusal =
  | "root"
  | "system"
  | "home"
  | "home-ancestor"
  | "denied"
  | "protected";

/**
 * The system directories never writable on a machine, with everything beneath them. The macOS
 * spellings under `/private` are listed too, because a caller resolves links (`/etc` is
 * `/private/etc` there). The user's temporary directories under `/var` stay writable
 * ({@link SYSTEM_TEMP_EXCEPTIONS}).
 */
export const MACHINE_SYSTEM_DIRECTORIES: readonly string[] = Object.freeze([
  "/System",
  "/usr",
  "/bin",
  "/sbin",
  "/etc",
  "/var",
  "/Library",
  "/Applications",
  "/opt/homebrew",
  "/proc",
  "/sys",
  "/dev",
  "/boot",
  "/private/etc",
  "/private/var",
]);

/** The user temporary directories under `/var`: what lies beneath them is not a system path. */
const SYSTEM_TEMP_EXCEPTIONS = [
  "/var/folders",
  "/var/tmp",
  "/private/var/folders",
  "/private/var/tmp",
];

/**
 * Home locations protected from writes beyond the SDK's sandbox write-deny tables: the whole fish
 * configuration directory, SSH and GnuPG (also denied: {@link DEVICE_DENIED_SECRET_PATHS}).
 */
const PROTECTED_HOME_PATHS = ["~/.config/fish", "~/.ssh", "~/.gnupg"];

/** The device program's home directory: its state and the connections' free-mode workspaces. */
const DEVICE_HOME_ROOT = "~/.capybara";

export { validatePrivateHost } from "./host-validation.js";

function hostList(v: unknown, max: number, what: string): string[] {
  return boundedArray(v, max, what).map((h, i) => {
    if (typeof h !== "string") throw new TypeError(`${what}[${i}] must be a string`);
    const problems = validatePrivateHost(h);
    if (problems.length > 0) throw new TypeError(`${what}[${i}]: ${problems.join("; ")}`);
    return h;
  });
}

/** The problems of an absolute, normalized path, empty when it is one. */
function normalizedPathProblems(p: string): string[] {
  if (typeof p !== "string" || !p.startsWith("/")) return ["must be absolute"];
  const shape = validateSandboxPathShape(p);
  if (shape.length > 0) return shape;
  if (p !== "/" && p.endsWith("/")) return ["must not end with a slash"];
  if (p.split("/").includes(".")) return ["must not contain '.' segments"];
  return [];
}

/**
 * Strictly parses {@link OperationRules} and returns a frozen copy; throws a `TypeError` naming the
 * field. Write roots are `"instance"` or at most {@link OPERATION_RULES_MAX_WRITE_ROOTS} absolute,
 * normalized paths; private hosts at most {@link OPERATION_RULES_MAX_PRIVATE_HOSTS} entries
 * ({@link validatePrivateHost}); an allowlist at most {@link OPERATION_RULES_MAX_ALLOWLIST} hosts
 * passing `validateAllowHost` with no public suffix wildcards. `outsideSandbox` is `true` or absent. Unknown fields are refused.
 */
export function parseOperationRules(x: unknown): OperationRules {
  const o = strictRecord(
    x,
    ["writeRoots", "privateHosts", "publicNetwork", "outsideSandbox"],
    "rules",
  );
  let writeRoots: string[] | "instance";
  if (o.writeRoots === "instance") writeRoots = "instance";
  else if (typeof o.writeRoots === "string")
    throw new TypeError('writeRoots must be "instance" or an array of absolute paths');
  else
    writeRoots = Object.freeze(
      boundedArray(o.writeRoots, OPERATION_RULES_MAX_WRITE_ROOTS, "writeRoots").map((p, i) => {
        if (typeof p !== "string") throw new TypeError(`writeRoots[${i}] must be a string`);
        const problems = normalizedPathProblems(p);
        if (problems.length > 0) throw new TypeError(`writeRoots[${i}] ${problems.join("; ")}`);
        return p;
      }),
    ) as string[];
  const privateHosts = Object.freeze(
    hostList(o.privateHosts, OPERATION_RULES_MAX_PRIVATE_HOSTS, "privateHosts"),
  ) as string[];
  let publicNetwork: OperationRules["publicNetwork"];
  if (o.publicNetwork === "open") publicNetwork = "open";
  else {
    const n = strictRecord(o.publicNetwork, ["allowlist"], "publicNetwork");
    const allowlist = boundedArray(
      n.allowlist,
      OPERATION_RULES_MAX_ALLOWLIST,
      "publicNetwork.allowlist",
    ).map((h, i) => {
      if (typeof h !== "string")
        throw new TypeError(`publicNetwork.allowlist[${i}] must be a string`);
      const problems = validateAllowHost(h);
      if (problems.length > 0)
        throw new TypeError(`publicNetwork.allowlist[${i}]: ${problems.join("; ")}`);
      const refusal = publicSuffixWildcard(h);
      if (refusal) throw new TypeError(`publicNetwork.allowlist[${i}]: ${refusal}`);
      return h;
    });
    publicNetwork = Object.freeze({ allowlist: Object.freeze(allowlist) as string[] });
  }
  if (o.outsideSandbox !== undefined && o.outsideSandbox !== true)
    throw new TypeError("outsideSandbox must be true or absent");
  return Object.freeze({
    writeRoots,
    privateHosts,
    publicNetwork,
    ...(o.outsideSandbox === true && { outsideSandbox: true as const }),
  });
}

/**
 * Strictly parses an {@link ExecNetworkReport} and returns a frozen copy with each list
 * deduplicated; throws a `TypeError` naming the field. A list longer than
 * {@link EXEC_NETWORK_REPORT_MAX} is refused, so is an entry that is no private host
 * ({@link validatePrivateHost}).
 */
export function parseExecNetworkReport(x: unknown): ExecNetworkReport {
  const o = strictRecord(x, ["asks", "privateAccess"], "network report");
  const list = (k: "asks" | "privateAccess") =>
    Object.freeze([...new Set(hostList(o[k], EXEC_NETWORK_REPORT_MAX, k))]) as string[];
  return Object.freeze({ asks: list("asks"), privateAccess: list("privateAccess") });
}

function ceilingFields(value: unknown) {
  const o = strictRecord(value, ["epoch", "revision", "outsideSandbox", "hostServices"], "consent");
  if (typeof o.epoch !== "string" || !MACHINE_CONSENT_EPOCH_RE.test(o.epoch))
    throw new TypeError("consent.epoch must be 1 to 64 characters of A-Z a-z 0-9 _ -");
  return {
    epoch: o.epoch,
    revision: controlRevision(o.revision),
    outsideSandbox: o.outsideSandbox,
    hostServices: o.hostServices,
  };
}

/** Parses a full report. Refuse missing switches, old prompt states and per-service approvals. */
export function parseMachineConsent(value: unknown): MachineConsent {
  const { epoch, revision, outsideSandbox, hostServices } = ceilingFields(value);
  if (typeof outsideSandbox !== "boolean")
    throw new TypeError("consent.outsideSandbox must be boolean");
  if (typeof hostServices !== "boolean")
    throw new TypeError("consent.hostServices must be boolean");
  return Object.freeze({ epoch, revision, outsideSandbox, hostServices });
}

/** Only the local CLI may raise either maximum. */
export function parseLowerCeiling(value: unknown): LowerCeiling {
  const { epoch, revision, outsideSandbox, hostServices } = ceilingFields(value);
  if (outsideSandbox === false && hostServices === false)
    return Object.freeze({ epoch, revision, outsideSandbox, hostServices });
  if (outsideSandbox === false && hostServices === undefined)
    return Object.freeze({ epoch, revision, outsideSandbox });
  if (outsideSandbox === undefined && hostServices === false)
    return Object.freeze({ epoch, revision, hostServices });
  throw new TypeError("lowerCeiling requires one or both switches set to false");
}

/**
 * Check a reduction acknowledgement against the issued enrollment, revision and both
 * expected switch values. A report alone can never grant server permission.
 */
export function parseLowerCeilingAck(value: unknown, expected: MachineConsent): MachineConsent {
  const report = parseMachineConsent(value);
  if (
    (report.hostServices && report.outsideSandbox) ||
    report.epoch !== expected.epoch ||
    report.revision !== expected.revision ||
    report.outsideSandbox !== expected.outsideSandbox ||
    report.hostServices !== expected.hostServices
  )
    throw new TypeError("Ceiling acknowledgement does not match the expected reduction");
  return report;
}

const folded = (path: string) =>
  path
    .split("/")
    .filter((part) => part !== "")
    .map(sandboxFoldName);

/** Whether `names` equals `anchor` or lies beneath it. */
const within = (names: readonly string[], anchor: readonly string[]) =>
  anchor.length <= names.length && anchor.every((name, i) => names[i] === name);

/**
 * Why the machine refuses `path` as a write root, or null when it may be one. The fixed refusals,
 * shared by the machine (which adds its own state and connection directories) and the kernel
 * (which never proposes a refused directory):
 *
 * - `root`: `/`;
 * - `home`: `home` itself (a directory beneath it may be one; free mode writes the device workspace);
 * - `home-ancestor`: a proper ancestor of `home`;
 * - `system`: a {@link MACHINE_SYSTEM_DIRECTORIES} entry or beneath one (except beneath the user's
 *   temporary directories under `/var`), and the system runtime and socket directories
 *   (`sandboxRuntimeDirectoryOf`, which also refuses `/tmp` itself);
 * - `denied`: a {@link DEVICE_DENIED_SECRET_PATHS} entry or the device program's default state
 *   directory under `home`, or beneath one; and anything at or under `~/.capybara` except the
 *   subtree of `opts.ownFreeRoot` (the caller's own `~/.capybara/workspace/<deviceId>`: other
 *   connections' workspaces stay refused);
 * - `protected`: a path the sandbox never writes (`isSandboxWriteDenied`: shell startup files,
 *   `.git/hooks` and `.git/config` under any path, the persistence locations, …;
 *   `isSandboxHomeWriteDenied`), `~/.config/fish`, `~/.ssh` and `~/.gnupg`, or beneath one.
 *
 * Names are compared folded (`sandboxFoldName`), as on a case-insensitive file system. Pure: both
 * arguments are absolute and normalized by the caller (links resolved); a relative or
 * unnormalized argument throws a `TypeError`.
 */
export function machineWriteRootRefusal(
  path: string,
  home: string,
  opts: { ownFreeRoot?: string } = {},
): null | MachineWriteRootRefusal {
  for (const [value, what] of [
    [path, "path"],
    [home, "home"],
  ] as const) {
    const problems = normalizedPathProblems(value);
    if (problems.length > 0) throw new TypeError(`${what} ${problems.join("; ")}`);
  }
  const names = folded(path);
  if (names.length === 0) return "root";
  const homeNames = folded(home);
  if (names.length < homeNames.length && within(homeNames, names)) return "home-ancestor";
  if (names.length === homeNames.length && within(homeNames, names)) return "home";
  const exempt = SYSTEM_TEMP_EXCEPTIONS.some((t) => {
    const anchor = folded(t);
    return names.length > anchor.length && within(names, anchor);
  });
  if (!exempt && MACHINE_SYSTEM_DIRECTORIES.some((d) => within(names, folded(d)))) return "system";
  // a proper ancestor of a system directory (`/opt` above `/opt/homebrew`) would make it writable
  if (
    MACHINE_SYSTEM_DIRECTORIES.some(
      (d) => names.length < folded(d).length && within(folded(d), names),
    )
  )
    return "system";
  if (sandboxRuntimeDirectoryOf(path) !== null) return "system";
  const underHome = (entry: string) => within(names, [...homeNames, ...folded(entry.slice(2))]);
  if ([...DEVICE_DENIED_SECRET_PATHS, DEVICE_DEFAULT_STATE_PATH].some(underHome)) return "denied";
  // `~/.capybara` holds the program's state and every connection's free-mode workspace: only the
  // caller's own workspace is writable there
  if (underHome(DEVICE_HOME_ROOT)) {
    const own = opts.ownFreeRoot;
    if (own === undefined || !within(names, folded(own))) return "denied";
  }
  if (isSandboxWriteDenied(path) || isSandboxHomeWriteDenied(path, home)) return "protected";
  if (PROTECTED_HOME_PATHS.some(underHome)) return "protected";
  return null;
}
