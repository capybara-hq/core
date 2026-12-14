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

import type { Dirent } from "node:fs";
import { lstatSync, readFileSync } from "node:fs";
import { chmod, lstat, mkdir, readdir, rmdir } from "node:fs/promises";
import { isIP } from "node:net";
import { basename, join, resolve } from "node:path";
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
import { isDeviceAddress } from "./local-address.js";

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

/** Whether a deny pattern below `root` is a glob there (the root itself is a name on disk). */
const globBelow = (root: string, pattern: string) => /[*?[\]]/.test(pattern.slice(root.length));

/**
 * {@link mandatoryDenyPatterns} for every root of `writable` as Seatbelt gets them (macOS): the
 * glob forms once, unanchored (`mandatoryDenyPatterns("")`: a `**` from `/`, matching in every
 * root alike), and per root only the literal forms as written, which pin the root's own protected
 * names and its ancestors against moves exactly as before. Inside a root the unanchored globs deny
 * exactly what the root-anchored copies denied; outside the write roots nothing is writable
 * anyway, so they only widen a deny. The profile no longer grows by about 540 regexes per write
 * root: Seatbelt compiles the profile on every command, and with four write roots that
 * compilation was most of a sandboxed command's time.
 */
export function seatbeltMandatoryDenyPatterns(writable: readonly string[]): string[] {
  return [
    ...new Set([
      ...writable.flatMap((root) =>
        mandatoryDenyPatterns(root).filter(
          (p) => !globBelow(root, p) && p.slice(root.length + 1).includes("/"),
        ),
      ),
      ...mandatoryDenyPatterns(""),
    ]),
  ];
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

/** One raw Seatbelt write rule of the patched runtime (`filesystem.writeRegexRules`, macOS). */
export interface SeatbeltWriteRule {
  action: "allow" | "deny";
  operations: ("file-write*" | "file-write-create" | "file-write-unlink")[];
  regex: string;
  /** Only vnodes of this type (the patched runtime's `vnodeType`). */
  vnodeType?: "DIRECTORY" | "SYMLINK";
}

/** Every write operation by name: Seatbelt lets a specific allow win over a later wildcard deny. */
const ALL_WRITES: SeatbeltWriteRule["operations"] = [
  "file-write*",
  "file-write-create",
  "file-write-unlink",
];

const regexEscape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** `name` in any case, as a regex (letters only; `name` holds no regex syntax but `/`). */
const anyCaseRegex = (name: string) =>
  name.replace(/[a-z]/gi, (c) => `[${c.toLowerCase()}${c.toUpperCase()}]`);

/**
 * Seatbelt write rules (macOS) for the repository attacks the deny globs cannot express, in this
 * order (later rules decide). Seatbelt checks a rename only at the moved node's own two paths, so
 * each place git trusts is guarded at its own node.
 *
 * 1. The `.git` node itself, anywhere, in any case: never created, written, removed or renamed (to
 *    or from). No `gitdir:` file is planted or rewritten, no repository's `.git` is moved away to
 *    plant a hook and moved back, no prepared directory is moved in under the name. A directory
 *    named `<x>.git` (a bare repository) is never created, removed or renamed either. Writes
 *    beneath an existing `.git` stay as the globs allow (commit, checkout); `git init`, `git
 *    clone`, `git worktree add` and a submodule's first checkout are refused with it.
 * 2. In a bare repository `<x>.git` (and `.git`): its `config`, `config.worktree`, `commondir`,
 *    `gitdir`, `hooks` (with what lies beneath) and `info/attributes` are never created, written,
 *    removed or renamed.
 * 3. A file named `HEAD` (any case), anywhere: with `objects/` and `refs/` it would make a
 *    bare-repository lookalike whose configuration git honours. Then, inside each of `writable`
 *    only, git's own `HEAD` files are allowed again: `.git/HEAD`, `logs/HEAD`,
 *    `refs/remotes/<remote>/HEAD`, its `logs/` twin and `sequencer/head`, in `.git` and in the
 *    gitdirs under `.git/modules` and `.git/worktrees`. (Moving `.git/HEAD` away stays possible:
 *    git replaces it by renaming `HEAD.lock` over it, which Seatbelt checks as an unlink of
 *    `HEAD`; without it the repository is only unusable, nothing runs.)
 * 4. Moving or removing a directory that holds one of those `HEAD` files (`logs`, `refs`,
 *    `refs/remotes/<remote>`, `sequencer`, the gitdirs under `modules` and `worktrees`, and what
 *    leads to them): moved out of `.git`, it would be a lookalike whose `config` is no longer
 *    protected. Git cannot remove `.git/sequencer` after a cherry-pick range; the worker removes it
 *    when empty once the command ended ({@link emptyGitSequencers}).
 * 5. Nothing new under `.git/modules` or `.git/worktrees` becomes a gitdir: no directory is created
 *    or moved in there (a prepared gitdir whose `config` git would run on the next `git submodule
 *    update`), except git's own below an existing gitdir (`objects`, `refs`, `logs`, `rebase-*`,
 *    `sequencer`, `lfs`, `rr-cache`, with what lies beneath them); `.git/modules` and
 *    `.git/worktrees` themselves (any case) are never created, removed or moved, so no prepared
 *    tree comes in whole where none exists yet; no symbolic link is created anywhere in a `.git`.
 *    No `info` directory of a gitdir is created, removed or moved (it holds `info/attributes`).
 *    Below a submodule's or worktree's gitdir, git's `rebase-merge`, `rebase-apply` and
 *    `rr-cache` may be removed again (a rebase there completes), and no `HEAD` is ever made in
 *    them, so moving one out carries no repository.
 */
export function gitWriteRules(writable: readonly string[], anyCase = true): SeatbeltWriteRule[] {
  // macOS: in any case (its file systems ignore case); Linux: as written on a root that keeps case
  const ci = anyCase ? anyCaseRegex : (name: string) => name;
  const DOT_GIT = `\\.${ci("git")}`;
  const head =
    "(HEAD|logs/HEAD|refs/remotes/[^/]+/HEAD|logs/refs/remotes/[^/]+/HEAD|sequencer/head)";
  const gitdirs = `${DOT_GIT}(/(modules|worktrees)/.+)?`;
  // `modules` and `worktrees` in any case: on a case-insensitive file system `.git/MODULES` is
  // `.git/modules` to git
  const nested = `${DOT_GIT}/(${ci("modules")}|${ci("worktrees")})`;
  const carriers = ci(
    "(logs|logs/refs|logs/refs/remotes|logs/refs/remotes/[^/]+|refs|refs/remotes|refs/remotes/[^/]+|sequencer|modules|modules/.+|worktrees|worktrees/.+)",
  );
  // A directory git makes below an existing gitdir. A gitdir planted inside one (say
  // `modules/lib/objects/x` with a HEAD) is inert: none of these is ever moved out of `.git`
  // (rule 4), no submodule is named that way without a change to the protected `.gitmodules`, and
  // its `config` stays unwritable under the globs.
  const internals = "(objects|refs|logs|rebase-merge|rebase-apply|sequencer|lfs|rr-cache)";
  // git's transient state of a rebase, removed when it ends; never holds a HEAD
  const transient = "(rebase-merge|rebase-apply|rr-cache)";
  const bareTrusted = `(${ci("config")}|${ci("config")}\\.${ci("worktree")}|${ci("commondir")}|${ci("gitdir")}|${ci("hooks")}(/.*)?|${ci("info")}/${ci("attributes")})`;
  return [
    { action: "deny", operations: ALL_WRITES, regex: `^(/.*)?/${DOT_GIT}$` },
    {
      action: "deny",
      operations: ALL_WRITES,
      regex: `^(/.*)?/[^/]*${DOT_GIT}$`,
      vnodeType: "DIRECTORY",
    },
    {
      action: "deny",
      operations: ALL_WRITES,
      regex: `^(/.*)?/[^/]*${DOT_GIT}/${bareTrusted}$`,
    },
    { action: "deny", operations: ALL_WRITES, regex: `^(/.*)?/${ci("HEAD")}$` },
    ...writable.map(
      (root): SeatbeltWriteRule => ({
        action: "allow",
        operations: ALL_WRITES,
        regex: `^${regexEscape(root)}(/.*)?/${gitdirs}/${head}$`,
      }),
    ),
    {
      action: "deny",
      operations: ["file-write-unlink"],
      regex: `^(/.*)?/${DOT_GIT}/${carriers}$`,
      vnodeType: "DIRECTORY",
    },
    {
      action: "deny",
      operations: ALL_WRITES,
      regex: `^(/.*)?/${nested}/.+$`,
      vnodeType: "DIRECTORY",
    },
    {
      action: "allow",
      // creation only: a directory of these is never removed or moved out (rule 4)
      operations: ["file-write-create"],
      regex: `^(/.*)?/${nested}/.+/${internals}(/.*)?$`,
      vnodeType: "DIRECTORY",
    },
    {
      action: "allow",
      operations: ALL_WRITES,
      regex: `^(/.*)?/${nested}/.+/${transient}(/.*)?$`,
      vnodeType: "DIRECTORY",
    },
    {
      action: "deny",
      operations: ALL_WRITES,
      regex: `^(/.*)?/${nested}/.+/${ci(transient)}/(.*/)?${ci("HEAD")}$`,
    },
    {
      action: "deny",
      operations: ALL_WRITES,
      regex: `^(/.*)?/${nested}$`,
      vnodeType: "DIRECTORY",
    },
    {
      action: "deny",
      operations: ALL_WRITES,
      regex: `^(/.*)?/[^/]*${gitdirs}/${ci("info")}$`,
      vnodeType: "DIRECTORY",
    },
    {
      action: "deny",
      operations: ALL_WRITES,
      regex: `^(/.*)?/${DOT_GIT}/.+$`,
      vnodeType: "SYMLINK",
    },
  ];
}

/**
 * Removes the empty `sequencer` directories of the repositories at `roots` (their `.git` and the
 * gitdirs under `.git/modules` and `.git/worktrees`), which the sandbox keeps git from removing
 * ({@link gitWriteRules}). A directory that is not empty, missing or a link is left alone. Run
 * by the trusted process after a sandboxed command ended.
 */
export async function emptyGitSequencers(roots: readonly string[]): Promise<void> {
  const visit = async (gitdir: string, depth: number) => {
    await rmdir(join(gitdir, "sequencer")).catch(() => {});
    if (depth > 6) return;
    for (const sub of ["modules", "worktrees"]) {
      let entries: Dirent[];
      try {
        entries = await readdir(join(gitdir, sub), { withFileTypes: true });
      } catch {
        continue;
      }
      for (const e of entries.slice(0, 500))
        if (e.isDirectory()) await visit(join(gitdir, sub, e.name), depth + 1);
    }
  };
  for (const root of roots) {
    const git = join(root, ".git");
    const info = await lstat(git).catch(() => undefined);
    if (info?.isDirectory()) await visit(git, 0);
  }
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
/**
 * The write rules of a sandboxed operation over `writable`: the write denies (literal paths, each
 * with what lies beneath it, and the protected-name globs) and the ordered git rules. One source
 * for both platforms: macOS hands them to Seatbelt ({@link runtimeConfig}); Linux evaluates them
 * on what a command wrote to its overlay before anything reaches the machine (`write-vetting.ts`).
 * `anyCase`: the git names in any case (macOS, and a Linux root that ignores case).
 */
export function writeRuleParts(
  writable: readonly string[],
  f: FixedRules,
  anyCase = true,
  seatbelt = false,
): { denyWrite: string[]; writeRegexRules: SeatbeltWriteRule[] } {
  const separate = writable.flatMap(separateGitdirs);
  return {
    denyWrite: [
      ...f.protectedWrite,
      ...runtimeDefaultWritePaths(f.home),
      // Seatbelt: the protected-name globs once for every root (the same denies, a far smaller
      // profile); the overlay vetting keeps them per root
      ...(seatbelt
        ? seatbeltMandatoryDenyPatterns(writable)
        : writable.flatMap((root) => mandatoryDenyPatterns(root))),
      ...separate.flatMap((g) => GITDIR_TRUSTED.map((name) => join(g, name))),
    ],
    writeRegexRules: [
      ...gitWriteRules(writable, anyCase),
      // the separate gitdir node itself is never created, removed or renamed
      ...separate.map(
        (g): SeatbeltWriteRule => ({
          action: "deny",
          operations: ALL_WRITES,
          regex: `^${regexEscape(g)}$`,
        }),
      ),
    ],
  };
}

/** What git trusts in a gitdir: never writable in a gitdir the name rules do not cover. */
const GITDIR_TRUSTED: readonly string[] = Object.freeze([
  "config",
  "config.worktree",
  "commondir",
  "gitdir",
  "hooks",
  "info/attributes",
]);

/** Whether a directory's name is one the git name rules cover (`.git`, `<x>.git`, any case). */
const coveredGitName = (dir: string) => /\.git$/i.test(basename(dir));

/** The first line of a small regular file (a `.git` file, `commondir`), or undefined. */
function firstLine(path: string): string | undefined {
  try {
    const st = lstatSync(path);
    if (!st.isFile() || st.size > 64 * 1024) return undefined;
    return readFileSync(path, "utf8").split(/\r?\n/, 1)[0]?.trim();
  } catch {
    return undefined;
  }
}

/**
 * The gitdirs of the repository at `root` that the git name rules do not protect: the target of a
 * top-level `.git` file (`gitdir: <path>`, relative to the root) and that gitdir's common
 * directory (its `commondir`, relative to the gitdir), when their names are not `.git` or
 * `<x>.git`. git trusts their `config`, hooks and the rest as it does a `.git` directory's, so
 * they get the same protections (and the bare-repository ones). Read when the rules are built.
 */
export function separateGitdirs(root: string): string[] {
  const out: string[] = [];
  const line = firstLine(join(root, ".git"));
  const m = line === undefined ? null : /^gitdir:\s*(.+)$/.exec(line);
  if (!m) return out;
  const gitdir = resolve(root, m[1] as string);
  const common = firstLine(join(gitdir, "commondir"));
  for (const dir of [gitdir, ...(common ? [resolve(gitdir, common)] : [])]) {
    let real: string;
    try {
      real = resolveMachinePath(dir);
    } catch {
      continue;
    }
    if (!coveredGitName(real) && !out.includes(real)) out.push(real);
  }
  return out;
}

export function runtimeConfig(
  rules: OperationRules,
  f: FixedRules,
  place: RuntimePlace,
  platform: NodeJS.Platform = process.platform,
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
      ...writeRuleParts(writable, f, true, platform === "darwin"),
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
  /** Host names never reported (the cloud metadata names `validatePrivateHost` refuses). */
  unreportable: string[];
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
    unreportable: [
      "metadata",
      "metadata.google.internal",
      "metadata.goog",
      "instance-data",
      "instance-data.ec2.internal",
    ],
  };
}

/**
 * The private-host predicate as JavaScript source, for the worker (which cannot import this
 * module): an expression evaluating to `(spec, net, record, interfaces) => (hostname, address, port) =>
 * boolean`, given a {@link PrivateHostSpec}, `node:net`, `record(list, "host:port")` and a
 * function that returns the device interface addresses at decision time.
 *
 * In order: an unparsable or metadata address is refused and never recorded; loopback is admitted
 * (open, like a direct connection); an address outside the private ranges is refused (the guard
 * refused it for another reason: this host's public address, multicast, …); a private address is
 * never admitted or reported when assigned to this device. Other private addresses are admitted
 * when an entry matches the requested name or IP and the specified port, if any. They are
 * recorded as `privateAccess` on success. Otherwise the request is refused
 * and recorded as `asks`. Only a `host:port` that could be a private host entry is recorded (a
 * lowercase host name of valid labels, none spelling hexadecimal, not a metadata name, or an IP
 * literal; a port from 1 to 65535), so names a command makes up cannot fill the bounded lists
 * before a real access is recorded. The device checks each entry again (`networkReport`).
 */
export const PRIVATE_HOST_GUARD_SOURCE = `((spec,net,record,interfaces)=>{
const isDeviceAddress=${isDeviceAddress.toString()};
const fam=a=>net.isIP(a)===6?'ipv6':'ipv4';
const set=list=>{const b=new net.BlockList();for(const c of list){const i=c.lastIndexOf('/');if(i<0)b.addAddress(c,fam(c));else b.addSubnet(c.slice(0,i),Number(c.slice(i+1)),fam(c.slice(0,i)));}return b;};
const has=(b,a)=>{try{return b.check(a,fam(a));}catch{return false;}};
const metadata=set(spec.metadata),priv=set(spec.private),loop=set(['127.0.0.0/8','::1','::ffff:127.0.0.0/104']);
const hosts=spec.hosts.map(h=>({name:h.name,port:h.port,ips:h.ip?set([h.ip]):undefined}));
const label=/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
const reportable=(n,p)=>{if(!Number.isInteger(p)||p<1||p>65535)return false;if(net.isIP(n))return !n.includes('%');if(n.length===0||n.length>253||/^[0-9.]+$/.test(n)||spec.unreportable.includes(n))return false;const parts=n.split('.');return parts.every(l=>label.test(l)&&!/^0x[0-9a-f]*$/.test(l));};
return (hostname,address,port)=>{
if(typeof address!=='string'||!net.isIP(address)||has(metadata,address))return false;
if(has(loop,address))return true;
if(!has(priv,address)||isDeviceAddress(net,address,interfaces()))return false;
const n=String(hostname).toLowerCase().replace(/^\\[(.*)\\]$/,'$1').replace(/\\.$/,'');const p=Number(port);
const ok=hosts.some(h=>(h.port===undefined||h.port===p)&&(h.name!==undefined?h.name===n:has(h.ips,address)));
if(reportable(n,p))record(ok?'privateAccess':'asks',(n.includes(':')?'['+n+']':n)+':'+p);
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
