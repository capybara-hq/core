import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import {
  DEFAULT_SANDBOX_ROOTS,
  FileSystemGoneError,
  type SandboxHandle,
  type SandboxPermissionSupport,
  SandboxPermissionUnsupportedError,
  type SandboxRoots,
  type SandboxStopResult,
  validateSandboxPathShape,
} from "@capybara-hq/plugin-sdk";
import type {
  DeviceFeature,
  DeviceLocalPolicySummary,
} from "@capybara-hq/plugin-sdk/device-protocol";
import { RunningOperations } from "./activity.js";
import { CommandLog } from "./command-log.js";
import { ConsentStore } from "./consent/consent-store.js";
import { type Dialog, pickDialog } from "./consent/dialog.js";
import { PromptsQueue } from "./consent/prompts-queue.js";
import { HOST_PYTHON } from "./docker-host.js";
import type { OperationContainerHost } from "./exec/docker-operations.js";
import { credentialIdentity, InstanceBinder, type StoredBinding } from "./exec/instance-binding.js";
import type { LinuxBackendDependencies } from "./exec/linux-operation-backend.js";
import type {
  MacOperationBackend,
  MacOperationBackendOptions,
} from "./exec/mac-operation-backend.js";
import type { MacSelfCheckInput } from "./exec/mac-self-check.js";
import { readStrictOwnerCeiling } from "./exec/operation-types.js";
import type { MacWorkerHandle, MacWorkerRequest } from "./exec/operation-worker.js";
import type { EnvironmentInputs, VerifiedRuntime } from "./exec/runtime-manifest.js";
import { deviceSandboxHome, osRoots, RootGuard } from "./exec/shared.js";
import { issueOwnerReport } from "./owner-report.js";
import type { PolicyStore } from "./policy-store.js";
import { recordProjectRoot, reportedSharedProjectRoots } from "./project-roots.js";
import { policySummary, type StagedOwnerPolicy } from "./server-ops.js";
import { HostConsent } from "./services/host-consent.js";
import {
  hostServiceLauncher,
  loginEnvironment,
  sweepHostLeftovers,
} from "./services/host-launcher.js";
import {
  defaultInstallCacheRoot,
  InstallCache,
  installCacheScope,
} from "./services/install-cache.js";
import { macServiceLauncher } from "./services/mac-launcher.js";
import {
  ServiceSupervisor,
  serviceCodeRoot,
  serviceHostInstallRoot,
  serviceHostRoot,
  serviceInstallRoot,
  serviceRoot,
} from "./services/supervisor.js";
import { type StagedHello, StagedSessionStates } from "./staged-session.js";
import type { Credential } from "./state.js";
import { PROGRAM_VERSION } from "./version.js";

export { HOST_PYTHON };

/** The directory in a connection's state directory recording its running host processes. */
export const HOST_RECORD_DIR = "host-services-run";

/** The interpreter a docker-mode device's helpers run with: the pinned image's. */
const IMAGE_PYTHON = "/usr/bin/python3";
/** How long a stopped operation gets to end on its own before it is killed (machine stop). */
export const MACHINE_STOP_GRACE_MS = 2000;
/**
 * The longest the restricted self-check of one binding may take. The kernel's bind deadline
 * (`OP_DEADLINE_MS`, 30 s) covers verification (the installed-byte hash, about 1 to 3 s) and this
 * check (about 2 to 4 s on a real worker), with room left for the answer.
 */
export const SELF_CHECK_TIMEOUT_MS = 12_000;
/** A failed self-check is retried by a later report at most this often. */
export const SELF_CHECK_RETRY_MS = 60_000;

const UNBOUND_REASON =
  "The instance is not bound yet; the deployment binds it before running operations";

/** The permission support an unbound program reports: nothing runs until the bind. */
export const UNBOUND_SUPPORT: SandboxPermissionSupport = Object.freeze({
  version: 2,
  boundary: "operation",
  restricted: null,
  network: Object.freeze({ openPublic: false, allowlist: false, perOperationHosts: false }),
  outsideSandbox: false,
  background: false,
  unavailableReason: UNBOUND_REASON,
});

/**
 * The operation backend a staged session names for its lifecycle and policy controls while no
 * generation is bound: those controls never use it, and every operation on it is refused.
 */
const UNBOUND_BACKEND = new Proxy(
  {},
  {
    get: () => () => {
      throw new SandboxPermissionUnsupportedError(UNBOUND_REASON);
    },
  },
) as MacOperationBackend;

/** The lifecycle of an unbound program: it owns nothing. */
const IDLE_LIFECYCLE: MacOperationBackend["lifecycle"] = {
  beginDrain: () => {},
  ownership: () => ({ workers: 0, cancellations: 0, collectors: 0, persistence: 0 }),
  settle: async () => {},
  unsettledOtherGenerations: () => 0,
  settleOrphans: async () => {},
  stopOwned: async () => [],
  blockersBesidesLiveBackground: () => 0,
  dispose: () => {},
};

/** Trusted construction input of a staged (protocol 5) program; nothing here comes off the wire. */
export interface StagedDeviceOptions {
  cred: Credential;
  stateDir: string;
  /** The program state root (every connection's state), as the CLI computes it from its env. */
  stateRoot: string;
  policy: PolicyStore;
  /** The owner's home (default: the user's), for the denied secret paths and the hello. */
  home?: string;
  platform?: NodeJS.Platform;
  /** A docker-mode device lends its container to each operation (`DockerContainer`). */
  container?: OperationContainerHost;
  /** Releases what construction acquired; called by {@link StagedDevice.dispose}. */
  dispose?: () => Promise<void>;
  /**
   * The host interpreter the trusted helpers run with in OS mode (the output spool helper and the
   * native helper). A docker-mode device never uses it: its helpers run in helper containers.
   */
  pythonPath?: string;
  /**
   * Test seams (trusted construction only). Production verifies the installed program
   * (`verifyInstalledRuntime`), runs the macOS self-check on real workers and builds each
   * generation's backend with `createHostOperationBackend` / `createDockerOperationBackend`.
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
  /**
   * The device's log: where a docker-mode bind logs which pinned image digest the container
   * matched, and where a device service start says it could not use the install cache.
   */
  log?: (line: string) => void;
  /** The image id (`sha256:…`) the docker-mode device's running container was created from. */
  containerImageDigest?: (containerName: string, signal: AbortSignal) => Promise<string>;
  startWorker?: (request: MacWorkerRequest, signal: AbortSignal) => Promise<MacWorkerHandle>;
  /** The owner's login environment host services start with (default: {@link loginEnvironment}). */
  hostLoginEnv?: () => Promise<Record<string, string>>;
  /** The consent dialog of this machine (default: {@link pickDialog} for it). */
  consentDialog?: Dialog;
  linux?: LinuxBackendDependencies;
  backendDependencies?: Pick<LinuxBackendDependencies, "now" | "watch">;
}

/** What `start` serves a staged connection with: one per process and machine credential. */
export interface StagedDevice {
  readonly cred: Credential;
  readonly mode: "os" | "docker";
  readonly roots: SandboxRoots;
  readonly handle: SandboxHandle;
  /** One session state per machine credential ({@link StagedSessionStates}). */
  readonly states: StagedSessionStates;
  readonly binder: InstanceBinder;
  readonly owner: StagedOwnerPolicy;
  /**
   * The device's named services (browser use spec §5): macOS host devices run them under the
   * local sandbox; elsewhere `service.ensure` answers unsupported. Stopped with the instance.
   */
  readonly services: ServiceSupervisor;
  /** The owner's consent on this machine for this connection (`consent.json`). */
  readonly consent: ConsentStore;
  /**
   * The consent dialog of this machine (a system dialog, or the prompts queue on a headless
   * machine): host service starts ask through it, and so does the first approved
   * outside-sandbox call.
   */
  readonly dialog: Dialog;
  /** The local policy summary a hello and an owner change event carry, read now. */
  policySummary(): DeviceLocalPolicySummary;
  /** The bound generation's backend, or the refusing placeholder while unbound. */
  backend(): MacOperationBackend;
  /** What a drain waits for: the bound backend's owned work (nothing while unbound). */
  drainTarget(): Pick<MacOperationBackend, "lifecycle">;
  /**
   * The hello of a new socket: the program facts for the envelope, and the body with the bound
   * generation, its verified identity and support, and the owner's ceiling.
   */
  report(opts?: { programVersion?: string; home?: string; bootId?: string }): Promise<StagedHello>;
  /** `create`: the roots of a new instance; the bound (now older) generation's tasks are dropped. */
  create(signal: AbortSignal): Promise<{ roots: SandboxRoots }>;
  /**
   * Machine stop: no new admission, then every owned operation is exact-stopped; an attempt not
   * settled when `signal` aborts reports `cancel-pending`.
   */
  cancelOwners(signal: AbortSignal): Promise<OwnedStop[]>;
  /**
   * The program's end: stops every service, host services included, and releases what
   * construction acquired. `start` calls it on every end for good (a stop before the program
   * connected, and every terminal end of the connection), never on a network loss.
   */
  dispose(): Promise<void>;
}

/** One exact stop of an owned operation. */
export type OwnedStop = { operationId: string; result: SandboxStopResult };

/** The stops whose outcome is not confirmed (neither stopped nor already exited). */
export const unconfirmedStops = (stops: readonly OwnedStop[]) =>
  stops.filter((s) => s.result.outcome !== "stopped" && s.result.outcome !== "already-exited");

/**
 * Builds a staged program's production parts (permission activation W3-M): the post-commit
 * binder, which builds one operation backend per bound generation (macOS: the shared backend with
 * restricted support only after the verified manifest and a real worker self-check at bind;
 * Linux: the launcher probe; docker: the container backend), each attested to its binding's
 * runtime hash; the per-credential session states; and the owner policy controls.
 */
export function createStagedDevice(o: StagedDeviceOptions): StagedDevice {
  const { cred, stateDir, stateRoot, policy } = o;
  const platform = o.platform ?? process.platform;
  const pythonPath = o.pythonPath ?? HOST_PYTHON;
  const home = o.home ?? homedir();
  const mode = cred.mode === "docker" ? "docker" : "os";
  if (mode === "docker" && !o.container)
    throw new Error("A docker-mode device needs its container to run operations");
  const hostRoots = osRoots(resolve(cred.dir));
  const roots = mode === "docker" ? { ...DEFAULT_SANDBOX_ROOTS } : hostRoots;
  const handle: SandboxHandle = { id: cred.deviceId };
  const guard = new RootGuard(resolve(cred.dir), hostRoots);
  // what services install once (a browser), shared by this OS user's devices of the deployment
  const installCache = new InstallCache({
    root: defaultInstallCacheRoot(home),
    scope: installCacheScope(cred.url),
  });
  const readOwnerCeiling = () =>
    readStrictOwnerCeiling({ stateDir, stateRoot, deviceId: cred.deviceId, dir: cred.dir, home });

  /** The pinned index digest, once the running container proved to be the pinned image. */
  const containerImage = async (): Promise<string> => {
    const signal = AbortSignal.timeout(60_000);
    const container = o.container as OperationContainerHost;
    const held = await container.operationContainer(signal);
    try {
      const digest = await (o.containerImageDigest ?? inspectContainerImage)(held.name, signal);
      if (!/^sha256:[0-9a-f]{64}$/.test(digest))
        throw new Error(`The device container's image id is not a sha256 digest: ${digest}`);
      // only the pinned image is attested: anything else binds no runtime identity (fail closed)
      const { matchPinnedImage, pinnedPlatform, SANDBOX_IMAGE_PIN } = await import(
        "./exec/docker-image.js"
      );
      const platform =
        "imagePlatform" in container ? container.imagePlatform : pinnedPlatform(process.arch);
      const matched = matchPinnedImage(digest, platform);
      if (matched === undefined) {
        const { RuntimeManifestError } = await import("./exec/runtime-manifest.js");
        throw new RuntimeManifestError(
          `The device container runs image ${digest}, not the pinned sandbox image ` +
            `${SANDBOX_IMAGE_PIN.version} (${SANDBOX_IMAGE_PIN.index}) for ${platform ?? process.arch}`,
        );
      }
      // which digest matched: a change in how Docker reports image ids shows here
      o.log?.(`device container image ${digest} is the pinned ${matched} digest`);
      // recorded as the pinned index whatever the image store reports: constant per program
      // version, so a change of image store is not a changed runtime
      return SANDBOX_IMAGE_PIN.index;
    } finally {
      held.release();
    }
  };

  const verify = async () => {
    const environment: EnvironmentInputs =
      mode === "docker"
        ? {
            // the pinned image's interpreter and shell, probed in a helper container; the host's
            // are never used in docker mode
            place: "image",
            ...((o.container as OperationContainerHost).helpers && {
              helpers: (o.container as OperationContainerHost).helpers,
            }),
            pythonPath: IMAGE_PYTHON,
            roots,
            providerImageDigest: await containerImage(),
          }
        : { place: "host", pythonPath, roots };
    // restricted workers launch only from the closure this verification stages and seals
    if (o.verifyRuntime) return o.verifyRuntime(environment, { stageIn: stateDir });
    const { verifyInstalledRuntime } = await import("./exec/runtime-manifest.js");
    return verifyInstalledRuntime(environment, undefined, { stageIn: stateDir });
  };

  // the operations executing now, for the local control socket
  const running = new RunningOperations();
  const createBackend = async (
    _generation: string,
    binding: StoredBinding,
  ): Promise<MacOperationBackend> => {
    const runtimeHash = binding.runtimeIdentity.runtimeHash;
    // a new generation's backend: no sandboxed service keeps the old generation's runtime or
    // grant (a host service has neither and keeps running)
    await services.stopAll({ includeHost: false, signal: AbortSignal.timeout(30_000) });
    const options: MacOperationBackendOptions = {
      deviceId: cred.deviceId,
      instanceGeneration: binding.instanceGeneration,
      stateDir,
      roots: hostRoots,
      // HOME of a restricted exec on the host: the device's own, next to its roots
      sandboxHome: deviceSandboxHome(resolve(cred.dir)),
      pythonPath,
      // restricted launches run only the sealed runtime this binding attested
      runtimeHash,
      readOwnerCeiling,
      // a background task stays in the running operations until its worker is gone
      onOperationEnded: (operationId) => running.endOperation(operationId),
      // the project directories this connection used, for the ones it shares with another
      onProjectAdmitted: (projectRoot) => recordProjectRoot(stateDir, projectRoot),
      // the services' profiles (cookies), code and installs (the device's own and the machine-wide
      // cache): never read or written by an agent operation
      serviceRoots: [
        serviceRoot(resolve(cred.dir)),
        serviceCodeRoot(resolve(cred.dir)),
        serviceInstallRoot(resolve(cred.dir)),
        serviceHostRoot(resolve(cred.dir)),
        serviceHostInstallRoot(resolve(cred.dir)),
        installCache.root,
      ],
    };
    const deps = o.backendDependencies ?? {};
    if (mode === "docker") {
      const { createDockerOperationBackend } = await import("./exec/docker-operations.js");
      // a command in the container keeps HOME at its working directory (the image's paths); its
      // project roots are the container's paths, never a directory another connection could use
      const {
        roots: _host,
        sandboxHome: _home,
        onProjectAdmitted: _projects,
        serviceRoots: _services,
        ...rest
      } = options;
      return createDockerOperationBackend(
        {
          ...rest,
          // the real directory, as the device container mounts it: helper containers mount these
          // paths and refuse one with a link in it
          hostRoots: osRoots(realDir(resolve(cred.dir))),
          container: o.container as OperationContainerHost,
        },
        { ...deps, ...o.linux },
      );
    }
    const { createHostOperationBackend } = await import("./exec/linux-operation-backend.js");
    if (platform !== "darwin")
      return createHostOperationBackend(options, { platform, linux: { ...deps, ...o.linux } });
    // macOS: restricted support only once a real worker on the verified, sealed runtime proved
    // it here (the binder verified the manifest just before building this backend)
    const startWorker =
      o.startWorker ?? (await import("./exec/operation-worker.js")).startMacOperationWorker;
    const { createRestrictedProof, macRestrictedSelfCheck } = await import(
      "./exec/mac-self-check.js"
    );
    const selfCheck = o.selfCheck ?? macRestrictedSelfCheck;
    // on the bind's critical path, bounded so verify + check stay inside the kernel's bind
    // deadline; a failure is retried by a later report rather than kept for the generation
    const proof = createRestrictedProof(
      (signal) => selfCheck({ stateDir, pythonPath, runtimeHash, platform, startWorker }, signal),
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
    return createHostOperationBackend(options, {
      platform,
      mac: {
        ...deps,
        platform,
        startWorker,
        restrictedSupported: true,
        restrictedProof: proof,
        ...(orphans ? { orphans } : {}),
      },
    });
  };

  // a service is a restricted exec of the operation worker (macOS host devices only for now)
  const serviceLauncher = macServiceLauncher({
    deviceId: cred.deviceId,
    stateDir,
    pythonPath,
    runtimeHash: () => binder.current()?.binding.runtimeIdentity.runtimeHash,
    readOwnerCeiling,
    startWorker: async (request, signal) =>
      (o.startWorker ?? (await import("./exec/operation-worker.js")).startMacOperationWorker)(
        request,
        signal,
      ),
  });
  // a host service runs outside the sandbox as the machine's user with the owner's login
  // environment, only with the owner's consent kept in this connection's directory (consent is
  // per device registration); every machine but native Windows has the host launcher
  const hostServices = platform !== "win32";
  const consent = new ConsentStore(stateDir);
  const prompts = new PromptsQueue(stateDir);
  const dialog = o.consentDialog ?? pickDialog({ queue: prompts, platform });
  // each running host process is recorded in the connection's directory; what a previous run of
  // this program left running (it died without stopping them) is killed now, before anything starts
  const hostRecordDir = join(stateDir, HOST_RECORD_DIR);
  // the sweep reads macOS's process table (`ps -wwE`, `kern.boottime`); elsewhere the lifeline
  // guard alone ends what a killed run left
  if (hostServices && platform === "darwin") {
    const log = o.log ?? ((line: string) => console.error(line));
    // a failure to read the process table is logged and never blocks the start
    const killed = sweepHostLeftovers(hostRecordDir, { warn: log });
    if (killed.length > 0)
      log(`Stopped ${killed.length} host service process(es) left by a previous run`);
  }
  const hostLauncher = hostServiceLauncher({
    loginEnv: o.hostLoginEnv ?? loginEnvironment(),
    recordDir: hostRecordDir,
  });
  const services = new ServiceSupervisor({
    deviceDir: resolve(cred.dir),
    workspace: hostRoots.workspace,
    launcher: () => (mode === "os" && platform === "darwin" ? serviceLauncher : undefined),
    hostLauncher: () => (hostServices ? hostLauncher : undefined),
    // host services depend only on the consent's hostServices switch and per-service approvals
    hostConsent: new HostConsent(consent, { dialog: () => dialog, queue: prompts }),
    installCache,
    warn: o.log ?? ((line) => console.error(line)),
  });

  const binder = new InstanceBinder({
    deviceId: cred.deviceId,
    credentialIdentity: credentialIdentity(cred.credential),
    stateDir,
    createBackend,
    verify,
    ownerReport: async () => owner.report(),
  });
  const owner: StagedOwnerPolicy = {
    store: policy,
    // operations and policy changes are recorded in the owner's local command log
    log: new CommandLog(stateDir),
    running,
    report: () =>
      issueOwnerReport({ stateDir, stateRoot, deviceId: cred.deviceId, dir: cred.dir, home }),
    reconcile: async (signal) => {
      await binder.current()?.backend.reconcileOwnerCeiling(signal);
      // services hold a grant fixed at launch too: one whose ceiling changed is stopped
      await services.reconcile(signal);
    },
  };
  const backend = () => binder.current()?.backend ?? UNBOUND_BACKEND;
  const summary = () => {
    const current = policy.current();
    // only the shared roots the owner listed for this connection reach the deployment
    return policySummary(current, {
      mode,
      sharedProjectRoots: reportedSharedProjectRoots(
        stateRoot,
        cred.deviceId,
        current.projectPaths,
      ),
    });
  };

  return {
    cred,
    mode,
    roots,
    handle,
    states: new StagedSessionStates(),
    binder,
    owner,
    services,
    consent,
    dialog,
    backend,
    policySummary: summary,
    drainTarget: () => binder.current()?.backend ?? { lifecycle: IDLE_LIFECYCLE },
    async report(r = {}) {
      const bound = binder.current();
      const permissionSupport = bound
        ? await bound.backend.permissionSupport(bound.handle, AbortSignal.timeout(30_000))
        : UNBOUND_SUPPORT;
      const ownerHome = r.home ?? home;
      // both modes report refused hosts: the macOS proxy's and the Linux forwarder's refusals
      // (a local-Docker device runs the Linux agent in its container)
      // loopback ports are applied by the macOS service launcher (a host device on macOS only)
      const features: DeviceFeature[] = [
        "networkReport",
        "projects",
        "projectReach",
        ...(mode === "os" && platform === "darwin" ? (["loopbackPorts"] as const) : []),
        // host services run on macOS host devices (the host launcher and the consent store)
        ...(hostServices ? (["hostServices"] as const) : []),
      ];
      return {
        envelope: {
          program: {
            version: r.programVersion ?? PROGRAM_VERSION,
            os: platform === "darwin" ? "darwin" : "linux",
            arch: process.arch,
            ...(r.bootId !== undefined && { bootId: r.bootId }),
          },
        },
        body: {
          mode,
          roots,
          sessionIsolation: false,
          features,
          // a container device offers only its container's workspace: the host's home is no base
          ...(mode === "os" &&
            validateSandboxPathShape(ownerHome).length === 0 && { home: ownerHome }),
          policy: summary(),
          permissionSupport,
          ownerCeiling: owner.report(),
          instanceGeneration: bound?.binding.instanceGeneration ?? null,
          ...(bound && { runtimeIdentity: bound.binding.runtimeIdentity }),
        },
      };
    },
    async create(signal) {
      signal.throwIfAborted();
      if (guard.ensure() === "gone")
        throw new FileSystemGoneError(
          "The device directory on this machine existed and is gone. It is not recreated automatically.",
        );
      // a new instance replaces the bound generation: its background tasks and sandboxed services
      // end (host services are not the instance's)
      await binder.dropOlderGenerations(signal);
      await services.stopAll({ includeHost: false, signal });
      return { roots };
    },
    async cancelOwners(signal) {
      // a suspension or machine stop ends sandboxed work only: host services keep running
      await services.stopAll({ includeHost: false, signal });
      const bound = binder.current();
      if (!bound) return [];
      bound.backend.lifecycle.beginDrain();
      return bound.backend.lifecycle.stopOwned({
        backgroundOnly: false,
        graceMs: MACHINE_STOP_GRACE_MS,
        signal,
      });
    },
    async dispose() {
      // this program ends: every service ends with it, host services included
      await services.stopAll({ includeHost: true, signal: AbortSignal.timeout(10_000) });
      await o.dispose?.();
    },
  };
}

/** A directory's real path, or the path itself while it does not exist. */
function realDir(dir: string): string {
  return existsSync(dir) ? realpathSync(dir) : dir;
}

/** The image id the container was created from (`docker inspect`), never a mutable tag. */
async function inspectContainerImage(name: string, signal: AbortSignal): Promise<string> {
  const { execFile } = await import("node:child_process");
  return new Promise((resolve, reject) => {
    execFile(
      "docker",
      ["inspect", "--type", "container", "--format", "{{.Image}}", name],
      { signal, timeout: 30_000 },
      (error, stdout) => (error ? reject(error) : resolve(String(stdout).trim())),
    );
  });
}
