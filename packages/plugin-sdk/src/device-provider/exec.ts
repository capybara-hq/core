import {
  type ExecNetworkReport,
  type OperationRules,
  parseExecNetworkReport,
  parseOperationRules,
} from "../device-rules.js";
import { boundedId, exactKeys, isRecord, positiveInteger } from "./parse-helpers.js";
import { validateSandboxPathShape } from "./paths.js";

/** Who runs an `exec` (audit and attribution; the provider records it and does not act on it). */
export interface ExecActor {
  accountId: string;
  conversationId: string;
  /** The run the command serves. */
  runId?: string;
}

/** The maximum number of milliseconds a command tag may be ahead of the provider clock. */
export const CLOCK_SKEW_MS = 120_000;

/**
 * Grammar for internal labels and tags in status, tail and kill calls. New commands
 * require the stricter UUIDv7 form checked by {@link deviceExecTagTime}.
 */
export const SANDBOX_TAG_RE = /^[a-z0-9-]{1,64}$/;

const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const UUID_V7_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/**
 * Creates one UUIDv7 command tag from Unix time in milliseconds and a fresh UUIDv4
 * (`deviceExecTag(Date.now(), randomUUID())`). The low 74 random bits and RFC variant
 * come from the supplied UUID. Throws TypeError for invalid inputs.
 */
export function deviceExecTag(issuedAtMs: number, randomUuid: string): string {
  if (!Number.isSafeInteger(issuedAtMs) || issuedAtMs < 0 || issuedAtMs >= 2 ** 48)
    throw new TypeError("issuedAtMs must be an unsigned 48-bit integer");
  if (typeof randomUuid !== "string" || !UUID_V4_RE.test(randomUuid))
    throw new TypeError("randomUuid must be a lowercase UUIDv4");
  const time = issuedAtMs.toString(16).padStart(12, "0");
  return `${time.slice(0, 8)}-${time.slice(8)}-7${randomUuid.slice(15)}`;
}

/** Returns the tag's Unix time in milliseconds, or null unless it is a lowercase UUIDv7. */
export function deviceExecTagTime(tag: string): number | null {
  if (typeof tag !== "string" || !UUID_V7_RE.test(tag)) return null;
  return Number.parseInt(tag.slice(0, 8) + tag.slice(9, 13), 16);
}

/**
 * One command ({@link DeviceProvider.exec}, {@link DeviceProvider.startBackground}).
 *
 * - `maxOutputBytes` caps stdout and stderr **combined**; the rest is dropped and `truncated` is
 *   true (for a background command: the output the provider retains for
 *   {@link DeviceProvider.backgroundTail}).
 * - `timeoutMs`: the provider stops the command after it, and the command also kills itself inside
 *   the sandbox shortly (a few seconds) after it, so it ends even when the kernel replica or the
 *   connection that started it is gone.
 * - `tag` is a fresh UUIDv7 from {@link deviceExecTag}. Keep it stable across retries,
 *   status, tail and kill. Never reuse it for another command.
 * - `rules`: what the command may write and reach ({@link OperationRules}).
 */
export interface ExecRequest {
  command: string;
  cwd?: string;
  env?: Record<string, string>;
  timeoutMs: number;
  maxOutputBytes: number;
  tag: string;
  actor: ExecActor;
  /** Required on owner devices only. Kernel provenance for logs and stop targeting, never permission. */
  authoritySource?: "auto" | "once";
  rules: OperationRules;
  /**
   * Only for a managed background start. Retain output at this path until the deadline.
   * The machine checks that the retention deadline is in the future at admission.
   * The task id (`bt_` then six lowercase base32 characters) is a label. Never derive a path from it.
   */
  background?: { outputPath: string; retainUntilMs: number; taskId: string };
}

/** Result of a command. */
export interface ExecResult {
  /** null on timeout or when aborted while running (`timedOut` is then true / false). */
  exitCode: number | null;
  timedOut: boolean;
  stdout: string;
  stderr: string;
  truncated: boolean;
  /**
   * The private hosts the command was refused and reached ({@link ExecNetworkReport}), from a
   * provider declaring `privateHosts`. The provider deduplicates each list and keeps at most
   * `EXEC_NETWORK_REPORT_MAX` entries per list; metadata is never reported.
   */
  network?: ExecNetworkReport;
  /**
   * The command was refused a write at `path` (outside `rules.writeRoots`), reported when the
   * provider can tell, so a person can be asked about it.
   */
  writeRefused?: { path: string };
  /**
   * The paths of the command's writes a device with an owner did not copy to the machine (Linux:
   * each sandboxed command writes an overlay, and the device merges only what the macOS rules let a
   * command write: no new `.git`, no `HEAD` outside git's own places, no gitdir `config` or hooks,
   * no protected name such as `.envrc` or `.vscode`, no link into a `.git`). At most
   * {@link EXEC_DROPPED_MAX}; absent when none.
   */
  dropped?: string[];
  /** How many paths were dropped in all (`dropped` lists at most 20). */
  droppedCount?: number;
  /**
   * Paths that changed on the machine while the command ran, which the merge left as they were:
   * the command's version of each file is beside it as `<name>.capybara-conflict-<random>`, and a
   * removal was not applied. At most 20; absent when none.
   */
  conflicts?: string[];
  /** How many conflicts there were in all (`conflicts` lists at most 20). */
  conflictCount?: number;
  /**
   * Why none of the command's writes were copied to the machine (the merge failed closed, for
   * example over its size limit), with where they are kept. Absent when the merge ran.
   */
  mergeError?: string;
}

/** The most paths an {@link ExecResult}'s `dropped` lists. */
export const EXEC_DROPPED_MAX = 20;

/** The longest {@link ExecResult.mergeError} a report keeps (longer ones are clipped). */
export const EXEC_MERGE_ERROR_MAX = 4096;

/** The largest `droppedCount` / `conflictCount` a report keeps (larger ones are clipped to it). */
export const EXEC_MERGE_COUNT_MAX = 1_000_000;

/**
 * What a command's writes became on the machine ({@link ExecResult}'s merge fields): reported by
 * an exec result and, for a background command, by its exited status.
 */
export type ExecWriteMerge = Pick<
  ExecResult,
  "dropped" | "droppedCount" | "conflicts" | "conflictCount" | "mergeError"
>;

/**
 * The merge fields of a reported result ({@link ExecWriteMerge}), validated as a report: an entry
 * that is not an absolute path is dropped (never failing the result), at most
 * {@link EXEC_DROPPED_MAX} paths per list are kept, a count stays as reported but never below the
 * paths listed nor above {@link EXEC_MERGE_COUNT_MAX}, and a merge error is clipped to
 * {@link EXEC_MERGE_ERROR_MAX} characters (an empty one is none). Absent fields stay absent.
 */
export function parseExecWriteMerge(r: Readonly<Record<string, unknown>>): ExecWriteMerge {
  const out: ExecWriteMerge = {};
  for (const [list, count] of [
    ["dropped", "droppedCount"],
    ["conflicts", "conflictCount"],
  ] as const) {
    if (Array.isArray(r[list])) {
      const paths = (r[list] as unknown[])
        .filter((p): p is string => typeof p === "string" && !validateSandboxPathShape(p).length)
        .slice(0, EXEC_DROPPED_MAX);
      if (paths.length > 0) {
        Object.freeze(paths);
        out[list] = paths;
      }
    }
    const n = r[count];
    const listed = out[list]?.length ?? 0;
    const reported = typeof n === "number" && Number.isSafeInteger(n) && n > 0 ? n : 0;
    if (Math.max(reported, listed) > 0)
      out[count] = Math.min(Math.max(reported, listed), EXEC_MERGE_COUNT_MAX);
  }
  if (typeof r.mergeError === "string" && r.mergeError.length > 0)
    out.mergeError = r.mergeError.slice(0, EXEC_MERGE_ERROR_MAX);
  return out;
}

/** The most environment variables one {@link ExecRequest} sets. */
export const EXEC_ENV_MAX_ENTRIES = 256;

function parseExecAuthoritySource(
  x: Record<string, unknown>,
): ExecRequest["authoritySource"] | undefined {
  if (!("authoritySource" in x)) return undefined;
  if (x.authoritySource !== "auto" && x.authoritySource !== "once")
    throw new TypeError("exec request authoritySource must be auto or once");
  return x.authoritySource;
}

function parseExecCwd(raw: unknown): string | undefined {
  if (raw === undefined) return undefined;
  const problems = typeof raw === "string" ? validateSandboxPathShape(raw) : ["not a path"];
  if (problems.length > 0) throw new TypeError(`exec request cwd: ${problems.join("; ")}`);
  return raw as string;
}

function parseExecEnv(raw: unknown): Record<string, string> | undefined {
  if (raw === undefined) return undefined;
  if (!isRecord(raw)) throw new TypeError("exec request env must be an object");
  const entries = Object.entries(raw);
  if (entries.length > EXEC_ENV_MAX_ENTRIES)
    throw new TypeError(`exec request env must have at most ${EXEC_ENV_MAX_ENTRIES} entries`);
  const env = Object.create(null) as Record<string, string>;
  for (const [k, v] of entries) {
    if (k === "" || k.includes("=") || k.includes("\0"))
      throw new TypeError("exec request env names must be non-empty, without = or NUL");
    if (typeof v !== "string" || v.includes("\0"))
      throw new TypeError(`exec request env ${k} must be a string without NUL`);
    env[k] = v;
  }
  return Object.freeze(env);
}

function parseExecBackground(raw: unknown): ExecRequest["background"] | undefined {
  if (raw === undefined) return undefined;
  if (!isRecord(raw)) throw new TypeError("exec request background must be an object");
  exactKeys(raw, ["outputPath", "retainUntilMs", "taskId"], "exec request background");
  const { outputPath, retainUntilMs, taskId } = raw;
  if (typeof outputPath !== "string" || validateSandboxPathShape(outputPath).length)
    throw new TypeError("exec request background.outputPath must be an absolute path");
  if (typeof taskId !== "string" || !/^bt_[a-z2-7]{6}$/.test(taskId))
    throw new TypeError(
      "exec request background.taskId must be bt_ followed by six lowercase base32 characters",
    );
  return Object.freeze({
    outputPath,
    retainUntilMs: positiveInteger(retainUntilMs, "exec request background.retainUntilMs"),
    taskId,
  });
}

function parseExecActor(raw: unknown): ExecActor {
  if (!isRecord(raw)) throw new TypeError("exec request actor must be an object");
  exactKeys(raw, ["accountId", "conversationId", "runId"], "exec request actor");
  return Object.freeze({
    accountId: boundedId(raw.accountId, "exec request actor.accountId"),
    conversationId: boundedId(raw.conversationId, "exec request actor.conversationId"),
    ...(raw.runId !== undefined && {
      runId: boundedId(raw.runId, "exec request actor.runId"),
    }),
  });
}

function parseExecRules(raw: unknown): OperationRules {
  try {
    return parseOperationRules(raw);
  } catch (e) {
    if (e instanceof TypeError) throw new TypeError(`exec request rules: ${e.message}`);
    throw e;
  }
}

/**
 * Strictly parses an {@link ExecRequest} and returns a frozen copy; throws a `TypeError` naming the
 * field. `command` is non-empty; `cwd` an absolute path; `env` at most {@link EXEC_ENV_MAX_ENTRIES}
 * entries, each a non-empty name without `=` or NUL and a string value without NUL; `timeoutMs` and
 * `maxOutputBytes` positive integers; `tag` passes {@link deviceExecTagTime}; `rules` passes
 * `parseOperationRules`. Unknown keys are refused.
 */
export function parseExecRequest(x: unknown): ExecRequest {
  if (!isRecord(x)) throw new TypeError("exec request must be an object");
  exactKeys(
    x,
    [
      "command",
      "cwd",
      "env",
      "timeoutMs",
      "maxOutputBytes",
      "tag",
      "actor",
      "rules",
      "authoritySource",
      "background",
    ],
    "exec request",
  );
  const authoritySource = parseExecAuthoritySource(x);
  if (typeof x.command !== "string" || x.command === "")
    throw new TypeError("exec request command must be a non-empty string");
  const cwd = parseExecCwd(x.cwd);
  const env = parseExecEnv(x.env);
  const background = parseExecBackground(x.background);
  const timeoutMs = positiveInteger(x.timeoutMs, "exec request timeoutMs");
  const maxOutputBytes = positiveInteger(x.maxOutputBytes, "exec request maxOutputBytes");
  if (typeof x.tag !== "string" || deviceExecTagTime(x.tag) === null)
    throw new TypeError("exec request tag must be a lowercase UUIDv7");
  const actor = parseExecActor(x.actor);
  const rules = parseExecRules(x.rules);
  return Object.freeze({
    command: x.command,
    ...(cwd !== undefined && { cwd }),
    ...(env !== undefined && { env }),
    timeoutMs,
    maxOutputBytes,
    tag: x.tag,
    actor,
    ...(authoritySource && { authoritySource }),
    ...(background && { background }),
    rules,
  });
}

/**
 * Strictly parses an {@link ExecResult} and returns a frozen copy; throws a `TypeError` naming the
 * field. `exitCode` is an integer or null; `network` passes `parseExecNetworkReport` (each list
 * deduplicated, at most `EXEC_NETWORK_REPORT_MAX` entries); `writeRefused.path` is an absolute
 * path. Unknown keys are refused.
 */
export function parseExecResult(x: unknown): ExecResult {
  if (!isRecord(x)) throw new TypeError("exec result must be an object");
  exactKeys(
    x,
    [
      "exitCode",
      "timedOut",
      "stdout",
      "stderr",
      "truncated",
      "network",
      "writeRefused",
      "dropped",
      "droppedCount",
      "conflicts",
      "conflictCount",
      "mergeError",
    ],
    "exec result",
  );
  const { exitCode, timedOut, stdout, stderr, truncated } = x;
  if (exitCode !== null && (typeof exitCode !== "number" || !Number.isSafeInteger(exitCode)))
    throw new TypeError("exec result exitCode must be an integer or null");
  if (typeof timedOut !== "boolean") throw new TypeError("exec result timedOut must be a boolean");
  if (typeof stdout !== "string") throw new TypeError("exec result stdout must be a string");
  if (typeof stderr !== "string") throw new TypeError("exec result stderr must be a string");
  if (typeof truncated !== "boolean")
    throw new TypeError("exec result truncated must be a boolean");
  let network: ExecNetworkReport | undefined;
  if (x.network !== undefined) {
    try {
      network = parseExecNetworkReport(x.network);
    } catch (e) {
      if (e instanceof TypeError) throw new TypeError(`exec result network: ${e.message}`);
      throw e;
    }
  }
  let writeRefused: { path: string } | undefined;
  if (x.writeRefused !== undefined) {
    if (!isRecord(x.writeRefused))
      throw new TypeError("exec result writeRefused must be an object");
    exactKeys(x.writeRefused, ["path"], "exec result writeRefused");
    const p = x.writeRefused.path;
    const problems = typeof p === "string" ? validateSandboxPathShape(p) : ["not a path"];
    if (problems.length > 0)
      throw new TypeError(`exec result writeRefused.path: ${problems.join("; ")}`);
    writeRefused = Object.freeze({ path: p as string });
  }
  return Object.freeze({
    exitCode: exitCode as number | null,
    timedOut,
    stdout,
    stderr,
    truncated,
    ...(network !== undefined && { network }),
    ...(writeRefused !== undefined && { writeRefused }),
    ...parseExecWriteMerge(x),
  });
}

/** The state of a tagged command ({@link DeviceProvider.backgroundStatus}). */
export interface ExecStatus extends ExecWriteMerge {
  /**
   * `running`; `exited` (it ended: finished, timed out, killed or aborted); `unknown` (the provider
   * can prove the tag never started on this instance). `too_old` means the tag falls outside
   * retained history. Its outcome is uncertain. Never rerun it.
   * On a suspended or paused instance a provider
   * that cannot tell may answer `exited` without an exit code (`exitCode: null`): the outcome is
   * unknown, and the call must not be run again.
   */
  state: "running" | "exited" | "unknown" | "too_old";
  /**
   * With `exited`: the exit code, null when it was killed, timed out or aborted, or when its
   * outcome is unknown (a suspended or paused instance).
   */
  exitCode?: number | null;
  /**
   * Only for `exited` with `exitCode: null`, when the provider confirmed that its timeout
   * ended the command. Omit for cancellation, uncertain exits and ordinary exit code 124.
   */
  timedOut?: true;
  /** What the command met on the private network so far ({@link ExecResult.network}). */
  network?: ExecNetworkReport;
}

/** The most bytes one {@link DeviceProvider.backgroundTail} returns. */
export const DEVICE_BACKGROUND_TAIL_MAX_BYTES = 65_536;

/**
 * The fewest bytes a {@link DeviceProvider.backgroundTail} may ask for: one UTF-8 character, so a
 * window that never splits a character always makes progress.
 */
export const DEVICE_BACKGROUND_TAIL_MIN_BYTES = 4;

/** A window of a background command's retained output ({@link DeviceProvider.backgroundTail}). */
export interface ExecTail {
  stdout: string;
  stderr: string;
  /** Where the next window starts: the `fromByte` to ask with next. */
  nextByte: number;
  /** The provider dropped output past the command's `maxOutputBytes`. */
  truncated: boolean;
}
