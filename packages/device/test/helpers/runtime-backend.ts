/**
 * The machine's operation backend on `@anthropic-ai/sandbox-runtime` (device model simplification
 * design, §6.1 "Sandbox runtime"): every sandboxed command runs in the runtime's sandbox
 * (Seatbelt on macOS; bubblewrap on Linux and WSL2, in the connection's one network namespace,
 * {@link ConnectionNetns}) under `runtimeConfig`, and file operations run in this process
 * ({@link MachineFiles}). Shared by the platforms.
 *
 * Test-only: the program runs operations through `createMacOperationBackend`; the backend tests
 * drive the same worker and rules directly through this smaller surface.
 */

import {
  type ExecResult,
  type OperationRules,
  SandboxScopeDeniedError,
} from "@capybara-hq/plugin-sdk";
import type { ConnectionNetns } from "../../src/exec/linux-netns.js";
import { SandboxRuntimeError } from "../../src/exec/operation-types.js";
import type { MacWorkerHandle, MacWorkerRequest } from "../../src/exec/operation-worker.js";
import { MachineFiles } from "../../src/files/ops.js";
import { coveredBy, type FixedRules, resolveMachinePath } from "../../src/rules/fixed.js";
import { effectiveWriteRoots } from "../../src/rules/write-roots.js";

/** One command of an operation. */
export interface RuntimeExecOp {
  /** The operation's identity (device, operation id). */
  scope: Pick<MacWorkerRequest, "deviceId" | "tag">;
  args: MacWorkerRequest["args"];
  /** A background command (Linux: its writes are merged into the machine while it runs too). */
  background?: boolean;
}

/** Runs an operation's commands and file operations under its rules. */
export interface RuntimeBackend {
  exec(op: RuntimeExecOp, rules: OperationRules, signal: AbortSignal): Promise<ExecResult>;
  files(rules: OperationRules): MachineFiles;
}

/** Trusted construction of a {@link RuntimeBackend}. */
export interface RuntimeBackendOptions {
  fixed: FixedRules;
  /**
   * The owner's consent to a call outside the sandbox (`outsideSandboxGate`): awaited before any
   * call with `rules.outsideSandbox` reaches the worker; it throws when the call may not run.
   * Required, so no construction can run such a call ungated.
   */
  outsideSandbox: (
    scope: Pick<MacWorkerRequest, "deviceId" | "tag">,
    signal?: AbortSignal,
  ) => Promise<void>;
  stateDir: string;
  /** The runtime hash this process verified; sandboxed commands run only that runtime. */
  runtimeHash?: string;
  /** The device's sandbox home (HOME of a sandboxed command); absent: the working directory. */
  sandboxHome?: string;
  /** The connection's temporary directory (default: the worker's, `capybara-op-<deviceId>`). */
  tempDir?: string;
  onDiagnostic?: (text: string) => void;
  /**
   * Linux: the connection's network namespace (owned by the staged device, which stops it on every
   * terminal end of the connection). Started here before the first sandboxed command; required
   * for sandboxed commands on Linux.
   */
  netns?: ConnectionNetns;
  /**
   * Linux: the connection's overlay directory (`<connection dir>/overlay`, outside every write
   * root): a sandboxed command writes an overlay of each write root there, and the device merges
   * what it vets (`linux-overlay.ts`). Required for sandboxed commands with write roots on Linux.
   */
  overlayDir?: string;
  /** Linux: the interpreter of the overlay lister (default `/usr/bin/python3`). */
  pythonPath?: string;
  /** Linux: test seams of the overlay merge. Never set in production. */
  overlaySeams?: MacWorkerRequest["overlaySeams"];
  /** The worker (default: the operation worker on macOS and Linux); a test seam. */
  startWorker?: (request: MacWorkerRequest, signal: AbortSignal) => Promise<MacWorkerHandle>;
  /** A test seam: the home and environment of version managers. */
  toolHome?: MacWorkerRequest["toolHome"];
}

const MAX_OUTPUT_BYTES = 16 * 1024 * 1024;

export function createRuntimeBackend(options: RuntimeBackendOptions): RuntimeBackend {
  const start = async (request: MacWorkerRequest, signal: AbortSignal) => {
    if (options.startWorker) return options.startWorker(request, signal);
    if (process.platform !== "darwin" && process.platform !== "linux")
      throw new SandboxRuntimeError(
        "Sandboxed commands are not available on this platform; on Windows run capybara-device inside WSL2",
      );
    const { startMacOperationWorker } = await import("../../src/exec/operation-worker.js");
    return startMacOperationWorker(request, signal);
  };
  return {
    files: (rules) =>
      new MachineFiles(options.fixed, effectiveWriteRoots(rules, options.fixed).roots),
    exec: async (op, rules, signal) => {
      signal.throwIfAborted();
      const { args } = op;
      if (
        !Number.isSafeInteger(args.timeoutMs) ||
        args.timeoutMs <= 0 ||
        !Number.isSafeInteger(args.maxOutputBytes) ||
        args.maxOutputBytes < 0 ||
        args.maxOutputBytes > MAX_OUTPUT_BYTES
      )
        throw new SandboxScopeDeniedError("Invalid execution bounds");
      if (args.cwd !== undefined) {
        if (!args.cwd.startsWith("/"))
          throw new SandboxScopeDeniedError("The working directory must be an absolute path");
        if (
          !rules.outsideSandbox &&
          (coveredBy(args.cwd, options.fixed.denyRead) ||
            coveredBy(resolveMachinePath(args.cwd), options.fixed.denyRead))
        )
          throw new SandboxScopeDeniedError(
            `Cannot run in ${args.cwd}: the path is on the device's deny list`,
          );
      }
      // a call outside the sandbox runs only with the owner's consent on this machine
      if (rules.outsideSandbox) await options.outsideSandbox(op.scope, signal);
      else {
        const { refused } = effectiveWriteRoots(rules, options.fixed);
        for (const r of refused)
          options.onDiagnostic?.(`Write root ${r.root} refused on this machine (${r.reason})`);
      }
      let linuxNetnsPid: number | undefined;
      if (process.platform === "linux" && !rules.outsideSandbox) {
        if (!options.netns)
          throw new SandboxRuntimeError(
            "Sandboxed commands on Linux need the connection's network namespace",
          );
        await options.netns.start();
        // the namespace must still have no way out but the proxy
        await options.netns.checkEgressInvariant();
        signal.throwIfAborted();
        linuxNetnsPid = options.netns.pid;
      }
      const worker = await start(
        {
          kind: "exec",
          ...op.scope,
          admitBeforeMs: Date.now() + 30000,
          rules,
          fixed: options.fixed,
          args,
          stateDir: options.stateDir,
          ...(options.runtimeHash ? { runtimeHash: options.runtimeHash } : {}),
          ...(options.sandboxHome ? { sandboxHome: options.sandboxHome } : {}),
          ...(options.tempDir ? { tempDir: options.tempDir } : {}),
          ...(options.toolHome ? { toolHome: options.toolHome } : {}),
          ...(linuxNetnsPid !== undefined ? { linuxNetnsPid } : {}),
          ...(options.overlayDir ? { overlayDir: options.overlayDir } : {}),
          ...(options.pythonPath ? { pythonPath: options.pythonPath } : {}),
          ...(options.overlaySeams ? { overlaySeams: options.overlaySeams } : {}),
          ...(op.background ? { background: true } : {}),
          ...(options.onDiagnostic ? { onDiagnostic: options.onDiagnostic } : {}),
          beforeLaunch: async () => signal.throwIfAborted(),
          onLaunch: async () => {},
        },
        signal,
      );
      return worker.completion;
    },
  };
}
