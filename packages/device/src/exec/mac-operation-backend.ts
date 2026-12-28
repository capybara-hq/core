import { dirname, resolve } from "node:path";
import {
  CLOCK_SKEW_MS,
  deviceExecTagTime,
  type ExecRequest,
  type ExecResult,
  type OperationRules,
  SandboxOperationOutcomeUnknownError,
  type SandboxRoots,
  SandboxScopeDeniedError,
  SandboxWorkUnsettledError,
  validateSandboxPathShape,
} from "@capybara-hq/plugin-sdk";
import { MachineFiles } from "../files/ops.js";
import { coveredBy, type FixedRules, foldPath, resolveMachinePath } from "../rules/fixed.js";
import { effectiveWriteRoots, writeRootRefusal } from "../rules/write-roots.js";
import type { ConnectionNetns } from "./linux-netns.js";
import { linuxReceiptPrefix, linuxSessionsGone } from "./linux-orphans.js";
import type { OrphanProcesses } from "./mac-orphans.js";
import { type DrainReason, MacOperationSupervisor } from "./operation-supervisor.js";
import { digest, SandboxRuntimeError, within } from "./operation-types.js";
import {
  discardSpareWorker,
  type MacWorkerHandle,
  type MacWorkerRequest,
} from "./operation-worker.js";
import { WritePolicy } from "./write-vetting.js";

/**
 * The host helper creates the artifact and any missing parents outside the sandbox. Apply
 * the same policy on both platforms as for a sandboxed write, including directory creation.
 * A linked path is never an alias for a permitted root (the helper also walks no-follow).
 */
function vetArtifact(path: string, roots: string[], fixed: FixedRules): string {
  const root = roots
    .filter((r) => path !== r && within(path, r))
    .sort((a, b) => b.length - a.length)[0];
  if (!root || resolveMachinePath(path) !== path)
    throw new SandboxScopeDeniedError(
      "The background output path is outside the operation's write roots or crosses a link",
    );
  const policy = new WritePolicy(roots, fixed, true);
  if (foldPath(path).split("/").includes(".git"))
    throw new SandboxScopeDeniedError("The background output path is protected");
  for (let part = path; part !== root; part = dirname(part)) {
    if (
      writeRootRefusal(part, fixed) !== null ||
      !policy.allows(part, "create", part === path ? "file" : "directory")
    )
      throw new SandboxScopeDeniedError("The background output path is protected");
  }
  return root;
}

/** Trusted construction input of the operation backend; nothing here comes off the wire. */
export interface MacOperationBackendOptions {
  machineId?: () => string | undefined;
  deviceId: string;
  stateDir: string;
  roots: SandboxRoots;
  /**
   * The machine's fixed rules now (the deny list and the protected paths), read for every
   * operation: another connection logged in meanwhile is denied from the next operation on.
   */
  fixed: () => FixedRules;
  /**
   * The owner's consent to running a call outside the sandbox (device model spec §6.1, phase 1):
   * resolves when this call may run outside, when the local switch is on;
   * throws (`outside_sandbox_refused`) otherwise. Called before anything of the call is admitted.
   */
  outsideBinding?: () => string | undefined;
  outsideSandbox: (deadline: { admitBeforeMs: number }, signal?: AbortSignal) => Promise<void>;
  /** The runtime hash this process verified; sandboxed launches run only it. */
  runtimeHash?: string;
  /** The device's sandbox home (`<device dir>/home`): HOME of a sandboxed command. */
  sandboxHome?: string;
  /** The connection's temporary directory (default: the worker's, `capybara-op-<deviceId>`). */
  tempDir?: string;
  /** The private directory retained output spools live in (default: `stateDir`). */
  outputDir?: string;
  /** Called when an operation's worker is gone: feeds the control socket's running operations. */
  onOperationEnded?: (tag: string) => void;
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
}

/** A sandbox support proof that can fail transiently and be retried. */
export interface RestrictedProof {
  /** Null while the proof holds; otherwise why sandboxed execution is unavailable. */
  failure(): string | null;
  /** Retries a failed proof when its retry interval allows (bounded); never throws. */
  refresh(): Promise<void>;
}

export type MacOperationBackend = Awaited<ReturnType<typeof createMacOperationBackend>>;

const PENDING = "Sandboxed execution on this machine is not proven yet; retry after the self-check";
const MAX_TRANSFER_BYTES = 16 * 1024 * 1024;

function validateExecBounds(args: { timeoutMs: number; maxOutputBytes: number }): void {
  if (
    !Number.isSafeInteger(args.timeoutMs) ||
    args.timeoutMs <= 0 ||
    !Number.isSafeInteger(args.maxOutputBytes) ||
    args.maxOutputBytes < 0 ||
    args.maxOutputBytes > MAX_TRANSFER_BYTES
  ) {
    throw new SandboxScopeDeniedError("Invalid execution bounds");
  }
}

function assertSafeExecPath(path: string, what: string, outside: boolean, fixed: FixedRules): void {
  if (validateSandboxPathShape(path).length > 0 || path !== resolve(path)) {
    throw new SandboxScopeDeniedError(`Invalid ${what} ${JSON.stringify(path)}`);
  }
  if (
    !outside &&
    (coveredBy(path, fixed.denyRead) || coveredBy(resolveMachinePath(path), fixed.denyRead))
  ) {
    throw new SandboxScopeDeniedError(`Cannot use ${path}: the path is on the device's deny list`);
  }
}

function validateCommandPaths(
  cwd: string | undefined,
  background: ExecRequest["background"],
  outside: boolean,
  roots: string[],
  fixed: FixedRules,
): MacWorkerRequest["managedOutput"] {
  if (cwd !== undefined) assertSafeExecPath(cwd, "working directory", outside, fixed);
  if (!background) return undefined;
  assertSafeExecPath(background.outputPath, "output path", outside, fixed);
  const artifactRoot = outside ? "/" : vetArtifact(background.outputPath, roots, fixed);
  return { outputPath: background.outputPath, artifactRoot };
}

/**
 * The operation backend of a device with an owner (device model simplification design, §6.1):
 * every command carries the operation's rules, applied inside the machine's fixed rules. Commands go
 * through the durable supervisor (journal, retained output, exact cancellation) into the platform
 * worker, which runs them in `@anthropic-ai/sandbox-runtime` (or, for an approved outside-sandbox
 * call the owner consented to, unwrapped); file operations run in this process
 * ({@link MachineFiles}, main thread only).
 */
export async function createMacOperationBackend(
  options: MacOperationBackendOptions,
  dependencies: MacBackendDependencies = {},
) {
  const platform = dependencies.platform ?? process.platform;
  const supported =
    dependencies.restrictedSupported === true && dependencies.startWorker !== undefined;
  const proof = supported ? dependencies.restrictedProof : undefined;
  const restrictedNow = () => supported && (proof?.failure() ?? null) === null;
  const refusal = () => proof?.failure() ?? dependencies.unavailableReason ?? PENDING;
  let disposed = false;
  let stopWatch: (() => void) | undefined;
  let ticking = false;
  // whether each write root ignores case, probed once per root for this connection (Linux)
  const caseFolding = new Map<string, boolean>();
  const supervisor: MacOperationSupervisor = new MacOperationSupervisor({
    stateDir: options.stateDir,
    deviceId: options.deviceId,
    ...(options.machineId && { machineId: options.machineId }),
    onDiagnostic: options.onDiagnostic ?? console.error,
    ...(options.outputDir ? { outputDir: options.outputDir } : {}),
    ...(dependencies.now ? { now: dependencies.now } : {}),
    ...(dependencies.startWorker ? { start: dependencies.startWorker } : {}),
    ...(platform === "linux"
      ? {
          linuxSessionsGone: linuxSessionsGone.bind(
            null,
            linuxReceiptPrefix(options.stateDir, options.deviceId),
          ),
        }
      : {}),
    ...(platform === "darwin" && dependencies.orphans ? { orphans: dependencies.orphans } : {}),
    ...(options.onOperationEnded ? { onLiveEnded: options.onOperationEnded } : {}),
    onLiveChanged: (live) => {
      if (live && !stopWatch) {
        // the supervisor's housekeeping while work is live: owed stops and output controls
        const tick = async () => {
          if (ticking) return;
          ticking = true;
          try {
            if (options.outsideBinding) {
              const binding = options.outsideBinding();
              for (const [tag, at] of outsidePending)
                if (!binding || binding !== at) pending.get(tag)?.abort();
              await supervisor.stopOutside(new AbortController().signal, binding);
            }
            await supervisor.reconcile(new AbortController().signal);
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

  const checkSandbox = async () => {
    await proof?.refresh();
    if (supervisor.isDraining || disposed)
      throw new SandboxRuntimeError("The device is draining; retry after it reconnects");
    if (!restrictedNow()) throw new SandboxRuntimeError(refusal());
  };
  const now = dependencies.now ?? Date.now;
  const outsidePending = new Map<string, string | undefined>();
  const pending = new Map<string, AbortController>();
  const startLinuxNetns = async (
    outside: boolean,
    signal: AbortSignal,
  ): Promise<number | undefined> => {
    if (platform !== "linux" || outside) return undefined;
    if (!options.linux) {
      throw new SandboxRuntimeError(
        "Sandboxed commands on Linux need the connection's network namespace",
      );
    }
    await options.linux.netns.start();
    await options.linux.netns.checkEgressInvariant();
    signal.throwIfAborted();
    return options.linux.netns.pid;
  };

  const admitPrecheck = (tag: string, background: ExecRequest["background"]): void => {
    if (pending.has(tag) || supervisor.has(tag)) {
      throw new SandboxOperationOutcomeUnknownError(
        "This command tag was already used; query its status",
      );
    }
    const issuedAt = deviceExecTagTime(tag);
    if (issuedAt === null || issuedAt > now() + CLOCK_SKEW_MS) {
      throw new SandboxScopeDeniedError(
        "Expected a UUIDv7 command tag within the allowed clock skew",
      );
    }
    supervisor.checkWatermark(tag);
    if (supervisor.isDraining || disposed) {
      throw new SandboxRuntimeError("The device is draining; retry after it reconnects");
    }
    if (background && background.retainUntilMs <= now()) {
      throw new SandboxScopeDeniedError("Background retention must be in the future");
    }
  };

  const buildWorkerRequest = (params: {
    tag: string;
    admitBeforeMs: number;
    rules: OperationRules;
    fixed: FixedRules;
    args: Omit<ExecRequest, "tag" | "actor" | "background" | "rules" | "authoritySource">;
    outside: boolean;
    backgroundStart: boolean;
    binding: string | undefined;
    managedOutput: MacWorkerRequest["managedOutput"];
    linuxNetnsPid: number | undefined;
    signal: AbortSignal;
    launchSignal: AbortSignal | undefined;
    checkBinding: () => void;
  }): MacWorkerRequest => {
    const {
      tag,
      admitBeforeMs,
      rules,
      fixed,
      args,
      outside,
      backgroundStart,
      binding,
      managedOutput,
      linuxNetnsPid,
      signal,
      launchSignal,
      checkBinding,
    } = params;
    return {
      kind: "exec",
      ...(launchSignal && { launchSignal }),
      ...(binding && { outsideBinding: binding }),
      deviceId: options.deviceId,
      tag,
      admitBeforeMs,
      rules,
      fixed,
      args: { ...args, cwd: args.cwd ?? options.roots.workspace },
      stateDir: options.stateDir,
      ...(options.runtimeHash ? { runtimeHash: options.runtimeHash } : {}),
      ...(options.sandboxHome ? { sandboxHome: options.sandboxHome } : {}),
      ...(options.tempDir ? { tempDir: options.tempDir } : {}),
      ...(options.onDiagnostic ? { onDiagnostic: options.onDiagnostic } : {}),
      ...(managedOutput ? { managedOutput } : {}),
      ...(backgroundStart ? { background: true } : {}),
      ...(linuxNetnsPid !== undefined ? { linuxNetnsPid } : {}),
      ...(options.linux
        ? {
            overlayDir: options.linux.overlayDir,
            caseFolding,
            ...(options.linux.pythonPath ? { pythonPath: options.linux.pythonPath } : {}),
          }
        : {}),
      ...(dependencies.overlaySeams ? { overlaySeams: dependencies.overlaySeams } : {}),
      beforeLaunch: async () => {
        launchSignal?.throwIfAborted();
        signal.throwIfAborted();
        if (outside) {
          await options.outsideSandbox({ admitBeforeMs }, signal);
          launchSignal?.throwIfAborted();
          checkBinding();
        }
      },
      onLaunch: async () => {
        if (outside) checkBinding();
      },
      // no spare for the next command once this backend is superseded
      spareWorker: () => !disposed,
    };
  };

  // Reserve a tag before the first await, including the local ceiling check.
  // A kill during either prevents launch. Duplicate deliveries cannot remove a running command.
  const command = async (
    input: ExecRequest,
    backgroundStart: boolean,
    deadlineMs: number,
    caller: AbortSignal,
    onReserved?: () => void,
    launchSignal?: AbortSignal,
  ): Promise<ExecResult | { startedAt: string }> => {
    caller.throwIfAborted();
    launchSignal?.throwIfAborted();
    const { tag, actor: _actor, background, rules, authoritySource: _source, ...args } = input;
    const hash = digest({ input, backgroundStart });
    if (backgroundStart) {
      const startedAt = supervisor.priorStart(tag, hash);
      if (startedAt) return { startedAt };
    }
    admitPrecheck(tag, background);
    const ctl = new AbortController();
    const signal = AbortSignal.any([caller, ctl.signal]);
    const admitBeforeMs = now() + deadlineMs;
    pending.set(tag, ctl);
    const binding = rules.outsideSandbox ? options.outsideBinding?.() : undefined;
    if (rules.outsideSandbox) outsidePending.set(tag, binding);
    const checkBinding = () => {
      if (options.outsideBinding && (!binding || binding !== options.outsideBinding())) {
        throw new SandboxScopeDeniedError("Outside execution disabled or withdrawn");
      }
    };
    let started = false;
    try {
      onReserved?.();
      signal.throwIfAborted();

      const outside = rules.outsideSandbox === true;
      if (!outside) await checkSandbox();
      validateExecBounds(args);
      const fixed = options.fixed();
      const { roots, refused } = effectiveWriteRoots(rules, fixed);
      const managedOutput = validateCommandPaths(args.cwd, background, outside, roots, fixed);
      // a call outside the sandbox runs only with the owner's consent on this machine, asked
      // (when off) before anything of the call is admitted or launched
      if (outside) {
        await options.outsideSandbox({ admitBeforeMs }, signal);
        checkBinding();
      } else {
        for (const r of refused) {
          options.onDiagnostic?.(`Write root ${r.root} refused on this machine (${r.reason})`);
        }
      }
      signal.throwIfAborted();
      launchSignal?.throwIfAborted();
      // Linux: a sandboxed command joins the connection's network namespace, whose only way out
      // is still the proxy
      const linuxNetnsPid = await startLinuxNetns(outside, signal);
      const request = buildWorkerRequest({
        tag,
        admitBeforeMs,
        rules,
        fixed,
        args,
        outside,
        backgroundStart,
        binding,
        managedOutput,
        linuxNetnsPid,
        signal,
        launchSignal,
        checkBinding,
      });
      if (!backgroundStart) return await supervisor.execute(request, hash, signal);
      await supervisor.start(
        request,
        hash,
        background?.retainUntilMs ?? admitBeforeMs + args.timeoutMs + 60_000,
        signal,
      );
      const startedAt = supervisor.priorStart(tag, hash);
      if (!startedAt) {
        throw new SandboxOperationOutcomeUnknownError("The worker did not report its start");
      }
      started = true;
      return { startedAt };
    } finally {
      pending.delete(tag);
      outsidePending.delete(tag);
      if (!started) options.onOperationEnded?.(tag);
    }
  };

  // Skill staging formerly went through prepare. Only this machine's own skills directory
  // and explicit descendants get that exception, never a link or an exec root.
  const skills = options.roots.skills;
  const stagingRoot = (root: string) => within(root, skills) && resolveMachinePath(root) === root;
  return {
    command,
    async stopOutside(signal: AbortSignal) {
      for (const tag of outsidePending.keys()) pending.get(tag)?.abort();
      await supervisor.stopOutside(signal);
    },
    files(rules?: OperationRules) {
      if (rules?.writeRoots === "instance")
        throw new SandboxScopeDeniedError("A machine requires explicit write roots");
      if (disposed || supervisor.isDraining)
        throw new SandboxRuntimeError("The device is draining; retry after it reconnects");
      const fixed = options.fixed();
      const ownRoots =
        Array.isArray(rules?.writeRoots) && rules.writeRoots.some(stagingRoot) ? [skills] : [];
      const roots = rules ? effectiveWriteRoots(rules, fixed, ownRoots).roots : [];
      return new MachineFiles(fixed, roots, { ownRoots });
    },
    async status(tag: string, signal: AbortSignal) {
      if (pending.has(tag) && !supervisor.has(tag))
        throw new SandboxOperationOutcomeUnknownError("Admission is still pending");
      return supervisor.status(tag, signal);
    },
    tail: (tag: string, opts: Parameters<typeof supervisor.tail>[1]) => supervisor.tail(tag, opts),
    kill(tags: string[], signal: AbortSignal) {
      signal.throwIfAborted();
      supervisor.validateKill(tags);
      for (const tag of tags) if (!supervisor.ownsWorker(tag)) pending.get(tag)?.abort();
      return supervisor.kill(tags, signal);
    },
    lifecycle: {
      debtExits: (id: string) => supervisor.debtExits(id),
      checkSandbox,
      beginDrain: (reason?: DrainReason) => supervisor.beginDrain(reason),
      endDrain: (reason?: "stop" | "suspend") => supervisor.endDrain(reason),
      ownership: () => supervisor.ownership(),
      settle: (signal: AbortSignal) => supervisor.settle(signal),
      stopOwned: (opts: Parameters<typeof supervisor.stopOwned>[0]) => {
        for (const [tag, ctl] of pending) if (!supervisor.ownsWorker(tag)) ctl.abort();
        return supervisor.stopOwned(opts);
      },
      async checkSettled() {
        await supervisor.settleOrphans();
        if (supervisor.unsettled() > 0)
          throw new SandboxWorkUnsettledError("Earlier work on this device is not settled");
      },
      dispose: () => {
        supervisor.close();
        // final: no spare is started or kept for this backend from here on (a start in flight
        // ends at its next step, an idle spare is ended now)
        disposed = true;
        void discardSpareWorker();
        stopWatch?.();
        stopWatch = undefined;
      },
    },
  };
}
