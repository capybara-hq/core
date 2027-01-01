"use client";

import { useToast } from "@capybara-hq/design";
import { useTranslations } from "next-intl";
import { useCallback, useEffect, useMemo, useRef } from "react";
import type { ConversationEvent } from "../../../lib/conversations";
import type { ComposerMessage } from "../ComposerBar";
import { loggedIds } from "../PendingBubbles";
import type { PendingSwitch } from "../useSelection";

type Submission = { message: ComposerMessage; pick: PendingSwitch };
const MAX_AGE_MS = 15 * 60 * 1000;

/** Only the current tab's ordinary messages. Never store files, launch consent or draft objects. */
function save(key: string, submissions: Iterable<Submission>) {
  try {
    const items = [];
    for (const { message, pick } of submissions) {
      if (message.expectedLocalModeRevision !== undefined) continue;
      const { draft: _, ...body } = message;
      items.push({ message: body, pick });
    }
    if (items.length) sessionStorage.setItem(key, JSON.stringify({ at: Date.now(), items }));
    else sessionStorage.removeItem(key);
  } catch {
    // Storage can be disabled or full. In-memory recovery still works.
  }
}

function take(key: string): Submission[] {
  try {
    const raw = sessionStorage.getItem(key);
    if (!raw) return [];
    sessionStorage.removeItem(key);
    const { at, items } = JSON.parse(raw);
    if (!Number.isFinite(at) || Date.now() - at > MAX_AGE_MS || !Array.isArray(items)) return [];
    return items.filter(
      ({ message, pick }) =>
        typeof message?.text === "string" &&
        typeof message.clientMessageId === "string" &&
        message.expectedLocalModeRevision === undefined &&
        pick &&
        typeof pick === "object",
    );
  } catch {
    return [];
  }
}

/** A receipt retires only its own retry, including one recovered from a reload. */
export function useMessageRecovery(
  scope: string,
  events: readonly ConversationEvent[],
  ready: boolean,
  restore: (s: Submission) => void,
) {
  const t = useTranslations("chat");
  const toast = useToast();
  const key = `capybara:pending:${scope}`;
  const { pending, uncertain } = useMemo(
    () => ({ pending: new Map<string, Submission>(), uncertain: new Set<string>(), key }),
    [key],
  );
  const finish = useCallback(
    (id: string, received: boolean) => {
      pending.delete(id);
      if (uncertain.delete(id) && received) toast.success(t("deliveryReceived"));
    },
    [toast, t, pending, uncertain],
  );
  const loaded = useRef<string | null>(null);
  useEffect(() => {
    // A second reload can happen before the first log read. Leave its saved messages alone.
    const persist = () => {
      if (loaded.current === key) save(key, pending.values());
    };
    const hide = (e: PageTransitionEvent) => {
      if (!e.persisted) persist();
    };
    window.addEventListener("pagehide", hide);
    return () => {
      window.removeEventListener("pagehide", hide);
      persist();
    };
  }, [key, pending]);
  useEffect(() => {
    if (!ready || loaded.current === key) return;
    loaded.current = key;
    const ids = loggedIds(events);
    for (const s of take(key)) {
      const id = s.message.clientMessageId;
      if (ids.has(id)) {
        toast.success(t("deliveryReceived"));
        continue;
      }
      if (pending.has(id)) continue;
      pending.set(id, s);
      uncertain.add(id);
      restore(s);
    }
  }, [ready, key, events, restore, toast, t, pending, uncertain]);
  useEffect(() => {
    if (!pending.size) return;
    for (const id of loggedIds(events)) finish(id, true);
  }, [events, finish, pending]);
  return { pending, uncertain, finish };
}
