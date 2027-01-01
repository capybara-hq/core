import { randomBytes } from "node:crypto";
import { mkdirSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import {
  FileSystemGoneError,
  type MachineConsent,
  type SandboxRoots,
  validateSandboxPathShape,
} from "@capybara-hq/plugin-sdk";
import type { DeviceFeature } from "@capybara-hq/plugin-sdk/device-protocol";
import { RunningOperations } from "./activity.js";
import { currentBootId } from "./boot-id.js";
import { CommandLog } from "./command-log.js";
import { forwardSocketPathFor, listConnections, machineDirOfConnection } from "./connections.js";
import { ConsentStore, newConsentEpoch } from "./consent/consent-store.js";
import { outsideSandboxGate } from "./consent/outside-sandbox.js";
import { DebtKeys } from "./debt-keys.js";
import { ConnectionNetns } from "./exec/linux-netns.js";
import type { MacBackendDependencies, MacOperationBackend } from "./exec/mac-operation-backend.js";
import type { MacSelfCheckInput } from "./exec/mac-self-check.js";
import type { StopResult } from "./exec/operation-supervisor.js";
import type { MacWorkerHandle, MacWorkerRequest } from "./exec/operation-worker.js";
import { overlayUpperProblem } from "./exec/overlay-fs.js";
import type { EnvironmentInputs, VerifiedRuntime } from "./exec/runtime-manifest.js";
import { deviceSandboxHome, macUserTempDir, osRoots, RootGuard } from "./exec/shared.js";
import { reapLegacyHosts, settleLegacyOperations } from "./legacy-settlement.js";
import { HOST_RECORD_DIR_NAME } from "./logout-evidence.js";
import {
  type FixedRules,
  fixedRules,
  otherConnectionDirs,
  resolveMachinePath,
} from "./rules/fixed.js";
import type { StagedOwner } from "./server-ops.js";
import { HOST_DIGEST_RE, HostConsent } from "./services/host-consent.js";
import { HostContainment } from "./services/host-containment.js";
import {
  hostServiceLauncher,
  loginEnvironment,
  sweepHostLeftovers,
  sweptHostLauncher,
} from "./services/host-launcher.js";
import {
  defaultInstallCacheRoot,
  InstallCache,
  installCacheScope,
} from "./services/install-cache.js";
import { LocalObservationBroker } from "./services/local-observation.js";
import { macServiceLauncher } from "./services/mac-launcher.js";
import { Placements } from "./services/placements.js";
import { restartSweep } from "./services/restart-journal.js";
import { LocalSessionReadBroker } from "./services/session-read-broker.js";
import {
  ServiceSupervisor,
  serviceCodeRoot,
  serviceHostInstallRoot,
  serviceHostRoot,
  serviceInstallRoot,
  serviceRoot,
} from "./services/supervisor.js";
import { type StagedHello, StagedSessionStates } from "./staged-session.js";
import type { SessionReadOptions } from "./staged-session-read.js";
import { type Credential, deviceWorkspace, readCredential, removeOldFormatFiles } from "./state.js";
import { PROGRAM_VERSION } from "./version.js";

/** The directory in a connection's state directory recording its running host processes. */
export const HOST_RECORD_DIR = HOST_RECORD_DIR_NAME;

/** The host interpreter the output spool helper runs with. */
export const HOST_PYTHON = "/usr/bin/python3";
/** How long a stopped operation gets to end on its own before it is killed (machine stop). */
export const MACHINE_STOP_GRACE_MS = 2000;
/** Timeout of the verified worker self-check. */
export const SELF_CHECK_TIMEOUT_MS = 12_000;
/** A failed self-check is retried by a later report at most this often. */
export const SELF_CHECK_RETRY_MS = 60_000;

/** Trusted construction input of a staged program; nothing here comes off the wire. */
export interface StagedDeviceOptions {
  cred: Credential;
  /** Internal opt-in for a known compatible daemon. Never inferred from login or wire data. */
  localObservationDigest?: string;
  /** Explicit process build pin and local transport bound. Never a wire or login flag. */
  sessionRead?: { daemonDigest: string; transitMs: number };
  /** This connection's state directory (`~/.capybara/device/connections/<deviceId>`). */
  stateDir: string;
  /** The owner's home (default: the user's), for the fixed rules and the hello. */
  home?: string;
  platform?: NodeJS.Platform;
  /** Releases what construction acquired; called by {@link StagedDevice.dispose}. */
  dispose?: () => Promise<void>;
  /** The user's temporary directory holding each connection's `capybara-op-<id>` (a test seam). */
  tempBase?: string;
  /**
   * Test seams (trusted construction only). Production verifies the installed program
   * (`verifyInstalledRuntime`) and runs the macOS self-check on real workers.
   */
  verifyRuntime?: (
    environment: EnvironmentInputs,
    options: { stageIn: string },
  ) => Promise<VerifiedRuntime>;
  selfCheck?: (input: MacSelfCheckInput, signal: AbortSignal) => Promise<string | null>;
  /** How long after a failed self-check a report retries it (default {@link SELF_CHECK_RETRY_MS}). */
  selfCheckRetryMs?: number;
  /** The clock of the self-check retry interval (default: `Date.now`). */
  selfCheckNow?: () => number;
  /** The device's log (a device service start that could not use the install cache, …). */
  log?: (line: string) => void;
  startWorker?: (request: MacWorkerRequest, signal: AbortSignal) => Promise<MacWorkerHandle>;
  /** The owner's login environment host services start with (default: {@link loginEnvironment}). */
  hostLoginEnv?: () => Promise<Record<string, string>>;
  /** The sweep of a previous run's host services (default: {@link sweepHostLeftovers}). */
  sweepHostLeftovers?: typeof sweepHostLeftovers;

  /** Test seams of this connection's backend: its clock and housekeeping tick. */
  backendDependencies?: Pick<MacBackendDependencies, "now" | "watch">;
  /**
   * Linux: whether the OS sandbox can run here (default: `sandboxAvailability`), and the
   * connection's network namespace (default: one per connection, run directory in the connection
   * directory). Test seams.
   */
  sandboxCheck?: () => { ok: true } | { ok: false; reason: string };
  netns?: ConnectionNetns;
  containment?: HostContainment;
}

/** What `start` serves a staged connection with: one per process and machine credential. */
export interface StagedDevice {
  readonly cred: Credential;
  readonly roots: SandboxRoots;

  /** One session state per machine credential ({@link StagedSessionStates}). */
  readonly states: StagedSessionStates;
  initialize(): Promise<void>;
  readonly owner: StagedOwner;
  /** The device's named services (browser use spec §5); stopped with the instance. */
  readonly services: ServiceSupervisor;
  readonly containment?: HostContainment;
  readonly debtKeys?: DebtKeys;
  readonly localObservation?: LocalObservationBroker;
  readonly sessionReads?: SessionReadOptions;
  /** The owner's consent on this machine for this connection (`ceiling.json`). */
  readonly consent: ConsentStore;
  /** The machine's fixed rules now (the deny list includes the other connections' directories). */
  fixed(): FixedRules;
  /** The one verified backend for this credential. */
  backend(): MacOperationBackend;
  /** What a drain waits for: the backend's owned work. */
  drainTarget(): Pick<MacOperationBackend, "lifecycle">;
  /** The hello of a new socket: the program facts and consent. */
  report(opts?: { programVersion?: string; home?: string; bootId?: string }): Promise<StagedHello>;
  /**
   * The consent as the hello reports it (`ConsentStore.read`), or the closed consent when the
   * file cannot be trusted: both switches off, so nothing it guards runs.
   */
  consentReport(): MachineConsent;
  /** `create`: the roots of a new instance; previous sandboxed work stops. */
  create(signal: AbortSignal): Promise<{ roots: SandboxRoots }>;
  resume(signal: AbortSignal): Promise<{ state: "resumed" | "gone" }>;
  suspend(signal: AbortSignal): Promise<void>;
  destroy(signal: AbortSignal): Promise<void>;

  /**
   * Machine stop: no new admission, then every owned operation is exact-stopped; an attempt not
   * settled when `signal` aborts reports `cancel-pending`. Only terminal local stops include hosts.
   */
  cancelOwners(signal: AbortSignal, terminal?: boolean): Promise<OwnedStop[]>;
  /**
   * Takes new admissions again after {@link cancelOwners} when the program goes on serving: the
   * deployment's stop was followed by the provider turning off (close 4004), not by an end.
   */
  resumeAdmission(): Promise<void>;
  /**
   * The program's end: stops every service, host services included, and releases what
   * construction acquired. `start` calls it on every terminal end, never on a network loss.
   */
  dispose(): Promise<void>;
}

/** One exact stop of an owned operation. */
export type OwnedStop = { tag: string; result: StopResult };

/** The stops whose outcome is not confirmed (neither stopped nor already exited). */
export const unconfirmedStops = (stops: readonly OwnedStop[]) =>
  stops.filter((s) => s.result.outcome !== "stopped" && s.result.outcome !== "already-exited");

/**
 * The consent reported while the file cannot be trusted: nothing it guards is allowed. Its
 * epoch is a fresh one ({@link newConsentEpoch}), never the last readable file's.
 */
const closedConsent = (epoch: string): MachineConsent =>
  Object.freeze({
    epoch,
    revision: 1,
    outsideSandbox: false,
    hostServices: false,
  }) as MachineConsent;

/**
 * The bridge socket of one start of the connection directory `stateDir`'s network namespace
 * (holder `pid`): in the machine's `run/` directory, short enough for a socket and unique; in
 * `stateDir` itself when it is not a connection directory (tests).
 */
function bridgeSocketPath(stateDir: string, pid: number): string {
  try {
    return forwardSocketPathFor(
      machineDirOfConnection(stateDir),
      basename(stateDir),
      randomBytes(2).toString("hex"),
    );
  } catch {
    return join(stateDir, "netns", `forward-${pid}.sock`);
  }
}

/**
 * Removes the overlays a previous run of this connection left in `overlayDir` (a crash, or a
 * merge that failed closed and kept its overlay on purpose); returns their names. Said once, in
 * the device's log, by the caller.
 */
export function removeLeftoverOverlays(overlayDir: string): string[] {
  let names: string[];
  try {
    names = readdirSync(overlayDir);
  } catch {
    return [];
  }
  for (const name of names) rmSync(join(overlayDir, name), { recursive: true, force: true });
  return names;
}

/** A directory's real path, or the path itself while it does not exist. */
function real(dir: string): string {
  try {
    return realpathSync.native(dir);
  } catch {
    return dir;
  }
}

/**
 * Builds the verified backend and command journal, the per-credential session state, the consent
 * ceilings and the device services.
 *
 * Linux: bubblewrap, with one network namespace per connection (run directory in the connection
 * directory, stopped on every terminal end) that every sandboxed command and service joins, and
 * each command's writes vetted from its overlay (`<connection dir>/overlay`) before they reach
 * the machine.
 */
export function createStagedDevice(o: StagedDeviceOptions): StagedDevice {
  const { cred, stateDir } = o;
  const platform = o.platform ?? process.platform;
  const debtKeys = new DebtKeys(stateDir, cred, currentBootId, o.log);
  const home = o.home ?? homedir();
  const machineDir = machineDirOfConnection(resolve(stateDir));
  const deviceDir = resolve(cred.dir);
  // the workspace this program computes itself (never one the deployment names): the free-mode
  // write root, `~/.capybara/workspace/<deviceId>`, private to this user
  const workspace = deviceWorkspace(machineDir, cred.deviceId);
  mkdirSync(workspace, { recursive: true, mode: 0o700 });
  const roots = osRoots(deviceDir, workspace);
  // HOME itself may be a symlink. Canonicalize that trusted prefix only, never a
  // skills link planted below it. File admission rechecks the whole path for links.
  if (roots.skills.startsWith(`${home}/`))
    roots.skills = join(resolveMachinePath(home), roots.skills.slice(home.length));

  const guard = new RootGuard(deviceDir, roots);
  // what services install once (a browser), shared by this OS user's devices of the deployment
  const installCache = new InstallCache({
    root: defaultInstallCacheRoot(home),
    scope: installCacheScope(cred.url),
  });
  // the services' profiles (cookies), code and installs: never read or written by an agent
  // operation; a service itself writes its own (the service launcher's rules)
  const serviceDirs = [
    serviceRoot(deviceDir),
    serviceCodeRoot(deviceDir),
    serviceInstallRoot(deviceDir),
    serviceHostRoot(deviceDir),
    serviceHostInstallRoot(deviceDir),
    installCache.root,
  ];
  const tempBase = () => o.tempBase ?? macUserTempDir() ?? real(tmpdir());
  /** The fixed rules now, for agent operations (`services: false`: for a device service). */
  const rulesNow = (forServices: boolean): FixedRules => {
    let workDirs: string[] = [];
    try {
      workDirs = listConnections(machineDir)
        .filter((c) => c.deviceId !== cred.deviceId)
        .map((c) => c.workDir);
    } catch {
      // the directories themselves are listed below
    }
    return fixedRules({
      home,
      stateDir: machineDir,
      connectionDir: stateDir,
      otherConnectionDirs: otherConnectionDirs({
        machineDir,
        deviceId: cred.deviceId,
        tempBase: tempBase(),
        workDirs,
      }),
      ownFreeRoot: workspace,
      ...(forServices ? {} : { extraDenied: serviceDirs }),
    });
  };
  const fixed = () => rulesNow(false);

  const verify = async () => {
    const environment: EnvironmentInputs = { place: "host", pythonPath: HOST_PYTHON, roots };
    // sandboxed workers launch only from the closure this verification stages and seals
    if (o.verifyRuntime) return o.verifyRuntime(environment, { stageIn: stateDir });
    const { verifyInstalledRuntime } = await import("./exec/runtime-manifest.js");
    return verifyInstalledRuntime(environment, undefined, { stageIn: stateDir });
  };

  // Linux: one network namespace for the connection's sandboxed commands and services, and the
  // directory their overlays wait in (both in the connection directory, which every sandboxed
  // command is denied); what a previous run left there is removed now, and said once
  const linux =
    platform === "linux"
      ? {
          netns:
            o.netns ??
            new ConnectionNetns({
              runDir: join(stateDir, "netns"),
              // short: in the connection directory the path passed the socket limit
              bridgeSocket: (pid) => bridgeSocketPath(stateDir, pid),
              ...(o.log && { onDiagnostic: o.log }),
            }),
          overlayDir: join(stateDir, "overlay"),
        }
      : undefined;
  if (linux) {
    const left = removeLeftoverOverlays(linux.overlayDir);
    if (left.length > 0)
      (o.log ?? ((line: string) => console.error(line)))(
        `Removed ${left.length} overlay(s) a previous run left in ${linux.overlayDir} (a command's writes that were never merged: a crash, or a merge that failed closed)`,
      );
  }
  const consent = new ConsentStore(stateDir, cred.credential);
  const outsideSandbox = outsideSandboxGate(consent);
  // the operations executing now, for the local control socket
  const commandLog = new CommandLog(stateDir);
  const running = new RunningOperations();
  let runtimeHash: string | undefined;
  const createBackend = async (): Promise<MacOperationBackend> => {
    const verified = await verify();
    runtimeHash = verified.runtimeHash;
    const { createMacOperationBackend } = await import("./exec/mac-operation-backend.js");
    const options = {
      deviceId: cred.deviceId,
      machineId: debtKeys.machineId,
      stateDir,
      roots,
      fixed,
      outsideSandbox,
      outsideBinding: () => {
        try {
          return consent.binding("outsideSandbox");
        } catch {
          return undefined;
        }
      },
      // HOME of a sandboxed command: the device's own, next to its roots
      sandboxHome: deviceSandboxHome(deviceDir),
      runtimeHash,
      onOperationEnded: (tag: string) => running.endOperation(tag),
      ...(o.log && { onDiagnostic: o.log }),
      ...(linux && { linux }),
    };
    if (platform !== "darwin") {
      // Linux: bubblewrap in the connection's namespace, each command's writes vetted from its
      // overlay; sandboxed commands run only while the sandbox's dependencies are here
      const check = o.sandboxCheck
        ? o.sandboxCheck()
        : (await import("./exec/sandbox-check.js")).sandboxAvailability();
      const upper = linux ? overlayUpperProblem(stateDir) : undefined;
      const startWorker =
        o.startWorker ?? (await import("./exec/operation-worker.js")).startMacOperationWorker;
      const unavailableReason = check.ok ? upper : check.reason;
      return createMacOperationBackend(options, {
        ...o.backendDependencies,
        platform,
        startWorker,
        restrictedSupported: check.ok && upper === undefined,
        ...(unavailableReason !== undefined ? { unavailableReason } : {}),
      });
    }
    // macOS: sandbox support only once a real worker on the verified, sealed runtime proved it

    const startWorker =
      o.startWorker ?? (await import("./exec/operation-worker.js")).startMacOperationWorker;
    const { createRestrictedProof, macRestrictedSelfCheck } = await import(
      "./exec/mac-self-check.js"
    );
    const selfCheck = o.selfCheck ?? macRestrictedSelfCheck;
    // A failed proof can be retried by a later command.
    const proof = createRestrictedProof(
      (signal) =>
        selfCheck({ stateDir, runtimeHash: verified.runtimeHash, platform, startWorker }, signal),
      {
        timeoutMs: SELF_CHECK_TIMEOUT_MS,
        retryMs: o.selfCheckRetryMs ?? SELF_CHECK_RETRY_MS,
        ...(o.selfCheckNow && { now: o.selfCheckNow }),
      },
    );
    await proof.attempt();
    // the real worker records real launch identities: settle its orphans against the real
    // process table (a test's fake worker records fake pids, which must never be signalled)
    const orphans = o.startWorker
      ? undefined
      : (await import("./exec/mac-orphans.js")).macOrphanProcesses;
    return createMacOperationBackend(options, {
      ...o.backendDependencies,
      platform,
      startWorker,
      restrictedSupported: true,
      restrictedProof: proof,
      ...(orphans ? { orphans } : {}),
    });
  };

  // a sandboxed service uses the same verified runtime and proof as a command
  const serviceLauncher = macServiceLauncher({
    deviceId: cred.deviceId,
    stateDir,
    runtimeHash: () => runtimeHash,
    fixed: () => rulesNow(true),
    ...(linux && { netns: linux.netns }),
    startWorker: async (request, signal) => {
      await backend().lifecycle.checkSandbox();
      signal.throwIfAborted();
      return (
        o.startWorker ?? (await import("./exec/operation-worker.js")).startMacOperationWorker
      )(request, signal);
    },
  });
  // a host service runs outside the sandbox as the machine's user with the owner's login
  // environment, only with the owner's consent kept in this connection's directory; every
  // machine but native Windows has the host launcher
  const hostServices = platform !== "win32";
  // Keep the broker with this supervisor across socket loss. A new credential builds
  // another device and can never inherit a process registration or pending challenge.
  const digest = o.localObservationDigest;
  const localObservation =
    hostServices && cred.protocol === 10 && digest && HOST_DIGEST_RE.test(digest)
      ? new LocalObservationBroker(digest)
      : undefined;
  const pin = o.sessionRead;
  const sessionReads =
    hostServices &&
    cred.protocol === 10 &&
    pin &&
    HOST_DIGEST_RE.test(pin.daemonDigest) &&
    Number.isSafeInteger(pin.transitMs) &&
    pin.transitMs > 0 &&
    pin.transitMs < 5000
      ? {
          broker: new LocalSessionReadBroker(pin.daemonDigest),
          transitMs: pin.transitMs,
          consent: () => consent.read(),
        }
      : undefined;
  const hostRecordDir = join(stateDir, HOST_RECORD_DIR);
  // what a previous run of this program left running (it died without stopping them) is killed
  // now, before anything starts; the sweep reads macOS's process table. While it cannot, host
  // services stay off: the next launch tries the sweep again first
  const containment = o.containment ?? new HostContainment(platform);
  const hostPlacements = new Placements(deviceDir);
  const sweep = async (service?: string): Promise<boolean> => {
    if (!hostServices) return false;
    const log = o.log ?? ((line: string) => console.error(line));
    const killed = await (o.sweepHostLeftovers ?? sweepHostLeftovers)(hostRecordDir, {
      warn: log,
      containment,
      ...restartSweep({ stateDir, cred, platform }, hostPlacements),
      ...(service && { service }),
    });
    if (killed === null) return false;
    if (killed.length) log("Waiting for previous host services to exit");
    return killed.length === 0;
  };
  // Started now, before anything can launch; launches and exit checks wait for it.
  const sweptAtStart = cred.protocol !== 8 ? sweep().catch(() => false) : Promise.resolve(false);
  // A pending launcher may itself be why the startup sweep could not finish cleanup.
  // Wait for its observation to end, then require a fresh independent occupancy check.
  let startupObserved = false;
  void sweptAtStart.then(() => {
    startupObserved = true;
  });
  const hostLauncher = sweptHostLauncher(
    hostServiceLauncher({
      loginEnv: o.hostLoginEnv ?? loginEnvironment(),
      recordDir: hostRecordDir,
      containment,
    }),
    async () => (await sweptAtStart) || sweep(),
  );
  const services = new ServiceSupervisor({
    networkEpoch: () => consent.read().epoch,
    runtimeHash: () => runtimeHash,
    ...(linux && { dialLoopback: (port: number) => linux.netns.dialLoopback(port) }),
    machineId: debtKeys.machineId,
    enrollment: { orgId: cred.orgId, deviceId: cred.deviceId },
    deviceDir,
    workspace: roots.workspace,
    launcher: () => (platform === "darwin" || platform === "linux" ? serviceLauncher : undefined),
    hostLauncher: () => (hostServices ? hostLauncher : undefined),
    // host services depend only on the consent's hostServices switch
    hostConsent: new HostConsent(consent),
    ...(localObservation && { localObservation }),
    ...(sessionReads && { localSessionRead: sessionReads.broker }),
    restartInitialized: () => startupObserved && platform === "darwin" && cred.protocol === 10,
    verifyHostExit: (service) => sweep(service).catch(() => false),
    installCache,
    warn: o.log ?? ((line) => console.error(line)),
  });

  let initialization: Promise<void> | undefined;
  let current: MacOperationBackend | undefined;
  const initialize = () =>
    (initialization ??= createBackend().then((value) => {
      removeOldFormatFiles(stateDir);
      current = value;
    }));
  const backend = () => {
    if (!current) throw Error("Verify the device runtime before use");
    return current;
  };
  let reductions = Promise.resolve();
  // the restart advice of a same-boot /8 settlement: logged once per process, not at every
  // reconnect the kernel closes with "Legacy settlement unconfirmed"
  let legacyPending: string | undefined;
  const owner: StagedOwner = {
    log: commandLog,
    running,
    legacyPending: () => legacyPending,
    async settle(proof) {
      // The gateway separately checks the enrollment against the migration fence.
      const original = () => {
        const stored = readCredential(stateDir);
        return (
          cred.protocol === 8 &&
          stored?.protocol === 8 &&
          stored.deviceId === cred.deviceId &&
          stored.orgId === cred.orgId &&
          stored.credential === cred.credential
        );
      };
      if (!original()) return false;
      const life = backend().lifecycle;
      const signal = AbortSignal.timeout(25000);
      life.beginDrain("stop");
      await Promise.all([
        services.stopAll({ includeHost: true, signal }),
        life.stopOwned({ backgroundOnly: false, graceMs: 0, signal }),
      ]);
      await life.settle(signal);
      await life.checkSettled();
      if (proof.evidence.bootId.toLowerCase() === currentBootId()?.toLowerCase()) {
        // Host debt remains with the gateway even if stopping a verified leader succeeds.
        await reapLegacyHosts(hostRecordDir).catch(() => false);
      }
      const result = await settleLegacyOperations(
        stateDir,
        cred.deviceId,
        platform,
        proof,
        cred.credential,
        undefined,
        (message) => {
          if (legacyPending === message) return;
          legacyPending = message;
          (o.log ?? ((line: string) => console.error(line)))(message);
        },
      );
      if (!result || !original() || signal.aborted) return false;
      life.endDrain("stop");
      return result;
    },
    lower(lower, signal) {
      const run = reductions.then(async () => {
        const applied = consent.lower(lower);
        if (applied.complete) return applied.reply;
        await Promise.all([
          lower.hostServices === false && services.stopHosts(signal),
          lower.outsideSandbox === false && backend().stopOutside(signal),
        ]);
        signal.throwIfAborted();
        return consent.complete(lower);
      });
      reductions = run.then(
        () => {},
        () => {},
      );
      return run;
    },
  };
  // The provider fences instance changes. Here every change waits for exact cancellation,
  // including recovered orphans. Host services are independent of the instance.
  let suspended = false;
  let transition = Promise.resolve();
  function change<T>(run: () => Promise<T>): Promise<T> {
    const result = transition.then(run);
    transition = result.then(
      () => {},
      () => {},
    );
    return result;
  }
  const suspend = async (signal: AbortSignal) => {
    signal.throwIfAborted();
    const life = backend().lifecycle;
    life.beginDrain("suspend");
    suspended = true;
    await services.stopAll({ includeHost: false, signal });
    await life.stopOwned({ backgroundOnly: false, graceMs: MACHINE_STOP_GRACE_MS, signal });
    signal.throwIfAborted();
    await life.checkSettled();
  };
  /** The machine stop in flight or last made ({@link StagedDevice.cancelOwners}). */
  let cancelling: Promise<unknown> = Promise.resolve();
  /**
   * The epoch of the closed consent reported while the file cannot be read: a fresh one, so
   * the kernel and device-local accept it as a new state (an epoch they have not seen replaces
   * the stored consent and owes the stops of withdrawn services), kept while the file stays
   * unreadable so repeated reports do not churn. A readable file's own epoch differs from it.
   */
  let closedEpoch: string | null = null;
  const consentReport = (): MachineConsent => {
    try {
      const c = consent.read();
      closedEpoch = null;
      return c;
    } catch {
      closedEpoch ??= newConsentEpoch();
      return closedConsent(closedEpoch);
    }
  };

  return {
    cred,
    roots,

    states: new StagedSessionStates(),
    initialize,
    owner,
    services,
    debtKeys,
    ...(sessionReads && { sessionReads }),
    ...(localObservation && { localObservation }),
    containment,
    consent,

    fixed,
    backend,
    consentReport,
    drainTarget: backend,
    async report(r = {}) {
      await initialize();
      const ownerHome = r.home ?? home;
      const features: DeviceFeature[] = [
        "networkReport",
        "projects",
        // host services run outside the sandbox with the owner's consent
        ...(hostServices ? (["hostServices"] as const) : []),
      ];
      return {
        envelope: {
          program: {
            version: r.programVersion ?? PROGRAM_VERSION,
            os: platform === "darwin" ? "darwin" : "linux",
            arch: process.arch,
            ...(hostServices && { containment: await containment.mode() }),
            ...(r.bootId !== undefined && { bootId: r.bootId }),
          },
        },
        body: {
          roots,
          sessionIsolation: false,
          features,
          ...(validateSandboxPathShape(ownerHome).length === 0 && { home: ownerHome }),

          consent: consentReport(),
        },
      };
    },
    create: (signal) =>
      change(async () => {
        signal.throwIfAborted();
        if (guard.ensure() === "gone")
          throw new FileSystemGoneError(
            "The device directory on this machine existed and is gone. It is not recreated automatically.",
          );
        await suspend(signal);
        signal.throwIfAborted();
        backend().lifecycle.endDrain("suspend");
        suspended = false;
        return { roots };
      }),
    suspend: (signal) => change(() => suspend(signal)),
    destroy: (signal) => change(() => suspend(signal)),
    resume: (signal) =>
      change(async () => {
        signal.throwIfAborted();
        if (guard.ensure() === "gone") return { state: "gone" as const };
        if (suspended) {
          await backend().lifecycle.checkSettled();
          signal.throwIfAborted();
          backend().lifecycle.endDrain("suspend");
          suspended = false;
        }
        return { state: "resumed" as const };
      }),
    cancelOwners(signal, terminal = false) {
      if (terminal) services.beginExit();
      // admits nothing new from the first moment (a `stop` drain, which a provider-off close may
      // end again once this settles); a machine stop ends sandboxed work only: host services
      // keep running
      const stopCommands = async (): Promise<OwnedStop[]> => {
        if (!current) await initialization;
        if (!current) return [];
        current.lifecycle.beginDrain("stop");
        return current.lifecycle.stopOwned({
          backgroundOnly: false,
          graceMs: MACHINE_STOP_GRACE_MS,
          signal,
        });
      };
      const run = (async () => {
        // Start both attempts even on a synchronous throw. If there is no backend yet,
        // check again after service cleanup, including when that cleanup fails.
        const stopServices = async () =>
          terminal
            ? services.stopForExit(signal)
            : services.stopAll({ includeHost: false, signal });
        const commands = current || initialization ? stopCommands() : undefined;
        const sandbox = stopServices();
        const [service, command] = await Promise.allSettled([
          sandbox,
          commands ?? sandbox.then(stopCommands, stopCommands),
        ]);
        const failures: unknown[] = [];
        if (service.status === "rejected") failures.push(service.reason);
        if (command.status === "rejected") failures.push(command.reason);
        const stops = command.status === "fulfilled" ? command.value : [];
        if (failures.length) {
          const pending = unconfirmedStops(stops).map((stop) => stop.tag);
          const detail = pending.length ? `. Operations still stopping: ${pending.join(", ")}` : "";
          throw new AggregateError(failures, failures.map(String).join("; ") + detail);
        }
        return stops;
      })();
      cancelling = run.catch(() => {});
      return run;
    },
    async resumeAdmission() {
      // a machine stop still in flight drains first: its drain is ended only after it settled
      await cancelling;
      current?.lifecycle.endDrain();
    },
    async dispose() {
      // this program ends: every service ends with it, host services included, and the
      // connection's network namespace
      try {
        await services.stopForExit(AbortSignal.timeout(10_000));
      } finally {
        try {
          try {
            await containment.dispose();
          } finally {
            await linux?.netns.stop();
          }
        } finally {
          await o.dispose?.();
        }
      }
      services.assertStopped();
    },
  };
}
