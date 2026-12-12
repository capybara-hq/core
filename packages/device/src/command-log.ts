import { appendFileSync, chmodSync, mkdirSync, renameSync, statSync } from "node:fs";
import { join } from "node:path";

export const COMMAND_LOG_MAX_BYTES = 10 * 1024 * 1024;

export interface CommandLogEntry {
  time: string;
  op: string;
  tag: string | null;
  /** Who asked: the account, and for an operation the conversation it ran for. */
  actor: { accountId: string; conversationId?: string } | null;
  exitCode: number | null;
  /** How an operation ran: in the sandbox, or outside it (an approved outside-sandbox call). */
  isolation?: "restricted" | "full";
  /**
   * Why an operation ran outside the sandbox: a per-call approval the conversation gave (the
   * person, the review model or Full access) with the owner's consent on this machine.
   */
  grantSource?: "call approval";
  /**
   * The source of the operation's rules as the deployment sent them (`rules: write <roots>;
   * private <hosts>`), the paths the device dropped, or a failure's kind.
   */
  detail?: string;
  /** The paths the device kept from the machine (`ExecResult.dropped`), when any. */
  dropped?: string[];
  /** The paths the merge left as they were, changed on the machine meanwhile (`conflicts`). */
  conflicts?: string[];
  /**
   * Where the command's time went, in milliseconds (`exec-timing.ts`): `receive` is the whole
   * operation in this program, the rest the worker's phases. Never sent to the deployment.
   */
  timings?: Record<string, number | boolean>;
  /**
   * The signatures that admitted the operation's widening parts (key id, kind, statement digest),
   * or the one refused (`signature.refused`, key id empty when unknown).
   */
  signatures?: { keyId: string; kind: string; digest: string; via?: string }[];
  /** The key that signed a key or consent change (`signed.record`), or the machine (`keys`). */
  signedBy?: { keyId: string; clientName: string; fingerprint: string } | "machine";
}

/** One JSON line per operation in `<stateDir>/commands.log`; rotated to `commands.log.1` at 10 MiB. */
export class CommandLog {
  private readonly file: string;

  constructor(
    stateDir: string,
    private readonly maxBytes: number = COMMAND_LOG_MAX_BYTES,
  ) {
    this.file = join(stateDir, "commands.log");
    // a log written by an older program, or by hand, is the owner's only: tighten it at open
    for (const file of [this.file, `${this.file}.1`]) {
      try {
        chmodSync(file, 0o600);
      } catch {
        // absent, or not ours to change: appending still never fails an operation
      }
    }
  }

  append(entry: CommandLogEntry): void {
    try {
      mkdirSync(join(this.file, ".."), { recursive: true, mode: 0o700 });
      try {
        if (statSync(this.file).size >= this.maxBytes) renameSync(this.file, `${this.file}.1`);
      } catch {
        // no file yet
      }
      appendFileSync(this.file, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
    } catch {
      // The local log never fails an operation.
    }
  }
}
