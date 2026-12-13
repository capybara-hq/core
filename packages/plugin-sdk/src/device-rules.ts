/**
 * The rules of a device with an owner (device model simplification design, §6.1 and §6.4): what
 * the kernel sends with every operation ({@link OperationRules}), what a command reports about the
 * private network ({@link ExecNetworkReport}), the owner's consent on the machine
 * ({@link MachineConsent}), and the fixed write refusals the machine applies whatever the kernel
 * sends ({@link machineWriteRootRefusal}). Pure types and parsers; the parsers throw a `TypeError`
 * naming the field.
 */

import { canonicalHost } from "./canonical-host.js";
import { DEVICE_DEFAULT_STATE_PATH, DEVICE_DENIED_SECRET_PATHS } from "./device-denied-paths.js";
import {
  DEVICE_SERVICE_ID_RE,
  validateAllowHost,
  validateSandboxPathShape,
} from "./device-provider.js";
import { parseSignedApproval, type SignedApproval } from "./device-signed-approval.js";
import { classifyAddress } from "./network-classes.js";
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
 * - `approvals`: the signed approvals (and delegations) that admit the widening parts on a device
 *   with an owner and enrolled keys: write roots beyond the base, private hosts, outside the
 *   sandbox. The machine verifies each before acting (device model simplification §5.4). At most
 *   {@link OPERATION_RULES_MAX_APPROVALS}, and they must fit the connection's frame
 *   ({@link operationRulesApprovalsFit}): the kernel refuses an operation that would not before
 *   sending it. Omit the field when empty and on all instance and service baselines. A host
 *   start carries its own proofs separately. File proofs must match a listed root or host.
 */
export interface OperationRules {
  writeRoots: string[] | "instance";
  privateHosts: string[];
  publicNetwork: "open" | { allowlist: string[] };
  outsideSandbox?: true;
  approvals?: SignedApproval[];
}

/** The most write roots one {@link OperationRules} carries. */
export const OPERATION_RULES_MAX_WRITE_ROOTS = 64;
/** The most private hosts one {@link OperationRules} carries. */
export const OPERATION_RULES_MAX_PRIVATE_HOSTS = 256;
/** The most allowlist hosts one {@link OperationRules} carries. */
export const OPERATION_RULES_MAX_ALLOWLIST = 100;
/** The most signed approvals one {@link OperationRules} carries. */
export const OPERATION_RULES_MAX_APPROVALS = 32;

/**
 * Whether the rules' approvals fit a frame of `maxFrameBytes` (the connection's negotiated
 * capacity): their JSON takes at most half of it, leaving the rest to the operation. The kernel
 * refuses an operation whose approvals do not fit before sending it.
 */
export function operationRulesApprovalsFit(rules: OperationRules, maxFrameBytes: number): boolean {
  if (!rules.approvals?.length) return true;
  return new TextEncoder().encode(JSON.stringify(rules.approvals)).length <= maxFrameBytes / 2;
}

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
 * The owner's answer to one consent question on the machine: `on` (allowed), `off` (not allowed
 * yet: the machine asks on the next request) or `never` (refused without asking, until the owner
 * changes it on the machine).
 */
export type ConsentState = "on" | "off" | "never";

/**
 * The consent of a machine's owner for one connection, as the machine reports it (in the hello and
 * in a `consent` event). `epoch` names one consent file: random, made when the file is created
 * (a deleted file comes back with a new epoch). `revision` grows with every change within an
 * epoch, at most {@link MACHINE_CONSENT_MAX_REVISION}. `outsideSandbox`: whether approved calls
 * may run outside the sandbox. `hostServices`: whether trusted platform plugins may run programs
 * on the machine. `services`: the host services the owner approved, each bound to the digest of
 * its files (`deviceServiceFilesDigest`).
 */
export interface MachineConsent {
  epoch: string;
  revision: number;
  outsideSandbox: ConsentState;
  hostServices: ConsentState;
  services: { id: string; digest: string }[];
}

/** The largest {@link MachineConsent.revision}: the kernel stores it as a 32-bit integer. */
export const MACHINE_CONSENT_MAX_REVISION = 2 ** 31 - 1;

/** The shape of a {@link MachineConsent.epoch}: 1 to 64 characters of `A-Z a-z 0-9 _ -`. */
export const MACHINE_CONSENT_EPOCH_RE = /^[A-Za-z0-9_-]{1,64}$/;

/** The most approved services one {@link MachineConsent} lists. */
export const MACHINE_CONSENT_MAX_SERVICES = 256;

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

const PORT = /^[1-9][0-9]{0,4}$/;
const HOST_LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
/** A label some resolvers read as a hexadecimal part of an IPv4 address (`0xa9.0xfe.0xa9.0xfe`). */
const HEX_LABEL = /^0x[0-9a-f]*$/;
/** Cloud metadata host names: never a private host, like the metadata addresses they name. */
const METADATA_HOST_NAMES: readonly string[] = [
  "metadata",
  "metadata.google.internal",
  "metadata.goog",
  "instance-data",
  "instance-data.ec2.internal",
];
const SHA256_DIGEST = /^sha256:[0-9a-f]{64}$/;

function isRecord(v: unknown): v is Record<string, unknown> {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

/** A plain object of own data properties, each key in `allowed`; a frozen copy. */
function strictRecord(v: unknown, allowed: readonly string[], what: string) {
  if (!isRecord(v)) throw new TypeError(`${what} must be a plain object`);
  const out: Record<string, unknown> = {};
  for (const key of Reflect.ownKeys(v)) {
    if (typeof key !== "string" || !allowed.includes(key))
      throw new TypeError(`${what} has an unknown field ${String(key)}`);
    const d = Object.getOwnPropertyDescriptor(v, key);
    if (!d || !("value" in d)) throw new TypeError(`${what}.${key} must be a data property`);
    if (d.value !== undefined) out[key] = d.value;
  }
  return out;
}

/** A dense array of at most `max` entries, copied entry by entry (no accessor runs). */
function boundedArray(v: unknown, max: number, what: string): unknown[] {
  if (!Array.isArray(v)) throw new TypeError(`${what} must be an array`);
  const length: number = v.length;
  if (length > max) throw new TypeError(`${what} must have at most ${max} entries`);
  const out: unknown[] = [];
  for (let i = 0; i < length; i++) {
    const d = Object.getOwnPropertyDescriptor(v, i);
    if (!d || !("value" in d)) throw new TypeError(`${what}[${i}] must be an array entry`);
    out.push(d.value);
  }
  return out;
}

/** Whether `ip` is an IP literal the device rules never admit (metadata and link-local). */
function isMetadataLiteral(ip: string): boolean {
  try {
    const cls = classifyAddress(ip);
    return cls === "metadata" || cls === "link-local";
  } catch {
    return false;
  }
}

function isIpLiteral(ip: string): boolean {
  try {
    classifyAddress(ip);
    return true;
  } catch {
    return false;
  }
}

/**
 * The problems of a private host entry, empty when valid: a lowercase hostname (a single label
 * such as `nas` and internal domains such as `nas.local` are allowed), an IPv4 literal, an IPv6
 * literal (bracketed when it carries a port, never a zone), each optionally followed by `:port`
 * (1 to 65535). Metadata and link-local literals, known metadata host names and labels that spell
 * an IPv4 address in hexadecimal are refused.
 */
export function validatePrivateHost(h: string): string[] {
  if (typeof h !== "string" || h.length === 0) return ["host must be a non-empty string"];
  if (h.length > 261) return ["host must be at most 261 characters"];
  if (h !== canonicalHost(h)) return ["host must be lowercase"];
  let host = h;
  let port: string | undefined;
  if (h.startsWith("[")) {
    const end = h.indexOf("]");
    if (end < 0) return ["a bracketed IPv6 literal must end with ]"];
    host = h.slice(1, end);
    const rest = h.slice(end + 1);
    if (rest !== "") {
      if (!rest.startsWith(":")) return ["only :port may follow a bracketed IPv6 literal"];
      port = rest.slice(1);
    }
    if (!host.includes(":") || host.includes("%") || !isIpLiteral(host))
      return ["the bracketed host must be an IPv6 literal without a zone"];
  } else if ((h.match(/:/g) ?? []).length > 1) {
    if (h.includes("%") || !isIpLiteral(h)) return ["host must be an IPv6 literal without a zone"];
  } else {
    const colon = h.indexOf(":");
    if (colon >= 0) {
      host = h.slice(0, colon);
      port = h.slice(colon + 1);
    }
    if (host.length === 0 || host.length > 253) return ["host name must be 1 to 253 characters"];
    if (/^[0-9.]+$/.test(host)) {
      if (!isIpLiteral(host)) return ["host must be a dotted-quad IPv4 literal"];
    } else if (!host.split(".").every((label) => HOST_LABEL.test(label))) {
      return ["host must be a lowercase hostname, an IP literal or host:port (IDN as punycode)"];
    } else if (host.split(".").some((label) => HEX_LABEL.test(label))) {
      return ["host must not spell an IPv4 address in hexadecimal"];
    } else if (METADATA_HOST_NAMES.includes(host)) {
      return ["metadata host names are never admitted"];
    }
  }
  if (port !== undefined && (!PORT.test(port) || Number(port) > 65535))
    return ["port must be an integer from 1 to 65535"];
  if (isMetadataLiteral(host)) return ["metadata and link-local addresses are never admitted"];
  return [];
}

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
 * (`validateAllowHost`); `outsideSandbox` is `true` or absent; `approvals` absent or 1 to
 * {@link OPERATION_RULES_MAX_APPROVALS} well-shaped signed approvals (`parseSignedApproval`; the
 * machine verifies them). Unknown fields are refused.
 */
export function parseOperationRules(x: unknown): OperationRules {
  const o = strictRecord(
    x,
    ["writeRoots", "privateHosts", "publicNetwork", "outsideSandbox", "approvals"],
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
      return h;
    });
    publicNetwork = Object.freeze({ allowlist: Object.freeze(allowlist) as string[] });
  }
  if (o.outsideSandbox !== undefined && o.outsideSandbox !== true)
    throw new TypeError("outsideSandbox must be true or absent");
  if (Array.isArray(o.approvals) && o.approvals.length === 0)
    throw new TypeError("Omit approvals when there are no signed approvals");
  const approvals =
    o.approvals === undefined
      ? undefined
      : (Object.freeze(
          boundedArray(o.approvals, OPERATION_RULES_MAX_APPROVALS, "approvals").map((a, i) => {
            try {
              return parseSignedApproval(a);
            } catch (e) {
              throw e instanceof TypeError ? new TypeError(`approvals[${i}]: ${e.message}`) : e;
            }
          }),
        ) as SignedApproval[]);
  return Object.freeze({
    writeRoots,
    privateHosts,
    publicNetwork,
    ...(o.outsideSandbox === true && { outsideSandbox: true as const }),
    ...(approvals !== undefined && { approvals }),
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

const CONSENT_STATES: readonly string[] = ["on", "off", "never"];

function consentState(v: unknown, what: string): ConsentState {
  if (typeof v !== "string" || !CONSENT_STATES.includes(v))
    throw new TypeError(`${what} must be on, off or never`);
  return v as ConsentState;
}

/**
 * Strictly parses a {@link MachineConsent} and returns a frozen copy; throws a `TypeError` naming
 * the field. `epoch` matches {@link MACHINE_CONSENT_EPOCH_RE}; `revision` is an integer from 0 to
 * {@link MACHINE_CONSENT_MAX_REVISION}; `services` at most
 * {@link MACHINE_CONSENT_MAX_SERVICES} entries with distinct service ids (`DEVICE_SERVICE_ID_RE`)
 * and `sha256:<hex>` digests. Unknown fields are refused.
 */
export function parseMachineConsent(x: unknown): MachineConsent {
  const o = strictRecord(
    x,
    ["epoch", "revision", "outsideSandbox", "hostServices", "services"],
    "consent",
  );
  if (typeof o.epoch !== "string" || !MACHINE_CONSENT_EPOCH_RE.test(o.epoch))
    throw new TypeError("consent.epoch must be 1 to 64 characters of A-Z a-z 0-9 _ -");
  const revision = o.revision;
  if (typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 0)
    throw new TypeError("consent.revision must be a non-negative safe integer");
  if (revision > MACHINE_CONSENT_MAX_REVISION)
    throw new TypeError(`consent.revision must be at most ${MACHINE_CONSENT_MAX_REVISION}`);
  const seen = new Set<string>();
  const services = boundedArray(o.services, MACHINE_CONSENT_MAX_SERVICES, "consent.services").map(
    (s, i) => {
      const what = `consent.services[${i}]`;
      const e = strictRecord(s, ["id", "digest"], what);
      if (typeof e.id !== "string" || !DEVICE_SERVICE_ID_RE.test(e.id))
        throw new TypeError(`${what}.id must be a service id (<extension>.<name>)`);
      if (seen.has(e.id)) throw new TypeError(`${what}.id repeats ${e.id}`);
      seen.add(e.id);
      if (typeof e.digest !== "string" || !SHA256_DIGEST.test(e.digest))
        throw new TypeError(`${what}.digest must be sha256:<64 lowercase hex digits>`);
      return Object.freeze({ id: e.id, digest: e.digest });
    },
  );
  return Object.freeze({
    epoch: o.epoch,
    revision,
    outsideSandbox: consentState(o.outsideSandbox, "consent.outsideSandbox"),
    hostServices: consentState(o.hostServices, "consent.hostServices"),
    services: Object.freeze(services) as MachineConsent["services"],
  });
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
