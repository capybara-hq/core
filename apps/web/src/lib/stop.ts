"use client";

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { Conversation, ConversationEvent } from "./conversations";

export const STOP_FALLBACK_MS = 15_000;
const READ_LIMIT_MS = 5_000;

/** A lost response can also mean the re-read never settles. Never lock Stop indefinitely. */
export async function boundedStopRead(read: () => Promise<unknown>) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const limit = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, READ_LIMIT_MS);
    });
    await Promise.race([read(), limit]);
  } finally {
    clearTimeout(timer);
  }
}

export function stopBoundary(events: readonly ConversationEvent[]) {
  // A cloud interjection can arrive before the preceding run's end. Its seq is not a boundary.
  return events.findLast(
    (e) =>
      e.type === "run_started" ||
      e.type === "external_user_message" ||
      e.type === "run_finished" ||
      e.type === "run_failed" ||
      e.type === "run_aborted" ||
      e.type === "external_turn",
  );
}

type Attempt = {
  scope: string;
  seq: number;
  token: symbol;
  restored: boolean;
  offline: boolean;
  unconfirmed: boolean;
};

type LocalStop = Conversation["localStop"] | "stopped";

/** Only server detail for the owner can suspend the timer or confirm a local stop. */
export function localStopStatus(
  row: Pick<Conversation, "accountId" | "localStop" | "localTurn"> | undefined,
  accountId: string | undefined,
  loaded: boolean,
): LocalStop {
  if (!loaded || !accountId || row?.accountId !== accountId) return;
  return row.localStop ?? (row.localTurn?.state === "stopped" ? "stopped" : undefined);
}

/** Bind a request to its run. An end or another start retires the request, not the new run. */
export function useStopUnderWay(
  scope: string,
  events: readonly ConversationEvent[],
  fallback: () => Promise<unknown>,
  localStatus?: LocalStop,
) {
  const offline = localStatus === "offline";
  const localPending = offline || localStatus === "online";
  const boundary = useMemo(() => stopBoundary(events)?.seq ?? 0, [events]);
  const [attempt, setAttempt] = useState<Attempt>();
  const current = useRef<symbol | undefined>(undefined);
  const reading = useRef<symbol | undefined>(undefined);
  const sawLocalStop = useRef(false);
  const fallbackRef = useRef(fallback);
  const seq = useRef(0);
  useLayoutEffect(() => {
    seq.current = boundary || events.at(-1)?.seq || 0;
    fallbackRef.current = fallback;
  }, [boundary, events, fallback]);
  const release = useCallback(() => {
    current.current = undefined;
    setAttempt(undefined);
  }, []);
  const expired =
    attempt &&
    (scope !== attempt.scope || boundary > attempt.seq || (attempt.restored && !localPending));
  // A stopped detail has no turn ID. Record only a transition to a pending
  // status after this click, never an online status left over from a retry.
  useLayoutEffect(() => {
    if (localStatus === "online" || localStatus === "offline") sawLocalStop.current = true;
  }, [localStatus]);
  useLayoutEffect(() => {
    if (!attempt) return;
    if (expired || (localStatus === "stopped" && sawLocalStop.current)) return release();
    // Retire checks from before the disconnect. Reconnecting starts a full
    // interval on the same turn without submitting a second stop.
    if (attempt.offline === offline) return;
    const token = Symbol();
    current.current = token;
    setAttempt({ ...attempt, token, offline, unconfirmed: false });
  }, [attempt, expired, localStatus, offline, release]);
  const begin = useCallback(
    (submit?: (token: symbol) => void, restored = false) => {
      if (current.current) return;
      const token = Symbol();
      current.current = token;
      sawLocalStop.current = restored;
      setAttempt({ scope, seq: seq.current, token, restored, offline, unconfirmed: false });
      submit?.(token);
    },
    [scope, offline],
  );
  // Adopt a server-side wait once. A stale detail must not renew the lock on timeout or restart.
  const adopted = useRef<string | undefined>(undefined);
  useLayoutEffect(() => {
    if (localPending && adopted.current !== scope && !attempt) begin(undefined, true);
    adopted.current = localPending ? scope : undefined;
  }, [scope, localPending, begin, attempt]);
  const check = useCallback(async (token: symbol) => {
    if (current.current !== token || reading.current === token) return;
    reading.current = token;
    await boundedStopRead(fallbackRef.current).catch(() => undefined);
    if (current.current !== token) return;
    current.current = undefined;
    setAttempt((a) => (a?.token === token ? { ...a, unconfirmed: true } : a));
  }, []);
  useEffect(() => {
    if (!attempt || attempt.offline || attempt.unconfirmed) return;
    const timer = setTimeout(() => void check(attempt.token), STOP_FALLBACK_MS);
    return () => clearTimeout(timer);
  }, [attempt, check]);
  const isCurrent = useCallback((token: symbol) => current.current === token, []);
  return {
    requested: !!attempt && !expired && !attempt.unconfirmed,
    unconfirmed: !!attempt?.unconfirmed && !expired,
    begin,
    release,
    check,
    isCurrent,
  };
}
