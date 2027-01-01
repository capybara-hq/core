"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Conversation, ConversationEvent } from "./conversations";

/**
 * How long a stop may stay under way without the run's end reaching the log: then the page reads
 * the log (and what else the caller names) once more and lets Stop be pressed again (the kernel's
 * abort is idempotent). AC5 fix round 1.
 */
export const STOP_FALLBACK_MS = 15_000;

/**
 * The newest run end (or a local agent's turn end) of a log (its terminal event's seq; 0 without one). A seq, not a count, so
 * earlier pages of the log loaded meanwhile (history paging spec §5) never look like a new end.
 */
export const runEnds = (events: readonly ConversationEvent[]): number =>
  events.findLast(
    (e) =>
      e.type === "run_finished" ||
      e.type === "run_failed" ||
      e.type === "run_aborted" ||
      // a local agent's turn (external conversation) has no run: its end is its `external_turn`
      e.type === "external_turn",
  )?.seq ?? 0;

/**
 * A stop under way (agent map §6.16.28 `stopping`, the composer's stop): `begin()` at the click; it
 * ends when the log gains a run's end after the click (so an end followed at once by a restart
 * does not carry it into the new run), when the caller calls `release()` (the request failed),
 * or after {@link STOP_FALLBACK_MS}, once `fallback` (a merged re-read) has settled. `scope` is the
 * conversation: a stop never carries over to another one (every caller is keyed per conversation
 * today; this holds without the key too).
 */
export function useStopUnderWay(
  scope: string,
  events: readonly ConversationEvent[],
  fallback: () => Promise<unknown>,
) {
  const ends = useMemo(() => runEnds(events), [events]);
  const [attempt, setAttempt] = useState<{
    scope: string;
    seq: number;
    token: symbol;
    unconfirmed: boolean;
  }>();
  const current = useRef<symbol | undefined>(undefined);
  const seq = useRef(0);
  seq.current = events.at(-1)?.seq ?? 0;
  const fallbackRef = useRef(fallback);
  fallbackRef.current = fallback;
  const expired = attempt && (scope !== attempt.scope || ends > attempt.seq);
  if (expired) {
    current.current = undefined;
    setAttempt(undefined);
  }
  const release = useCallback(() => {
    current.current = undefined;
    setAttempt(undefined);
  }, []);
  const check = useCallback(async (token: symbol) => {
    if (current.current !== token) return;
    await fallbackRef.current().catch(() => undefined);
    if (current.current !== token) return;
    current.current = undefined;
    setAttempt((a) => (a?.token === token ? { ...a, unconfirmed: true } : a));
  }, []);
  useEffect(() => {
    if (!attempt || attempt.unconfirmed) return;
    const timer = setTimeout(() => void check(attempt.token), STOP_FALLBACK_MS);
    return () => clearTimeout(timer);
  }, [attempt, check]);
  const begin = useCallback(
    (submit?: (token: symbol) => void) => {
      if (current.current) return;
      const token = Symbol();
      current.current = token;
      setAttempt({ scope, seq: seq.current, token, unconfirmed: false });
      submit?.(token);
    },
    [scope],
  );
  const isCurrent = useCallback((token: symbol) => current.current === token, []);
  return {
    requested: !!attempt && !attempt.unconfirmed,
    unconfirmed: !!attempt?.unconfirmed,
    begin,
    release,
    check,
    isCurrent,
  };
}

export function stopFeedback(
  state: ReturnType<typeof useStopUnderWay>,
  row: Conversation | undefined,
  accountId: string | undefined,
  unconfirmed: string,
) {
  return {
    stopping:
      state.requested || Boolean(accountId && row?.accountId === accountId && row.localStop),
    stopNotice: state.unconfirmed ? unconfirmed : undefined,
  };
}
