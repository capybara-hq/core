import type {
  DeviceProvider,
  ExecActor,
  ExecRequest,
  ExecResult,
  OperationRules,
  SandboxHandle,
} from "@capybara-hq/plugin-sdk";
import {
  parseExecRequest,
  parseExecResult,
  SandboxScopeDeniedError,
} from "@capybara-hq/plugin-sdk";
import { parseOpResult } from "@capybara-hq/plugin-sdk/device-protocol";
import { linkSignals } from "../linked-signal.js";

export type PreparationPurpose = "attachments" | "skills";
export interface SandboxPreparation {
  stat(path: string, signal: AbortSignal): ReturnType<DeviceProvider["stat"]>;
  readFile(
    path: string,
    opts: { maxBytes: number; signal: AbortSignal },
  ): ReturnType<DeviceProvider["readFile"]>;
  writeFile(path: string, bytes: Uint8Array, signal: AbortSignal): Promise<void>;
}
export interface SandboxBrowse {
  stat(path: string, signal: AbortSignal): ReturnType<DeviceProvider["stat"]>;
  list(
    path: string,
    opts: { limit: number; signal: AbortSignal },
  ): ReturnType<NonNullable<DeviceProvider["list"]>>;
  scan(
    base: string,
    opts: { signal: AbortSignal },
  ): ReturnType<NonNullable<DeviceProvider["scan"]>>;
}
/** Kernel-only presentation facts. Neither the provider nor a request can supply them. */
export interface ExecPresentation {
  notices: readonly string[];
  clamped: boolean;
  lowered: string;
  projectRefusal?: string;
  hint: string;
  deferHint: boolean;
}
type PresentExec = (result: ExecResult) => Promise<ExecPresentation>;
type ExecArgs = Omit<ExecRequest, "background" | "rules" | "tag" | "actor" | "authoritySource"> & {
  signal: AbortSignal;
  present?: PresentExec;
};
export type ManagedStartArgs = ExecArgs & {
  cwd: string;
  taskId: string;
  outputPath: string;
  retainUntilMs: number;
};
export type HeldProvider = Pick<DeviceProvider, "list" | "scan"> & {
  exec(h: SandboxHandle, args: ExecArgs): Promise<ExecResult>;
  backgroundStart(h: SandboxHandle, args: ManagedStartArgs): Promise<{ startedAt: string }>;
  stat(h: SandboxHandle, path: string, signal: AbortSignal): ReturnType<DeviceProvider["stat"]>;
  readFile(
    h: SandboxHandle,
    path: string,
    opts: { maxBytes: number; signal: AbortSignal },
  ): ReturnType<DeviceProvider["readFile"]>;
  writeFile(h: SandboxHandle, path: string, data: Uint8Array, signal: AbortSignal): Promise<void>;
};
export type NativeMethod = "exec" | "readFile" | "writeFile" | "stat" | "list" | "scan";
export type OperationMethod = NativeMethod | "backgroundStart";
type Admission = {
  rules: OperationRules;
  actor: ExecActor;
  tag: string;
  authoritySource?: "auto" | "once";
};
export type OperationDispatch = <T>(
  method: OperationMethod,
  input: unknown,
  invoke: (admission: Admission, signal: AbortSignal) => Promise<T>,
  signal: AbortSignal,
  present?: PresentExec,
) => Promise<T>;

/** Callers never supply an actor, authority source, execution tag, or a wider set of rules. */
export function createHeldOperations(
  provider: DeviceProvider,
  handle: SandboxHandle,
  heldSignal: AbortSignal,
  dispatch: OperationDispatch,
): HeldProvider {
  const call = async <T>(
    h: SandboxHandle,
    method: OperationMethod,
    input: unknown,
    signal: AbortSignal,
    invoke: (a: Admission, s: AbortSignal) => Promise<T>,
    present?: PresentExec,
  ) => {
    if (h.id !== handle.id) throw new SandboxScopeDeniedError("Use the currently held instance");
    const link = signal === heldSignal ? undefined : linkSignals([signal, heldSignal]);
    try {
      const combined = link?.signal ?? signal;
      combined.throwIfAborted();
      return await dispatch(
        method,
        input,
        (a, s) => {
          // abort-any(short): sources are scoped to this call and its hold
          const sig = s === combined ? combined : AbortSignal.any([combined, s]);
          sig.throwIfAborted();
          return invoke(a, sig);
        },
        combined,
        present,
      );
    } finally {
      link?.dispose();
    }
  };
  const command = (args: ExecArgs) =>
    structuredClone({
      command: args.command,
      timeoutMs: args.timeoutMs,
      maxOutputBytes: args.maxOutputBytes,
      ...(args.cwd !== undefined && { cwd: args.cwd }),
      ...(args.env !== undefined && { env: args.env }),
    });
  const list = provider.list?.bind(provider),
    scan = provider.scan?.bind(provider);
  return {
    exec(h, args) {
      const input = command(args);
      return call(
        h,
        "exec",
        input,
        args.signal,
        async (a, s) =>
          parseExecResult(await provider.exec(handle, parseExecRequest({ ...input, ...a }), s)),
        args.present,
      );
    },
    backgroundStart(h, args) {
      const cmd = command(args);
      const background = {
        taskId: args.taskId,
        outputPath: args.outputPath,
        retainUntilMs: args.retainUntilMs,
      };
      return call(h, "backgroundStart", { ...cmd, ...background }, args.signal, async (a, s) =>
        parseOpResult(
          "backgroundStart",
          await provider.startBackground(handle, parseExecRequest({ ...cmd, background, ...a }), s),
        ),
      );
    },
    readFile(h, path, { maxBytes, signal }) {
      return call(h, "readFile", { path, maxBytes }, signal, ({ rules }, s) =>
        provider.readFile(handle, { path, maxBytes, rules }, s),
      );
    },
    writeFile(h, path, data, signal) {
      const bytes = new Uint8Array(data);
      return call(h, "writeFile", { path, bytes }, signal, ({ rules }, s) =>
        provider.writeFile(handle, { path, bytes, rules }, s),
      );
    },
    stat(h, path, signal) {
      return call(h, "stat", { path }, signal, ({ rules }, s) =>
        provider.stat(handle, { path, rules }, s),
      );
    },
    ...(list &&
      scan &&
      ({
        list: (h, path, { limit, signal }) =>
          call(h, "list", { path, limit }, signal, (_, s) =>
            list(handle, path, { limit, signal: s }),
          ),
        scan: (h, base, { signal }) =>
          call(h, "scan", { base }, signal, (_, s) => scan(handle, base, { signal: s })),
      } satisfies Pick<HeldProvider, "list" | "scan">)),
  };
}
