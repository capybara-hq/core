import {
  type DeviceProvider,
  type ExecResult,
  type SandboxExecOptions,
  type SandboxExecutionRef,
  type SandboxHandle,
  type SandboxOperationScope,
  SandboxPermissionUnsupportedError,
  SandboxScopeDeniedError,
} from "@capybara-hq/plugin-sdk";
import { assertManagedArtifactAdmitted } from "../background/launch.js";
import { linkSignals } from "../linked-signal.js";
import { isFullExecutionScope, isOwnerOutsideScope } from "./operation-authority-types.js";

/** A callback can use native operations; it cannot obtain a new authority or change lifecycle. */
export type HeldProvider = Pick<
  DeviceProvider,
  "readFile" | "writeFile" | "stat" | "list" | "scan"
> & {
  exec(
    h: SandboxHandle,
    args: Omit<Parameters<DeviceProvider["exec"]>[1], "tag" | "actor">,
  ): Promise<ExecResult>;
  /**
   * A managed background start: admitted, persisted and acknowledged by the service under the
   * same stable operation identity. Present only when the provider owns background executions.
   */
  backgroundStart?(h: SandboxHandle, args: ManagedStartArgs): Promise<SandboxExecutionRef>;
};
/** A managed start's input: hashed as the stable start input (without the signal). */
export type ManagedStartArgs = SandboxExecOptions & {
  /** The trusted working root; the artifact is placed under it. */
  cwd: string;
  taskId: string;
  outputPath: string;
  retainUntilMs: number;
};
export type NativeMethod = "exec" | "readFile" | "writeFile" | "stat" | "list" | "scan";
export type OperationMethod = NativeMethod | "backgroundStart";
/** The service admits and claims durably before invoking this closure inline under its lease. */
export type OperationDispatch = <T>(
  method: OperationMethod,
  input: unknown,
  invoke: (scope: SandboxOperationScope, signal: AbortSignal) => Promise<T>,
  /**
   * Kernel checks on the admitted scope that run before any dispatch state is written; a typed
   * refusal here is recorded as a pre-effect failure and nothing is dispatched.
   */
  preflight?: (scope: SandboxOperationScope, signal: AbortSignal) => Promise<void>,
) => Promise<T>;

/** The provider's runtime must enforce the scope's profile (and own background executions). */
export async function assertPermissionSupport(
  provider: DeviceProvider,
  handle: SandboxHandle,
  scope: SandboxOperationScope,
  method: OperationMethod,
  signal: AbortSignal,
): Promise<void> {
  if (!provider.operation || !provider.permissionSupport || !provider.revokeOperation)
    throw new SandboxPermissionUnsupportedError(
      "This provider does not support permission operations",
    );
  const support = await provider.permissionSupport(handle, signal);
  // the sandbox is the same under every profile: an escalated call needs the runtime to run
  // outside it; every other call needs per-operation enforcement, or an instance that is itself
  // the sandbox (one whose report names no reason it is unavailable), and the sandbox network
  // it names
  const sandboxed =
    (support.boundary === "instance" && !support.unavailableReason) ||
    (support.restricted?.filesystem === true &&
      support.restricted.network &&
      support.restricted.native &&
      support.restricted.concurrentScopes);
  if (
    support.version !== 2 ||
    (method === "backgroundStart" && (!support.background || !provider.background)) ||
    (isFullExecutionScope(scope) || isOwnerOutsideScope(scope)
      ? !support.outsideSandbox || support.boundary === "instance"
      : !sandboxed ||
        // a device with an owner's rules name no network kind of the provider's: its internet is
        // open and its private hosts are the machine's to admit
        (scope.network !== undefined &&
          ((scope.network.kind === "open-public" && !support.network.openPublic) ||
            (scope.network.kind === "allowlist" && !support.network.allowlist))))
  )
    throw new SandboxPermissionUnsupportedError(
      support.unavailableReason ?? "This runtime cannot enforce the selected permissions",
    );
}

/**
 * Every check a managed start needs before it may reach the provider, for the first dispatch and
 * for a same-identity recovery alike: the artifact is covered by the admitted starting authority,
 * then the runtime supports the profile and owns background executions.
 */
export async function checkManagedStart(
  provider: DeviceProvider,
  handle: SandboxHandle,
  scope: SandboxOperationScope,
  input: Omit<ManagedStartArgs, "signal">,
  signal: AbortSignal,
): Promise<void> {
  assertManagedArtifactAdmitted(scope, input);
  await assertPermissionSupport(provider, handle, scope, "backgroundStart", signal);
}

/**
 * `provider` whose background starts carry `instanceGeneration`, the kernel's generation of the
 * held instance (its `created_at` milliseconds): a cloud provider cannot know it otherwise (it is
 * allocated after `create` returns), and the acknowledgement requires the ref to name it. A bound
 * (local) device knows its generation from its binding and is not given one.
 */
export function withKernelGeneration(provider: DeviceProvider, generation: string): DeviceProvider {
  const background = provider.background;
  if (!background) return provider;
  const wrapped = Object.create(provider) as DeviceProvider;
  // only `start` changes; every other method is the provider's own, bound to it (a provider may
  // leave out methods the kernel never calls on it)
  const bound = (m: unknown) =>
    typeof m === "function" ? (m as (...a: unknown[]) => unknown).bind(background) : m;
  wrapped.background = {
    status: bound(background.status),
    tail: bound(background.tail),
    readOutput: bound(background.readOutput),
    stop: bound(background.stop),
    start: (h, scope, args) =>
      background.start(h, scope, { ...args, instanceGeneration: generation }),
  } as NonNullable<DeviceProvider["background"]>;
  return wrapped;
}

export function createHeldOperations(
  provider: DeviceProvider,
  handle: SandboxHandle,
  heldSignal: AbortSignal,
  dispatch: OperationDispatch,
): HeldProvider {
  const call = <T>(
    h: SandboxHandle,
    method: OperationMethod,
    input: unknown,
    signal: AbortSignal,
    invoke: (
      op: Awaited<ReturnType<NonNullable<DeviceProvider["operation"]>>> | null,
      signal: AbortSignal,
      scope: SandboxOperationScope,
    ) => Promise<T>,
    preflight?: (scope: SandboxOperationScope, signal: AbortSignal) => Promise<void>,
  ): Promise<T> => {
    if (h.id !== handle.id) throw new SandboxScopeDeniedError("Use the currently held instance");
    // The run and the hold outlive the call (2.7a-4 measured 20 runs of 1,000 tool calls: about
    // 1 s of cleanup after a major collection): a linked signal, detached when the call settles.
    // A background start included: its signal aborts the start request only, the task itself is
    // supervised through status, tail and stop (SandboxBackground in the SDK).
    const link = signal === heldSignal ? undefined : linkSignals([signal, heldSignal]);
    const combined = link?.signal ?? signal;
    combined.throwIfAborted();
    const settled = () => link?.dispose();
    return dispatch(
      method,
      input,
      async (scope, admittedSignal) => {
        // abort-any(short): roots are this call's linked signal and the admitted call's signal
        const sig =
          admittedSignal === combined ? combined : AbortSignal.any([combined, admittedSignal]);
        sig.throwIfAborted();
        await assertPermissionSupport(provider, handle, scope, method, sig);
        sig.throwIfAborted();
        // A background start has no operation object: the provider owns it by exact identity.
        if (method === "backgroundStart") return invoke(null, sig, scope);
        const op = await (provider.operation as NonNullable<DeviceProvider["operation"]>)(
          handle,
          scope,
          sig,
        );
        return invoke(op, sig, scope);
      },
      // abort-any(short): roots are this call's linked signal and the preflight's own signal
      preflight && ((scope, sig) => preflight(scope, AbortSignal.any([combined, sig]))),
    ).finally(settled);
  };
  const native = (
    op: Awaited<ReturnType<NonNullable<DeviceProvider["operation"]>>> | null,
  ): NonNullable<typeof op> => {
    if (!op) throw new SandboxPermissionUnsupportedError("Native operation is unavailable");
    return op;
  };
  return {
    exec(h, args) {
      const { signal, ...given } = args;
      const input = structuredClone(given);
      return call(h, "exec", input, signal, (op, sig) =>
        native(op).exec({ ...input, signal: sig }),
      );
    },
    readFile(h, path, opts) {
      const { maxBytes, signal } = opts;
      return call(h, "readFile", { path, maxBytes }, signal, (op, sig) =>
        native(op).readFile(path, { maxBytes, signal: sig }),
      );
    },
    writeFile(h, path, data, signal) {
      const copy = new Uint8Array(data);
      return call(h, "writeFile", { path, data: copy }, signal, (op, sig) =>
        native(op).writeFile(path, copy, sig),
      );
    },
    stat(h, path, signal) {
      return call(h, "stat", { path }, signal, (op, sig) => native(op).stat(path, sig));
    },
    ...(provider.list && provider.scan
      ? ({
          list: (h, path, opts) => {
            const { limit, signal } = opts;
            return call(h, "list", { path, limit }, signal, (o, sig) => {
              const op = native(o);
              if (!op.list)
                throw new SandboxPermissionUnsupportedError("Native listing is unavailable");
              return op.list(path, { limit, signal: sig });
            });
          },
          scan: (h, base, opts) =>
            call(h, "scan", { base }, opts.signal, (o, sig) => {
              const op = native(o);
              if (!op.scan)
                throw new SandboxPermissionUnsupportedError("Native scanning is unavailable");
              return op.scan(base, { signal: sig });
            }),
        } satisfies Pick<HeldProvider, "list" | "scan">)
      : {}),
    // Only a provider with exact background ownership offers a start; none falls back to exec.
    ...(provider.background
      ? ({
          backgroundStart: (h, args) => {
            const { signal, ...given } = args;
            const input = structuredClone(given);
            return call(
              h,
              "backgroundStart",
              input,
              signal,
              (_op, sig, scope) => {
                const background = provider.background;
                if (!background)
                  throw new SandboxPermissionUnsupportedError(
                    "Managed background tasks are unavailable",
                  );
                return background.start(handle, scope, { ...input, signal: sig });
              },
              // Before any dispatch state: the artifact must already be covered by the admitted
              // starting authority, and the runtime must own background executions.
              (scope, sig) => checkManagedStart(provider, handle, scope, input, sig),
            );
          },
        } satisfies Pick<HeldProvider, "backgroundStart">)
      : {}),
  };
}
