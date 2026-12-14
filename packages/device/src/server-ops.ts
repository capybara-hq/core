import type { ExecRequest, ExecResult, OperationRules } from "@capybara-hq/plugin-sdk";
import {
  type LowerCeiling,
  type MachineConsent,
  parseLowerCeiling,
  parseRefresh,
  parseTreeStop,
} from "@capybara-hq/plugin-sdk";
import type { DeviceResponse, KernelRequest } from "@capybara-hq/plugin-sdk/device-protocol";
import type { RunningOperations } from "./activity.js";
import type { CommandLog, CommandLogEntry } from "./command-log.js";
import { installDeadline, type ReceiptTiming } from "./deadlines.js";
import { execTimingsOf } from "./exec/exec-timing.js";
import type { MacOperationBackend } from "./exec/mac-operation-backend.js";
import type { ServiceSupervisor } from "./services/supervisor.js";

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
  settle?: (
    proof: import("./legacy-settlement.js").SettlementProof,
  ) => Promise<import("./legacy-settlement.js").SettlementResult>;
  lower?: (lower: LowerCeiling, signal: AbortSignal) => Promise<MachineConsent>;
  running?: RunningOperations;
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
    deadline?: ExecRequest["deadline"];
  },
  exitCode: number | null,
  outcome: WriteOutcome & {
    failure?: string;
    timings?: CommandLogEntry["timings"];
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
    ...(outside && {
      grantSource: command.deadline ? ("delegation" as const) : ("call approval" as const),
    }),
    ...(command.deadline && {
      grant: {
        lineageId: command.deadline.lineageId,
        revision: command.deadline.revision,
        expiresAt: command.deadline.expiresAt,
      },
    }),
    detail: parts.join("; "),
    ...(dropped.length > 0 && { dropped: dropped.map((p) => clean(p, 4096)) }),
    ...(conflicts.length > 0 && { conflicts: conflicts.map((p) => clean(p, 4096)) }),
    ...(outcome.timings && { timings: outcome.timings }),
  };
}

/** Strictly parse each work request before reaching the backend. Controls run in the session. */
export async function serveOperationV9(
  backend: MacOperationBackend,
  request: KernelRequest,
  signal: AbortSignal,
  owner: StagedOwner,
  services?: ServiceSupervisor,
  timing?: ReceiptTiming,
): Promise<DeviceResponse> {
  const sdk = await import("@capybara-hq/plugin-sdk");
  const proto = await import("@capybara-hq/plugin-sdk/device-protocol");
  const { id } = request;
  try {
    const { op, args: a } = proto.parseDeviceFrame({ op: request.op, args: request.args }, "req");
    signal.throwIfAborted();
    let result: unknown;
    switch (op) {
      case "lowerCeiling":
        if (!owner.lower) throw Error("No local ceiling");
        result = await owner.lower(parseLowerCeiling(a), signal);
        break;
      case "stopTree":
        if (!services) throw Error("No service supervisor");
        result = await services.control({ kind: "stopTree", ...parseTreeStop(a) }, signal);
        break;
      case "refreshDeadline": {
        const { work, deadline } = parseRefresh(a);
        if ("tag" in work)
          result = await backend.refresh(work.tag, installDeadline(deadline, timing));
        else {
          if (!services) throw Error("No service supervisor");
          result = await services.control(
            { kind: "refreshDeadline", work, deadline },
            signal,
            timing,
          );
        }
        break;
      }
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
        const { tag, actor, rules } = input;
        const received = performance.now();
        let reserved = false;
        try {
          result = await backend.command(
            input,
            op === "backgroundStart",
            request.deadlineMs,
            signal,
            () => {
              reserved = true;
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
            },
            timing,
          );
        } catch (error) {
          note(
            owner.log,
            operationEntry(op, input, null, {
              failure: errorKind(sdk, error),
            }),
          );
          throw error;
        } finally {
          // A duplicate never owned this tag. Live backgrounds release it at worker completion.
          if (reserved && (op === "exec" || result === undefined)) {
            owner.running?.endOperation(tag);
          }
        }
        if (reserved) {
          const exec = op === "exec" ? (result as ExecResult) : undefined;
          note(
            owner.log,
            operationEntry(op, input, exec?.exitCode ?? null, {
              ...exec,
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
