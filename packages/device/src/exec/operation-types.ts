import { createHash } from "node:crypto";
import { lstatSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import {
  DEVICE_DEFAULT_STATE_PATH,
  type SandboxLimits,
  type SandboxOperationScope,
  type SandboxRoots,
  SandboxScopeDeniedError,
  sandboxRuntimeDirectoryOf,
  validateAllowHost,
} from "@capybara-hq/plugin-sdk";
import type {
  DeviceExecGrants,
  DeviceNetworkMode,
  DeviceProjectReach,
  DeviceProjectRefusal,
} from "@capybara-hq/plugin-sdk/device-protocol";
import { machineDirOfConnection, scanConnections } from "../connections.js";
import { covers, deniedSecretPaths, effectiveEgress } from "../policy.js";
import { defaultWorkDir, policyPath, readPolicyFile } from "../state.js";
import { fsNameBytes, fsNameString, homeFsName } from "./fs-names.js";
import {
  linuxMountReexposures,
  type MountReexposures,
  machineReachMountRefusal,
} from "./linux-mountinfo.js";
import { macUserTempDir, osRoots } from "./shared.js";

/**
 * The owner ceiling as this program enforces it: the fields of the protocol's
 * `DeviceOwnerCeiling` (the device sandbox for every profile) plus the local facts the
 * intersection needs (roots, project reach, denied read roots, preparation roots).
 */
export interface DeviceOwnerCeiling {
  readonly revision: string;
  /** Whether a call may be granted escalation outside the sandbox (device + environment). */
  readonly outsideSandbox: boolean;
  /** The sandbox network: the open public internet or the {@link allowedDomains} allowlist. */
  readonly network: DeviceNetworkMode;
  readonly allowedDomains: readonly string[];
  readonly roots: Readonly<SandboxRoots>;
  /** What a sandboxed operation of this connection reads: machine, paths or workspace. */
  readonly projectReach: ProjectReach;
  /** Canonical (real path) forms of the policy's project paths that exist as directories. */
  readonly projectPaths: readonly string[];
  /**
   * Secret paths, this connection's state, the program state root and the default state path
   * (`~/.config/capybara-device`), canonical forms included.
   */
  readonly secretAndStateDenies: readonly string[];
  /**
   * Every other connection's working directory (and on macOS its private temporary parent),
   * canonical forms included.
   */
  readonly otherConnectionDenies: readonly string[];
  /**
   * Other connections of this machine this program cannot read (their working directory is
   * unknown, so it cannot be denied): while any is here every sandboxed grant is refused
   * ({@link assertConnectionsReadable}); an escalated call and the owner report proceed.
   */
  readonly unreadableConnections: readonly Readonly<{ deviceId: string; reason: string }>[];
  /**
   * Linux: every path where another mount (a bind mount, a mount of an ancestor's subtree, an
   * overlay layer) shows one of {@link secretAndStateDenies} or {@link otherConnectionDenies}
   * again (`linux-mountinfo.ts`), canonical forms included; empty elsewhere. Denied under every
   * reach.
   */
  readonly mountReexposedDenies: readonly string[];
  /**
   * Linux: why the mount table cannot tell whether a denied path is re-exposed (unreadable,
   * malformed, not settling), or null. While set, machine project reach is refused
   * ({@link intersectOperation}); the narrower reaches proceed with {@link mountReexposedDenies},
   * which then holds only what was found before the reading stopped (nothing when the table
   * cannot be read): those reaches rely on the owner's listed paths holding no second view.
   */
  readonly mountReexposureProblem: string | null;
  /**
   * {@link secretAndStateDenies} ∪ {@link otherConnectionDenies} ∪ {@link mountReexposedDenies}:
   * what every sandboxed grant denies.
   */
  readonly restrictedDeniedReadRoots: readonly string[];
  readonly preparation: Readonly<{ skillsRoot: string; attachmentsBase: string }>;
}
export interface LocalExecAuthority {
  readonly operationId: string;
  readonly orgNetwork: SandboxLimits["network"];
  readonly grants?: DeviceExecGrants;
}
export interface LocalOperationGrant {
  /** Only an escalated call (device + environment): it runs outside the sandbox. */
  readonly full: boolean;
  /**
   * A sandboxed command may reach the open public internet (the address classes the design closes
   * stay closed). Absent or false: exactly {@link hosts}, so a grant that does not say otherwise
   * fails closed. Never set on a {@link full} grant, which has the escalated call's own network.
   */
  readonly openNetwork?: boolean;
  readonly readRoots: readonly string[];
  readonly writeRoots: readonly string[];
  readonly hosts: readonly string[];
  /**
   * Loopback ports the proxy dials for exactly 127.0.0.1, ::1 and localhost (the patched
   * runtime's `allowedLoopbackPorts`). Set only by the macOS service launcher for a device
   * service, never for a command, and only while the owner ceiling allows running outside the
   * sandbox. Absent or empty: none.
   */
  readonly loopbackPorts?: readonly number[];
  readonly deniedReadRoots: readonly string[];
  readonly revision: string;
}
export function within(path: string, root: string): boolean {
  return root === "/" || path === root || path.startsWith(`${root}/`);
}
export function digest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}
/** What {@link readStrictOwnerCeilingSync} reads. */
export interface OwnerCeilingInput {
  /** This connection's state directory (its policy.json). */
  stateDir: string;
  deviceId: string;
  /** This connection's device directory. */
  dir: string;
  home?: string;
  /**
   * The program state root holding every connection's state (the CLI's `stateDir(env, home)`).
   * Required: a default from this process's environment could read another user's or the real
   * machine's state in tests and embedders.
   */
  stateRoot: string;
  /**
   * The connections of this machine, called on every read; default {@link scanConnections} of
   * {@link stateRoot}.
   */
  connections?: () => {
    readable: readonly { deviceId: string; workDir: string }[];
    unreadable: readonly { deviceId: string; reason: string }[];
    /** Ids of connection directories without a credential (logged out); default none. */
    credentialless?: readonly string[];
  };
  /**
   * The macOS temp dirs that may hold a connection's private temporary parent; default on macOS
   * the user temp dir and this process's temp dir (the worker's fallback), elsewhere none.
   */
  macTempBases?: readonly string[];
  /**
   * Where mounts re-expose the given denied paths (given and canonical forms), never denying a
   * mount that holds one of `keep` (the device roots and listed project paths) wholesale; default
   * on Linux {@link linuxMountReexposures} of this process's mount table, elsewhere none. Called on
   * every read, so the answer is as of each operation start (and each owner reconcile).
   */
  mountReexposures?: (denied: readonly string[], keep: readonly string[]) => MountReexposures;
}
/** Strict additive reader: no absent-file defaults or last-good fallback. */
export async function readStrictOwnerCeiling(
  input: OwnerCeilingInput,
): Promise<DeviceOwnerCeiling> {
  return readStrictOwnerCeilingSync(input);
}
/** The macOS user temp dir the operation worker makes private temporary directories in. */
function defaultMacTempBases(): string[] {
  if (process.platform !== "darwin") return [];
  // the worker's base: the user temp dir, else this process's temp dir (which depends on each
  // process's TMPDIR): every form is denied
  const bases = new Set<string>();
  const user = macUserTempDir();
  if (user !== undefined) bases.add(user);
  try {
    bases.add(realpathSync(tmpdir()));
  } catch {
    bases.add(resolve(tmpdir()));
  }
  return [...bases];
}
/**
 * The real paths of the listed project paths that exist as directories, without duplicates. A
 * missing one grants nothing (a project root under it is outside the reach), and one whose real
 * path is `/` (a link to the root) is never a project path.
 */
function canonicalProjectPaths(paths: readonly string[]): string[] {
  const out = new Set<string>();
  for (const path of paths) {
    try {
      const real = realpathSync.native(path);
      if (real !== "/" && statSync(real).isDirectory()) out.add(real);
    } catch {
      // missing or unreadable: not granted
    }
  }
  return [...out];
}
/**
 * {@link readStrictOwnerCeiling}, synchronously (the owner report issues it under the policy lock).
 * Only a policy file in the current format is authority: another version is refused. The
 * connections of this machine are read every time; one that cannot be read (or names a relative
 * working directory) is carried in `unreadableConnections`, which refuses every sandboxed grant.
 */
export function readStrictOwnerCeilingSync(input: OwnerCeilingInput): DeviceOwnerCeiling {
  // Correct by construction: the state root must be the machine directory holding this
  // connection's directory. Any other root would scan the wrong connections/ (an absent one reads
  // as no connections) and leave the other connections readable: refused instead.
  const stateRoot = resolve(input.stateRoot);
  let layoutRoot: string | undefined;
  try {
    layoutRoot = machineDirOfConnection(resolve(input.stateDir));
  } catch {
    layoutRoot = undefined;
  }
  if (layoutRoot !== stateRoot)
    throw new SandboxScopeDeniedError(
      `Owner state layout mismatch: ${resolve(input.stateDir)} is not a connection directory ` +
        `of ${stateRoot} (<machineDir>/connections/<deviceId>)`,
    );
  const file = policyPath(input.stateDir);
  const before = statSync(file);
  if (!before.isFile()) throw new SandboxScopeDeniedError("Owner policy must be a regular file");
  const read = readPolicyFile(input.stateDir);
  const policy = read.policy;
  const after = statSync(file);
  const version = (s: typeof before) => `${s.ino}:${s.size}:${s.mtimeMs}`;
  if (version(before) !== version(after))
    throw new SandboxScopeDeniedError(
      "Owner policy changed while reading; resolve fresh authority",
    );
  if (policy.allowedDomains.some((h) => validateAllowHost(h).length > 0))
    throw new SandboxScopeDeniedError("Owner policy contains invalid allowed domains");
  const roots = Object.freeze(osRoots(resolve(input.dir)));
  const connections = input.connections ? input.connections() : scanConnections(stateRoot);
  const others = connections.readable.filter((c) => c.deviceId !== input.deviceId);
  const unreadable = [
    ...connections.unreadable
      .filter((u) => u.deviceId !== input.deviceId)
      .map((u) => Object.freeze({ deviceId: u.deviceId, reason: u.reason })),
    ...others
      .filter((c) => !isAbsolute(c.workDir))
      .map((c) =>
        Object.freeze({ deviceId: c.deviceId, reason: "its working directory is not absolute" }),
      ),
  ].sort((a, b) => (a.deviceId < b.deviceId ? -1 : a.deviceId > b.deviceId ? 1 : 0));
  const macTempBases = input.macTempBases ?? defaultMacTempBases();
  const home = resolve(input.home ?? homeFsName(homedir()));
  const otherDirs = otherConnectionDenies({
    ownDeviceId: input.deviceId,
    connections: others.filter((c) => isAbsolute(c.workDir)),
    credentialless: connections.credentialless ?? [],
    home,
    macTempBases,
  });
  const secretAndStateDenies = withCanonicalForms([
    ...deniedSecretPaths(home),
    resolve(input.stateDir),
    stateRoot,
    // the default state path too, whatever XDG_CONFIG_HOME this process resolved the root from
    join(home, DEVICE_DEFAULT_STATE_PATH.slice(2)),
  ]);
  const otherDenies = withCanonicalForms(otherDirs);
  const projectPaths = canonicalProjectPaths(policy.projectPaths);
  const mounts = (
    input.mountReexposures ??
    (process.platform === "linux"
      ? (denied: readonly string[], keep: readonly string[]) =>
          linuxMountReexposures(denied, { keep })
      : (): MountReexposures => ({ paths: [], problem: null }))
  )(
    [...new Set([...secretAndStateDenies, ...otherDenies])],
    withCanonicalForms([roots.workspace, roots.skills, roots.tmp, ...projectPaths]),
  );
  const mountDenies = withCanonicalForms(mounts.paths);
  return Object.freeze({
    revision: digest({
      generation: version(after),
      policy,
      roots,
      deviceId: input.deviceId,
      projectReach: policy.ownerCeiling.projectReach,
      projectPaths,
      secretAndStateDenies,
      otherConnectionDenies: otherDenies,
      unreadableConnections: unreadable,
      mountReexposedDenies: mountDenies,
      mountReexposureProblem: mounts.problem,
    }),
    outsideSandbox: policy.ownerCeiling.outsideSandbox,
    network: policy.ownerCeiling.network,
    allowedDomains: Object.freeze([...policy.allowedDomains]),
    roots,
    projectReach: policy.ownerCeiling.projectReach,
    projectPaths: Object.freeze(projectPaths),
    secretAndStateDenies: Object.freeze(secretAndStateDenies),
    otherConnectionDenies: Object.freeze(otherDenies),
    unreadableConnections: Object.freeze(unreadable),
    mountReexposedDenies: Object.freeze(mountDenies),
    mountReexposureProblem: mounts.problem,
    restrictedDeniedReadRoots: Object.freeze([
      ...new Set([...secretAndStateDenies, ...otherDenies, ...mountDenies]),
    ]),
    preparation: Object.freeze({
      skillsRoot: roots.skills,
      attachmentsBase: join(roots.workspace, "attachments"),
    }),
  });
}
/**
 * Each path plus its canonical form (the native real path of its nearest existing ancestor, in
 * its on-disk case so a case variant on a case-insensitive volume matches, with the
 * missing names appended; read as bytes and named like the Linux carve's entries, see
 * `fsNameString`), so a denied path is matched whether a grant names it through a link
 * (a symlinked home, a symlinked ~/.aws) or by its real location.
 */
export function withCanonicalForms(paths: readonly string[]): string[] {
  const out = new Set<string>();
  for (const path of paths) {
    out.add(path);
    let anchor = path;
    const missing: string[] = [];
    for (;;) {
      try {
        // as bytes, mapped like the carve's names, so a target that is not UTF-8 still matches
        const real = realpathSync.native(fsNameBytes(anchor), { encoding: "buffer" });
        out.add(join(fsNameString(real), ...missing));
        break;
      } catch {
        if (anchor === dirname(anchor)) break;
        missing.unshift(basename(anchor));
        anchor = dirname(anchor);
      }
    }
  }
  return [...out];
}
/** The English text of each project refusal (operations, and project browsing later). */
export const PROJECT_REFUSAL_MESSAGES: Readonly<Record<DeviceProjectRefusal, string>> =
  Object.freeze({
    "other-connection": "This directory belongs to another connection on this machine.",
    "outside-reach":
      "This directory is outside this connection's project reach (capybara-device ceiling set " +
      "--project-reach, capybara-device policy add projectPaths).",
    denied: "This directory holds secrets or capybara-device's own state.",
  });
/** Why the ceiling refuses `path` (a project root or a scoped root), or null when it allows it. */
export function ceilingPathRefusal(
  path: string,
  ceiling: DeviceOwnerCeiling,
  reach: ProjectReach = ceiling.projectReach,
): DeviceProjectRefusal | null {
  return projectPathRefusal(path, {
    reach,
    projectPaths: ceiling.projectPaths,
    roots: ceiling.roots,
    // the union too, so whatever a grant denies is refused here whichever list holds it
    secretAndStateDenies: [...ceiling.secretAndStateDenies, ...ceiling.restrictedDeniedReadRoots],
    otherConnectionDenies: ceiling.otherConnectionDenies,
  });
}
/**
 * Refuses every sandboxed grant while another connection of this machine cannot be read: its
 * working directory could not be kept out of the sandbox. The message says how to fix it.
 */
export function assertConnectionsReadable(ceiling: DeviceOwnerCeiling): void {
  const first = ceiling.unreadableConnections[0];
  if (first !== undefined) throw new SandboxScopeDeniedError(unreadableConnectionMessage(first));
}
/**
 * Refuses roots the owner ceiling does not allow (and every root while another connection cannot
 * be read, {@link assertConnectionsReadable}): not normalized and absolute, in or through a
 * link into another connection's directory or a denied path, or outside the project reach (paths:
 * a listed path or a device root; workspace: a device root; machine: anywhere not denied); write
 * roots in a system runtime or socket directory or on the read-only skills. Preparation roots
 * (trusted skill and attachment staging) are checked against the denies only.
 */
export function checkRoots(
  read: readonly string[],
  write: readonly string[],
  ceiling: DeviceOwnerCeiling,
  preparation = false,
): void {
  assertConnectionsReadable(ceiling);
  for (const root of [...read, ...write]) {
    if (root !== resolve(root))
      throw new SandboxScopeDeniedError("Supply normalized absolute roots");
    const refusal = ceilingPathRefusal(root, ceiling, preparation ? "machine" : undefined);
    if (refusal !== null) throw new SandboxScopeDeniedError(PROJECT_REFUSAL_MESSAGES[refusal]);
  }
  // the kernel's candidate builder and admission refuse the same roots: another process's socket
  // there would let a sandboxed command act outside the sandbox. Checked before the skills rule so
  // the refusal names the real reason wherever the skills root lives (under /tmp on Linux)
  for (const root of write) {
    const runtime = sandboxRuntimeDirectoryOf(root);
    if (runtime !== null)
      throw new SandboxScopeDeniedError(
        `Write root ${root} is a system runtime or socket directory (${runtime}), where other programs keep their sockets; grant a directory of its own (such as /tmp/<name>) or one inside the project instead`,
      );
  }
  if (
    !preparation &&
    write.some((r) => within(r, ceiling.roots.skills) || within(ceiling.roots.skills, r))
  )
    throw new SandboxScopeDeniedError("Skills remain read only");
}
export function freezeAuthority(a: LocalExecAuthority): LocalExecAuthority {
  if (
    !a.operationId ||
    !["open-public", "allowlist"].includes(a.orgNetwork.kind) ||
    a.orgNetwork.hosts.some((h) => validateAllowHost(h).length > 0)
  )
    throw new SandboxScopeDeniedError("Invalid authenticated execution authority");
  if (
    a.grants &&
    (!["run", "task"].includes(a.grants.source.kind) ||
      !a.grants.source.id ||
      !a.grants.source.accountId ||
      a.grants.hosts.some((h) => h.includes("*") || validateAllowHost(h).length > 0))
  )
    throw new SandboxScopeDeniedError("Invalid authenticated grants");
  return Object.freeze({
    operationId: a.operationId,
    orgNetwork: Object.freeze({
      ...a.orgNetwork,
      hosts: Object.freeze([...a.orgNetwork.hosts]),
    }) as SandboxLimits["network"],
    ...(a.grants
      ? {
          grants: Object.freeze({
            hosts: Object.freeze([...a.grants.hosts]),
            source: Object.freeze({ ...a.grants.source }),
          }) as unknown as DeviceExecGrants,
        }
      : {}),
  });
}
/** The refusal of an escalated call the owner ceiling does not allow. */
export const OUTSIDE_SANDBOX_REFUSAL =
  "Running outside the sandbox is outside the current owner ceiling; the owner allows it on " +
  "this machine with capybara-device ceiling set --outside-sandbox on";

/**
 * One operation's scope intersected with the owner ceiling now (approval-only profiles design).
 * Every profile's ordinary call is sandboxed: the read roots of the connection's project reach,
 * the scope's write roots, the owner's denied read roots and the sandbox network. Only an
 * escalated call (`filesystem: device` with `network: environment`) runs outside the sandbox, and
 * only while the owner ceiling allows `outsideSandbox`. The profile in the scope is audit only: it
 * never widens anything here.
 */
export function intersectOperation(
  scope: SandboxOperationScope,
  ceiling: DeviceOwnerCeiling,
  authority?: LocalExecAuthority,
  native = false,
): LocalOperationGrant {
  if (authority && authority.operationId !== scope.operationId)
    throw new SandboxScopeDeniedError("Execution authority operation ID mismatch");
  const escalated = scope.filesystem.kind === "device" && scope.network.kind === "environment";
  if (escalated) {
    if (!ceiling.outsideSandbox) throw new SandboxScopeDeniedError(OUTSIDE_SANDBOX_REFUSAL);
    return Object.freeze({
      full: true,
      readRoots: Object.freeze(["/"]),
      writeRoots: Object.freeze(["/"]),
      hosts: Object.freeze([]),
      deniedReadRoots: Object.freeze([]),
      revision: ceiling.revision,
    });
  }
  if (scope.filesystem.kind !== "scoped" || scope.network.kind === "environment")
    throw new SandboxScopeDeniedError(
      "The device filesystem and the environment network come only together, as one escalated call",
    );
  // the project root and every write root within the reach and outside every denied directory;
  // what the operation reads is this program's rule (the reach), never the scope
  const fs = scope.filesystem;
  checkRoots(fs.projectRoot === null ? [] : [fs.projectRoot], fs.writeRoots, ceiling);
  // machine reach reads everything off the deny list: a deny list the mount table leaves open is
  // refused rather than guessed (the narrower reaches name what they read)
  if (ceiling.projectReach === "machine" && ceiling.mountReexposureProblem !== null)
    throw new SandboxScopeDeniedError(machineReachMountRefusal(ceiling.mountReexposureProblem));
  const readRoots = readRootsFor({
    reach: ceiling.projectReach,
    projectPaths: ceiling.projectPaths,
    roots: ceiling.roots,
    writeRoots: fs.writeRoots,
  });
  if (!native && !authority)
    throw new SandboxScopeDeniedError("Restricted execution requires authenticated authority");
  let openNetwork = false;
  const hosts = new Set<string>();
  if (authority && !native) {
    const egress = effectiveEgress(
      { ownerCeiling: { network: ceiling.network }, allowedDomains: [...ceiling.allowedDomains] },
      authority.orgNetwork,
      authority.grants,
    );
    if (scope.network.kind === "open-public") {
      // asked for the open network: open only where the owner and the kernel both allow it,
      // otherwise narrowed to the allowlist they do allow
      if (egress.kind === "open-public") openNetwork = true;
      else for (const h of egress.hosts) hosts.add(h);
    } else if (scope.network.kind !== "allowlist") {
      // `none`: no network at all
    } else if (egress.kind === "open-public") {
      for (const h of scope.network.hosts) hosts.add(h.toLowerCase());
    } else {
      for (const a of egress.hosts)
        for (const b of scope.network.hosts) {
          if (covers(a, b)) hosts.add(b);
          else if (covers(b, a)) hosts.add(a);
        }
    }
  }
  return Object.freeze({
    full: false,
    ...(openNetwork && { openNetwork: true }),
    readRoots: Object.freeze(readRoots),
    writeRoots: Object.freeze([...scope.filesystem.writeRoots]),
    hosts: Object.freeze([...hosts]),
    deniedReadRoots: Object.freeze([...ceiling.restrictedDeniedReadRoots]),
    revision: ceiling.revision,
  });
}

/**
 * Whether a live operation's grant still holds against the grant the fresh owner ceiling gives the
 * same scope (owner reconcile): a full grant only while the next one is full; a sandboxed grant
 * only while every host, the open network if it had one, every read root (inside a next read
 * root) and exactly the same denied read roots remain. Anything narrower revokes the operation.
 */
export function grantStillHolds(grant: LocalOperationGrant, next: LocalOperationGrant): boolean {
  if (grant.full) return next.full;
  return (
    !next.full &&
    (!grant.openNetwork || next.openNetwork === true) &&
    grant.readRoots.every((r) => next.readRoots.some((n) => within(r, n))) &&
    grant.hosts.every((h) => next.hosts.includes(h)) &&
    grant.deniedReadRoots.every((r) => next.deniedReadRoots.includes(r)) &&
    next.deniedReadRoots.every((r) => grant.deniedReadRoots.includes(r))
  );
}

// The read model (formerly read-model.ts), kept until the reach tiers go with the owner ceiling.
/**
 * The local read model of a sandboxed operation: what it may read (its project reach) and what it
 * never reads (secret and state paths, every other connection's working directory). Pure apart
 * from resolving links on the file system.
 */
export type ProjectReach = DeviceProjectReach;

/** How wide each reach is: workspace < paths < machine. */
export const PROJECT_REACH_RANK: Readonly<Record<ProjectReach, number>> = Object.freeze({
  workspace: 0,
  paths: 1,
  machine: 2,
});

/** Whether moving from `cur` to `next` widens what a sandboxed operation may read. */
export function reachWidens(cur: ProjectReach, next: ProjectReach): boolean {
  return PROJECT_REACH_RANK[next] > PROJECT_REACH_RANK[cur];
}

const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** A device id used as one path component: never empty, `.`, `..` or containing a separator. */
function checkedDeviceId(deviceId: string): string {
  if (!deviceId || deviceId === "." || deviceId === ".." || /[/\\\0]/.test(deviceId))
    throw new SandboxScopeDeniedError(
      `Invalid device id ${JSON.stringify(deviceId)} in the connection list; remove that connection directory`,
    );
  return deviceId;
}

const tempParentName = (checkedId: string) => `capybara-op-${checkedId}`;

/**
 * Why sandboxed work cannot start while another connection of this machine cannot be read: without
 * its working directory the sandbox could not deny it. Actionable: names the connection, the
 * reason and how to remove it.
 */
export function unreadableConnectionMessage(u: { deviceId: string; reason: string }): string {
  return (
    `Cannot read connections/${u.deviceId} (${u.reason}), so its working directory cannot be ` +
    `kept out of the sandbox; fix that connection or remove it with ` +
    `capybara-device logout -c ${u.deviceId}`
  );
}

/**
 * Every other connection's working directory (and, with `macTempBases`, its private temporary
 * parent), resolved; for each other connection directory without a credential (logged out), its
 * default working directory under `home` and its private temporary parents. Connections this
 * program cannot read are not here: the owner ceiling carries them and refuses every sandboxed
 * grant while one exists ({@link unreadableConnectionMessage}). The program state root (every
 * connection's state) is denied separately.
 */
export function otherConnectionDenies(input: {
  ownDeviceId: string;
  connections: readonly { deviceId: string; workDir: string }[];
  /** Ids of connection directories without a credential; needs {@link home}. */
  credentialless?: readonly string[];
  /** The home the default working directories of {@link credentialless} lie under. */
  home?: string;
  /**
   * The bases of the macOS private temporary parents (the user temp dir and the process temp
   * dir the worker falls back to); adds join(base, privateTempParentName(id)) per other connection
   * and base.
   */
  macTempBases?: readonly string[];
}): string[] {
  const out = new Set<string>();
  for (const c of input.connections) {
    if (c.deviceId === input.ownDeviceId) continue;
    const id = checkedDeviceId(c.deviceId);
    if (!isAbsolute(c.workDir))
      throw new SandboxScopeDeniedError(
        `connections/${id} has a relative working directory; fix that connection or remove it ` +
          `with capybara-device logout -c ${id}`,
      );
    out.add(resolve(c.workDir));
    for (const base of input.macTempBases ?? []) out.add(join(resolve(base), tempParentName(id)));
  }
  const credentialless = (input.credentialless ?? []).filter((id) => id !== input.ownDeviceId);
  if (credentialless.length > 0 && (input.home === undefined || !isAbsolute(input.home)))
    throw new SandboxScopeDeniedError(
      "No absolute home to deny the working directories of logged-out connections under",
    );
  for (const raw of credentialless) {
    const id = checkedDeviceId(raw);
    out.add(resolve(defaultWorkDir(id, input.home as string)));
    for (const base of input.macTempBases ?? []) out.add(join(resolve(base), tempParentName(id)));
  }
  return [...out];
}

/** Resolved, deduplicated, without entries inside another entry, sorted by code point. */
function outermost(paths: readonly string[]): string[] {
  const all = [...new Set(paths.map((p) => resolve(p)))];
  return all.filter((p) => !all.some((o) => o !== p && within(p, o))).sort(compare);
}

/**
 * What one sandboxed operation may read. machine: ["/"]; paths: projectPaths ∪ roots ∪ writeRoots;
 * workspace: roots ∪ writeRoots. Normalized, deduplicated, without entries inside another entry,
 * sorted by code point. The deny list still applies inside these roots.
 */
export function readRootsFor(input: {
  reach: ProjectReach;
  projectPaths: readonly string[];
  roots: Readonly<SandboxRoots>;
  writeRoots: readonly string[];
}): string[] {
  if (input.reach === "machine") return ["/"];
  const device = [input.roots.workspace, input.roots.skills, input.roots.tmp];
  return outermost([
    ...(input.reach === "paths" ? input.projectPaths : []),
    ...device,
    ...input.writeRoots,
  ]);
}

/** At most this many dangling links are followed for one path (a link loop ends here). */
const MAX_DANGLING_HOPS = 40;

/**
 * The forms a path takes when its dangling links (links whose target does not exist yet) are
 * followed by their link text: `realpath` cannot resolve them, so a link to a missing name inside
 * a denied directory would otherwise look like a path outside it. `dangling` says whether any
 * component of the path was such a link (or the hops ran out, as with a link loop).
 */
function danglingLinkForms(path: string): { forms: string[]; dangling: boolean } {
  const forms: string[] = [];
  let cur = path;
  for (let hop = 0; hop < MAX_DANGLING_HOPS; hop++) {
    const next = followFirstDanglingLink(cur);
    if (next === null) return { forms, dangling: forms.length > 0 };
    forms.push(next);
    cur = next;
  }
  return { forms, dangling: true };
}

/** `path` with its first dangling link replaced by the link's target; null when it has none. */
function followFirstDanglingLink(path: string): string | null {
  const parts = path.split("/").filter(Boolean);
  let prefix = "/";
  for (let i = 0; i < parts.length; i++) {
    prefix = join(prefix, parts[i] as string);
    let isLink: boolean;
    try {
      isLink = lstatSync(prefix).isSymbolicLink();
    } catch {
      return null; // a missing name: nothing below it exists, so no link either
    }
    if (!isLink) continue;
    try {
      realpathSync.native(prefix);
    } catch {
      const target = resolve(dirname(prefix), readlinkSync(prefix));
      return join(target, ...parts.slice(i + 1));
    }
  }
  return null;
}

/** The real location of a path (nearest existing ancestor resolved, missing names appended). */
function canonical(path: string): string {
  const forms = withCanonicalForms([path]);
  return forms[forms.length - 1] ?? path;
}

/** The macOS data volume, lower case: every firmlinked system location also answers below it. */
const DARWIN_DATA_VOLUME = "/system/volumes/data/";

/**
 * On macOS, `paths` plus, for each one spelled below the data volume (`/System/Volumes/Data/...`,
 * compared ignoring case as on the default APFS volume), its firmlink spelling `/...`. A firmlink
 * is not a symlink, so `realpath` keeps either spelling as given; used for the deny checks only,
 * where an extra form can only add a refusal. Elsewhere `paths` as given.
 */
export function withFirmlinkForms(paths: readonly string[]): string[] {
  if (process.platform !== "darwin") return [...paths];
  const out = new Set(paths);
  for (const p of paths)
    if (p.toLowerCase().startsWith(DARWIN_DATA_VOLUME))
      out.add(p.slice(DARWIN_DATA_VOLUME.length - 1));
  return withCanonicalForms([...out]);
}

/**
 * null when the path is allowed; else the refusal code. A deny matches when ANY form of the path
 * (given or canonical) is inside or equal to ANY form of a denied directory, so a link never
 * reaches a denied location; an allow needs the canonical form inside a root (in either of the
 * root's forms), so a link inside a listed path never leads out of it. Other connections are
 * checked first, then secret and state paths, then the reach. A path that only contains a denied
 * directory is not refused here: the sandbox denies inside it. A relative path is outside reach.
 * A dangling link is followed by its link text for the deny check, and is outside a narrower reach.
 * On macOS the deny check also matches the firmlink spelling of a path or deny below
 * `/System/Volumes/Data`; the reach check does not.
 */
export function projectPathRefusal(
  path: string,
  input: {
    reach: ProjectReach;
    projectPaths: readonly string[];
    roots: Readonly<SandboxRoots>;
    secretAndStateDenies: readonly string[];
    otherConnectionDenies: readonly string[];
  },
): DeviceProjectRefusal | null {
  if (!isAbsolute(path)) return "outside-reach";
  const given = resolve(path);
  const followed = danglingLinkForms(given);
  const forms = withFirmlinkForms(withCanonicalForms([given, ...followed.forms]));
  const hits = (denies: readonly string[]) => {
    const all = withFirmlinkForms(withCanonicalForms(denies.map((d) => resolve(d))));
    return forms.some((f) => all.some((d) => within(f, d)));
  };
  if (hits(input.otherConnectionDenies)) return "other-connection";
  if (hits(input.secretAndStateDenies)) return "denied";
  if (input.reach === "machine") return null;
  // the sandbox decides a dangling link when its target appears; nothing proves it stays in reach
  if (followed.dangling) return "outside-reach";
  const allowed = withCanonicalForms(
    [
      ...(input.reach === "paths" ? input.projectPaths : []),
      input.roots.workspace,
      input.roots.skills,
      input.roots.tmp,
    ].map((r) => resolve(r)),
  );
  const real = canonical(given);
  return allowed.some((r) => within(real, r)) ? null : "outside-reach";
}
