import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  ftruncateSync,
  lstatSync,
  openSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import {
  lstat,
  mkdir,
  open,
  readdir,
  readlink,
  realpath,
  rm,
  stat,
  symlink,
  unlink,
} from "node:fs/promises";
import { createConnection, type Server, type Socket } from "node:net";
import { dirname, isAbsolute, join, normalize } from "node:path";
import {
  DEVICE_SERVICE_EVENT_SOCKET_ENV,
  DEVICE_SERVICE_ID_RE,
  DEVICE_SERVICE_INSTALL_ENV,
  DEVICE_SERVICE_INSTALL_KEY_FILE,
  DEVICE_SERVICE_INSTALL_SEAL,
  DEVICE_SERVICE_PLACEMENT_ENV,
  DEVICE_SERVICE_SOCKET_ENV,
  DEVICE_SERVICE_STATE_ENV,
  DEVICE_SERVICE_WORKSPACE_ENV,
  type DeviceServiceStatus,
  decodeServiceNetworkAck,
  deviceServiceFilesDigest,
  encodeServiceControlEnvelope,
  encodeServiceMessage,
  encodeServiceNetworkEnvelope,
  encodeServiceRequestEnvelope,
  type HostServiceStop,
  type OperationRules,
  parseServicePlacement,
  parseTreeStop,
  SandboxScopeDeniedError,
  SERVICE_DISPATCH_GENERATION_FILE,
  type ServiceAdmission,
  type ServiceControlEnvelope,
  ServiceMessageDecoder,
  type ServiceNetworkRoute,
  type ServiceNetworkSnapshot,
  type ServicePlacement,
  type TreeStop,
} from "@capybara-hq/plugin-sdk";
import { currentBootId } from "../boot-id.js";
import { validHostPath } from "../consent/consent-store.js";
import { isSafeText } from "../consent/texts.js";
import type { ReceiptTiming } from "../deadlines.js";
import { SandboxRuntimeError } from "../exec/operation-types.js";
import { acquireSealedRuntime } from "../exec/runtime-source.js";
import { HOST_DIGEST_RE, type HostConsent, HostConsentNeededError } from "./host-consent.js";
import {
  HostServiceEvents,
  SERVICE_EVENT_SOCKET_NAME,
  type ServiceEventRestart,
  type ServiceEventSink,
} from "./host-events.js";
import { HOST_NETWORK_KEY } from "./host-launcher.js";
import { type InstallCache, type InstallLease, validInstallKey } from "./install-cache.js";
import { NetworkAccessQueue } from "./network-access.js";
import { createNetworkProxy, loadNetworkGuard } from "./network-proxy.js";
import { NetworkScopes } from "./network-scopes.js";
import { Placements } from "./placements.js";

/**
 * The longest unix socket path a service is given, in bytes: macOS's `sun_path` holds 104 bytes
 * including the terminating NUL (Linux's 108), so 103 fits both.
 */
export const MAX_SERVICE_SOCKET_PATH_BYTES = 103;

/** The socket's file name inside the state directory: one byte, to leave room for the path. */
const SOCKET_NAME = "s";
/** The service's temporary directory inside the state directory. */
const TMP_NAME = "tmp";
/** Linux sun_path includes the terminating NUL. Chromium appends this suffix to TMPDIR. */
const LINUX_SOCKET_BYTES = 108;
const SINGLETON_SOCKET = "org.chromium.Chromium.XXXXXX/SingletonSocket";
/** The file in the code directory holding the digest the spec files were written under. */
const DIGEST_NAME = ".files-digest";
/** A provider's opaque digest of a service's files (`service.ensure` `filesDigest`). */
export const FILES_DIGEST_RE = /^[A-Za-z0-9:_-]{1,128}$/;

/**
 * How often the consent of running host services is checked besides the consent file's change
 * notifications (a file system without them, a missed one).
 */
export const HOST_CONSENT_POLL_MS = 2_000;

/** How long a started service has to create its socket before the start fails. */
export const SERVICE_READY_TIMEOUT_MS = 15_000;

/** Bounds an admitted host start, including preparation, login environment and socket readiness. */
export const HOST_SERVICE_START_TIMEOUT_MS = 30_000;

/** How long a stopped service gets to exit on its own before it is killed. */
export const SERVICE_STOP_GRACE_MS = 2_000;

/**
 * How long a service that removed its socket (it is stopping on its own: an idle stop, a crash
 * handler) gets to exit before this program stops it, so a request can start a fresh one.
 */
export const SERVICE_EXITING_GRACE_MS = 2_000;

/** The record in `svc/` that the bare-name entries from before ids were removed (once). */
const LEGACY_PRUNED_MARKER = ".ids-v1";

/** The device's service state root: `<device dir>/svc`, outside every workspace and project. */
export const serviceRoot = (deviceDir: string) => join(deviceDir, "svc");

/**
 * The device's host service state root: `<device dir>/svc-host`, one directory per host service.
 * Apart from {@link serviceRoot}, so a sandboxed service of the same id (whose state directory is
 * its write root) never writes what a host service reads; no sandboxed launch is ever given it.
 */
export const serviceHostRoot = (deviceDir: string) => join(deviceDir, "svc-host");

/**
 * The device's host service install root: `<device dir>/svc-host-install` (and its `.<id>`
 * records). Written only by this program and host launches: a host service never uses the
 * machine-wide install cache or the sandboxed install root, which sandboxed services fill.
 */
export const serviceHostInstallRoot = (deviceDir: string) => join(deviceDir, "svc-host-install");

/**
 * The device's service code root: `<device dir>/svc-files`, one directory per service holding
 * exactly the spec's files and their digest (controller ruling R30). Only this program writes
 * there; a service reads its code from it and can never change it, so a start on stored files
 * runs the files the deployment sent, whatever the service did to its own state directory.
 */
export const serviceCodeRoot = (deviceDir: string) => join(deviceDir, "svc-files");

/**
 * The device's service install root: `<device dir>/svc-install`, one directory per service
 * ({@link DEVICE_SERVICE_INSTALL_ENV}: writable by the service until it seals it, read only from
 * its next start on) and, beside each, the record `.<id>` of the files digest the directory was
 * filled under (a dot name no service id can take). Only this program writes the records.
 */
export const serviceInstallRoot = (deviceDir: string) => join(deviceDir, "svc-install");

/**
 * The paths of one service (browser use spec §5): its state directory `<device dir>/svc/<name>`
 * (its files and its only write root besides the workspace downloads) and the socket the service
 * listens on, a file `s` inside the state directory.
 *
 * Short socket path strategy: a unix socket path must fit {@link MAX_SERVICE_SOCKET_PATH_BYTES},
 * and the device directory is the owner's choice (its default `~/.capybara/devices/<device id>`
 * leaves room for a 32-character name, a deep one does not). When `<state dir>/s` is too long, the
 * service is given `<alias root>/<16 hex>/s` instead, where `<16 hex>` is a symbolic link to the
 * state directory (a hash of its path) made by this program in its private alias root
 * (`/tmp/capybara-svc-<uid>` by default, 0700): the socket file still lives in the state
 * directory, only the name it is bound and reached by is short.
 *
 * Chromium also binds a socket below TMPDIR. A Linux sandbox service may need the same
 * short spelling for tmp even when its own listening socket fits. Keep the actual temp
 * directory and all sandbox mounts on their original paths.
 */
export function servicePaths(
  deviceDir: string,
  name: string,
  aliasRoot: string,
  /** A host service: its state directory is under {@link serviceHostRoot}. */
  host = false,
  platform: NodeJS.Platform = process.platform,
): { stateDir: string; socket: string; alias?: string; tmpAlias?: string } {
  const stateDir = join(host ? serviceHostRoot(deviceDir) : serviceRoot(deviceDir), name);
  const direct = join(stateDir, SOCKET_NAME);
  const shortSocket = Buffer.byteLength(direct) > MAX_SERVICE_SOCKET_PATH_BYTES;
  const shortTmp =
    !host &&
    platform === "linux" &&
    Buffer.byteLength(join(stateDir, TMP_NAME, SINGLETON_SOCKET)) >= LINUX_SOCKET_BYTES;
  if (!shortSocket && !shortTmp) return { stateDir, socket: direct };
  const alias = join(aliasRoot, createHash("sha256").update(stateDir).digest("hex").slice(0, 16));
  const socket = shortSocket ? join(alias, SOCKET_NAME) : direct;
  // A custom alias root may itself be deep. Do not break unrelated services in that case.
  const tmpAlias =
    shortTmp && Buffer.byteLength(join(alias, TMP_NAME, SINGLETON_SOCKET)) < LINUX_SOCKET_BYTES
      ? join(alias, TMP_NAME)
      : undefined;
  if (!shortSocket && !tmpAlias) return { stateDir, socket };
  if (Buffer.byteLength(socket) > MAX_SERVICE_SOCKET_PATH_BYTES)
    throw new Error(
      `The service socket alias root ${aliasRoot} is too long for a unix socket path; use a shorter one`,
    );
  return { stateDir, socket, alias, ...(tmpAlias && { tmpAlias }) };
}

/** The default private alias root of {@link servicePaths}. */
export function defaultSocketAliasRoot(): string {
  return `/tmp/capybara-svc-${process.getuid?.() ?? "user"}`;
}

/** A service to start, decoded from the wire (`service.ensure`). */
export interface LocalServiceSpec {
  name: string;
  /** The script to run: a relative path inside `files`. */
  entry: string;
  args: string[];
  /**
   * Written into the service's code directory (`<device dir>/svc-files/<name>`, read only for the
   * service) before start, keyed by relative path. Absent: the files already there are used when
   * they were written under the ensure's `filesDigest`.
   */
  files?: Record<string, Uint8Array>;
  env?: Record<string, string>;
  /**
   * A host service: it runs outside the device sandbox as the machine's user, through the host
   * launcher, and only while the owner's consent names the digest of its files
   * ({@link HostConsent}).
   */
  host?: true;
}

/**
 * What a launcher starts: one service process, under the device's local sandbox (a host launcher
 * ignores the roots and the network: it runs the process as the machine's user).
 */
export interface ServiceLaunch {
  /** Fences release only, independent of cancellation after the service starts. */
  launchSignal?: AbortSignal;
  verifyBeforeSpawn?: () => void;
  hostLifecycle?: { begin(token: string): void; confirmExit(name: string, token: string): void };
  localObservationPlacementId?: string;
  name: string;
  /** `process.execPath`, the script, then the spec's arguments. */
  argv: string[];
  cwd: string;
  env: Record<string, string>;
  stateDir: string;
  /** State, workspace downloads and the unsealed install directory ({@link DEVICE_SERVICE_INSTALL_ENV}). */
  writeRoots: string[];
  /** What the service reads besides its write roots. */
  readRoots: string[];
  /** Where the service may bind its unix socket (the state directory, and its alias if any). */
  unixSockets: string[];
  /** The real temporary directory. TMPDIR may reach it through the private state alias. */
  tmpDir: string;
  /**
   * The device's network as the deployment holds it (the provider's limits), applied by the
   * launcher; absent, the service gets no network (fail closed).
   */
  network?: OperationRules["publicNetwork"];
}

/** A running service process. */
export interface ServiceProcess {
  /** Private duplex for this host process only, independent of its lifeline. */
  readonly localObservation?: Socket;
  /** Resolves when the process is gone (exit code, or null when killed). */
  readonly exited: Promise<{ code: number | null }>;
  /** Ends the process: a polite signal, then a kill after `graceMs`. Resolves once it is gone. */
  stop(graceMs: number): Promise<void>;
  /** The last of its output, for an error message when it fails to start. */
  output(): string;
}

/** Starts service processes under the local sandbox (one per platform and device mode). */
export interface ServiceLauncher {
  launch(req: ServiceLaunch, signal: AbortSignal): Promise<ServiceProcess>;
  /**
   * The network a launch with `network` would get now, as a comparable key: a running service
   * whose key differs is restarted. Absent: {@link networkKey}.
   */
  networkKey?(network: OperationRules["publicNetwork"] | undefined): Promise<string>;
  /**
   * What this launcher tells a service that may change what it installs (the macOS launcher's
   * Mach allowances decide which Chromium build the browser installs): part of the install
   * cache's scope, so a launch told something else never reuses an install made for another.
   */
  installVariant?(): string;
}

/** A service's request or stream connection could not be served. */
export class ServiceNotRunningError extends Error {
  constructor(name: string) {
    super(`The device service ${name} is not running; start it with ensureService first`);
    this.name = "ServiceNotRunningError";
  }
}

/** A start needs the spec's files: none were sent and the state directory's do not match. */
export class ServiceFilesNeededError extends Error {
  constructor(name: string, why: string) {
    super(
      `The device service ${name} needs its files to start (${why}); send them with the ensure`,
    );
    this.name = "ServiceFilesNeededError";
  }
}

/** A malformed service request (a typed `invalid` answer, never a protocol error). */
export class ServiceSpecError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ServiceSpecError";
  }
}

interface Running {
  hostToken?: string;
  hostBinding?: string | undefined;
  proc: ServiceProcess;
  /** The effective network it was started with ({@link ServiceLauncher.networkKey}). */
  network: string;
  /** The device's network as the launch was asked for. */
  launchNetwork: OperationRules["publicNetwork"] | undefined;
  /** The spec it was launched with, its files left out: a restart runs exactly this again. */
  spec: Omit<LocalServiceSpec, "files">;
  /**
   * The digest of the code it runs: the ensure's `filesDigest`, else the digest of the files it
   * was sent; undefined when neither was known. An ensure naming other files restarts it.
   */
  filesDigest: string | undefined;
  /** Remember the source. A missing transfer marker must never enable a directory rehash. */
  marked: boolean;
  startedAt: string;
  socket: string;
  /** Its state directory (where its socket file lives). */
  stateDir: string;
  /** The connections this program opened to the service; ended when it exits. */
  conns: Set<Socket>;
  /** A host service's event socket ({@link HostServiceEvents}); closed when it exits. */
  events?: Server;
  /** Resolves when the process is gone and the record is cleared. */
  gone: Promise<void>;
  /** Set when this program stops it (a stop, a restart, a reconcile): it is not started again. */
  stopping: boolean;
  scopes?: NetworkScopes;
  retiring?: Promise<void>;
}

export interface ServiceSupervisorOptions {
  networkEpoch?: () => string;
  runtimeHash?: () => string | undefined;
  dialLoopback?: (port: number) => Socket;
  machineId?: () => string | undefined;
  /**
   * Exit evidence for recorded host launches; it may mutate their records. A scan runs off the
   * event loop, so every caller rechecks its own state after awaiting it.
   */
  verifyHostExit?: (service?: string) => boolean | Promise<boolean>;
  enrollment?: { orgId: string; deviceId: string };
  /** The device directory (`<dir>/svc/<name>` holds each service's state). */
  deviceDir: string;
  /** The device's workspace root: `<workspace>/downloads` is the service's other write root. */
  workspace: string;
  /** The launcher of this host, read at each start; undefined where services are unsupported. */
  launcher: () => ServiceLauncher | undefined;
  /**
   * The launcher of host services (`spec.host`), read at each start; absent or undefined where
   * host services are unsupported (a host spec is then refused as `unsupported`).
   */
  hostLauncher?: () => ServiceLauncher | undefined;
  /**
   * The local host ceiling. Every host spec requires it.
   */
  hostConsent?: HostConsent;
  /** The poll interval of the consent watch ({@link HOST_CONSENT_POLL_MS}). */
  hostConsentPollMs?: number;
  /** A test seam: false runs no consent watch (the reconcile and connection checks remain). */
  hostConsentWatch?: boolean;
  /** The private alias root of the short socket path strategy ({@link servicePaths}). */
  socketAliasRoot?: string;
  /** A test seam: the first wait of the host event resend timer (`SERVICE_EVENT_RESEND_MS`). */
  eventResendMs?: number;
  readyTimeoutMs?: number;
  /** A test seam: runs right before the launch, after every directory was made and checked. */
  beforeLaunch?: () => Promise<void>;
  /** How long a service without its socket gets to exit ({@link SERVICE_EXITING_GRACE_MS}). */
  exitingGraceMs?: number;
  /**
   * The machine-wide install cache (capybara-hq/plugins#311): a service whose files carry
   * {@link DEVICE_SERVICE_INSTALL_KEY_FILE} gets its install directory from it instead of
   * `<device dir>/svc-install/<id>`. Absent: every install is the device's own.
   */
  installCache?: InstallCache;
  /** Where a warning goes (the device's service log): a start that could not use the cache. */
  warn?: (line: string) => void;
  now?: () => Date;
}

/** The public-network baseline a service runs with, comparable across ensures. */
export function networkKey(n: OperationRules["publicNetwork"] | undefined): string {
  if (!n) return "none";
  if (n === "open") return "open";
  return `allowlist:${[...new Set(n.allowlist.map((h) => h.toLowerCase()))].sort().join(",")}`;
}

/** Ends the caller's wait when `signal` aborts first. */
function withSignal<T>(
  p: Promise<T>,
  signal: AbortSignal,
  opts?: { reason: () => unknown; committed: () => boolean },
): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      if (!opts?.committed()) reject(opts ? opts.reason() : signal.reason);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    p.then(
      (v) => {
        signal.removeEventListener("abort", onAbort);
        resolve(v);
      },
      (e: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(e);
      },
    );
  });
}

const refusePath = (path: string, what: string) =>
  new SandboxScopeDeniedError(
    `${path} is ${what}, not a plain directory or file of the device; remove it and retry`,
  );

/**
 * Makes (or checks) the real directory `base/<parts...>` one component at a time, never following
 * a link: a symbolic link or any other non-directory on the way is refused. The service's state
 * directory is its own write root and persists, so a service may have planted a link there; this
 * program writes outside the sandbox and must never follow one. `base` is the device's own.
 */
export async function realDirectory(base: string, parts: readonly string[]): Promise<string> {
  let dir = base;
  for (const part of parts) {
    dir = join(dir, part);
    for (;;) {
      try {
        const st = await lstat(dir);
        if (st.isSymbolicLink()) throw refusePath(dir, "a symbolic link");
        if (!st.isDirectory()) throw refusePath(dir, "not a directory");
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        try {
          await mkdir(dir, { mode: 0o700 });
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
        }
      }
    }
  }
  return dir;
}

/**
 * Removes what is at `path` unless it is a directory (refused): a link is removed itself, never
 * its target; a hard link loses only this name.
 */
async function removeEntry(path: string): Promise<void> {
  try {
    const st = await lstat(path);
    if (st.isDirectory()) throw refusePath(path, "a directory");
    await unlink(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

/**
 * Writes a spec file inside a {@link realDirectory}: the old entry (whatever it is: a link, a hard
 * link to a file elsewhere) is removed, then a new file is created exclusively without following
 * links, so the write never lands outside the state directory.
 */
async function writeNewFile(path: string, content: Uint8Array): Promise<void> {
  await removeEntry(path);
  const fh = await open(
    path,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    0o600,
  );
  try {
    await fh.writeFile(content);
  } finally {
    await fh.close();
  }
}

/**
 * The resolved `path`, refused unless it lies strictly inside the resolved `parent` (a link swapped
 * in after the checks would point elsewhere).
 */
async function resolvedInside(path: string, parent: string): Promise<string> {
  const [real, base] = await Promise.all([realpath(path), realpath(parent)]);
  if (!real.startsWith(`${base}/`))
    throw new SandboxScopeDeniedError(
      `${path} resolves outside ${parent}; remove the link and retry`,
    );
  return real;
}

/**
 * A relative path of a spec file: no `..`, not absolute, no empty or `.` segment, and nothing that
 * could forge text where it is shown (control and format characters, line separators: the entry
 * appears in status reports).
 */
export function checkRelativePath(p: string, what: string): string {
  if (
    typeof p !== "string" ||
    p.length === 0 ||
    p.length > 512 ||
    isAbsolute(p) ||
    !isSafeText(p) ||
    p.includes("\\") ||
    p.split("/").some((s) => s === "" || s === "." || s === "..") ||
    normalize(p) !== p
  )
    throw new ServiceSpecError(`${what} must be a relative path inside the service's files: ${p}`);
  return p;
}

// Cooperating daemons compare the envelope UUID with their own state directory at
// the last launch boundary. This cannot isolate processes running as the same OS user.
function replaceGeneration(path: string, generation: string) {
  const temp = `${path}.${randomUUID()}`;
  writeFileSync(temp, generation, { flag: "wx", mode: 0o600 });
  try {
    renameSync(temp, path);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
}

function invalidateMarker(dir: string) {
  const path = join(dir, SERVICE_DISPATCH_GENERATION_FILE);
  for (const parent of [dirname(dir), dir]) {
    const st = lstatSync(parent, { throwIfNoEntry: false });
    if (!st) return;
    if (!st.isDirectory()) throw refusePath(parent, "not a plain directory");
  }
  try {
    rmSync(path, { force: true });
    return;
  } catch {
    // A read-only directory may still allow writing the original file. Check
    // the open descriptor first so a link cannot truncate an unrelated file.
    try {
      const fd = openSync(path, constants.O_WRONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const st = fstatSync(fd);
        if (st.isFile() && st.nlink === 1) {
          ftruncateSync(fd, 0);
          return;
        }
      } finally {
        closeSync(fd);
      }
    } catch {
      // A read-only marker can still be atomically replaced.
    }
    replaceGeneration(path, randomUUID());
  }
}

function sweepGenerations(root: string) {
  const st = lstatSync(root, { throwIfNoEntry: false });
  if (!st) return;
  if (!st.isDirectory()) throw refusePath(root, "not a plain directory");
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (entry.isDirectory() && DEVICE_SERVICE_ID_RE.test(entry.name))
      invalidateMarker(join(root, entry.name));
  }
}

/**
 * The named services of one device (browser use spec §5): each runs under the device's local
 * sandbox through the host's {@link ServiceLauncher}, with `process.execPath` as its Node runtime,
 * writing only in its state directory, `<workspace>/downloads` and its install directory until it
 * seals it ({@link DEVICE_SERVICE_INSTALL_ENV}). `ensure` starts a service that
 * is not running (its files are written then, and only then) and is a no-op for a running one
 * with the same network (a changed network restarts it, {@link ServiceSupervisor.ensure}); a
 * service that exits stays stopped until the next `ensure` (never restarted automatically). This
 * program is one process per device, so the table lives in its memory: a service is a child of
 * the launcher's worker and ends with this program. The kernel stops services by stopping the
 * instance: a machine that was offline when the device was suspended keeps its services running
 * until a lifecycle call reaches it after it reconnects (the next idle suspension or machine stop,
 * or the next instance create: each stops them all) or this program ends.
 *
 * A host service (`spec.host`) runs outside the sandbox through the host launcher, only while the
 * owner's consent ({@link HostConsent}) names the digest of the files in its code directory,
 * checked before anything is stopped or written and again on the files read back right before the
 * launch. Its lifetime is not the sandbox's: instance creates, machine stops and suspensions
 * ({@link ServiceSupervisor.stopAll} without `includeHost`) leave it running; an explicit stop, a
 * revoked consent (at once, through the consent watch, connected or not) and this program's end
 * stop it.
 */
/** The outgoing connection's authority, captured before its dispatch generation is discarded. */
type DispatchCut = { readonly generation: string; readonly dirs: ReadonlySet<string> };

export class ServiceSupervisor {
  private networkGeneration = 0;
  private dispatch: { generation: string; signal: AbortSignal; dirs: Set<string> } | undefined;
  private readonly superseded = new WeakSet<AbortSignal>();

  private publishGeneration(dir: string, signal: AbortSignal) {
    signal.throwIfAborted();
    if (this.superseded.has(signal)) throw Error("Superseded service connection");
    if (this.dispatch && this.dispatch.signal !== signal) {
      this.superseded.add(this.dispatch.signal);
      if (!this.invalidateDispatch()) throw Error("Host cleanup pending");
    }
    if (!this.dispatch) {
      this.dispatch = { signal, generation: randomUUID(), dirs: new Set() };
      signal.addEventListener("abort", this.invalidateDispatch, { once: true });
    }
    const { dirs, generation } = this.dispatch;
    if (!dirs.has(dir)) {
      replaceGeneration(join(dir, SERVICE_DISPATCH_GENERATION_FILE), generation);
      dirs.add(dir);
    }
    return generation;
  }

  private discardDispatch() {
    const active = this.dispatch;
    if (!active) return true;
    this.dispatch = undefined;
    active.signal.removeEventListener("abort", this.invalidateDispatch);
    let failed = false;
    for (const dir of active.dirs) {
      try {
        invalidateMarker(dir);
      } catch {
        failed = true;
      }
    }
    return !failed;
  }

  private discardDispatchForHostStop() {
    // The caller already owns host cleanup. Do not start the disconnect fallback again.
    if (this.discardDispatch()) return;
    this.warnDispatch(
      "Cannot invalidate the service dispatch generation. Host service cleanup is in progress.",
    );
  }

  private warnDispatch(message: string) {
    try {
      (this.o.warn ?? console.warn)(message);
    } catch {
      // A diagnostic must never prevent withdrawal.
    }
  }

  private readonly invalidateDispatch = () => {
    // Capture the outgoing authority before the discard drops it.
    const cut = this.dispatch && {
      generation: this.dispatch.generation,
      dirs: new Set(this.dispatch.dirs),
    };
    if (!this.discardDispatch()) {
      // The regular host stop records tree exits. A socket close alone is no proof.
      this.warnDispatch(
        "Cannot invalidate the service dispatch generation. Stopping host services.",
      );
      void this.stopHosts(AbortSignal.timeout(10000), cut).then(
        () =>
          this.warnDispatch("Host services stopped after dispatch generation invalidation failed."),
        () =>
          this.warnDispatch(
            "Host service cleanup pending after dispatch generation invalidation failed.",
          ),
      );
      return false;
    }
    return true;
  };

  private readonly running = new Map<string, Running>();
  /** The ensure or restart in flight per name (they run one after another per name). */
  private readonly starting = new Map<string, Promise<unknown>>();
  private readonly placements: Placements;
  /** Aborts the start in flight per name (a stop during a start), and whether it is a host one. */
  private readonly startCtl = new Map<string, { ctl: AbortController; host: boolean }>();
  private readonly aliasRoot: string;
  private readonly now: () => Date;
  /** The consent watch, while a host service runs ({@link watchHostConsent}). */
  private consentWatch: { close(): void } | undefined;
  /** A consent check is running: a notification meanwhile is covered by the next poll. */
  private consentChecking = false;

  readonly networkAccess: NetworkAccessQueue;
  /** Host service events kept until the provider acknowledges them (`<device dir>/svc-host-events`). */
  private readonly hostEvents: HostServiceEvents;

  constructor(private readonly o: ServiceSupervisorOptions) {
    sweepGenerations(serviceHostRoot(o.deviceDir));
    this.networkAccess = new NetworkAccessQueue(
      join(o.deviceDir, "network-access"),
      () => o.networkEpoch?.() ?? "",
      o.warn ?? console.warn,
    );
    this.placements = new Placements(o.deviceDir);
    this.aliasRoot = o.socketAliasRoot ?? defaultSocketAliasRoot();
    this.now = o.now ?? (() => new Date());
    this.hostEvents = new HostServiceEvents(join(o.deviceDir, "svc-host-events"), o.warn, {
      ...(o.eventResendMs !== undefined && { resendMs: o.eventResendMs }),
    });
  }

  /**
   * The current connection's sender of host service events (`{ op: "service.event", name, seq,
   * body }`), or undefined while disconnected: a new sender is first given every event the
   * provider has not acknowledged yet, in seq order per service. `restart` closes that
   * connection so the program reconnects (used when the provider stops acknowledging).
   */
  setEventSink(sink: ServiceEventSink | undefined, restart?: ServiceEventRestart): void {
    this.hostEvents.setSink(sink, restart);
  }

  /** Drops `sink` if it is still the current sender (its connection closed). */
  clearEventSink(sink: ServiceEventSink): void {
    this.hostEvents.clearSink(sink);
  }

  /** The provider acknowledged a host service's event (`service.event.ack`): no longer kept. */
  ackEvent(name: string, seq: number): Promise<void> {
    return this.hostEvents.ack(name, seq);
  }

  /**
   * The service's status with its state directory (`<device dir>/svc/<name>`) and code directory
   * (`<device dir>/svc-files/<name>`), known before its first start and the same for every start
   * of the name on this device. A running host service reports its own state directory
   * (`<device dir>/svc-host/<name>`).
   */
  status(name: string): DeviceServiceStatus {
    if (!DEVICE_SERVICE_ID_RE.test(name))
      throw new ServiceSpecError(`Invalid device service id: ${name}`);
    const r = this.running.get(name);
    const stateDir = r?.stateDir ?? join(serviceRoot(this.o.deviceDir), name);
    // the entry runs from the read-only code directory (R30), which the kernel reviews (R31)
    const codeDir = join(serviceCodeRoot(this.o.deviceDir), name);
    // a running one names the files it runs, so the kernel can review a start on new ones
    return r
      ? {
          name,
          state: "running",
          startedAt: r.startedAt,
          stateDir,
          codeDir,
          ...(r.filesDigest !== undefined && { filesDigest: r.filesDigest }),
        }
      : { name, state: "stopped", startedAt: null, stateDir, codeDir };
  }

  /** Resolves once the service's current process is gone (now, when none runs). */
  async exited(name: string): Promise<void> {
    await this.running.get(name)?.gone;
  }

  /**
   * Starts the service, or finds it running. A running service started with another network is
   * restarted with the requested one (controller ruling R14): the sandbox's network grant is fixed
   * when the worker starts and cannot be changed in place, so hosts approved later reach the
   * service only through a restart (its state directory, a browser profile included, persists).
   * So is one running other code than the ensure names (its `filesDigest`, else the digest of its
   * files): an upgraded extension's service runs its new files from the next ensure on, decided
   * here on the machine that runs it, whichever replica asks. Without the files, a differing
   * digest answers `files_needed` before the running service is stopped.
   * With `ifRunning` a stopped service stays stopped and its stopped status is answered (R15).
   * Ensures of one name run serially, including replacement and digest checks.
   */
  ensure(
    spec: LocalServiceSpec,
    network: OperationRules["publicNetwork"] | undefined,
    signal: AbortSignal,
    opts: {
      ifRunning?: boolean;
      filesDigest?: string;
      placement?: ServicePlacement;
      launchSignal?: AbortSignal;
    } = {},
  ): Promise<DeviceServiceStatus> {
    signal.throwIfAborted();
    // an ifRunning ensure reads only the name (the kernel sends `{ name, entry: "", args: [],
    // files: {} }`): it never starts a service from the request's spec
    if (opts.ifRunning) checkName(spec.name);
    else checkSpec(spec);
    const name = spec.name;
    const hostRequest =
      spec.host === true && !opts.ifRunning ? this.hostQuestion(spec, opts.filesDigest) : undefined;
    const placement = parseServicePlacement(opts.placement, {
      host: spec.host,
      ifRunning: opts.ifRunning,
    });
    const hostBinding = hostRequest ? this.o.hostConsent?.binding() : undefined;
    let launchCommitted = false;
    const startDeadline = hostRequest && new AbortController();
    const run = this.serialize(name, async () => {
      opts.launchSignal?.throwIfAborted();
      // Both kinds share the code directory. A sandbox ensure has no authority
      // to reap an exiting host, replace its files or choose a host placement.
      if (opts.ifRunning && this.running.get(name)?.spec.host) return this.status(name);
      if (!hostRequest && !opts.ifRunning) {
        const installed = this.placements.read(name);
        if (this.running.get(name)?.spec.host || (installed && !installed.retiredCurrent))
          throw Error("Host placement requires qualified retirement");
      }
      // a host start runs only files the owner allowed: refused before anything is stopped or
      // written, and checked again on the files themselves right before the launch
      const hostDigest = hostRequest?.service.digest;
      if (hostRequest) {
        signal.throwIfAborted();
        // Verify the actual files and entry before switching placements.
        if (spec.files === undefined) {
          await this.checkStoredDigest(name, hostRequest.service.digest);
          await this.checkStoredEntry(name, spec.entry);
        }
        this.requireConsent(name, hostDigest);
        if (!hostBinding || hostBinding !== this.o.hostConsent?.binding())
          throw Error("Host authority withdrawn");
        if (!placement) throw Error("Missing host placement");
        const installed = this.placements.check(
          name,
          placement,
          hostRequest.service.digest,
          spec.entry,
        );
        if (installed && installed.machineId !== this.o.machineId?.())
          throw Error("Placement belongs to another enrollment");
        signal.throwIfAborted();
      }
      // a process that removed its socket is on its way out: it is not running for this ensure
      await this.settleExiting(name);
      const current = this.running.get(name);
      // an ifRunning ensure reads only the name: a running host service stays one
      const host = opts.ifRunning ? current?.spec.host === true : spec.host === true;
      // the effective network now (the device's network may have changed since the start)
      const key = await this.keyOf(host, network);
      // the code the ensure names (an ifRunning ensure names none: it keeps the launched code)
      const wanted = opts.ifRunning
        ? undefined
        : (hostDigest ??
          opts.filesDigest ??
          (spec.files ? deviceServiceFilesDigest(spec.files) : undefined));
      if (current?.spec.host && !this.hostHolds(name, current)) {
        await this.withdraw(name, current, signal);
        throw new ServiceNotRunningError(name);
      }
      if (
        current?.network === key &&
        host === (current.spec.host === true) &&
        (!placement || this.placements.read(name)?.placementId === placement.placementId) &&
        (wanted === undefined || wanted === current.filesDigest)
      )
        return this.status(name);
      if (!current && opts.ifRunning) return this.status(name);
      // under ifRunning a running service is restarted with the new network from the spec it was
      // launched with (the one the kernel reviewed) and the code already in its code directory,
      // which this restart never touches; otherwise a start follows the request's spec, refused
      // before a running service is stopped when its files are missing
      const launch: LocalServiceSpec | undefined = opts.ifRunning ? current?.spec : spec;
      if (launch === undefined) return this.status(name);
      if (!opts.ifRunning && spec.files === undefined)
        await this.checkStoredDigest(name, hostDigest ?? opts.filesDigest);
      opts.launchSignal?.throwIfAborted();
      if (current) {
        if (hostRequest) signal.throwIfAborted();
        current.scopes?.reset(true);
        if (current.spec.host) await this.withdraw(name, current, signal);
        else {
          current.stopping = true;
          await current.proc.stop(SERVICE_STOP_GRACE_MS);
          await current.gone;
        }
      }
      opts.launchSignal?.throwIfAborted();
      const filesDigest = hostDigest ?? opts.filesDigest;
      if (hostRequest) {
        signal.throwIfAborted();
        if (!placement) throw Error("Missing host placement");
        const previous = this.placements.read(name);
        if (
          previous &&
          (previous.placementId !== placement.placementId || typeof previous.launch === "object") &&
          this.o.verifyHostExit &&
          !(await this.o.verifyHostExit(name))
        )
          throw Error("Host placement exit pending");
        // Commit the launch in the same turn as the deadline check and starting it.
        opts.launchSignal?.throwIfAborted();
        signal.throwIfAborted();
        this.placements.install(
          name,
          placement,
          hostRequest.service.digest,
          spec.entry,
          this.o.machineId?.(),
        );
        launchCommitted = true;
      }
      return this.controlledStart(
        name,
        host,
        (startSignal) =>
          this.start(launch, network, key, startSignal, {
            launchSignal: opts.launchSignal,
            hostBinding: hostRequest ? hostBinding : current?.hostBinding,
            ...(opts.ifRunning && current && { storedCode: current }),
            ...(filesDigest !== undefined && { filesDigest }),
          }),
        startDeadline,
      );
    });
    if (!startDeadline) return withSignal(run, signal);
    return withSignal(withSignal(run, startDeadline.signal), signal, {
      committed: () => launchCommitted,
      reason: () => signal.reason,
    });
  }

  /** The launcher a start of this kind uses (the host launcher for a host service). */
  private launcherOf(host: boolean): ServiceLauncher | undefined {
    return host ? this.o.hostLauncher?.() : this.o.launcher();
  }

  /** The comparable network a launch would get now ({@link ServiceLauncher.networkKey}). */
  private async keyOf(
    host: boolean,
    network: OperationRules["publicNetwork"] | undefined,
  ): Promise<string> {
    if (host) return HOST_NETWORK_KEY;
    const launcher = this.o.launcher();
    return launcher?.networkKey ? await launcher.networkKey(network) : networkKey(network);
  }

  /**
   * The digest a host start runs (the SDK digest of the files sent, else the ensure's
   * `filesDigest`, which must then be one), and the corresponding consent question.
   */
  private hostQuestion(spec: LocalServiceSpec, filesDigest: string | undefined) {
    const consent = this.o.hostConsent;
    if (!consent || !this.o.hostLauncher?.()) throw hostUnsupported();
    // the entry is shown to the owner: host paths keep to a conservative set of characters
    for (const path of [spec.entry, ...Object.keys(spec.files ?? {})])
      if (!validHostPath(path))
        throw new ServiceSpecError(
          `A host service path may use only letters, digits and . _ - / @ + (at most 200): ${JSON.stringify(path)}`,
        );
    if (filesDigest !== undefined && !HOST_DIGEST_RE.test(filesDigest))
      throw new ServiceSpecError(
        "A host service's filesDigest must be the SDK digest of its files (sha256:<64 hex>)",
      );
    const sent = spec.files ? deviceServiceFilesDigest(spec.files) : undefined;
    if (sent !== undefined && filesDigest !== undefined && sent !== filesDigest)
      throw new ServiceSpecError(
        `The host service ${spec.name}'s filesDigest ${filesDigest} is not the digest of its files (${sent})`,
      );
    // only the files are consented: env could make them load other code (NODE_OPTIONS, NODE_PATH,
    // DYLD_*, PATH, HOME), so a host service takes none from the request
    if (spec.env !== undefined && Object.keys(spec.env).length > 0)
      throw new ServiceSpecError(
        `A host service takes no env from the request (got ${Object.keys(spec.env).sort().join(", ")}); it runs with the owner's login environment`,
      );
    const digest = sent ?? filesDigest;
    if (digest === undefined)
      throw new ServiceFilesNeededError(spec.name, "no files and no digest");
    return { service: { digest } };
  }
  private requireConsent(name: string, digest: string | undefined) {
    if (!digest) throw new SandboxScopeDeniedError("Host files could not be verified");
    if (!this.o.hostConsent) throw hostUnsupported();
    const reason = this.o.hostConsent.refusal();
    if (reason) throw new HostConsentNeededError(name, digest, reason);
  }
  private serialize<T>(name: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.starting.get(name);
    const run = (async () => {
      await previous?.catch(() => {});
      return fn();
    })();
    this.starting.set(name, run);
    void run
      .finally(() => {
        if (this.starting.get(name) === run) this.starting.delete(name);
      })
      .catch(() => {});
    return run;
  }

  /** Runs a start under an internal signal that a stop or host start timeout aborts. */
  private async controlledStart<T>(
    name: string,
    host: boolean,
    fn: (signal: AbortSignal) => Promise<T>,
    startDeadline?: AbortController,
  ) {
    const ctl = new AbortController();
    this.startCtl.set(name, { ctl, host });
    const deadline = host ? (startDeadline ?? new AbortController()) : undefined;
    const timer = deadline
      ? setTimeout(() => {
          deadline.abort(
            new Error(
              `The host service ${name} did not start within ${HOST_SERVICE_START_TIMEOUT_MS} ms`,
            ),
          );
        }, HOST_SERVICE_START_TIMEOUT_MS)
      : undefined;
    try {
      return await fn(deadline ? AbortSignal.any([ctl.signal, deadline.signal]) : ctl.signal);
    } finally {
      clearTimeout(timer);
      if (this.startCtl.get(name)?.ctl === ctl) this.startCtl.delete(name);
    }
  }

  /**
   * A running service whose socket is gone is stopping on its own (it removes its socket first and
   * exits a moment later): waits up to {@link SERVICE_EXITING_GRACE_MS} for the process to exit,
   * then stops it, so the name is free for a fresh start. Called only under {@link serialize}.
   */
  private async settleExiting(name: string): Promise<void> {
    const r = this.running.get(name);
    if (r?.retiring) return r.retiring;
    if (!r || (await isSocket(join(r.stateDir, SOCKET_NAME)))) return;
    const graceMs = this.o.exitingGraceMs ?? SERVICE_EXITING_GRACE_MS;
    let timer: NodeJS.Timeout | undefined;
    const exited = await Promise.race([
      r.gone.then(() => true),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), graceMs);
      }),
    ]);
    clearTimeout(timer);
    if (exited) return;
    // A lost socket cannot stand in for a queue receipt.
    if (r.spec.host && this.placements.read(name)?.pending.length)
      return this.withdraw(name, r, AbortSignal.timeout(30000));
    // it was stopping on its own: still not a stop by this program, so a request revives it
    await r.proc.stop(SERVICE_STOP_GRACE_MS);
    await r.gone;
  }

  /**
   * Starts again a service that a connection found without its socket (`was`, the record it
   * found): once the old process is gone, the spec it was launched with runs on the code already
   * in its code directory, as an `ifRunning` restart does. A service this program stopped stays
   * stopped; one another caller started meanwhile is answered as it is.
   */
  private async revive(name: string, was: Running, launchSignal: AbortSignal): Promise<Running> {
    await this.settleExiting(name);
    const current = this.running.get(name);
    if (current) return current;
    if (was.stopping) throw new ServiceNotRunningError(name);
    const host = was.spec.host === true;
    const key = await this.keyOf(host, was.launchNetwork);
    await this.controlledStart(name, host, (startSignal) =>
      this.start({ ...was.spec }, was.launchNetwork, key, startSignal, {
        launchSignal,
        hostBinding: was.hostBinding,
        storedCode: was,
      }),
    );
    const started = this.running.get(name);
    if (!started) throw new ServiceNotRunningError(name);
    return started;
  }

  // Remote stops share the ensure queue. A name-only abort could otherwise
  // reach a new host launch while waiting for an earlier start to finish.
  async stopSandbox(name: string, signal: AbortSignal) {
    checkName(name);
    return this.serialize(name, async () => {
      signal.throwIfAborted();
      const r = this.running.get(name);
      if (r?.spec.host || (!r && this.placements.read(name)))
        throw Error("Host stop requires a placement");
      if (!r) return;
      r.stopping = true;
      await r.proc.stop(SERVICE_STOP_GRACE_MS);
      await r.gone;
    });
  }

  // The gateway authenticates machineId before delivery. Only the installed
  // placement or its verified predecessor can echo this tuple.
  async stopHost(stop: HostServiceStop, signal: AbortSignal) {
    const { service: name, placementId } = stop;
    return this.serialize(name, async () => {
      signal.throwIfAborted();
      const bucket = this.placements.read(name);
      const original =
        bucket?.retired === placementId ? bucket.retiredMachineId : bucket?.machineId;
      if (original && original !== stop.machineId) throw Error("Wrong host enrollment");
      if (
        bucket?.retired === placementId ||
        (bucket?.retiredCurrent && bucket.placementId === placementId)
      )
        return stop;
      if (!bucket || bucket.placementId !== placementId) throw Error("Unverified host placement");
      const r = this.running.get(name);
      if (r?.spec.host) await this.withdraw(name, r, signal);
      else if (!this.o.verifyHostExit) throw Error("Host exit evidence unavailable");
      signal.throwIfAborted();
      if (this.o.verifyHostExit && !(await this.o.verifyHostExit(name)))
        throw Error("Host placement exit pending");
      signal.throwIfAborted();
      this.recoverStops(name);
      this.placements.retire(name, placementId);
      return stop;
    });
  }

  private readonly sandboxStops = new WeakMap<Running, Map<number, Promise<void>>>();
  /** Failed host launches (by token) whose exit one stop round is recovering now. */
  private readonly recoveringLaunches = new Set<string>();

  async stop(name: string, signal: AbortSignal, graceMs = SERVICE_STOP_GRACE_MS): Promise<void> {
    this.startCtl.get(name)?.ctl.abort(new Error(`The device service ${name} was stopped`));
    await this.starting.get(name)?.catch(() => {});
    const r = this.running.get(name);
    if (!r) return;
    signal.throwIfAborted();
    if (r.spec.host)
      return this.serialize(name, async () => {
        if (this.running.get(name) === r) await this.withdraw(name, r, signal, graceMs);
      });
    r.stopping = true;
    r.scopes?.reset(true);

    // A shorter grace must not queue behind a pending graceful stop.
    let stops = this.sandboxStops.get(r);
    if (!stops) {
      stops = new Map();
      this.sandboxStops.set(r, stops);
    }
    const pending = stops.get(graceMs);
    if (pending) return pending;
    const stop = r.proc.stop(graceMs).then(() => r.gone);
    stops.set(graceMs, stop);
    try {
      await stop;
    } finally {
      if (stops.get(graceMs) === stop) stops.delete(graceMs);
    }
  }

  /**
   * Stops (never restarts) every running service whose grant no longer holds: its effective
   * network ({@link ServiceLauncher.networkKey} of the network it was launched with) changed since
   * its launch, or cannot be read now (fail closed); the next `ensure` starts it again. A host service has no grant: it is stopped once the
   * owner's consent no longer holds for the files it runs: host services no longer on, or the
   * service no longer approved with them ({@link hostHolds}; the consent watch runs the same check through
   * {@link stopRevokedHostServices} whether or not the device is connected). Wait for in-flight
   * launches and socket revivals before checking each name so an acknowledged reconcile accounts
   * for their grants too.
   */
  async reconcile(signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    const names = new Set([...this.running.keys(), ...this.starting.keys()]);
    await Promise.all(
      [...names].map((name) => {
        const queued = this.serialize(name, async () => {
          signal.throwIfAborted();
          const r = this.running.get(name);
          if (!r) return;
          let holds = false;
          if (r.spec.host === true) {
            // the owner's consent: host services on and these files approved
            holds = this.hostHolds(name, r);
            if (holds) return;
            await this.withdraw(name, r, signal);
            return;
          }
          const launcher = this.o.launcher();
          try {
            const key = launcher?.networkKey
              ? await launcher.networkKey(r.launchNetwork)
              : networkKey(r.launchNetwork);
            holds = key === r.network;
          } catch {
            holds = false;
          }
          if (holds) return;
          r.scopes?.reset(true);
          r.stopping = true;
          await r.proc.stop(SERVICE_STOP_GRACE_MS);
          await r.gone;
        });
        return withSignal(queued, signal);
      }),
    );
  }

  /**
   * Whether a running host service may keep running: host services are on and the owner approved
   * exactly the files it runs (a consent file that cannot be read says no).
   */
  private hostHolds(name: string, r: Running): boolean {
    return (
      !!this.o.hostConsent &&
      !!r.hostBinding &&
      this.o.hostConsent.binding() === r.hostBinding &&
      this.placements.read(name)?.digest === r.filesDigest
    );
  }

  /**
   * Stops (never restarts) every running host service whose consent no longer holds
   * (`capybara-device services revoke`, host services turned off or never, an upgrade's digest
   * never approved, a consent file it cannot trust; {@link hostHolds}). Run by the consent watch,
   * connected or not. A service whose start is in flight is left to that start, which checks
   * itself right before the launch.
   */
  // Caller holds the service queue. Only stop controls bypass the withdrawn ceiling.
  private async withdraw(
    name: string,
    r: Running,
    signal: AbortSignal,
    graceMs = SERVICE_STOP_GRACE_MS,
  ) {
    r.stopping = true;
    try {
      const b = this.placements.read(name);
      if (!b) throw Error("Missing host placement");
      let pending = false;
      const stops: TreeStop[] = [];
      // Fence all reserved queues before the first potentially blocking dial.
      for (const treeId of b.pending) {
        const tree = { service: name, placementId: b.placementId, treeId };
        try {
          if (!this.placements.fence(tree) && !this.placements.recover(tree)) stops.push(tree);
        } catch {
          pending = true;
        }
      }
      for (const tree of stops) {
        try {
          await this.sendTreeStop(r, tree, signal);
        } catch {
          // An interrupted exchange may have already produced an exact receipt.
          try {
            if (this.placements.recover(tree)) continue;
          } catch {}
          pending = true;
        }
      }
      if (pending) throw Error("Host tree cleanup pending");
    } finally {
      await r.proc.stop(graceMs);
      await r.gone;
    }
  }
  /**
   * What the cut owns of a running host. `outside`: the cut never published to it, or nothing is
   * owed there. `owned`: every pending tree was attempted, and only under the cut's generation.
   * `refused`: a tree without an attempted write (a bare reservation, another program's record)
   * or with an attempt under another connection's generation leaves the process owned by work
   * the cut cannot stop.
   */
  private cutScope(name: string, r: Running, cut: DispatchCut) {
    if (!cut.dirs.has(r.stateDir)) return "outside";
    const b = this.placements.read(name);
    if (!b) return "refused";
    if (!b.pending.length) return "outside";
    const owned = b.pending.every((treeId) => {
      const attempts = this.placements.attempts({
        service: name,
        placementId: b.placementId,
        treeId,
      });
      return attempts.length > 0 && attempts.every((generation) => generation === cut.generation);
    });
    return owned ? "owned" : "refused";
  }
  private async sendTreeStop(r: Running, tree: TreeStop, signal: AbortSignal) {
    const conn = await this.dial(r, signal);
    try {
      const data = await this.exchange(
        tree.service,
        conn,
        encodeServiceControlEnvelope({ kind: "stopTree", ...tree }),
        { signal, timeoutMs: 30000 },
      );
      const ack = parseTreeStop(JSON.parse(Buffer.from(data).toString("utf8")), tree);
      this.placements.settled(tree);
      return ack;
    } finally {
      conn.destroy();
    }
  }
  /**
   * Stops every host service. With `cut` (the fallback of a failed dispatch invalidation) it acts
   * only for the outgoing connection ({@link cutScope}): starts are not aborted, hosts the cut does
   * not own keep running, a host with unattributed or mixed trees keeps its debt pending and is
   * reported, and no global verification or recovery runs.
   */
  async stopHosts(signal: AbortSignal, cut?: DispatchCut) {
    // The fallback's own dispatch is already discarded. A dispatch published since (from a
    // reentrant warning) belongs to another connection.
    if (!cut) {
      this.discardDispatchForHostStop();
      for (const { ctl, host } of this.startCtl.values()) if (host) ctl.abort();
    }
    await Promise.allSettled([...this.starting.values()]);
    const results = await Promise.allSettled(
      [...this.running]
        .filter(([, r]) => r.spec.host)
        .map(([name, r]) =>
          this.serialize(name, async () => {
            if (this.running.get(name) !== r) return;
            // Checked synchronously before withdraw marks the instance stopping: nothing is
            // fenced, exchanged or stopped for work the cut cannot prove it owns.
            const scope = cut ? this.cutScope(name, r, cut) : "owned";
            if (scope === "outside") return;
            if (scope === "refused") throw Error("Host tree attribution incomplete");
            await this.withdraw(name, r, signal);
          }),
        ),
    );
    signal.throwIfAborted();
    if (cut) {
      // Each owned host already settled its trees by exact receipt and waited for its exit. A
      // global sweep or recovery would reach hosts and records the cut does not own.
      if (results.some((r) => r.status === "rejected")) throw Error("Host cleanup pending");
      return;
    }
    const names = this.placements.names();
    const occupants = () =>
      names.map((name) => [this.running.get(name), this.starting.get(name)] as const);
    const before = occupants();
    if (this.o.verifyHostExit && !(await this.o.verifyHostExit()))
      throw Error("Host sweep pending");
    // The scan yielded. A placement whose instance or queue changed meanwhile, or one
    // added meanwhile, is not covered by it.
    signal.throwIfAborted();
    const after = occupants();
    if (
      this.placements.names().some((name) => !names.includes(name)) ||
      after.some(([r, s], i) => r !== before[i]?.[0] || s !== before[i]?.[1])
    )
      throw Error("Host sweep pending");
    for (const name of names) this.recoverStops(name);
    if (results.some((r) => r.status === "rejected")) throw Error("Host cleanup pending");
  }
  // Inspect only already recorded obligations. Never fence an ID from a challenge.
  debtExit(machineId: string, work: { service: string; placementId: string; treeId?: string }) {
    const { service: name, placementId, treeId } = work;
    const b = this.placements.read(name);
    if (!b) return false;
    const boot = currentBootId()?.toLowerCase();
    if (!boot) return false;
    if (b.retired === placementId && b.retiredMachineId === machineId)
      return b.retiredBootId === boot && treeId === undefined;
    if (b.bootId !== boot) return false;
    if (
      b.placementId !== placementId ||
      b.machineId !== machineId ||
      this.running.has(name) ||
      this.starting.has(name) ||
      b.launch !== "exited"
    )
      return false;
    if (treeId !== undefined) {
      if (b.stopped.includes(treeId)) return true;
      if (!b.pending.includes(treeId)) return false;
      const tree = { service: name, placementId, treeId };
      return this.placements.fence(tree) || this.placements.recover(tree);
    }
    this.recoverStops(name);
    this.placements.retire(name, placementId);
    return true;
  }
  private recoverStops(name: string) {
    const b = this.placements.requireExit(name);
    for (const treeId of b.pending) {
      const tree = { service: name, placementId: b.placementId, treeId };
      if (!this.placements.fence(tree) && !this.placements.recover(tree))
        throw Error("Host tree cleanup pending");
    }
  }
  async stopRevokedHostServices(): Promise<void> {
    const revoked = [...this.running].filter(
      ([name, r]) => r.spec.host === true && !this.starting.has(name) && !this.hostHolds(name, r),
    );
    await Promise.all(
      revoked.map(async ([name, r]) => {
        if (this.running.get(name) !== r) return;
        await this.serialize(name, async () => {
          if (this.running.get(name) === r)
            await this.withdraw(name, r, AbortSignal.timeout(30000));
        });
      }),
    );
    if (![...this.running.values()].some((r) => r.spec.host === true)) this.unwatchHostConsent();
  }

  /**
   * Watches the consent while a host service runs, on this program's own clock: every change
   * notification of the consent file and every poll ({@link HOST_CONSENT_POLL_MS}) run
   * {@link stopRevokedHostServices}, so a revoke stops the service at once whether or not the
   * device is connected (the owner reconcile runs only while it is).
   */
  private watchHostConsent(): void {
    const consent = this.o.hostConsent;
    if (this.consentWatch || !consent || this.o.hostConsentWatch === false) return;
    this.consentWatch = consent.store.watch(
      () => {
        if (this.consentChecking) return;
        this.consentChecking = true;
        void this.stopRevokedHostServices()
          .catch((error: unknown) =>
            this.o.warn?.(`Cannot check the host service consent: ${(error as Error).message}`),
          )
          .finally(() => {
            this.consentChecking = false;
          });
      },
      { pollMs: this.o.hostConsentPollMs ?? HOST_CONSENT_POLL_MS },
    );
  }

  private unwatchHostConsent(): void {
    this.consentWatch?.close();
    this.consentWatch = undefined;
  }

  /**
   * Stops every sandboxed service (a new instance, a machine stop) and, with `includeHost`, every
   * host service too (the program's end). Host services outlive the sandbox's lifecycle: an idle
   * suspension, a new generation or a machine stop never ends them (local agents spec, call 5).
   */
  async stopAll(opts: { includeHost: boolean; signal?: AbortSignal }): Promise<void> {
    if (opts.includeHost) this.discardDispatchForHostStop();
    const signal = opts.signal ?? AbortSignal.timeout(30_000);
    for (const { ctl, host } of this.startCtl.values())
      if (opts.includeHost || !host) ctl.abort(new Error("Device services were stopped"));
    await Promise.allSettled([...this.starting.values()]);
    const closing = [...this.running].filter(([, r]) => opts.includeHost || !r.spec.host);
    const results = await Promise.allSettled(
      closing.map(([name, r]) =>
        r.spec.host
          ? this.serialize(name, async () => {
              if (this.running.get(name) === r) await this.withdraw(name, r, signal);
            })
          : this.stop(name, signal),
      ),
    );
    if (opts.includeHost) this.unwatchHostConsent();
    // A live exit can lose its process table during shutdown. After every stop
    // has settled, reconcile that exact launch through the restart path. A
    // missing record, another launch or a failed sweep cannot discharge it.
    for (const [index, result] of results.entries()) {
      if (result.status === "fulfilled") continue;
      const service = closing[index];
      if (!service?.[1].spec.host || !this.o.verifyHostExit) throw result.reason;
      const [name, r] = service;
      const prior = this.placements.read(name)?.launch;
      if (
        typeof prior !== "object" ||
        prior.token !== r.hostToken ||
        this.running.has(name) ||
        this.starting.has(name) ||
        !r.stopping ||
        signal.aborted ||
        this.recoveringLaunches.has(prior.token)
      )
        throw result.reason;
      // The scan yields. Another round that observed the same failed launch may
      // not recover it while this one runs; once it confirmed the exit, the
      // launch is no longer the object that round would need.
      this.recoveringLaunches.add(prior.token);
      let verified = false;
      try {
        verified = await this.o.verifyHostExit(name);
      } finally {
        this.recoveringLaunches.delete(prior.token);
      }
      if (!verified || this.running.has(name) || this.starting.has(name) || signal.aborted)
        throw result.reason;
      this.placements.requireExit(name);
    }
    // A previous failed stop may already have removed its running entry.
    if (opts.includeHost)
      for (const name of this.placements.names()) {
        const bucket = this.placements.read(name);
        if (typeof bucket?.launch !== "object") {
          if (bucket?.pending.length) this.recoverStops(name);
          continue;
        }
        signal.throwIfAborted();
        const idle = () => !this.running.has(name) && !this.starting.has(name);
        if (!idle() || !this.o.verifyHostExit || !(await this.o.verifyHostExit(name)) || !idle())
          throw Error("Host exit unverified");
        signal.throwIfAborted();
        this.recoverStops(name);
      }
  }

  /** Called only for the connection losing authority. Queued calls carry the old generation. */
  resetNetworks(): void {
    this.networkGeneration++;
    for (const r of this.running.values()) {
      r.scopes?.reset();
      delete r.scopes;
    }
  }

  syncNetwork(snapshot: ServiceNetworkSnapshot, timing: ReceiptTiming, signal: AbortSignal) {
    const generation = this.networkGeneration;
    const name = snapshot.service;
    const target = this.running.get(name);
    return this.serialize(name, async () => {
      signal.throwIfAborted();
      const epoch = this.o.networkEpoch;
      const r = this.running.get(name);
      if (
        !epoch ||
        generation !== this.networkGeneration ||
        !r ||
        target !== r ||
        r.stopping ||
        r.spec.host
      )
        throw new ServiceNotRunningError(name);
      r.scopes ??= new NetworkScopes(this.o.deviceDir, name, epoch, () => {
        // Retire only this process. A late callback never stops a new launch of the same name.
        if (this.running.get(name) !== r || r.stopping) return;
        r.stopping = true;
        r.retiring = r.proc.stop(0).then(() => r.gone);
        void r.retiring.catch(() => this.o.warn?.("Could not verify browser retirement"));
      });
      const scopes = r.scopes;
      let guard: Awaited<ReturnType<typeof loadNetworkGuard>> | undefined;
      const abort = () => scopes.reset();
      signal.addEventListener("abort", abort, { once: true });
      try {
        return await scopes.sync(
          snapshot,
          timing,
          async (hosts, live, identity) => {
            if (!guard) {
              const runtime = await acquireSealedRuntime(this.o.runtimeHash?.());
              try {
                const file = runtime.stagedFile("dist/sandbox/resolved-address-guard.js");
                if (!file) throw Error("Missing verified sandbox network guard");
                guard = await loadNetworkGuard(file);
              } finally {
                runtime.release();
              }
            }
            if (!live()) throw Error("Service network expired");
            return createNetworkProxy(
              hosts,
              r.launchNetwork ?? { allowlist: [] },
              guard,
              live,
              undefined,
              undefined,
              (authority) => this.networkAccess.reserve(identity(authority)),
            );
          },
          async (frame, lease, beforeSend) => {
            const wait = AbortSignal.any([signal, lease, AbortSignal.timeout(5000)]);
            const conn = await this.dial(r, wait);
            try {
              wait.throwIfAborted();
              const body = encodeServiceNetworkEnvelope(frame);
              // Dialing can outlast one binding. No control bytes have been sent yet.
              beforeSend();
              const reply = await this.exchange(name, conn, body, {
                signal: wait,
                timeoutMs: 5000,
              });
              const ack = decodeServiceNetworkAck(reply, frame);
              if (
                !ack ||
                r.stopping ||
                this.running.get(name) !== r ||
                generation !== this.networkGeneration
              )
                throw Error("Service did not confirm network replacement");
              return ack;
            } finally {
              conn.destroy();
            }
          },
          this.o.dialLoopback,
        );
      } finally {
        signal.removeEventListener("abort", abort);
      }
    });
  }

  /**
   * One `request` connection: sends `body`, resolves the service's one answer. Throws when the
   * service is not running, on timeout and on abort.
   */
  async request(
    name: string,
    body: Uint8Array,
    opts: {
      timeoutMs: number;
      signal: AbortSignal;
      route?: ServiceNetworkRoute;
      admission?: ServiceAdmission;
      launchSignal?: AbortSignal;
    },
  ): Promise<Uint8Array> {
    const admissionSignal = opts.launchSignal
      ? AbortSignal.any([opts.signal, opts.launchSignal])
      : opts.signal;
    const conn = await this.connect(
      name,
      "request",
      admissionSignal,
      opts.admission,
      opts.route,
      opts.launchSignal,
    );
    return this.exchange(name, conn, body, opts);
  }
  async control(control: ServiceControlEnvelope, signal: AbortSignal) {
    const { kind, ...target } = control;
    if (kind !== "stopTree") throw Error("Invalid service control");
    const tree = parseTreeStop(target);
    const name = tree.service;
    return this.serialize(name, async () => {
      signal.throwIfAborted();
      const bucket = this.placements.read(name);
      if (bucket?.retired === tree.placementId || this.placements.fence(tree)) return tree;
      const r = this.running.get(name);
      if (!bucket || bucket.placementId !== tree.placementId)
        throw Error("Unverified service placement");
      if (!r && !bucket.pending.includes(tree.treeId)) {
        // Only the machine can admit a tree. This ID never crossed that boundary.
        this.placements.settled(tree);
        return tree;
      }
      if (this.placements.recover(tree)) return tree;
      if (!r?.spec.host || r.stopping) throw Error("Host tree cleanup pending");
      return this.sendTreeStop(r, tree, signal);
    });
  }
  private exchange(
    name: string,
    conn: Socket,
    body: Uint8Array,
    opts: { signal: AbortSignal; timeoutMs: number; launchSignal?: AbortSignal },
  ): Promise<Uint8Array> {
    return new Promise<Uint8Array>((resolve, reject) => {
      const decoder = new ServiceMessageDecoder();
      let settled = false;
      const finish = (error: Error | undefined, value?: Uint8Array) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        opts.signal.removeEventListener("abort", onAbort);
        conn.destroy();
        if (error) reject(error);
        else resolve(value as Uint8Array);
      };
      const timer = setTimeout(
        () =>
          finish(
            new Error(
              `The device service ${name} did not answer within ${opts.timeoutMs} ms; retry or raise the timeout`,
            ),
          ),
        opts.timeoutMs,
      );
      const onAbort = () =>
        finish(opts.signal.reason instanceof Error ? opts.signal.reason : new Error("aborted"));
      opts.signal.addEventListener("abort", onAbort, { once: true });
      conn.on("data", (chunk: Buffer) => {
        try {
          const [first] = decoder.push(chunk);
          if (first) finish(undefined, first);
        } catch (error) {
          finish(error as Error);
        }
      });
      conn.on("error", (error) => finish(error));
      conn.on("close", () =>
        finish(new Error(`The device service ${name} closed the connection without an answer`)),
      );
      try {
        opts.signal.throwIfAborted();
        opts.launchSignal?.throwIfAborted();
        conn.write(encodeServiceMessage(body));
      } catch (error) {
        finish(error as Error);
      }
    });
  }

  /**
   * Opens a `stream` connection for a dial-in stream whose open body is `{ service }`; the target
   * is always a running service of this device, never another socket.
   */
  async openStream(body: unknown, signal: AbortSignal): Promise<Socket> {
    if (
      typeof body !== "object" ||
      body === null ||
      Object.keys(body).length !== 1 ||
      typeof (body as { service?: unknown }).service !== "string"
    )
      throw new ServiceSpecError("Open a device stream with { service } naming a device service");
    const name = (body as { service: string }).service;
    if (!DEVICE_SERVICE_ID_RE.test(name))
      throw new ServiceSpecError(`Invalid device service id: ${name}`);
    return this.connect(name, "stream", signal);
  }

  /**
   * Connects to a running service's socket and sends the connection's kind. A start in flight is
   * waited for first. A socket that is gone (or refuses) while the process still runs means the
   * service is stopping on its own: it is started again once that process exited
   * ({@link revive}), and the connection goes to the fresh one.
   */
  private async connect(
    name: string,
    kind: "request" | "stream",
    signal: AbortSignal,
    admission?: ServiceAdmission,
    route?: ServiceNetworkRoute,
    launchSignal?: AbortSignal,
  ): Promise<Socket> {
    signal.throwIfAborted();
    const open = async () => {
      signal.throwIfAborted();
      const r = this.running.get(name);
      if (!r) throw new ServiceNotRunningError(name);
      if (r.stopping || (route && (admission || r.spec.host || !r.scopes?.allows(route))))
        throw new ServiceSpecError("No live network scope for this request");
      // a host service whose consent no longer holds (revoked, host services turned off) is
      // never reached, even in the moment before the consent watch stops it
      if (r.spec.host === true && !this.hostHolds(name, r)) {
        await this.withdraw(name, r, signal);
        this.requireConsent(name, r.filesDigest);
        // allowed again meanwhile: it was stopped all the same, so it starts with the next ensure
        throw new ServiceNotRunningError(name);
      }
      if (admission) {
        const owner = this.o.enrollment;
        if (
          !r.spec.host ||
          name !== admission.service ||
          r.stopping ||
          (owner && (owner.deviceId !== admission.deviceId || owner.orgId !== admission.orgId))
        )
          throw Error("Wrong service admission");
        this.placements.reserve(admission, true);
      }
      let conn: Socket;
      try {
        conn = await this.dial(r, signal);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (admission) {
          this.placements.abandonUnsent(admission);
          throw error;
        }
        if (route) throw error;
        if (code !== "ENOENT" && code !== "ECONNREFUSED") throw error;
        conn = await this.dial(await this.revive(name, r, signal), signal);
      }
      let cancelFirst: (() => void) | undefined;
      try {
        // Recheck the connection and host binding after the dispatch fsync.
        if (admission) cancelFirst = this.placements.dispatch(admission);
        signal.throwIfAborted();
        if (route && (!r.scopes?.allows(route) || r.stopping || this.running.get(name) !== r))
          throw new ServiceSpecError("Service network scope retired");
        const active = this.running.get(name);
        if (
          (admission && (active !== r || r.stopping)) ||
          (active?.spec.host && !this.hostHolds(name, active))
        )
          throw Error("Host authority withdrawn");
        if (admission && !launchSignal)
          throw Error("Missing live connection for service admission");
        const dispatchGeneration =
          admission && launchSignal && kind === "request"
            ? this.publishGeneration(r.stateDir, launchSignal)
            : undefined;
        const envelope =
          kind === "request"
            ? encodeServiceRequestEnvelope({
                kind,
                ...(route && { route }),
                ...(admission && dispatchGeneration && { admission, dispatchGeneration }),
              })
            : Buffer.from(JSON.stringify({ kind }));
        // Attribute the attempt to its generation before the write can deliver it.
        if (admission && dispatchGeneration)
          this.placements.markAttempted(admission, dispatchGeneration);
        const frame = encodeServiceMessage(envelope);
        cancelFirst = undefined;
        conn.write(frame);
      } catch (error) {
        conn.destroy();
        if (cancelFirst) cancelFirst();
        else if (admission) this.placements.abandonUnsent(admission);
        throw error;
      }
      return conn;
    };
    // A routed request cannot revive a process. Its confirmed scope and process
    // are checked on both sides of the dial, even during a renewal. Serialize
    // everything that can revive a socket with starts and authority changes.
    const run = route ? open() : this.serialize(name, open);
    return withSignal(run, signal);
  }

  /** Opens a connection to the socket of `r`, tracked until it closes. */
  private async dial(r: Running, signal: AbortSignal): Promise<Socket> {
    signal.throwIfAborted();
    const conn = await new Promise<Socket>((resolve, reject) => {
      const c = createConnection(r.socket);
      const onAbort = () => {
        c.destroy();
        reject(signal.reason instanceof Error ? signal.reason : new Error("aborted"));
      };
      signal.addEventListener("abort", onAbort, { once: true });
      c.once("connect", () => {
        signal.removeEventListener("abort", onAbort);
        resolve(c);
      });
      c.once("error", (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      });
    });
    r.conns.add(conn);
    conn.once("close", () => r.conns.delete(conn));
    return conn;
  }

  private async start(
    spec: LocalServiceSpec,
    network: OperationRules["publicNetwork"] | undefined,
    key: string,
    signal: AbortSignal,
    /**
     * `storedCode`: a restart of a running service (a network change under `ifRunning`) on the
     * code it was launched from. Verify against the same digest source without rewriting it.
     */
    o: {
      launchSignal?: AbortSignal | undefined;
      hostBinding?: string | undefined;
      filesDigest?: string;
      storedCode?: Pick<Running, "filesDigest" | "marked">;
    },
  ): Promise<DeviceServiceStatus> {
    const filesDigest = o.filesDigest;
    const host = spec.host === true;
    if (host && this.placements.requireExit(spec.name).retiredCurrent)
      throw Error("Host placement retired");
    const launcher = this.launcherOf(host);
    if (!launcher)
      throw new SandboxRuntimeError(
        host
          ? hostUnsupported().message
          : "Device services need a macOS host device in this version of capybara-device",
      );
    await this.pruneLegacy();
    const paths = servicePaths(this.o.deviceDir, spec.name, this.aliasRoot, host);
    // every directory and file written here is checked component by component and never through
    // a link: the state directory is the service's own write root, the workspace the agent's
    const stateDir = await realDirectory(this.o.deviceDir, [host ? "svc-host" : "svc", spec.name]);
    const downloads = await realDirectory(this.o.workspace, ["downloads"]);
    const tmpDir = await realDirectory(stateDir, [TMP_NAME]);
    // the code lives apart from the state: `<device dir>/svc-files/<name>`, written only here
    const codeDir = await realDirectory(this.o.deviceDir, ["svc-files", spec.name]);
    // files are (re)written on start only; the state directory is the service's own and kept (a
    // browser profile)
    if (o.storedCode) {
      // launchWith verifies the running generation after the install lease wait.
    } else if (spec.files === undefined) {
      // checked again at the start itself (after a stop, or a concurrent writer)
      const stored = await readStoredDigest(codeDir);
      if (stored === undefined || stored !== filesDigest)
        throw new ServiceFilesNeededError(spec.name, "the stored files changed");
    } else {
      // the code directory holds exactly the spec's files and the digest they were sent under:
      // everything else goes first (never through a link: rm removes a link itself)
      for (const entry of await readdir(codeDir))
        await rm(join(codeDir, entry), { recursive: true, force: true });
      for (const [rel, content] of Object.entries(spec.files)) {
        const parts = rel.split("/");
        const dir = await realDirectory(codeDir, parts.slice(0, -1));
        await writeNewFile(join(dir, parts[parts.length - 1] as string), content);
      }
      if (filesDigest !== undefined)
        await writeNewFile(join(codeDir, DIGEST_NAME), Buffer.from(filesDigest));
    }
    // a host service runs as the machine's user: only the files now in its code directory, read
    // back, decide, whichever path led here (an ensure, a restart on stored code, a revival)
    const hostDigest = host ? await codeDirectoryDigest(codeDir, "host") : undefined;
    if (host) {
      this.requireConsent(spec.name, hostDigest);
      if (hostDigest !== this.placements.read(spec.name)?.digest)
        throw new SandboxScopeDeniedError("Installed host service digest mismatch");
    }
    // what the service installed once (a browser): read only once it sealed it, emptied when
    // its files change; a restart on stored code keeps it as it is. A service that names its
    // install key gets it from the machine-wide cache instead, keyed by that
    // a host service never uses the machine-wide cache: sandboxed services of every connection of
    // the deployment fill and seal it
    const installKey =
      this.o.installCache && !host
        ? await readSmallFile(join(codeDir, DEVICE_SERVICE_INSTALL_KEY_FILE))
        : undefined;
    let lease: InstallLease | undefined;
    let install: { dir: string; sealed: boolean };
    let installRoot: string;
    if (this.o.installCache && !host && validInstallKey(installKey)) {
      try {
        lease = await this.o.installCache.acquire(
          spec.name,
          installKey,
          signal,
          launcher.installVariant?.() ?? "",
        );
      } catch (error) {
        // a cache this start cannot use (its lock held too long, this process's start time
        // unreadable, the root not private, a file system without hard links) falls back to the
        // device's own install directory, and says why
        signal.throwIfAborted();
        lease = undefined;
        this.o.warn?.(
          `The install cache is not used for device service ${spec.name}: ${(error as Error).message}; it installs into the device's own install directory instead`,
        );
      }
    }
    if (lease) {
      install = { dir: lease.dir, sealed: lease.sealed };
      installRoot = (this.o.installCache as InstallCache).root;
      // the device's own copy is kept while it was made for these files (a later fallback reuses
      // it sealed); one made for other files would be emptied by a fallback anyway
      await this.dropDeviceInstall(
        spec.name,
        o.storedCode
          ? (o.storedCode.filesDigest ?? null)
          : (filesDigest ?? (spec.files ? deviceServiceFilesDigest(spec.files) : null)),
      );
    } else {
      // a host service's own install root, which no sandboxed launch is ever given
      install = await this.installDir(
        spec.name,
        o.storedCode
          ? null
          : (filesDigest ?? (spec.files ? deviceServiceFilesDigest(spec.files) : null)),
        host ? "svc-host-install" : "svc-install",
      );
      installRoot = host
        ? serviceHostInstallRoot(this.o.deviceDir)
        : serviceInstallRoot(this.o.deviceDir);
    }
    try {
      return await this.launchWith(spec, network, key, signal, {
        ...o,
        paths,
        stateDir,
        downloads,
        tmpDir,
        codeDir,
        install,
        installRoot,
        lease,
        hostDigest,
      });
    } catch (error) {
      // a launch that never ran (or whose process is gone already) gives its install back
      if (lease && !this.running.has(spec.name)) await lease.release();
      throw error;
    }
  }

  /** The launch of {@link start}, once every directory was made and the install resolved. */
  private async launchWith(
    spec: LocalServiceSpec,
    network: OperationRules["publicNetwork"] | undefined,
    key: string,
    signal: AbortSignal,
    o: {
      launchSignal?: AbortSignal | undefined;
      hostBinding?: string | undefined;
      filesDigest?: string;
      storedCode?: Pick<Running, "filesDigest" | "marked">;
      paths: ReturnType<typeof servicePaths>;
      stateDir: string;
      downloads: string;
      tmpDir: string;
      codeDir: string;
      install: { dir: string; sealed: boolean };
      installRoot: string;
      lease: InstallLease | undefined;
      /** A host service's digest of the files read back from its code directory. */
      hostDigest: string | undefined;
    },
  ): Promise<DeviceServiceStatus> {
    const { filesDigest, paths, stateDir, downloads, tmpDir, codeDir, install, lease } = o;
    const launcher = this.launcherOf(spec.host === true);
    if (!launcher)
      throw new SandboxRuntimeError(
        "Device services need a macOS host device in this version of capybara-device",
      );
    // a socket left by an earlier run would make the bind fail
    await removeEntry(join(stateDir, SOCKET_NAME));
    if (spec.host && paths.alias) await this.makeAlias(paths.alias, stateDir);
    // a host service writes its events to a socket of this program's, beside its own socket (the
    // same short name through the alias); a sandboxed service gets none
    const eventSocket =
      spec.host === true ? join(dirname(paths.socket), SERVICE_EVENT_SOCKET_NAME) : undefined;
    const env: Record<string, string> = {
      // a host service takes no env from the request (refused at the ensure): only the files are
      // consented, and env could make them load other code
      ...(spec.host === true ? {} : spec.env),
      // The worker exports these after its canonical sandbox temp directory.
      ...(paths.tmpAlias && { TMPDIR: paths.tmpAlias, TMP: paths.tmpAlias, TEMP: paths.tmpAlias }),
      [DEVICE_SERVICE_SOCKET_ENV]: paths.socket,
      [DEVICE_SERVICE_STATE_ENV]: stateDir,
      [DEVICE_SERVICE_INSTALL_ENV]: install.dir,
      // resolved, as the service's grant names it
      [DEVICE_SERVICE_WORKSPACE_ENV]: await realpath(this.o.workspace),
      ...(eventSocket !== undefined && { [DEVICE_SERVICE_EVENT_SOCKET_ENV]: eventSocket }),
    };
    await this.o.beforeLaunch?.();
    // the workspace is writable by concurrent sandboxed operations: downloads may have been
    // swapped for a link since it was checked, so the grant takes the resolved paths, each still
    // strictly inside its parent (the workspace, the device's service root)
    const realState = await resolvedInside(
      stateDir,
      spec.host === true ? serviceHostRoot(this.o.deviceDir) : serviceRoot(this.o.deviceDir),
    );
    const realDownloads = await resolvedInside(downloads, this.o.workspace);
    const realCode = await resolvedInside(codeDir, serviceCodeRoot(this.o.deviceDir));
    const realInstall = await resolvedInside(install.dir, o.installRoot);
    const events =
      eventSocket !== undefined ? await this.hostEvents.listen(spec.name, eventSocket) : undefined;
    let hostToken: string | undefined;
    let proc: ServiceProcess;
    let sandboxAlias: string | undefined;
    try {
      signal.throwIfAborted();
      if (spec.host) {
        this.requireConsent(spec.name, o.filesDigest ?? this.placements.read(spec.name)?.digest);
        if (!o.hostBinding || o.hostBinding !== this.o.hostConsent?.binding())
          throw Error("Host authority withdrawn");
        const current = this.placements.read(spec.name);
        if (!current) throw Error("Missing placement");
        env[DEVICE_SERVICE_PLACEMENT_ENV] = current.placementId;
      }
      // Even a fresh transfer can wait for an install lease. Check from the
      // device directory again under the service lock before using the tree.
      if (!spec.host) {
        await this.checkStoredEntry(spec.name, spec.entry);
        if (o.storedCode) {
          const { filesDigest: runningDigest, marked } = o.storedCode;
          // Without a transfer marker we computed the digest from the original
          // files. An unknown digest cannot establish the generation to restart.
          if (marked) await this.checkStoredDigest(spec.name, runningDigest);
          else if (
            !runningDigest ||
            (await codeDirectoryDigest(codeDir, "unmarked")) !== runningDigest
          )
            throw new ServiceFilesNeededError(spec.name, "the running files changed");
        } else if (spec.files === undefined) await this.checkStoredDigest(spec.name, filesDigest);
        signal.throwIfAborted();
      }
      o.launchSignal?.throwIfAborted();
      if (!spec.host && paths.alias) {
        await this.makeAlias(paths.alias, stateDir);
        sandboxAlias = paths.alias;
      }
      proc = await launcher.launch(
        {
          name: spec.name,
          ...(o.launchSignal && { launchSignal: o.launchSignal }),
          ...(spec.host && {
            hostLifecycle: {
              begin: (token: string) => {
                this.placements.begin(
                  spec.name,
                  env[DEVICE_SERVICE_PLACEMENT_ENV] as string,
                  token,
                );
                hostToken = token;
              },
              confirmExit: (name: string, token: string) =>
                this.placements.confirmExit(name, token),
            },
            verifyBeforeSpawn: () => {
              if (!o.hostBinding || o.hostBinding !== this.o.hostConsent?.binding())
                throw Error("Host authority withdrawn");
            },
          }),
          // the code directory exactly as the status reports it (the kernel reviews that path); it
          // was checked link-free above and resolves inside the code root
          argv: [process.execPath, join(codeDir, spec.entry), ...spec.args],
          cwd: stateDir,
          env,
          stateDir,
          writeRoots: [realState, realDownloads, ...(install.sealed ? [] : [realInstall])],
          // the code directory is read only: it is never a write root; so is a sealed install
          readRoots: [
            nodeDirectory(),
            realCode,
            ...(install.sealed ? [realInstall] : []),
            this.o.workspace,
            ...(paths.alias ? [paths.alias] : []),
          ],
          unixSockets: [
            realState,
            ...(paths.alias && dirname(paths.socket) === paths.alias ? [paths.alias] : []),
          ],
          tmpDir,
          ...(network && { network }),
        },
        spec.host && o.launchSignal ? AbortSignal.any([signal, o.launchSignal]) : signal,
      );
    } catch (error) {
      events?.close();
      if (sandboxAlias) await this.removeAlias(sandboxAlias, stateDir).catch(() => {});
      throw error;
    }
    const { files: _files, ...launched } = spec;
    const record: Running = {
      proc,
      ...(hostToken && { hostToken }),
      network: key,
      launchNetwork: network,
      hostBinding: o.hostBinding,
      spec: launched,
      marked: o.storedCode?.marked ?? filesDigest !== undefined,
      filesDigest:
        o.hostDigest ??
        (o.storedCode
          ? o.storedCode.filesDigest
          : (filesDigest ?? (spec.files ? deviceServiceFilesDigest(spec.files) : undefined))),
      startedAt: this.now().toISOString(),
      socket: paths.socket,
      stateDir,
      conns: new Set(),
      ...(events && { events }),
      gone: proc.exited.then(
        () => {},
        () => {},
      ),
      stopping: false,
    };
    let exited = false;
    record.gone = record.gone.then(async () => {
      exited = true;
      record.scopes?.reset(true);
      for (const c of record.conns) c.destroy();
      record.events?.close();
      // published (or let go) before the name is free: the next start finds the sealed install
      await lease?.release();
      if (paths.alias) await this.removeAlias(paths.alias, stateDir).catch(() => {});
      if (this.running.get(spec.name) === record) this.running.delete(spec.name);
    });
    this.running.set(spec.name, record);
    try {
      await waitForSocket(join(stateDir, SOCKET_NAME), {
        timeoutMs: this.o.readyTimeoutMs ?? SERVICE_READY_TIMEOUT_MS,
        signal,
        exited: () => exited,
      });
      signal.throwIfAborted();
      if (spec.host && !this.hostHolds(spec.name, record)) throw Error("Host authority withdrawn");
    } catch (error) {
      await proc.stop(0).catch(() => {});
      await record.gone;
      if (error instanceof SandboxScopeDeniedError) throw error;
      const tail = proc.output().trim().slice(-1000);
      throw new Error(
        `The device service ${spec.name} did not start: ${(error as Error).message}${tail ? `; its output ends: ${tail}` : ""}`,
      );
    }
    if (spec.host === true) this.watchHostConsent();
    return this.status(spec.name);
  }

  /**
   * The service's install directory (`<device dir>/svc-install/<id>`, made link-free) and whether
   * this launch gets it read only: sealed (the service made the regular file
   * {@link DEVICE_SERVICE_INSTALL_SEAL} in it) and filled under `digest`. Anything else is emptied
   * and the launch gets it writable: an unsealed directory holds nothing trustworthy (an earlier
   * process, an older version of the service, may have written anything there), so every unsealed
   * start installs afresh. `digest` null (a restart on the stored code) keeps a sealed directory
   * and empties an unsealed one.
   */
  private async installDir(
    name: string,
    digest: string | null,
    rootName: "svc-install" | "svc-host-install",
  ): Promise<{ dir: string; sealed: boolean }> {
    const root = await realDirectory(this.o.deviceDir, [rootName]);
    const dir = await realDirectory(root, [name]);
    const sealed = await isRegularFile(join(dir, DEVICE_SERVICE_INSTALL_SEAL));
    const record = join(root, `.${name}`);
    const recorded = await readSmallFile(record);
    if (sealed && (digest === null || recorded === digest)) return { dir, sealed: true };
    // never through a link: rm removes a link itself
    for (const entry of await readdir(dir))
      await rm(join(dir, entry), { recursive: true, force: true });
    if (digest !== null && recorded !== digest) await writeNewFile(record, Buffer.from(digest));
    return { dir, sealed: false };
  }

  /**
   * Empties `<device dir>/svc-install/<id>` and drops its record unless the record names `digest`
   * (the files this start runs): the install of a service that moved to the machine-wide cache, no
   * longer of use to a fallback (never through a link: rm removes a link itself).
   */
  private async dropDeviceInstall(name: string, digest: string | null): Promise<void> {
    const root = await realDirectory(this.o.deviceDir, ["svc-install"]);
    if (digest !== null && (await readSmallFile(join(root, `.${name}`))) === digest) return;
    await rm(join(root, name), { recursive: true, force: true });
    await rm(join(root, `.${name}`), { force: true });
  }

  /**
   * Removes what services kept under bare names before ids (core#817): an entry of `svc/` or
   * `svc-files/` whose name is not a service id (an old browser profile with its cookies, old
   * code), once per device directory (the `.ids-v1` record). Never through a link (rm removes a
   * link itself); records (`.`-names) are left alone.
   */
  private async pruneLegacy(): Promise<void> {
    // once per device directory: a later change of the id rule never wipes what ids keep
    const svc = await realDirectory(this.o.deviceDir, ["svc"]);
    const marker = join(svc, LEGACY_PRUNED_MARKER);
    if (await isRegularFile(marker)) return;
    for (const root of [serviceRoot(this.o.deviceDir), serviceCodeRoot(this.o.deviceDir)]) {
      let entries: string[];
      try {
        entries = await readdir(root);
      } catch {
        continue;
      }
      for (const entry of entries)
        if (!entry.startsWith(".") && !DEVICE_SERVICE_ID_RE.test(entry))
          await rm(join(root, entry), { recursive: true, force: true });
    }
    await writeNewFile(marker, Buffer.from("1\n"));
  }

  /** Refuses a start without files unless the stored files were written under `digest`. */
  private async checkStoredDigest(name: string, digest: string | undefined): Promise<void> {
    if (digest === undefined) throw new ServiceFilesNeededError(name, "no files and no digest");
    const codeDir = await realDirectory(this.o.deviceDir, ["svc-files", name]);
    const stored = await readStoredDigest(codeDir);
    if (stored === undefined) throw new ServiceFilesNeededError(name, "no files are stored");
    if (stored !== digest)
      throw new ServiceFilesNeededError(name, "the stored files have another digest");
  }

  /**
   * Refuses (`invalid`) unless `entry` is a regular file in the service's code directory, reached
   * without following a link and without creating anything, and not the digest marker.
   */
  private async checkStoredEntry(name: string, entry: string): Promise<void> {
    let path = this.o.deviceDir;
    const parts = ["svc-files", name, ...entry.split("/")];
    // the digest marker is this program's file, never one of the service's
    if (entry === DIGEST_NAME)
      throw new ServiceSpecError(`The service entry ${entry} is not one of its stored files`);
    for (const [i, part] of parts.entries()) {
      path = join(path, part);
      let st: Awaited<ReturnType<typeof lstat>>;
      try {
        st = await lstat(path);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        throw new ServiceSpecError(`The service entry ${entry} is not one of its stored files`);
      }
      const last = i === parts.length - 1;
      if (last ? !st.isFile() : !st.isDirectory() || st.isSymbolicLink())
        throw new ServiceSpecError(`The service entry ${entry} is not one of its stored files`);
    }
  }

  /** The alias of {@link servicePaths}: a link in this program's own 0700 directory. */
  private async makeAlias(alias: string, stateDir: string): Promise<void> {
    await mkdir(this.aliasRoot, { recursive: true, mode: 0o700 });
    const root = await lstat(this.aliasRoot);
    if (
      !root.isDirectory() ||
      (process.getuid && root.uid !== process.getuid()) ||
      (root.mode & 0o077) !== 0
    )
      throw new Error(
        `The service socket alias root ${this.aliasRoot} is not a private directory of this user; remove it and retry`,
      );
    try {
      const st = await lstat(alias);
      if (st.isSymbolicLink() && (await readlink(alias)) === stateDir) return;
      await unlink(alias);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    await symlink(stateDir, alias);
  }

  /** Removes the alias once its service is gone (only when it is still this service's link). */
  private async removeAlias(alias: string, stateDir: string): Promise<void> {
    const st = await lstat(alias);
    if (st.isSymbolicLink() && (await readlink(alias)) === stateDir) await unlink(alias);
  }
}

/**
 * The directory holding the Node runtime the service runs with (`process.execPath` resolved):
 * the narrowest read root that reaches it.
 */
function nodeDirectory(): string {
  return dirname(realpathSync(process.execPath));
}

/**
 * The digest the code directory's files were written under ({@link readSmallFile}); anything
 * that is not a digest counts as none.
 */
async function readStoredDigest(codeDir: string): Promise<string | undefined> {
  const text = await readSmallFile(join(codeDir, DIGEST_NAME));
  return text !== undefined && FILES_DIGEST_RE.test(text) ? text : undefined;
}

/**
 * A small record file, trimmed: opened without following a link and without blocking (a FIFO),
 * read only from a regular file and at most 257 bytes (a longer or growing file counts as none);
 * anything else counts as none.
 */
async function readSmallFile(path: string): Promise<string | undefined> {
  let fh: Awaited<ReturnType<typeof open>>;
  try {
    fh = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    return undefined;
  }
  try {
    if (!(await fh.stat()).isFile()) return undefined;
    const buf = Buffer.alloc(257);
    const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
    if (bytesRead > 256) return undefined;
    return buf.subarray(0, bytesRead).toString("utf8").trim();
  } finally {
    await fh.close();
  }
}

/** Whether `path` is a socket now (false when it is missing). */
async function isSocket(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isSocket();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

/**
 * The SDK digest ({@link deviceServiceFilesDigest}) of the files in a code directory as they are on
 * disk. Only a host tree may contain a digest record here. Refuse links and special files.
 */
async function codeDirectoryDigest(
  codeDir: string,
  source: "host" | "unmarked",
): Promise<string | undefined> {
  const files: Record<string, Uint8Array> = Object.create(null);
  const walk = async (dir: string, prefix: string): Promise<boolean> => {
    for (const entry of await readdir(dir)) {
      const rel = prefix === "" ? entry : `${prefix}/${entry}`;
      if (rel === DIGEST_NAME) {
        if (source === "unmarked") return false;
        continue;
      }
      const path = join(dir, entry);
      const st = await lstat(path);
      if (st.isDirectory()) {
        if (!(await walk(path, rel))) return false;
        continue;
      }
      if (!st.isFile()) return false;
      const fh = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        if (!(await fh.stat()).isFile()) return false;
        files[rel] = new Uint8Array(await fh.readFile());
      } finally {
        await fh.close();
      }
    }
    return true;
  };
  try {
    return (await walk(codeDir, "")) ? deviceServiceFilesDigest(files) : undefined;
  } catch {
    return undefined;
  }
}

/** Whether `path` is a regular file itself (a link to one is not). */
async function isRegularFile(path: string): Promise<boolean> {
  try {
    return (await lstat(path)).isFile();
  } catch {
    return false;
  }
}

function checkName(name: string): void {
  if (!DEVICE_SERVICE_ID_RE.test(name))
    throw new ServiceSpecError(
      `Invalid device service id ${JSON.stringify(name)}: <extension>.<name> (${DEVICE_SERVICE_ID_RE})`,
    );
}

function checkSpec(spec: LocalServiceSpec): void {
  checkName(spec.name);
  const files = spec.files ?? {};
  for (const rel of Object.keys(files)) checkRelativePath(rel, "A service file path");
  checkRelativePath(spec.entry, "The service entry");
  if (spec.files !== undefined && !(spec.entry in spec.files))
    throw new ServiceSpecError(`The service entry ${spec.entry} is not one of its files`);
  for (const rel of Object.keys(files)) {
    const first = rel.split("/")[0];
    // the code directory holds the digest beside the files
    if (first === DIGEST_NAME)
      throw new ServiceSpecError(
        `The service file ${rel} uses a name the device reserves in the code directory (${DIGEST_NAME})`,
      );
  }
  for (const key of Object.keys(spec.env ?? {}))
    if (
      key === DEVICE_SERVICE_PLACEMENT_ENV ||
      key === DEVICE_SERVICE_SOCKET_ENV ||
      key === DEVICE_SERVICE_STATE_ENV ||
      key === DEVICE_SERVICE_WORKSPACE_ENV
    )
      throw new ServiceSpecError(`${key} is set by the device; leave it out of the service env`);
}

/** Waits until the service created its socket, it exited, the time ran out or `signal` aborted. */
async function waitForSocket(
  path: string,
  o: { timeoutMs: number; signal: AbortSignal; exited: () => boolean },
): Promise<void> {
  const deadline = Date.now() + o.timeoutMs;
  for (;;) {
    o.signal.throwIfAborted();
    if (o.exited()) throw new Error("it exited before it listened on its socket");
    try {
      if ((await stat(path)).isSocket()) return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    if (Date.now() >= deadline)
      throw new Error(`it did not listen on its socket within ${o.timeoutMs} ms`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

/** A host spec on a machine without a host launcher (native Windows) or without the consent. */
function hostUnsupported(): SandboxRuntimeError {
  return new SandboxRuntimeError(
    "Host device services need a macOS or Linux machine in this version of capybara-device",
  );
}
