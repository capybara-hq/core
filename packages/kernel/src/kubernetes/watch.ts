import { setTimeout as delay } from "node:timers/promises";
import type { z } from "zod";
import { errorFromStatus, KubernetesError, parseStatus } from "./errors.js";
import type { ObjectList } from "./types.js";

/**
 * List-then-watch for one resource in one namespace, as an async generator the caller owns.
 *
 * - It lists first and yields `RESET` with the items and the list's resourceVersion, then watches
 *   from that version with bookmarks allowed, yielding each change and each bookmark.
 * - A stream that drops or ends (the server's `timeoutSeconds`) is reopened from the last
 *   resourceVersion seen (event or bookmark), so nothing is missed and nothing is replayed.
 * - 410 Gone, as the watch's HTTP status or as an ERROR event, means that version is compacted:
 *   it lists again and yields a fresh `RESET`; the caller reconciles against it.
 * - Lines are bounded (`maxLineBytes`); an oversized line, a malformed event or any non-retryable
 *   error ends the generator with a {@link KubernetesError}. Transport errors and 5xx / 429 are
 *   retried until `maxFailures` consecutive failures.
 * - Churn backs off: every relist (410) and every reopen after a stream that did not stay up
 *   counts, and the next list or watch waits `retryDelayMs(count)` (the first at once, then
 *   doubling up to 5 s). Only a stream that delivered an event or bookmark and stayed up
 *   {@link STABLE_STREAM_MS} resets the count, so a server answering 410 forever, or dropping
 *   every stream after one event, cannot drive a tight list / watch loop.
 * - Aborting the signal ends the generator quietly and releases the request; so does `return()`.
 *   The only timer is the backoff wait, which the signal cancels.
 */

export type WatchEvent<T> =
  | { type: "RESET"; items: T[]; resourceVersion: string }
  | { type: "ADDED" | "MODIFIED" | "DELETED"; object: T }
  | { type: "BOOKMARK"; resourceVersion: string };

export interface WatchStream {
  chunks: AsyncIterable<Buffer>;
  close(): void;
}

export interface WatchSource<T> {
  /** For messages: `pods in NAMESPACE`. */
  what: string;
  schema: z.ZodType<T>;
  maxLineBytes: number;
  list(signal: AbortSignal): Promise<ObjectList<T & { metadata: { resourceVersion: string } }>>;
  open(resourceVersion: string, signal: AbortSignal): Promise<WatchStream>;
}

export interface WatchOptions {
  signal: AbortSignal;
  /** Wait before reconnecting after `failures` consecutive failures (default: 0, then doubling). */
  retryDelayMs?: ((failures: number) => number) | undefined;
  /** Consecutive failures after which the generator gives up (default 8). */
  maxFailures?: number | undefined;
  /** Test seam: the backoff wait (default `timers/promises` setTimeout with the signal). */
  sleep?: ((ms: number, signal: AbortSignal) => Promise<void>) | undefined;
  /** Test seam: the clock for {@link STABLE_STREAM_MS} (default `Date.now`). */
  now?: (() => number) | undefined;
}

const DEFAULT_MAX_FAILURES = 8;
/** How long a stream that delivered something must stay up before the backoff resets. */
export const STABLE_STREAM_MS = 10_000;

export const defaultRetryDelay = (failures: number): number =>
  failures <= 1 ? 0 : Math.min(250 * 2 ** (failures - 2), 5_000);

function retryable(error: unknown): boolean {
  if (!(error instanceof KubernetesError)) return true; // a stream error: the socket dropped
  if (error.kind === "transport" || error.kind === "timeout") return true;
  return (
    error.kind === "status" &&
    error.status !== undefined &&
    (error.status === 429 || error.status >= 500)
  );
}

async function* lines(chunks: AsyncIterable<Buffer>, max: number, what: string) {
  let pending: Buffer[] = [];
  let size = 0;
  const tooLarge = () =>
    new KubernetesError("too_large", `watch ${what}: an event is larger than ${max} bytes`);
  for await (const chunk of chunks) {
    let start = 0;
    for (;;) {
      const newline = chunk.indexOf(10, start);
      const part = chunk.subarray(start, newline === -1 ? chunk.length : newline);
      size += part.length;
      if (size > max) throw tooLarge();
      if (part.length > 0) pending.push(part);
      if (newline === -1) break;
      const line = pending.length === 1 ? (pending[0] as Buffer) : Buffer.concat(pending);
      pending = [];
      size = 0;
      start = newline + 1;
      if (line.length > 0) yield line;
    }
  }
  // A partial last line means the stream was cut mid-event: dropped, the resume replays it.
}

type ParsedStreamItem<T> =
  | { kind: "gone" }
  | { kind: "event"; event: WatchEvent<T>; resourceVersion: string };

function decodeWatchLine<T extends { metadata: { resourceVersion: string } }>(
  line: Buffer,
  source: WatchSource<T>,
): ParsedStreamItem<T> {
  const event = parseEvent(line, source.what);
  if (event.type === "ERROR") {
    const status = parseStatus(event.object);
    if (status?.code === 410) return { kind: "gone" };
    throw status
      ? errorFromStatus(`watch ${source.what}`, status)
      : new KubernetesError("malformed", `watch ${source.what}: an ERROR event without a Status`);
  }
  if (event.type === "BOOKMARK") {
    const version = bookmarkVersion(event.object);
    if (version === undefined) {
      throw new KubernetesError("malformed", `watch ${source.what}: a malformed bookmark`);
    }
    return {
      kind: "event",
      event: { type: "BOOKMARK", resourceVersion: version },
      resourceVersion: version,
    };
  }
  const parsed = source.schema.safeParse(event.object);
  if (!parsed.success) {
    throw new KubernetesError("malformed", `watch ${source.what}: a malformed ${event.type} event`);
  }
  return {
    kind: "event",
    event: { type: event.type, object: parsed.data },
    resourceVersion: parsed.data.metadata.resourceVersion,
  };
}

interface StreamOutcome {
  aborted: boolean;
  gone: boolean;
  delivered: boolean;
  dropped: unknown;
  resourceVersion: string;
}

async function* consumeWatchStream<T extends { metadata: { resourceVersion: string } }>(
  stream: WatchStream,
  source: WatchSource<T>,
  initialVersion: string,
  signal: AbortSignal,
  onDelivered: () => void,
): AsyncGenerator<WatchEvent<T>, StreamOutcome, undefined> {
  let resourceVersion = initialVersion;
  let delivered = false;
  let dropped: unknown;
  let gone = false;
  try {
    for await (const line of lines(stream.chunks, source.maxLineBytes, source.what)) {
      const item = decodeWatchLine(line, source);
      if (item.kind === "gone") {
        gone = true;
        break;
      }
      resourceVersion = item.resourceVersion;
      delivered = true;
      onDelivered();
      yield item.event;
    }
  } catch (error) {
    if (signal.aborted) {
      return { aborted: true, gone: false, delivered, dropped: undefined, resourceVersion };
    }
    if (!retryable(error)) throw error;
    dropped = error;
  } finally {
    stream.close();
  }
  return { aborted: false, gone, delivered, dropped, resourceVersion };
}

async function tryList<T extends { metadata: { resourceVersion: string } }>(
  source: WatchSource<T>,
  signal: AbortSignal,
  fail: (error: unknown) => void,
): Promise<ObjectList<T> | "aborted" | "retry"> {
  try {
    return await source.list(signal);
  } catch (error) {
    if (signal.aborted) return "aborted";
    if (!retryable(error)) throw error;
    fail(error);
    return "retry";
  }
}

async function tryOpen<T extends { metadata: { resourceVersion: string } }>(
  source: WatchSource<T>,
  resourceVersion: string,
  signal: AbortSignal,
  fail: (error: unknown) => void,
): Promise<WatchStream | "aborted" | "gone" | "retry"> {
  try {
    return await source.open(resourceVersion, signal);
  } catch (error) {
    if (signal.aborted) return "aborted";
    if (error instanceof KubernetesError && error.kind === "gone") return "gone";
    if (!retryable(error)) throw error;
    fail(error);
    return "retry";
  }
}

async function waitBackoff(
  churn: number,
  retryDelay: (attempt: number) => number,
  sleep: (ms: number, signal: AbortSignal) => Promise<void>,
  signal: AbortSignal,
): Promise<boolean> {
  const ms = churn > 0 ? retryDelay(churn) : 0;
  if (ms <= 0) return !signal.aborted;
  try {
    await sleep(ms, signal);
  } catch {
    return false;
  }
  return !signal.aborted;
}

function throwIfMaxFailures(
  failures: number,
  maxFailures: number,
  what: string,
  error: unknown,
): void {
  if (failures <= maxFailures) return;
  if (error instanceof KubernetesError) throw error;
  throw new KubernetesError("transport", `watch ${what}: the stream keeps failing`, {
    cause: error,
  });
}

function nextChurn(churn: number, delivered: boolean, stable: boolean): number {
  if (delivered && stable) return 0;
  // Short-lived, with or without events: a server that drops streams at once backs off.
  if (!stable) return churn + 1;
  // A quiet stream that stayed up (the server's timeoutSeconds) reopens without a change.
  return churn;
}

interface WatchState {
  resourceVersion: string | undefined;
  failures: number;
  churn: number;
  listed: boolean;
}

async function* watchOneStream<T extends { metadata: { resourceVersion: string } }>(
  source: WatchSource<T>,
  state: WatchState,
  signal: AbortSignal,
  now: () => number,
  fail: (error: unknown) => void,
): AsyncGenerator<WatchEvent<T>, boolean, undefined> {
  const stream = await tryOpen(source, state.resourceVersion as string, signal, fail);
  if (stream === "aborted") return false;
  if (stream === "gone") {
    state.resourceVersion = undefined;
    state.churn += 1;
    return true;
  }
  if (stream === "retry") return true;

  const opened = now();
  const outcome = yield* consumeWatchStream(
    stream,
    source,
    state.resourceVersion as string,
    signal,
    () => {
      state.failures = 0;
    },
  );
  if (outcome.aborted) return false;
  state.resourceVersion = outcome.resourceVersion;
  if (outcome.gone) {
    state.resourceVersion = undefined;
    state.churn += 1;
    return true;
  }
  const stable = now() - opened >= STABLE_STREAM_MS;
  if (outcome.dropped !== undefined && !outcome.delivered) {
    fail(outcome.dropped);
  } else {
    state.churn = nextChurn(state.churn, outcome.delivered, stable);
  }
  return true;
}

export async function* watchResource<T extends { metadata: { resourceVersion: string } }>(
  source: WatchSource<T>,
  options: WatchOptions,
): AsyncGenerator<WatchEvent<T>, void, undefined> {
  const { signal } = options;
  const retryDelay = options.retryDelayMs ?? defaultRetryDelay;
  const maxFailures = options.maxFailures ?? DEFAULT_MAX_FAILURES;
  const sleep =
    options.sleep ?? ((ms: number, s: AbortSignal) => delay(ms, undefined, { signal: s }));
  const now = options.now ?? Date.now;
  const state: WatchState = {
    resourceVersion: undefined,
    failures: 0,
    churn: 0,
    listed: false,
  };

  /** Counts a retryable error; throws past `maxFailures`. */
  const fail = (error: unknown) => {
    state.failures += 1;
    state.churn += 1;
    throwIfMaxFailures(state.failures, maxFailures, source.what, error);
  };

  while (!signal.aborted) {
    if (!state.listed && !(await waitBackoff(state.churn, retryDelay, sleep, signal))) return;
    state.listed = false;
    if (state.resourceVersion === undefined) {
      const list = await tryList(source, signal, fail);
      if (list === "aborted") return;
      if (list === "retry") continue;
      state.resourceVersion = list.metadata.resourceVersion;
      state.failures = 0;
      state.listed = true;
      yield { type: "RESET", items: list.items, resourceVersion: state.resourceVersion };
      continue;
    }
    if (!(yield* watchOneStream(source, state, signal, now, fail))) return;
  }
}

type RawEvent = { type: "ADDED" | "MODIFIED" | "DELETED" | "BOOKMARK" | "ERROR"; object: unknown };

function parseEvent(line: Buffer, what: string): RawEvent {
  let value: unknown;
  try {
    value = JSON.parse(line.toString("utf8"));
  } catch {
    throw new KubernetesError("malformed", `watch ${what}: an event is not JSON`);
  }
  if (typeof value === "object" && value !== null) {
    const { type, object } = value as { type?: unknown; object?: unknown };
    if (
      (type === "ADDED" ||
        type === "MODIFIED" ||
        type === "DELETED" ||
        type === "BOOKMARK" ||
        type === "ERROR") &&
      typeof object === "object" &&
      object !== null
    ) {
      return { type, object };
    }
  }
  throw new KubernetesError("malformed", `watch ${what}: an event of an unknown shape`);
}

function bookmarkVersion(object: unknown): string | undefined {
  const version = (object as { metadata?: { resourceVersion?: unknown } }).metadata
    ?.resourceVersion;
  return typeof version === "string" && version !== "" ? version : undefined;
}
