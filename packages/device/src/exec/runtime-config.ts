/**
 * The sandbox runtime's configuration for one operation of a device with an owner (device model
 * simplification design, §5.2 and §6.1 "Sandbox runtime", "Network", "Listening"): built from the
 * kernel's operation rules inside the machine's fixed rules. Shared by the macOS (Seatbelt) and the
 * Linux (bubblewrap) backends.
 *
 * - Reads: the whole machine except the deny list (`filesystem.denyRead`).
 * - Writes: the effective write roots, the connection's own temporary directory (and, when the
 *   backend gives one, the device's sandbox home); never the protected paths, and never the
 *   pattern rules that apply in any directory (`.git/hooks`, `.git/config`, shell startup files
 *   inside a root: {@link mandatoryDenyPatterns}).
 * - Network: the public internet open; loopback direct (`NO_PROXY`, {@link sandboxShellPrefix});
 *   a private address only through the operation's proxy and only for a host in
 *   `rules.privateHosts` ({@link PRIVATE_HOST_GUARD_SOURCE}); metadata never; unix sockets
 *   closed; listening allowed, with `HOST=127.0.0.1` ({@link sandboxEnv}).
 */

import { chmod, lstat, mkdir } from "node:fs/promises";
import { isIP } from "node:net";
import { join } from "node:path";
import type { SandboxRuntimeConfig } from "@anthropic-ai/sandbox-runtime";
import {
  DEVICE_METADATA_CIDRS,
  DEVICE_PRIVATE_CIDRS,
  EXEC_NETWORK_REPORT_MAX,
  type ExecNetworkReport,
  type OperationRules,
  SANDBOX_FAKE_IP_DNS,
  SANDBOX_GIT_DENIED_INTERNALS,
  SANDBOX_MANDATORY_WRITE_DENIES,
  SandboxScopeDeniedError,
  validatePrivateHost,
} from "@capybara-hq/plugin-sdk";
import { coveredBy, type FixedRules, resolveMachinePath } from "../rules/fixed.js";
import { effectiveWriteRoots } from "../rules/write-roots.js";

/** A device id used as one path component: never empty, `.`, `..` or containing a separator. */
function checkedDeviceId(deviceId: string): string {
  if (!deviceId || deviceId === "." || deviceId === ".." || /[/\\\0]/.test(deviceId))
    throw new SandboxScopeDeniedError(
      `Invalid device id ${JSON.stringify(deviceId)}; remove that connection directory`,
    );
  return deviceId;
}

/**
 * The name of a connection's private temporary directory in the user's temporary directory
 * (`capybara-op-<deviceId>`): the TMPDIR of every sandboxed command of that connection.
 */
export function privateTempParentName(deviceId: string): string {
  return `capybara-op-${checkedDeviceId(deviceId)}`;
}

/**
 * The connection's private temporary directory in `base` ({@link privateTempParentName}), ready
 * for use: created private (0700) when missing; an existing one must be a directory of this user,
 * never a link, and is narrowed back to 0700 when its mode is wider. Anything else is refused: a
 * directory another process controls could redirect or expose every temporary file of this
 * connection. A directory on the deny list (in any spelling a link gives it) is refused before
 * anything is created.
 */
export async function privateTempParent(
  base: string,
  deviceId: string,
  denied: readonly string[],
): Promise<string> {
  const parent = join(base, privateTempParentName(deviceId));
  // every denied path in its given and its resolved form (a link names the same place)
  const forms = denied.flatMap((d) => {
    try {
      return [d, resolveMachinePath(d)];
    } catch {
      return [d];
    }
  });
  const real = resolveMachinePath(parent);
  if ([parent, real].some((p) => coveredBy(p, forms) || forms.some((d) => coveredBy(d, [p]))))
    throw new SandboxScopeDeniedError(
      `The device's private temporary directory ${parent} is, or contains, a denied path`,
    );
  try {
    await mkdir(parent, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const refuse = (why: string) =>
    new SandboxScopeDeniedError(
      `The device's private temporary directory ${parent} ${why}; remove it and run the command again`,
    );
  let info = await lstat(parent);
  if (info.isSymbolicLink()) throw refuse("is a symbolic link");
  if (!info.isDirectory()) throw refuse("is not a directory");
  if (process.getuid && info.uid !== process.getuid()) throw refuse("is not owned by this user");
  if ((info.mode & 0o777) !== 0o700) {
    await chmod(parent, 0o700);
    info = await lstat(parent);
    if (info.isSymbolicLink() || !info.isDirectory() || (info.mode & 0o777) !== 0o700)
      throw refuse("cannot be made private (0700)");
  }
  return parent;
}

/**
 * The destinations a sandboxed client reaches directly, never through the proxy: loopback only.
 * The runtime's own list also names the private ranges and link-local, which would keep an
 * approved private host away from the proxy that admits it.
 */
export const SANDBOX_NO_PROXY = "localhost,127.0.0.0/8,::1";

/** The address dev servers bind by default inside the sandbox (Seatbelt cannot limit a bind). */
export const SANDBOX_HOST = "127.0.0.1";

/** A sandboxed command's environment: `base` with `HOST=127.0.0.1`. */
export function sandboxEnv<T extends Record<string, string | undefined>>(
  base: T,
): T & { HOST: string } {
  return { ...base, HOST: SANDBOX_HOST };
}

/**
 * Shell text run inside the sandbox before the command: the runtime's wrapper sets its own
 * `NO_PROXY` (with the private ranges) and `TMPDIR` after the outer environment, so ours are set
 * here, after it. `tmp` is the connection's temporary directory.
 */
export function sandboxShellPrefix(tmp: string | undefined): string {
  const q = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;
  const temp = tmp ? ` TMPDIR=${q(tmp)} TMP=${q(tmp)} TEMP=${q(tmp)}` : "";
  return `export NO_PROXY=${SANDBOX_NO_PROXY} no_proxy=${SANDBOX_NO_PROXY} HOST=${SANDBOX_HOST}${temp}; `;
}

/** `name` as a glob matching it in any case (`.zshrc` → `.[zZ][sS][hH][rR][cC]`). */
const anyCase = (name: string) =>
  name.replace(/[a-z]/gi, (c) => `[${c.toLowerCase()}${c.toUpperCase()}]`);

/**
 * Sandbox-runtime write-deny globs for one write root (or, with "", anywhere), from the shared
 * SDK policy: every `SANDBOX_MANDATORY_WRITE_DENIES` entry at the root, at any depth and beneath;
 * every `SANDBOX_GIT_DENIED_INTERNALS` entry at any depth below a `.git` (submodule and worktree
 * gitdirs included). Each pattern comes twice: as written, so the runtime can name the literal
 * ancestors it keeps from moving (a write root's own `.git` and `.config` stay in place, so no
 * directory with a planted hook is moved in under the protected name), and in any case (a
 * case-insensitive file system creates `.ZSHRC` as `.zshrc`). A deeper repository's `.git` can
 * still be moved away (a glob names no ancestor below the root).
 */
export function mandatoryDenyPatterns(root: string): string[] {
  const forms = (fold: (name: string) => string) => {
    const anywhere = (name: string) => [
      ...(root ? [`${root}/${name}`, `${root}/${name}/**`] : []),
      `${root}/**/${name}`,
      `${root}/**/${name}/**`,
    ];
    const git = fold(".git");
    return [
      ...SANDBOX_MANDATORY_WRITE_DENIES.flatMap((entry) => anywhere(entry.map(fold).join("/"))),
      ...SANDBOX_GIT_DENIED_INTERNALS.flatMap((internal) => {
        const name = internal.split("/").map(fold).join("/");
        return [
          ...anywhere(`${git}/${name}`),
          `${root}/**/${git}/**/${name}`,
          `${root}/**/${git}/**/${name}/**`,
          ...(root ? [`${root}/${git}/**/${name}`, `${root}/${git}/**/${name}/**`] : []),
        ];
      }),
    ];
  };
  return [...new Set([...forms((name) => name), ...forms(anyCase)])];
}

/**
 * Paths sandbox-runtime makes writable without being asked (its shared temporary directory and two
 * home convenience directories): shared by every connection, so denied.
 */
export function runtimeDefaultWritePaths(home: string): string[] {
  return [
    "/tmp/claude",
    "/private/tmp/claude",
    join(home, ".npm/_logs"),
    join(home, ".claude/debug"),
  ];
}

/** The Mach service a sandboxed macOS command looks up for TLS trust (LibreSSL's fallback). */
const MAC_TLS_TRUST_SERVICES: readonly string[] = Object.freeze(["com.apple.TrustEvaluationAgent"]);

/** Where an operation's own writable places are, besides its write roots (trusted construction). */
export interface RuntimePlace {
  /** The connection's private temporary directory ({@link privateTempParent}). */
  tempDir: string;
  /** The device's sandbox home (HOME of the command), when the backend gives one. */
  sandboxHome?: string;
  /**
   * A device service's own write roots (its state directory, the workspace downloads), built by
   * the service launcher inside this program's service directories: writable without the write
   * root refusals, which would refuse anything inside this program's state.
   */
  serviceWrite?: readonly string[];
}

/**
 * The sandbox runtime's configuration for one operation: see the module comment. The private-host
 * decision is not part of it (a function cannot cross into the worker process): the worker builds
 * it from {@link privateHostSpec} with {@link PRIVATE_HOST_GUARD_SOURCE} and sets it as
 * `network.allowResolved`. Refused write roots are left out (the caller reports them).
 */
export function runtimeConfig(
  rules: OperationRules,
  f: FixedRules,
  place: RuntimePlace,
): SandboxRuntimeConfig {
  const { roots } = effectiveWriteRoots(rules, f);
  const writable = [
    place.tempDir,
    ...(place.sandboxHome ? [place.sandboxHome] : []),
    ...(place.serviceWrite ?? []),
    ...roots,
  ];
  return {
    filesystem: {
      denyRead: [...f.denyRead],
      allowWrite: writable,
      denyWrite: [
        ...f.protectedWrite,
        ...runtimeDefaultWritePaths(f.home),
        ...writable.flatMap(mandatoryDenyPatterns),
      ],
    },
    network: {
      allowedDomains: rules.publicNetwork === "open" ? [] : [...rules.publicNetwork.allowlist],
      deniedDomains: [],
      // metadata first: the guard never admits it, and the predicate refuses it again
      deniedResolvedAddresses: [...DEVICE_METADATA_CIDRS, ...DEVICE_PRIVATE_CIDRS],
      resolvedAddressStrict: true,
      fakeIpDoh: { ...SANDBOX_FAKE_IP_DNS, endpoints: [...SANDBOX_FAKE_IP_DNS.endpoints] },
      allowLocalBinding: true,
      allowUnixSockets: [],
      allowMachLookup: [...MAC_TLS_TRUST_SERVICES],
    },
  } as SandboxRuntimeConfig;
}

/** Whether the runtime's ask callback admits every host the address rules admit (open network). */
export const askAllFor = (rules: OperationRules) => rules.publicNetwork === "open";

/** One `privateHosts` entry as the worker's predicate matches it. */
export interface PrivateHostEntry {
  /** A host name (lowercase, no trailing dot): matched against the name the client asked for. */
  name?: string;
  /** An IP literal: matched against the resolved address, whatever name led there. */
  ip?: string;
  port?: number;
}

/** The data the worker builds its private-host predicate from ({@link PRIVATE_HOST_GUARD_SOURCE}). */
export interface PrivateHostSpec {
  metadata: string[];
  private: string[];
  hosts: PrivateHostEntry[];
}

/** One `privateHosts` entry (already valid: `validatePrivateHost`) as a {@link PrivateHostEntry}. */
export function parsePrivateHost(entry: string): PrivateHostEntry {
  let host = entry;
  let port: string | undefined;
  if (entry.startsWith("[")) {
    const end = entry.indexOf("]");
    host = entry.slice(1, end);
    if (entry.length > end + 1) port = entry.slice(end + 2);
  } else if ((entry.match(/:/g) ?? []).length === 1) {
    [host, port] = entry.split(":") as [string, string];
  }
  const p = port === undefined ? {} : { port: Number(port) };
  return isIP(host) ? { ip: host, ...p } : { name: host.toLowerCase().replace(/\.$/, ""), ...p };
}

/** The predicate data for `privateHosts` (invalid entries are left out: they admit nothing). */
export function privateHostSpec(privateHosts: readonly string[]): PrivateHostSpec {
  return {
    metadata: [...DEVICE_METADATA_CIDRS],
    private: [...DEVICE_PRIVATE_CIDRS],
    hosts: privateHosts.filter((h) => validatePrivateHost(h).length === 0).map(parsePrivateHost),
  };
}

/**
 * The private-host predicate as JavaScript source, for the worker (which cannot import this
 * module): an expression evaluating to `(spec, net, record) => (hostname, address, port) =>
 * boolean`, given a {@link PrivateHostSpec}, `node:net` and `record(list, "host:port")`.
 *
 * In order: an unparsable or metadata address is refused and never recorded; loopback is admitted
 * (open, like a direct connection); an address outside the private ranges is refused (the guard
 * refused it for another reason: this host's public address, multicast, …); a private address is
 * admitted when an entry matches it (the name the client asked for, or the address for an IP
 * entry, and the port when the entry names one) and recorded as `privateAccess`, otherwise refused
 * and recorded as `asks`.
 */
export const PRIVATE_HOST_GUARD_SOURCE = `((spec,net,record)=>{
const fam=a=>net.isIP(a)===6?'ipv6':'ipv4';
const set=list=>{const b=new net.BlockList();for(const c of list){const i=c.lastIndexOf('/');if(i<0)b.addAddress(c,fam(c));else b.addSubnet(c.slice(0,i),Number(c.slice(i+1)),fam(c.slice(0,i)));}return b;};
const has=(b,a)=>{try{return b.check(a,fam(a));}catch{return false;}};
const metadata=set(spec.metadata),priv=set(spec.private),loop=set(['127.0.0.0/8','::1','::ffff:127.0.0.0/104']);
const hosts=spec.hosts.map(h=>({name:h.name,port:h.port,ips:h.ip?set([h.ip]):undefined}));
return (hostname,address,port)=>{
if(typeof address!=='string'||!net.isIP(address)||has(metadata,address))return false;
if(has(loop,address))return true;
if(!has(priv,address))return false;
const n=String(hostname).toLowerCase().replace(/^\\[(.*)\\]$/,'$1').replace(/\\.$/,'');const p=Number(port);
const ok=hosts.some(h=>(h.port===undefined||h.port===p)&&(h.name!==undefined?h.name===n:has(h.ips,address)));
record(ok?'privateAccess':'asks',(n.includes(':')?'['+n+']':n)+':'+p);
return ok;};})`;

/**
 * The operation's network report from what the worker recorded: each list deduplicated, entries
 * that are no valid private host left out (metadata names among them), at most
 * `EXEC_NETWORK_REPORT_MAX` each. Undefined when both are empty.
 */
export function networkReport(recorded: unknown): ExecNetworkReport | undefined {
  const list = (v: unknown) =>
    [
      ...new Set(
        (Array.isArray(v) ? v : []).filter(
          (h): h is string => typeof h === "string" && validatePrivateHost(h).length === 0,
        ),
      ),
    ].slice(0, EXEC_NETWORK_REPORT_MAX);
  const r = (recorded ?? {}) as { asks?: unknown; privateAccess?: unknown };
  const report = { asks: list(r.asks), privateAccess: list(r.privateAccess) };
  return report.asks.length || report.privateAccess.length ? report : undefined;
}
