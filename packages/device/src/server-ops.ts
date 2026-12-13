import type { ExecRequest, ExecResult, OperationRules } from "@capybara-hq/plugin-sdk";
import type {
  DeviceResponse,
  DeviceSignatureRefused,
  KernelRequest,
} from "@capybara-hq/plugin-sdk/device-protocol";
import type { RunningOperations } from "./activity.js";
import type { CommandLog, CommandLogEntry } from "./command-log.js";
import { execTimingsOf } from "./exec/exec-timing.js";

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
  command: {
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
  const outside = command.rules?.outsideSandbox === true;
  const dropped = outcome.dropped ?? [];
  const conflicts = outcome.conflicts ?? [];
  const parts = [rulesDetail(command.rules)];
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
    tag: clean(command.tag, 200),
    actor: {
      accountId: clean(command.actor.accountId, 100),
      conversationId: clean(command.actor.conversationId, 100),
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
 * the rules the backend may use, with refused remembered hosts and their proofs removed.
 */
async function admitSigned(
  sdk: typeof import("@capybara-hq/plugin-sdk"),
  owner: StagedOwner,
  rules: OperationRules,
  op: WideningOp,
  emit: ((e: DeviceSignatureRefused) => void) | undefined,
): Promise<{ rules: OperationRules; admitted: Admission[] }> {
  const signatures = owner.signatures;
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
    rules = sdk.parseOperationRules({
      ...rules,
      privateHosts: rules.privateHosts.filter((host) => !rejected.get(host)),
      ...(approvals?.length ? { approvals } : { approvals: undefined }),
    });
  }
  return { rules, admitted: verdict.admitted };
}

/** Strictly parse each work request before reaching the backend. Controls run in the session. */
export async function serveOperationV9(
  backend: MacOperationBackend,
  request: KernelRequest,
  signal: AbortSignal,
  owner: StagedOwner,
  emit?: (e: DeviceSignatureRefused) => void,
): Promise<DeviceResponse> {
  const sdk = await import("@capybara-hq/plugin-sdk");
  const proto = await import("@capybara-hq/plugin-sdk/device-protocol");
  const { id } = request;
  try {
    const { op, args: a } = proto.parseDeviceFrame({ op: request.op, args: request.args }, "req");
    signal.throwIfAborted();
    let result: unknown;
    switch (op) {
      case "backgroundStatus":
        result = await backend.status(a.tag as string, signal);
        break;
      case "backgroundTail":
        result = await backend.tail(a.tag as string, {
          fromByte: a.fromByte as number,
          maxBytes: a.maxBytes as number,
          signal,
        });
        break;
      case "kill":
        result = await backend.kill(a.tags as string[], signal);
        break;
      case "exec":
      case "backgroundStart": {
        const input = a as unknown as ExecRequest;
        const { tag, actor, command, cwd, env, timeoutMs, background } = input;
        const received = performance.now();
        let admitted: Admission[] | undefined;
        let rules = input.rules;
        try {
          result = await backend.command(
            input,
            op === "backgroundStart",
            request.deadlineMs,
            signal,
            async () => {
              const verdict = await admitSigned(
                sdk,
                owner,
                rules,
                {
                  operationId: tag,
                  exec: {
                    command,
                    timeoutMs,
                    ...(cwd !== undefined && { cwd }),
                    ...(env && { env }),
                    ...(background && {
                      background: {
                        outputPath: background.outputPath,
                        retainUntilMs: background.retainUntilMs,
                      },
                    }),
                  },
                },
                emit,
              );
              admitted = verdict.admitted;
              rules = verdict.rules;
              owner.signatures.track(tag, admitted);
              owner.running?.begin(
                {
                  tag,
                  conversationId: clean(actor.conversationId, 100) || null,
                  accountId: clean(actor.accountId, 100) || null,
                  isolation: rules.outsideSandbox ? "full" : "restricted",
                  startedAt: new Date().toISOString(),
                },
                tag,
              );
              return rules;
            },
          );
        } catch (error) {
          note(
            owner.log,
            operationEntry(op, { tag, actor, rules }, null, {
              failure: errorKind(sdk, error),
              ...(admitted && { admitted }),
            }),
          );
          throw error;
        } finally {
          // A duplicate never owned this tag. Live backgrounds release it at worker completion.
          if (admitted && (op === "exec" || result === undefined)) {
            owner.running?.endOperation(tag);
            owner.signatures.untrack(tag);
          }
        }
        if (admitted) {
          const exec = op === "exec" ? (result as ExecResult) : undefined;
          note(
            owner.log,
            operationEntry(op, { tag, actor, rules }, exec?.exitCode ?? null, {
              ...exec,
              admitted,
              ...(exec && {
                timings: {
                  ...execTimingsOf(exec),
                  receive: Math.round(performance.now() - received),
                },
              }),
            }),
          );
        }
        break;
      }
      case "list":
        result = await backend.files().list(a.path as string, { limit: a.limit as number, signal });
        break;
      case "scan":
        result = await backend.files().scan(a.base as string, { signal });
        break;
      case "readFile":
      case "writeFile":
      case "stat": {
        const rules = a.rules as OperationRules;
        const { admitted } = await admitSigned(sdk, owner, backend.fileAdmission(rules), {}, emit);
        const files = backend.files(rules);
        const path = a.path as string;
        if (op === "stat") result = await files.stat(path, signal);
        else if (op === "readFile") {
          const file = await files.readFile(path, { maxBytes: a.maxBytes as number, signal });
          result = file && {
            dataB64: Buffer.from(file.data).toString("base64"),
            truncated: file.truncated,
          };
        } else {
          await files.writeFile(path, Buffer.from(a.dataB64 as string, "base64"), signal);
          result = null;
        }
        note(owner.log, {
          op,
          tag: null,
          actor: null,
          exitCode: null,
          detail: rulesDetail(rules),
          signatures: admitted,
        });
        break;
      }
      default:
        throw new proto.DeviceProtocolError("Use the session control dispatcher");
    }
    return { type: "res", id, ok: true, result: proto.parseOpResult(op, result) };
  } catch (error) {
    return {
      type: "res",
      id,
      ok: false,
      error: {
        kind: error instanceof proto.DeviceProtocolError ? "invalid" : errorKind(sdk, error),
        message: error instanceof Error ? error.message : String(error),
      },
    };
  }
}

function errorKind(sdk: typeof import("@capybara-hq/plugin-sdk"), error: unknown) {
  if (sdk.isSandboxScopeDeniedError(error)) return "denied";
  if (sdk.isSandboxWorkUnsettledError(error)) return "unsettled";
  if (sdk.isSandboxOperationOutcomeUnknownError(error)) return "unknown";
  if (sdk.isSandboxGoneError(error)) return "gone";
  if (sdk.isFileSystemGoneError(error)) return "fs_gone";
  return "error";
}
