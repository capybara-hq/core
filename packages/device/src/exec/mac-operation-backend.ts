import { resolve } from "node:path";
import {
  type DeviceProvider,
  type ExecResult,
  type OperationRules,
  parseSandboxBrowseScope,
  parseSandboxOperationScope,
  parseSandboxPreparationScope,
  type SandboxBackground,
  type SandboxHandle,
  type SandboxOperation,
  type SandboxOperationScope,
  SandboxPermissionUnsupportedError,
  type SandboxRoots,
  SandboxScopeDeniedError,
  type SandboxStopResult,
  validateSandboxPathShape,
} from "@capybara-hq/plugin-sdk";
import { MachineFiles } from "../files/ops.js";
import { coveredBy, type FixedRules, resolveMachinePath } from "../rules/fixed.js";
import { effectiveWriteRoots } from "../rules/write-roots.js";
import type { ConnectionNetns } from "./linux-netns.js";
import type { OrphanProcesses } from "./mac-orphans.js";
import {
  type DrainReason,
  MacOperationSupervisor,
  type SupervisorOptions,
  type SupervisorOwnership,
} from "./operation-supervisor.js";
import { digest, within } from "./operation-types.js";
import type { MacWorkerHandle, MacWorkerRequest } from "./operation-worker.js";

/** Trusted construction input of the operation backend; nothing here comes off the wire. */
export interface MacOperationBackendOptions {
  deviceId: string;
  instanceGeneration: string;
  stateDir: string;
  roots: SandboxRoots;
  /**
   * The machine's fixed rules now (the deny list and the protected paths), read for every
   * operation: another connection logged in meanwhile is denied from the next operation on.
   */
  fixed: () => FixedRules;
  /**
   * The owner's consent to running a call outside the sandbox (device model spec §6.1, phase 1):
   * resolves when this call may run outside, after the machine's dialog when the switch is off;
   * throws (`outside_sandbox_refused`) otherwise. Called before anything of the call is admitted.
   */
  outsideSandbox: (scope: SandboxOperationScope, signal?: AbortSignal) => Promise<void>;
  /** The runtime hash this generation's binding attested; sandboxed launches run only it. */
  runtimeHash?: string;
  /** The device's sandbox home (`<device dir>/home`): HOME of a sandboxed command. */
  sandboxHome?: string;
  /** The connection's temporary directory (default: the worker's, `capybara-op-<deviceId>`). */
  tempDir?: string;
  /** The private directory retained output spools live in (default: `stateDir`). */
  outputDir?: string;
  /** Called when an operation's worker is gone: feeds the control socket's running operations. */
  onOperationEnded?: (operationId: string) => void;
  /** A diagnostic line for the device's log (a refused write root). */
  onDiagnostic?: (text: string) => void;
  /**
   * Linux: the connection's network namespace (every sandboxed command joins it; started here
   * before the first one, stopped by the staged device on every terminal end) and its overlay
   * directory (`<connection dir>/overlay`, where each command's writes wait to be vetted).
   */
  linux?: {
    netns: ConnectionNetns;
    overlayDir: string;
    /** The interpreter of the overlay lister (default `/usr/bin/python3`). */
    pythonPath?: string;
  };
}

/** What one platform contributes: its worker and its proven support. */
export interface MacBackendDependencies {
  platform?: NodeJS.Platform;
  startWorker?: (request: MacWorkerRequest, signal: AbortSignal) => Promise<MacWorkerHandle>;
  /** Sandboxed operations may run (the platform runtime proved its support). */
  restrictedSupported?: boolean;
  /** Why sandboxed operations are unavailable, reported instead of the default. */
  unavailableReason?: string;
  /** Sandboxed operations run only while this proof holds (the macOS worker self-check). */
  restrictedProof?: RestrictedProof;
  now?: () => number;
  /** Linux: the overlay merge's test seams. Never set in production. */
  overlaySeams?: MacWorkerRequest["overlaySeams"];
  /** The supervisor's housekeeping tick while work is live (default: every second). */
  watch?: (tick: () => Promise<void>) => () => void;
  /** The process table unknown work with a launch identity is settled against (macOS). */
  orphans?: OrphanProcesses;
  reapOrphan?: SupervisorOptions["reapOrphan"];
}

/** A sandbox support proof that can fail transiently and be retried. */
export interface RestrictedProof {
  /** Null while the proof holds; otherwise why sandboxed execution is unavailable. */
  failure(): string | null;
  /** Retries a failed proof when its retry interval allows (bounded); never throws. */
  refresh(): Promise<void>;
}

export type MacOperationBackend = Required<
  Pick<
    DeviceProvider,
    "permissionSupport" | "operation" | "browse" | "prepare" | "revokeOperation" | "background"
  >
> & {
  /** The owner lifecycle: graceful drain over what the supervisor owns (never a PID scan). */
  lifecycle: {
    beginDrain(reason?: DrainReason): void;
    /** Ends a `stop` drain the program does not end with; other drains stay. */
    endDrain(): void;
    ownership(): SupervisorOwnership;
    settle(signal: AbortSignal): Promise<void>;
    /** Unsettled work of generations other than `generation` (default: this backend's). */
    unsettledOtherGenerations(generation?: string): number;
    /** Settles unknown work whose processes are proven gone. Never rejects. */
    settleOrphans(): Promise<void>;
    /** Exact-stops what this backend owns live (machine stop: all; a new instance: background). */
    stopOwned(opts: {
      backgroundOnly: boolean;
      graceMs: number;
      signal: AbortSignal;
    }): Promise<{ operationId: string; result: SandboxStopResult }[]>;
    /** What would still refuse a binding to `generation` once the live background tasks stopped. */
    blockersBesidesLiveBackground(generation: string): number;
    /** Supersedes this backend: every later call is refused. Throws while it still owns work. */
    dispose(): void;
  };
};

/** Ends the operation worker's spare process, if one was started (loaded only when present). */
async function discardSpare(): Promise<void> {
  const { discardSpareWorker } = await import("./operation-worker.js");
  discardSpareWorker();
}

const PENDING = "Sandboxed execution on this machine is not proven yet; retry after the self-check";
const MAX_TRANSFER_BYTES = 16 * 1024 * 1024;

/**
 * The operation backend of a device with an owner (device model simplification design, §6.1):
 * every scope carries the operation's rules, applied inside the machine's fixed rules. Commands go
 * through the durable supervisor (journal, retained output, exact cancellation) into the platform
 * worker, which runs them in `@anthropic-ai/sandbox-runtime` (or, for an approved outside-sandbox
 * call the owner consented to, unwrapped); file operations run in this process
 * ({@link MachineFiles}, main thread only).
 */
export async function createMacOperationBackend(
  options: MacOperationBackendOptions,
  dependencies: MacBackendDependencies = {},
): Promise<MacOperationBackend> {
  const platform = dependencies.platform ?? process.platform;
  const supported =
    dependencies.restrictedSupported === true && dependencies.startWorker !== undefined;
  const proof = supported ? dependencies.restrictedProof : undefined;
  const restrictedNow = () => supported && (proof?.failure() ?? null) === null;
  const refusal = () => proof?.failure() ?? dependencies.unavailableReason ?? PENDING;
  let disposed = false;
  const checkHandle = (h: SandboxHandle) => {
    if (disposed)
      throw new SandboxPermissionUnsupportedError(
        "This instance generation was superseded; retry on the current binding",
      );
    if (h.id !== options.deviceId || (h.roots && digest(h.roots) !== digest(options.roots)))
      throw new SandboxScopeDeniedError("Device handle does not match this backend");
  };
  const checkDevice = (scope: { deviceId: string }) => {
    if (scope.deviceId !== options.deviceId)
      throw new SandboxScopeDeniedError("Scope belongs to another device");
  };
  let stopWatch: (() => void) | undefined;
  let ticking = false;
  // whether each write root ignores case, probed once per root for this connection (Linux)
  const caseFolding = new Map<string, boolean>();
  const supervisor: MacOperationSupervisor = new MacOperationSupervisor({
    stateDir: options.stateDir,
    deviceId: options.deviceId,
    instanceGeneration: options.instanceGeneration,
    ...(options.outputDir ? { outputDir: options.outputDir } : {}),
    ...(dependencies.now ? { now: dependencies.now } : {}),
    ...(dependencies.startWorker ? { start: dependencies.startWorker } : {}),
    ...(dependencies.reapOrphan ? { reapOrphan: dependencies.reapOrphan } : {}),
    ...(platform === "darwin" && dependencies.orphans ? { orphans: dependencies.orphans } : {}),
    ...(options.onOperationEnded ? { onLiveEnded: options.onOperationEnded } : {}),
    onLiveChanged: (live) => {
      if (live && !stopWatch) {
        // the supervisor's housekeeping while work is live: owed stops and output controls
        const tick = async () => {
          if (ticking) return;
          ticking = true;
          try {
            await supervisor.reconcile(() => true, new AbortController().signal);
          } finally {
            ticking = false;
          }
        };
        if (dependencies.watch) stopWatch = dependencies.watch(tick);
        else {
          const timer = setInterval(() => void tick().catch(() => {}), 1000);
          timer.unref();
          stopWatch = () => clearInterval(timer);
        }
      } else if (!live && stopWatch) {
        stopWatch();
        stopWatch = undefined;
      }
    },
  });

  /** The rules of a scope from the wire: a device with an owner takes only rules. */
  const rulesOf = (scope: SandboxOperationScope): OperationRules => {
    if (scope.rules === undefined)
      throw new SandboxScopeDeniedError(
        "An operation of this device carries the operation's rules",
      );
    return scope.rules;
  };

  const invoke = async (
    scope: SandboxOperationScope,
    args: Omit<Parameters<SandboxOperation["exec"]>[0], "signal">,
    signal: AbortSignal,
    background?: { retainUntilMs: number; taskId: string; outputPath: string },
  ) => {
    signal.throwIfAborted();
    checkDevice(scope);
    const rules = rulesOf(scope);
    const outside = rules.outsideSandbox === true;
    if (!outside && !restrictedNow()) throw new SandboxPermissionUnsupportedError(refusal());
    if (
      !Number.isSafeInteger(args.timeoutMs) ||
      args.timeoutMs <= 0 ||
      !Number.isSafeInteger(args.maxOutputBytes) ||
      args.maxOutputBytes < 0 ||
      args.maxOutputBytes > MAX_TRANSFER_BYTES
    )
      throw new SandboxScopeDeniedError("Invalid execution bounds");
    const fixed = options.fixed();
    const { roots, refused } = effectiveWriteRoots(rules, fixed);
    const checkPath = (path: string, what: string) => {
      if (validateSandboxPathShape(path).length > 0 || path !== resolve(path))
        throw new SandboxScopeDeniedError(`Invalid ${what} ${JSON.stringify(path)}`);
      if (
        !outside &&
        (coveredBy(path, fixed.denyRead) || coveredBy(resolveMachinePath(path), fixed.denyRead))
      )
        throw new SandboxScopeDeniedError(
          `Cannot use ${path}: the path is on the device's deny list`,
        );
    };
    if (args.cwd !== undefined) checkPath(args.cwd, "working directory");
    let managedOutput: MacWorkerRequest["managedOutput"];
    if (background) {
      checkPath(background.outputPath, "output path");
      const artifactRoot = outside
        ? "/"
        : roots
            .filter((root) => within(resolveMachinePath(background.outputPath), root))
            .sort((a, b) => b.length - a.length)[0];
      if (artifactRoot === undefined)
        throw new SandboxScopeDeniedError(
          "The background output path is outside the operation's write roots",
        );
      managedOutput = { outputPath: background.outputPath, artifactRoot };
    }
    // a call outside the sandbox runs only with the owner's consent on this machine, asked
    // (when off) before anything of the call is admitted or launched
    if (outside) await options.outsideSandbox(scope, signal);
    else
      for (const r of refused)
        options.onDiagnostic?.(`Write root ${r.root} refused on this machine (${r.reason})`);
    signal.throwIfAborted();
    // Linux: a sandboxed command joins the connection's network namespace, whose only way out
    // is still the proxy
    let linuxNetnsPid: number | undefined;
    if (platform === "linux" && !outside) {
      if (!options.linux)
        throw new SandboxPermissionUnsupportedError(
          "Sandboxed commands on Linux need the connection's network namespace",
        );
      await options.linux.netns.start();
      await options.linux.netns.checkEgressInvariant();
      signal.throwIfAborted();
      linuxNetnsPid = options.linux.netns.pid;
    }
    const request: MacWorkerRequest = {
      kind: "exec",
      scope,
      rules,
      fixed,
      args: { ...args, cwd: args.cwd ?? options.roots.workspace },
      stateDir: options.stateDir,
      ...(options.runtimeHash ? { runtimeHash: options.runtimeHash } : {}),
      ...(options.sandboxHome ? { sandboxHome: options.sandboxHome } : {}),
      ...(options.tempDir ? { tempDir: options.tempDir } : {}),
      ...(options.onDiagnostic ? { onDiagnostic: options.onDiagnostic } : {}),
      ...(managedOutput ? { managedOutput } : {}),
      ...(background ? { background: true } : {}),
      ...(linuxNetnsPid !== undefined ? { linuxNetnsPid } : {}),
      ...(options.linux
        ? {
            overlayDir: options.linux.overlayDir,
            caseFolding,
            ...(options.linux.pythonPath ? { pythonPath: options.linux.pythonPath } : {}),
          }
        : {}),
      ...(dependencies.overlaySeams ? { overlaySeams: dependencies.overlaySeams } : {}),
      beforeLaunch: async () => signal.throwIfAborted(),
      onLaunch: async () => {},
    };
    // the admission hash binds the operation id to its exact input
    const hash = digest({ scope, args, background });
    return background
      ? supervisor.start(request, hash, background.retainUntilMs, signal)
      : supervisor.execute(request, hash, signal);
  };

  /** The file operations of `roots` under the fixed rules now (in this process). */
  const files = (roots: readonly string[], ownRoots: readonly string[] = []) =>
    new MachineFiles(options.fixed(), [...roots], ownRoots.length > 0 ? { ownRoots } : {});
  const fileMethods = (f: MachineFiles, check: (path: string) => void = () => {}) => ({
    readFile: async (path: string, opts: { maxBytes: number; signal: AbortSignal }) => {
      check(path);
      return f.readFile(path, opts);
    },
    writeFile: async (path: string, data: Uint8Array, signal: AbortSignal) => {
      check(path);
      return f.writeFile(path, data, signal);
    },
    stat: async (path: string, signal: AbortSignal) => {
      check(path);
      return f.stat(path, signal);
    },
    list: async (path: string, opts: { limit: number; signal: AbortSignal }) => {
      check(path);
      return f.list(path, opts);
    },
    scan: async (path: string, opts: { signal: AbortSignal }) => {
      check(path);
      return f.scan(path, opts);
    },
  });

  const background: SandboxBackground = {
    start: async (h, input, args) => {
      checkHandle(h);
      const scope = parseSandboxOperationScope(input);
      const { signal, taskId, outputPath, retainUntilMs, ...exec } = args;
      const snapshot = Object.freeze({
        ...exec,
        ...(exec.env ? { env: Object.freeze({ ...exec.env }) } : {}),
      });
      return invoke(scope, snapshot, signal, { taskId, outputPath, retainUntilMs }) as ReturnType<
        SandboxBackground["start"]
      >;
    },
    status: async (h, ref, signal) => {
      checkHandle(h);
      return supervisor.status(ref, signal);
    },
    readOutput: async (h, ref, opts) => {
      checkHandle(h);
      return supervisor.readOutput(ref, opts);
    },
    tail: async (h, ref, opts) => {
      checkHandle(h);
      return supervisor.tail(ref, opts);
    },
    stop: async (h, ref, opts) => {
      checkHandle(h);
      return supervisor.stop(ref, opts);
    },
  };

  return {
    permissionSupport: async (h, signal) => {
      checkHandle(h);
      signal.throwIfAborted();
      // a transiently failed proof is retried before it is reported (rate-limited, bounded)
      await proof?.refresh();
      const restricted = restrictedNow();
      return {
        version: 2,
        boundary: "operation",
        restricted: restricted
          ? { filesystem: true, network: true, native: true, concurrentScopes: true }
          : null,
        network: { openPublic: restricted, allowlist: restricted, perOperationHosts: restricted },
        outsideSandbox: supported,
        background: supported,
        ...(!restricted ? { unavailableReason: refusal() } : {}),
      };
    },
    operation: async (h, input, factorySignal) => {
      checkHandle(h);
      factorySignal.throwIfAborted();
      const scope = parseSandboxOperationScope(input);
      checkDevice(scope);
      const rules = rulesOf(scope);
      return {
        // file operations stay inside the fixed rules whatever the call: never outside the sandbox
        ...fileMethods(
          files(
            rules.writeRoots === "instance"
              ? []
              : effectiveWriteRoots(rules, options.fixed()).roots,
          ),
        ),
        exec: async (input) => {
          const { signal, ...args } = input;
          return invoke(
            scope,
            { ...args, ...(args.env ? { env: { ...args.env } } : {}) },
            AbortSignal.any([factorySignal, signal]),
          ) as Promise<ExecResult>;
        },
      };
    },
    background,
    browse: async (h, input, signal) => {
      checkHandle(h);
      signal.throwIfAborted();
      const scope = parseSandboxBrowseScope(input);
      checkDevice(scope);
      // browsing reads within the scope's roots (the kernel's narrowing), never writes
      const m = fileMethods(files([]), (path) => {
        if (!scope.readRoots.some((root) => within(path, root)))
          throw new SandboxScopeDeniedError(`Cannot read ${path}: outside the browsing roots`);
      });
      return { stat: m.stat, list: m.list, scan: m.scan };
    },
    prepare: async (h, input, signal) => {
      checkHandle(h);
      signal.throwIfAborted();
      const scope = parseSandboxPreparationScope(input);
      checkDevice(scope);
      const base =
        scope.purpose === "skills"
          ? options.roots.skills
          : resolve(options.roots.workspace, "attachments");
      for (const root of scope.writeRoots) {
        const suffix = root.slice(base.length + 1);
        if (
          !within(root, base) ||
          root === base ||
          (scope.purpose === "attachments" && !/^[a-f0-9]{12}(?:\/|$)/.test(suffix))
        )
          throw new SandboxScopeDeniedError("Invalid purpose-specific preparation root");
      }
      // the device's own skills directory is this program's trusted preparation root
      const m = fileMethods(files(scope.writeRoots, [options.roots.skills]), (path) => {
        if (!scope.writeRoots.some((root) => within(path, root)))
          throw new SandboxScopeDeniedError(`Cannot use ${path}: outside the preparation roots`);
      });
      return { readFile: m.readFile, writeFile: m.writeFile, stat: m.stat };
    },
    revokeOperation: async (h, ref, signal) => {
      checkHandle(h);
      return supervisor.revokeOperation(ref, signal);
    },
    lifecycle: {
      beginDrain: (reason) => supervisor.beginDrain(reason),
      endDrain: () => supervisor.endDrain(),
      ownership: () => supervisor.ownership(),
      settle: (signal) => supervisor.settle(signal),
      stopOwned: (opts) => supervisor.stopOwned(opts),
      blockersBesidesLiveBackground: (generation) =>
        supervisor.blockersBesidesLiveBackground(generation),
      unsettledOtherGenerations: (generation) =>
        supervisor.unsettledOtherGenerations(generation ?? options.instanceGeneration),
      settleOrphans: () => supervisor.settleOrphans(),
      dispose: () => {
        supervisor.close();
        // a spare worker of this generation's runtime serves no later backend
        if (dependencies.startWorker) void discardSpare();
        disposed = true;
        stopWatch?.();
        stopWatch = undefined;
      },
    },
  };
}
