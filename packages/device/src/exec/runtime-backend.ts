/**
 * The machine's operation backend on `@anthropic-ai/sandbox-runtime` (device model simplification
 * design, §6.1 "Sandbox runtime"): every sandboxed command runs in the runtime's sandbox
 * (Seatbelt on macOS; bubblewrap on Linux, added with the Linux backend) under
 * {@link runtimeConfig}, and file operations run in this process ({@link MachineFiles}). Shared by
 * the platforms; only the worker that runs a command differs.
 */

import {
  type ExecResult,
  type OperationRules,
  type SandboxExecOptions,
  type SandboxOperationScope,
  SandboxPermissionUnsupportedError,
  SandboxScopeDeniedError,
} from "@capybara-hq/plugin-sdk";
import { MachineFiles } from "../files/ops.js";
import { coveredBy, type FixedRules, resolveMachinePath } from "../rules/fixed.js";
import { effectiveWriteRoots } from "../rules/write-roots.js";
import type { MacWorkerHandle, MacWorkerRequest } from "./operation-worker.js";

/** One command of an operation. */
export interface RuntimeExecOp {
  /** The operation's identity (device, operation id). */
  scope: SandboxOperationScope;
  args: Omit<SandboxExecOptions, "signal">;
}

/** Runs an operation's commands and file operations under its rules. */
export interface RuntimeBackend {
  exec(op: RuntimeExecOp, rules: OperationRules, signal: AbortSignal): Promise<ExecResult>;
  files(rules: OperationRules): MachineFiles;
}

/** Trusted construction of a {@link RuntimeBackend}. */
export interface RuntimeBackendOptions {
  fixed: FixedRules;
  stateDir: string;
  /** The runtime hash the instance binding attested; sandboxed commands run only that runtime. */
  runtimeHash?: string;
  /** The device's sandbox home (HOME of a sandboxed command); absent: the working directory. */
  sandboxHome?: string;
  /** The connection's temporary directory (default: the worker's, `capybara-op-<deviceId>`). */
  tempDir?: string;
  onDiagnostic?: (text: string) => void;
  /** The worker (default: the macOS worker on darwin); a test seam. */
  startWorker?: (request: MacWorkerRequest, signal: AbortSignal) => Promise<MacWorkerHandle>;
  /** A test seam: the home and environment of version managers. */
  toolHome?: MacWorkerRequest["toolHome"];
}

const MAX_OUTPUT_BYTES = 16 * 1024 * 1024;

export function createRuntimeBackend(options: RuntimeBackendOptions): RuntimeBackend {
  const start = async (request: MacWorkerRequest, signal: AbortSignal) => {
    if (options.startWorker) return options.startWorker(request, signal);
    if (process.platform !== "darwin")
      throw new SandboxPermissionUnsupportedError(
        "Sandboxed commands on this platform are not available yet",
      );
    const { startMacOperationWorker } = await import("./operation-worker.js");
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
      if (!rules.outsideSandbox) {
        const { refused } = effectiveWriteRoots(rules, options.fixed);
        for (const r of refused)
          options.onDiagnostic?.(`Write root ${r.root} refused on this machine (${r.reason})`);
      }
      const worker = await start(
        {
          kind: "exec",
          scope: op.scope,
          rules,
          fixed: options.fixed,
          args,
          stateDir: options.stateDir,
          ...(options.runtimeHash ? { runtimeHash: options.runtimeHash } : {}),
          ...(options.sandboxHome ? { sandboxHome: options.sandboxHome } : {}),
          ...(options.tempDir ? { tempDir: options.tempDir } : {}),
          ...(options.toolHome ? { toolHome: options.toolHome } : {}),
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
