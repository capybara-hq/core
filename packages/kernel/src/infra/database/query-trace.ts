import { AsyncLocalStorage } from "node:async_hooks";
import { channel } from "node:diagnostics_channel";
import type pg from "pg";

export const KERNEL_QUERY_DIAGNOSTICS = "capybara.isolation.kernelQuery";

/** The statement class of a traced round trip: never its text or parameters. */
export type KernelQueryStatement =
  | "begin"
  | "commit"
  | "rollback"
  | "select"
  | "insert"
  | "update"
  | "delete"
  | "other";

/**
 * One round trip the kernel made on its own PostgreSQL pool while a traced isolated call's
 * preflight ran (#1519 hardware-derived expectations: a new session's scope prelude, the cold
 * grant read, the capacity policy read), on the host wall clock. `endedAt` is null for a
 * submitted query object whose end the trace cannot see (a cursor). Diagnostics only.
 */
export interface KernelQueryDiagnostic {
  callId: string;
  statement: KernelQueryStatement;
  /**
   * The preflight stage the round trip ran for when it is not the stage that encloses it: a cold
   * call's policy read runs during its grant check (#2308). Absent otherwise.
   */
  stage?: KernelQueryStage;
  startedAt: number;
  /**
   * When the reply arrived: a promise's settlement, or the callback of a submitted query object
   * (the scoped standalone reads). Null only for a submittable without a callback (a cursor).
   */
  endedAt: number | null;
  ok: boolean | null;
  /**
   * Set when the record is a wait, not a statement (#2308; statement `other`): `acquire` is a
   * pool checkout up to the client being handed over (`newSession` when the pool opened a
   * physical session for it), `epoch` an admission's wait for the grant epoch read (Redis).
   * Report only: no round trip count and no stage arithmetic takes it.
   */
  wait?: KernelWait;
  newSession?: boolean;
}

/** A traced wait that is not a statement ({@link KernelQueryDiagnostic.wait}). */
export type KernelWait = "acquire" | "epoch";

/** A preflight stage that tags its round trips ({@link withQueryStage}). */
export type KernelQueryStage = "policy-read";

export const kernelQueryDiagnostics = channel(KERNEL_QUERY_DIAGNOSTICS);

const queryContext = new AsyncLocalStorage<string>();
const stageContext = new AsyncLocalStorage<KernelQueryStage>();

/**
 * Runs `run` with its round trips tagged as `stage`. Without a subscriber it only calls `run`, so
 * an untraced call allocates nothing for it.
 */
export function withQueryStage<T>(stage: KernelQueryStage, run: () => T): T {
  if (!kernelQueryDiagnostics.hasSubscribers) return run();
  return stageContext.run(stage, run);
}

const wallClock = () => performance.timeOrigin + performance.now();

/**
 * The start of a traced wait: the wall clock inside a traced call while a subscriber listens,
 * undefined otherwise (then the clock is not read and {@link publishKernelWait} does nothing).
 */
export function kernelWaitStart(): number | undefined {
  if (!kernelQueryDiagnostics.hasSubscribers || queryContext.getStore() === undefined)
    return undefined;
  return wallClock();
}

/** Publishes a wait started by {@link kernelWaitStart}, under the call that started it. */
export function publishKernelWait(
  wait: KernelWait,
  startedAt: number | undefined,
  ok: boolean,
  newSession?: boolean,
): void {
  const callId = startedAt === undefined ? undefined : queryContext.getStore();
  if (startedAt === undefined || callId === undefined) return;
  kernelQueryDiagnostics.publish({
    callId,
    statement: "other",
    startedAt,
    endedAt: wallClock(),
    ok,
    wait,
    ...(newSession !== undefined && { newSession }),
  } satisfies KernelQueryDiagnostic);
}

/**
 * Runs `run` with its kernel PostgreSQL round trips traced under `callId`. Without a subscriber
 * or a call id it only calls `run`: nothing is allocated and the clock is not read.
 */
export function traceKernelQueries<T>(
  callId: string | undefined,
  run: () => Promise<T>,
): Promise<T> {
  if (!kernelQueryDiagnostics.hasSubscribers || callId === undefined) return run();
  return queryContext.run(callId, run);
}

const STATEMENTS: ReadonlySet<string> = new Set([
  "begin",
  "commit",
  "rollback",
  "select",
  "insert",
  "update",
  "delete",
]);

function statementOf(query: unknown): KernelQueryStatement {
  let text = "";
  if (typeof query === "string") text = query;
  else if (typeof (query as { text?: unknown } | null)?.text === "string") {
    text = (query as { text: string }).text;
  }
  const word = /^\s*([a-z]+)/i.exec(text)?.[1]?.toLowerCase() ?? "";
  // a CTE is a read unless it writes; the class is a hint, not a parser
  if (word === "with") return "select";
  return STATEMENTS.has(word) ? (word as KernelQueryStatement) : "other";
}

const TRACED = Symbol("capybara.kernelQueryTrace");

/**
 * Called on each pool checkout. While a subscriber listens, the client's `query` is wrapped
 * once: the wrapper publishes only for a round trip issued under a traced call (the context
 * above), and otherwise calls the original unchanged. The call is read when the query is issued,
 * never at checkout: the pool emits a checkout in whatever context hands the client over (a new
 * session's connect, another caller's release to a waiter), so a checkout's context does not name
 * the call that queries. Each `query` is one round trip (a pipelined scope prelude and its
 * statement, or a multi-statement simple query, count once). A pool that never served a checkout
 * while a subscriber listened is never wrapped.
 */
export function traceCheckout(client: pg.PoolClient): void {
  if (!kernelQueryDiagnostics.hasSubscribers) return;
  const holder = client as unknown as Record<symbol, true | undefined> & {
    query: (...args: unknown[]) => unknown;
  };
  if (holder[TRACED]) return;
  holder[TRACED] = true;
  const original = holder.query;
  holder.query = function tracedQuery(this: unknown, ...args: unknown[]) {
    const callId = kernelQueryDiagnostics.hasSubscribers ? queryContext.getStore() : undefined;
    if (callId === undefined) return original.apply(this, args);
    const startedAt = wallClock();
    const statement = statementOf(args[0]);
    const stage = stageContext.getStore();
    const publish = (endedAt: number | null, ok: boolean | null) =>
      kernelQueryDiagnostics.publish({
        callId,
        statement,
        ...(stage !== undefined && { stage }),
        startedAt,
        endedAt,
        ok,
      } satisfies KernelQueryDiagnostic);
    // A submitted query object (a scoped standalone read, `scoped-dialect.ts`) settles through
    // its callback, not a promise. Wrapped only here, inside a traced call.
    const submitted = args[0] as { callback?: unknown } | null;
    if (submitted && typeof submitted === "object" && typeof submitted.callback === "function") {
      const callback = submitted.callback as (error: unknown, ...rest: unknown[]) => unknown;
      submitted.callback = function tracedCallback(
        this: unknown,
        error: unknown,
        ...rest: unknown[]
      ) {
        publish(wallClock(), !error);
        return callback.call(this, error, ...rest);
      };
      return original.apply(this, args);
    }
    const result = original.apply(this, args);
    if (result && typeof (result as Promise<unknown>).then === "function") {
      (result as Promise<unknown>).then(
        () => publish(wallClock(), true),
        () => publish(wallClock(), false),
      );
    } else publish(null, null);
    return result;
  };
}
