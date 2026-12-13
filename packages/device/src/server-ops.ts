import type {
  ExecResult,
  OperationRules,
  SandboxExecutionRef,
  SandboxHandle,
  SandboxOperationScope,
} from "@capybara-hq/plugin-sdk";
import type {
  BindInstanceRequest,
  DeviceResponse,
  DeviceSignatureRefused,
  KernelRequest,
} from "@capybara-hq/plugin-sdk/device-protocol";
import type { RunningOperations } from "./activity.js";
import type { CommandLog, CommandLogEntry } from "./command-log.js";
import { execTimingsOf } from "./exec/exec-timing.js";
import type { InstanceBinder } from "./exec/instance-binding.js";
import type { MacOperationBackend } from "./exec/mac-operation-backend.js";
import type { Admission, MachineSignatures, WideningOp } from "./keys/admit.js";

/**
 * What the session needs of the machine's signature checks ({@link MachineSignatures}): the
 * admission of operations and the `signed` operation.
 */
export type SignatureAdmission = Pick<
  MachineSignatures,
  "admitWidening" | "track" | "untrack" | "applySigned"
>;

/** A deployment-supplied string fit for the local log: no control or format characters. */
function clean(s: unknown, max: number): string {
  return String(s ?? "")
    .replace(/[\p{Cc}\p{Cf}]/gu, "")
    .slice(0, max);
}

/**
 * The owner's local records a session serves with: the command log (every operation, with the
 * source of its rules) and the operations running now (for the control socket's `running` op).
 */
export interface StagedOwner {
  log?: CommandLog;
  running?: RunningOperations;
  /**
   * The machine's signature checks (§5.4): every operation's widening parts are admitted by them
   * before anything else runs. Required, so no construction can serve an operation unchecked.
   */
  signatures: SignatureAdmission;
}

/** Appends one line to the local command log: best effort, never fails or delays an operation. */
function note(log: CommandLog | undefined, entry: Omit<CommandLogEntry, "time">): void {
  if (log === undefined) return;
  try {
    log.append({ time: new Date().toISOString(), ...entry });
  } catch {
    // the local log never fails an operation
  }
}

/**
 * The source of an operation's rules as the deployment sent them, for the command log: the write
 * roots, the private hosts and whether the call runs outside the sandbox.
 */
export function rulesDetail(rules: OperationRules | undefined): string {
  if (rules === undefined) return "rules: none";
  const roots =
    rules.writeRoots === "instance"
      ? "instance"
      : rules.writeRoots.map((r) => clean(r, 4096)).join(", ") || "none";
  const hosts = rules.privateHosts.map((h) => clean(h, 300)).join(", ") || "none";
  return (
    `rules: write ${roots}; private ${hosts}` +
    (rules.outsideSandbox ? "; outside the sandbox" : "")
  );
}

/** What an exec's result says about its writes (Linux: the overlay merge). */
interface WriteOutcome {
  dropped?: readonly string[];
  droppedCount?: number;
  conflicts?: readonly string[];
  conflictCount?: number;
  mergeError?: string;
}

/** The command-log line of an exec or a background start: isolation, actor, rules; no command. */
function operationEntry(
  op: string,
  scope: {
    tag: string;
    actor: { accountId: string; conversationId: string };
    rules?: OperationRules;
  },
  exitCode: number | null,
  outcome: WriteOutcome & {
    failure?: string;
    timings?: CommandLogEntry["timings"];
    admitted?: readonly Admission[];
  } = {},
): Omit<CommandLogEntry, "time"> {
  const outside = scope.rules?.outsideSandbox === true;
  const dropped = outcome.dropped ?? [];
  const conflicts = outcome.conflicts ?? [];
  const parts = [rulesDetail(scope.rules)];
  if (outcome.failure !== undefined) parts.unshift(`failed (${outcome.failure})`);
  if (dropped.length > 0)
    parts.push(`dropped ${Math.max(outcome.droppedCount ?? 0, dropped.length)} path(s)`);
  if (conflicts.length > 0)
    parts.push(
      `kept ${Math.max(outcome.conflictCount ?? 0, conflicts.length)} path(s) changed on the machine meanwhile`,
    );
  if (outcome.mergeError !== undefined)
    parts.push(`nothing merged: ${clean(outcome.mergeError, 1000)}`);
  return {
    op,
    tag: clean(scope.tag, 200),
    actor: {
      accountId: clean(scope.actor.accountId, 100),
      conversationId: clean(scope.actor.conversationId, 100),
    },
    exitCode,
    isolation: outside ? "full" : "restricted",
    ...(outside && { grantSource: "call approval" as const }),
    detail: parts.join("; "),
    ...(dropped.length > 0 && { dropped: dropped.map((p) => clean(p, 4096)) }),
    ...(conflicts.length > 0 && { conflicts: conflicts.map((p) => clean(p, 4096)) }),
    ...(outcome.timings && { timings: outcome.timings }),
    ...(outcome.admitted &&
      outcome.admitted.length > 0 && {
        signatures: outcome.admitted.map((a) => ({
          keyId: a.keyId,
          kind: a.kind,
          digest: a.digest,
          via: a.via,
        })),
      }),
  };
}

/**
 * Admits the widening parts of an operation's rules by their signatures (§5.4), in this process,
 * before the backend, any consent dialog or any worker sees the operation. Return only
 * the scope the backend may use, with refused remembered hosts and their proofs removed.
 */
async function admitSigned(
  sdk: typeof import("@capybara-hq/plugin-sdk"),
  owner: StagedOwner,
  scope: SandboxOperationScope,
  op: WideningOp,
  emit: ((e: DeviceSignatureRefused) => void) | undefined,
): Promise<{ scope: SandboxOperationScope; admitted: Admission[] }> {
  const signatures = owner.signatures;
  const { rules } = scope;
  if (!rules) return { scope, admitted: [] };
  const rejected = new Map<string, boolean>();
  function report(event: DeviceSignatureRefused) {
    try {
      emit?.(event);
    } catch {
      // The event is a report. The refusal stands even if delivery fails.
    }
  }
  const verdict = await signatures.admitWidening(
    {
      ...op,
      operationId: scope.operationId,
      onRememberedHostRefused(host, drop, reason, digest) {
        rejected.set(host, drop);
        report({
          type: "signature.refused",
          kind: "private-host",
          reason,
          ...(digest && { digest }),
        });
      },
    },
    rules,
  );
  if (!verdict.ok) {
    const { kind, reason, digest } = verdict;
    report({ type: "signature.refused", kind, reason, ...(digest && { digest }) });
    throw new sdk.SandboxScopeDeniedError(verdict.message);
  }
  if (rejected.size) {
    const approvals = rules.approvals?.filter(
      ({ statement: s }) =>
        s.kind !== "private-host" || s.lifetime !== "device" || !rejected.has(s.subject),
    );
    scope = sdk.parseSandboxOperationScope({
      ...scope,
      rules: {
        ...rules,
        privateHosts: rules.privateHosts.filter((host) => !rejected.get(host)),
        ...(approvals && { approvals }),
      },
    });
  }
  signatures.track(
    { operationId: scope.operationId, admitBeforeMs: scope.admitBeforeMs },
    verdict.admitted,
  );
  return { scope, admitted: verdict.admitted };
}

/**
 * The device's one operation dispatch (protocol 7): every request body is parsed strictly first,
 * so an operation the protocol does not define is refused before anything on the machine is
 * reached. Commands and background starts run under the scope's rules (`backend`); their rules
 * are written to the command log with each operation, and the paths the device dropped with them.
 */
export async function serveOperationV3(
  backend: MacOperationBackend,
  handle: SandboxHandle,
  request: KernelRequest,
  signal: AbortSignal,
  binder: Pick<InstanceBinder, "bind"> | undefined,
  /** The owner's records and signature checks: required, so nothing runs unchecked. */
  owner: StagedOwner,
  /** Sends a `signature.refused` event on the connection (best effort). */
  emit?: (e: DeviceSignatureRefused) => void,
): Promise<DeviceResponse> {
  const sdk = await import("@capybara-hq/plugin-sdk");
  const proto = await import("@capybara-hq/plugin-sdk/device-protocol");
  try {
    // the body again, strictly: a caller that bypassed the session's parse reaches nothing
    const parsed = proto.parseDeviceFrame({ op: request.op, args: request.args }, "req");
    const a = parsed.args;
    signal.throwIfAborted();
    let result: unknown;
    if (parsed.op === "bindInstance") {
      // the private post-commit lifecycle binding (B4); never an implicit side effect of an operation
      if (!binder)
        throw new sdk.SandboxPermissionUnsupportedError(
          "This program cannot bind instances; update capybara-device",
        );
      const bind = a as unknown as BindInstanceRequest;
      return {
        type: "res",
        id: request.id,
        ok: true,
        result: proto.parseOperationResult("bindInstance", await binder.bind(bind, signal), bind),
      };
    }
    if (parsed.op === "revokeOperation") {
      await backend.revokeOperation(handle, sdk.parseSandboxOperationRef(a.ref), signal);
      result = null;
    } else if (
      ["backgroundStatus", "backgroundTail", "backgroundReadOutput", "backgroundStop"].includes(
        parsed.op,
      )
    ) {
      const ref = sdk.parseSandboxExecutionRef(a.ref);
      result =
        parsed.op === "backgroundStatus"
          ? await backend.background.status(handle, ref, signal)
          : parsed.op === "backgroundReadOutput"
            ? await backend.background.readOutput(handle, ref, {
                offset: a.offset as number,
                maxBytes: a.maxBytes as number,
                signal,
              })
            : parsed.op === "backgroundTail"
              ? await backend.background.tail(handle, ref, {
                  maxBytes: a.maxBytes as number,
                  signal,
                })
              : await backend.background.stop(handle, ref, {
                  graceMs: a.graceMs as number,
                  signal,
                });
    } else {
      const prep = parsed.op.startsWith("prepare"),
        browse = parsed.op.startsWith("browse");
      if (parsed.op === "exec" || parsed.op === "backgroundStart") {
        const { scope, admitted } = await admitSigned(
          sdk,
          owner,
          sdk.parseSandboxOperationScope(a.scope),
          {
            exec: {
              command: a.command as string,
              ...(a.cwd !== undefined && { cwd: a.cwd as string }),
              ...(a.env !== undefined && { env: a.env as Record<string, string> }),
              timeoutMs: a.timeoutMs as number,
              ...(parsed.op === "backgroundStart" && {
                background: {
                  outputPath: a.outputPath as string,
                  retainUntilMs: a.retainUntilMs as number,
                },
              }),
            },
          },
          emit,
        );
        const args = {
          command: a.command as string,
          timeoutMs: a.timeoutMs as number,
          maxOutputBytes: a.maxOutputBytes as number,
          signal,
          ...(a.cwd === undefined ? {} : { cwd: a.cwd as string }),
          ...(a.env === undefined ? {} : { env: a.env as Record<string, string> }),
        };
        // listed as running from here until its worker is gone (an exec: its answer; a background
        // task: the backend reports its end, completion or kill); never the command
        const running = owner.running;
        const received = performance.now();
        running?.begin(
          {
            tag: clean(scope.tag, 200),
            conversationId: clean(scope.actor.conversationId, 100) || null,
            accountId: clean(scope.actor.accountId, 100) || null,
            isolation: scope.rules?.outsideSandbox ? "full" : "restricted",
            startedAt: new Date().toISOString(),
          },
          scope.operationId,
        );
        try {
          result =
            parsed.op === "exec"
              ? await (await backend.operation(handle, scope, signal)).exec(args)
              : await backend.background.start(handle, scope, {
                  ...args,
                  taskId: a.taskId as string,
                  outputPath: a.outputPath as string,
                  retainUntilMs: a.retainUntilMs as number,
                });
        } catch (error) {
          running?.endOperation(scope.operationId);
          owner.signatures.untrack(scope.operationId);
          note(
            owner.log,
            operationEntry(parsed.op, scope, null, { failure: errorKind(sdk, error), admitted }),
          );
          throw error;
        }
        if (parsed.op === "exec") {
          running?.endOperation(scope.operationId);
          owner.signatures.untrack(scope.operationId);
        } else if (running)
          await keepIfStillRunning(running, backend, handle, result, scope, signal);
        const exec = parsed.op === "exec" ? (result as ExecResult) : undefined;
        // where the command's time went (debug; the log only, never the response)
        const timings = exec && {
          ...execTimingsOf(exec),
          receive: Math.round(performance.now() - received),
        };
        note(
          owner.log,
          operationEntry(parsed.op, scope, exec?.exitCode ?? null, {
            ...(exec?.dropped && { dropped: exec.dropped }),
            ...(exec?.droppedCount !== undefined && { droppedCount: exec.droppedCount }),
            ...(exec?.conflicts && { conflicts: exec.conflicts }),
            ...(exec?.conflictCount !== undefined && { conflictCount: exec.conflictCount }),
            ...(exec?.mergeError !== undefined && { mergeError: exec.mergeError }),
            ...(timings && { timings }),
            admitted,
          }),
        );
      } else {
        let operation: Awaited<ReturnType<MacOperationBackend["operation"]>>;
        if (prep)
          operation = (await backend.prepare(
            handle,
            sdk.parseSandboxPreparationScope(a.scope),
            signal,
          )) as typeof operation;
        else if (browse)
          operation = (await backend.browse(
            handle,
            sdk.parseSandboxBrowseScope(a.scope),
            signal,
          )) as unknown as typeof operation;
        else {
          const { scope } = await admitSigned(
            sdk,
            owner,
            sdk.parseSandboxOperationScope(a.scope),
            {},
            emit,
          );
          operation = await backend.operation(handle, scope, signal);
        }
        const suffix = prep ? parsed.op.slice(7) : browse ? parsed.op.slice(6) : parsed.op;
        const method = suffix.charAt(0).toLowerCase() + suffix.slice(1);
        if (method === "stat") result = await operation.stat(a.path as string, signal);
        else if (method === "readFile" && "readFile" in operation)
          result = await operation.readFile(a.path as string, {
            maxBytes: a.maxBytes as number,
            signal,
          });
        else if (method === "writeFile" && "writeFile" in operation) {
          await operation.writeFile(
            a.path as string,
            new Uint8Array(Buffer.from(a.dataB64 as string, "base64")),
            signal,
          );
          result = null;
        } else if (method === "list" && "list" in operation && operation.list)
          result = await operation.list(a.path as string, { limit: a.limit as number, signal });
        else if (method === "scan" && "scan" in operation && operation.scan)
          result = await operation.scan(a.base as string, { signal });
        else
          throw new sdk.SandboxPermissionUnsupportedError(
            "Operation is unavailable on this capability",
          );
      }
    }
    if (
      result !== null &&
      typeof result === "object" &&
      "data" in result &&
      result.data instanceof Uint8Array
    )
      result = {
        dataB64: Buffer.from(result.data).toString("base64"),
        ...(parsed.op === "backgroundReadOutput"
          ? {
              offset: (result as unknown as { offset: number }).offset,
              nextOffset: (result as unknown as { nextOffset: number }).nextOffset,
              totalBytes: (result as unknown as { totalBytes: number }).totalBytes,
            }
          : { truncated: "truncated" in result && result.truncated }),
      };
    return {
      type: "res",
      id: request.id,
      ok: true,
      result: proto.parseOperationResult(
        parsed.op,
        result,
        parsed.op === "backgroundReadOutput"
          ? { offset: a.offset as number, maxBytes: a.maxBytes as number }
          : undefined,
      ),
    };
  } catch (error) {
    const kind = errorKind(sdk, error);
    return {
      type: "res",
      id: request.id,
      ok: false,
      error: {
        kind,
        message: error instanceof Error ? error.message : String(error),
      },
    };
  }
}

/**
 * A started background task stays in the running operations only while it runs: one that already
 * ended leaves now. A status that cannot be read leaves it too: a list that misses a task is
 * safer than one that keeps the machine busy for good.
 */
async function keepIfStillRunning(
  running: RunningOperations,
  backend: MacOperationBackend,
  handle: SandboxHandle,
  ref: unknown,
  scope: { operationId: string },
  signal: AbortSignal,
): Promise<void> {
  try {
    const status = await backend.background.status(handle, ref as SandboxExecutionRef, signal);
    if (status.state === "running") return;
  } catch {
    // unreadable: not kept
  }
  running.endOperation(scope.operationId);
}

/** The protocol error kind of an operation's failure. */
function errorKind(
  sdk: typeof import("@capybara-hq/plugin-sdk"),
  error: unknown,
): "denied" | "unsupported" | "unsettled" | "unknown" | "invalid" | "gone" | "fs_gone" | "error" {
  return sdk.isSandboxScopeDeniedError(error)
    ? "denied"
    : sdk.isSandboxScopeValidationError(error)
      ? "invalid"
      : sdk.isSandboxWorkUnsettledError(error)
        ? "unsettled"
        : sdk.isSandboxPermissionUnsupportedError(error)
          ? "unsupported"
          : sdk.isSandboxOperationOutcomeUnknownError(error)
            ? "unknown"
            : sdk.isSandboxGoneError(error)
              ? "gone"
              : sdk.isFileSystemGoneError(error)
                ? "fs_gone"
                : "error";
}
