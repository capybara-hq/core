import { createHash } from "node:crypto";
import type { Server, Socket } from "node:net";
import { join } from "node:path";
import {
  type DeviceServiceStatus,
  type OperationRules,
  SandboxScopeDeniedError,
} from "@capybara-hq/plugin-sdk";
import type { ReceiptTiming } from "../../deadlines.js";
import { SandboxRuntimeError } from "../../exec/operation-types.js";
import type { HostConsent } from "../host-consent.js";
import type { HostServiceEvents } from "../host-events.js";
import type { InstallCache } from "../install-cache.js";
import type { NetworkAccessQueue } from "../network-access.js";
import type { NetworkScopes } from "../network-scopes.js";
import type { Placements } from "../placements.js";
import type { LocalObservationSink, SupervisedHost } from "../supervised-observation.js";
import type { LocalSessionReadSink } from "../supervised-read.js";

/**
 * The longest unix socket path a service is given, in bytes: macOS's `sun_path` holds 104 bytes
 * including the terminating NUL (Linux's 108), so 103 fits both.
 */
export const MAX_SERVICE_SOCKET_PATH_BYTES = 103;

/** The socket's file name inside the state directory: one byte, to leave room for the path. */
export const SOCKET_NAME = "s";
/** The service's temporary directory inside the state directory. */
export const TMP_NAME = "tmp";
/** Linux sun_path includes the terminating NUL. Chromium appends this suffix to TMPDIR. */
const LINUX_SOCKET_BYTES = 108;
const SINGLETON_SOCKET = "org.chromium.Chromium.XXXXXX/SingletonSocket";
/** The file in the code directory holding the digest the spec files were written under. */
export const DIGEST_NAME = ".files-digest";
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
export const LEGACY_PRUNED_MARKER = ".ids-v1";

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
  localReadPlacementId?: string;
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
  readonly localSessionRead?: Socket;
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

export interface Running {
  /** A serialized stop already handed to this host when program exit cut its reply wait. */
  activeTreeStop?: string;
  hostLaunch?: SupervisedHost;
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
  restartInitialized?: () => boolean;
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
  localObservation?: LocalObservationSink;
  localSessionRead?: LocalSessionReadSink;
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

/** The outgoing connection's authority, captured before its dispatch generation is discarded. */
export type DispatchCut = { readonly generation: string; readonly dirs: ReadonlySet<string> };

/** Shared internal context passed from ServiceSupervisor to its focused submodules. */
export interface SupervisorContext {
  assertAdmitting(): void;
  readonly admissionClosed: AbortSignal;
  exit?: {
    started: number;
    failed: Set<string>;
    outstanding: number;
    waiters: number;
    rejected: number;
  };
  readonly o: ServiceSupervisorOptions;
  readonly running: Map<string, Running>;
  readonly starting: Map<string, Promise<unknown>>;
  readonly placements: Placements;
  readonly startCtl: Map<string, { ctl: AbortController; host: boolean }>;
  readonly sandboxStops: WeakMap<Running, Map<number, Promise<void>>>;
  readonly recoveringLaunches: Set<string>;
  readonly aliasRoot: string;
  readonly now: () => Date;
  readonly hostEvents: HostServiceEvents;
  readonly networkAccess: NetworkAccessQueue;
  getNetworkGeneration(): number;
  serialize<T>(name: string, fn: () => Promise<T>): Promise<T>;
  status(name: string): DeviceServiceStatus;
  launcherOf(host: boolean): ServiceLauncher | undefined;
  keyOf(host: boolean, network: OperationRules["publicNetwork"] | undefined): Promise<string>;
  dial(r: Running, signal: AbortSignal): Promise<Socket>;
  withdraw(name: string, r: Running, signal: AbortSignal, graceMs?: number): Promise<void>;
  publishGeneration(dir: string, signal: AbortSignal): string;
  discardDispatchForHostStop(): void;
  stop(name: string, signal: AbortSignal, graceMs?: number): Promise<void>;
  revive(name: string, was: Running, launchSignal: AbortSignal): Promise<Running>;
  hostQuestion(
    spec: LocalServiceSpec,
    filesDigest: string | undefined,
  ): { service: { digest: string } };
  requireConsent(name: string, digest: string | undefined): void;
  hostHolds(name: string, r: Running): boolean;
  watchHostConsent(): void;
  unwatchHostConsent(): void;
  recoverStops(name: string): void;
}

/** Re-exported timing type for submodules. */
export type { ReceiptTiming };

/** The public-network baseline a service runs with, comparable across ensures. */
export function networkKey(n: OperationRules["publicNetwork"] | undefined): string {
  if (!n) return "none";
  if (n === "open") return "open";
  return `allowlist:${[...new Set(n.allowlist.map((h) => h.toLowerCase()))].sort().join(",")}`;
}

/** Ends the caller's wait when `signal` aborts first. */
export function withSignal<T>(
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

export const refusePath = (path: string, what: string) =>
  new SandboxScopeDeniedError(
    `${path} is ${what}, not a plain directory or file of the device; remove it and retry`,
  );

/** A host spec on a machine without a host launcher (native Windows) or without the consent. */
export function hostUnsupported(): SandboxRuntimeError {
  return new SandboxRuntimeError(
    "Host device services need a macOS or Linux machine in this version of capybara-device",
  );
}
