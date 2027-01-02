"use client";

import { type ComposerSegment, useToast } from "@capybara-hq/design";
import { useTranslations } from "next-intl";
import { useCallback, useEffect, useMemo, useReducer, useRef } from "react";
import { EFFORTS } from "../../../lib/agents";
import type { ConversationEvent, MessageToken } from "../../../lib/conversations";
import type { ComposerMessage } from "../ComposerBar";
import { blank } from "../composer/draft";
import { loggedIds } from "../PendingBubbles";
import type { PendingSwitch } from "../useSelection";

type Submission = { message: ComposerMessage; pick: PendingSwitch };
const MAX_AGE_MS = 15 * 60 * 1000;

/** Only the current tab's ordinary messages. Never store files, launch consent or draft objects. */
function save(key: string, submissions: Iterable<Submission>, copy: string) {
  try {
    const items = [];
    for (const { message, pick } of submissions) {
      if (message.expectedLocalModeRevision !== undefined) continue;
      const { draft: _, ...body } = message;
      items.push({ message: body, pick });
    }
    if (copy) items.push({ message: { text: copy } });
    if (items.length) sessionStorage.setItem(key, JSON.stringify({ at: Date.now(), items }));
    else sessionStorage.removeItem(key);
  } catch {
    // Storage can be disabled or full. In-memory recovery still works.
  }
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function messageToken(value: unknown): value is MessageToken {
  if (!record(value)) return false;
  switch (value.type) {
    case "connector":
      return typeof value.connectorId === "string";
    case "resource":
      return typeof value.connectorId === "string" && typeof value.uri === "string";
    case "file":
    case "conversation":
      return typeof value.id === "string";
    case "projectFile":
      return typeof value.path === "string";
    default:
      return false;
  }
}

function segment(value: unknown): ComposerSegment | undefined {
  if (typeof value === "string") return value;
  if (!record(value)) return;
  const { kind, id, label } = value;
  if (typeof id !== "string" || typeof label !== "string") return;
  switch (kind) {
    case "connector":
    case "resource":
    case "file":
    case "conversation":
    case "projectFile":
    case "skill":
      return { kind, id, label };
  }
}

function readDisplay(value: Record<string, unknown>): NonNullable<ComposerMessage["display"]> {
  const display: NonNullable<ComposerMessage["display"]> = { files: [] };
  if (typeof value.skill === "string") display.skill = value.skill;
  if (Array.isArray(value.files)) {
    for (const file of value.files) {
      if (!record(file)) continue;
      const { kind, name, type } = file;
      if (typeof name !== "string" || (kind !== "file" && kind !== "image")) continue;
      display.files.push({ kind, name, ...(typeof type === "string" ? { type } : {}) });
    }
  }
  // Partial segments can hide the original text or associate a token with the wrong words.
  if (Array.isArray(value.segments) && value.segments.length) {
    const segments = value.segments.map(segment);
    if (segments.every((s) => s !== undefined) && !blank(segments)) display.segments = segments;
  }
  return display;
}

function readPick(value: unknown): PendingSwitch {
  const pick: PendingSwitch = {};
  if (!record(value)) return pick;
  const { model } = value;
  if (record(model) && typeof model.provider === "string" && typeof model.model === "string")
    pick.model = { provider: model.provider, model: model.model };
  const effort = EFFORTS.find((e) => e === value.effort);
  if (effort) pick.effort = effort;
  return pick;
}

function validMessageId(id: unknown): id is string {
  return typeof id === "string" && id.length <= 200 && !!id.trim() && !/[\p{Cc}\p{Cs}]/u.test(id);
}

function readSubmission(item: unknown, copies: string[]): Submission[] {
  if (!record(item) || !record(item.message)) return [];
  const { text, clientMessageId, expectedLocalModeRevision, display, tokens, files, skill } =
    item.message;
  if (expectedLocalModeRevision !== undefined || typeof text !== "string") return [];
  // Without a usable id the original receipt cannot be matched. Never mint a retry id.
  if (!validMessageId(clientMessageId)) {
    if (text) copies.push(text);
    return [];
  }
  const message: ComposerMessage = { text, clientMessageId };
  if (record(display)) message.display = readDisplay(display);
  if (Array.isArray(tokens) && tokens.every(messageToken)) message.tokens = tokens;
  if (Array.isArray(files)) message.files = files.filter((id) => typeof id === "string");
  if (record(skill) && typeof skill.name === "string") message.skill = { name: skill.name };
  return [{ message, pick: readPick(item.pick) }];
}

function take(key: string, copies: string[]): Submission[] {
  try {
    const raw = sessionStorage.getItem(key);
    if (!raw) return [];
    sessionStorage.removeItem(key);
    const { at, items } = JSON.parse(raw);
    if (!Number.isFinite(at) || Date.now() - at > MAX_AGE_MS || !Array.isArray(items)) return [];
    return items.flatMap((item) => readSubmission(item, copies));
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
  const storage = useMemo(
    () => ({ pending: new Map<string, Submission>(), uncertain: new Set<string>(), copy: "", key }),
    [key],
  );
  const { pending, uncertain, copy } = storage;
  const [, changed] = useReducer((n) => n + 1, 0);
  const finish = useCallback(
    (id: string, received: boolean) => {
      pending.delete(id);
      if (uncertain.delete(id) && received) toast.success(t("deliveryReceived"));
    },
    [toast, t, pending, uncertain],
  );
  function dismiss() {
    storage.copy = "";
    save(key, pending.values(), storage.copy);
    changed();
  }
  const loaded = useRef<string | null>(null);
  useEffect(() => {
    // A second reload can happen before the first log read. Leave its saved messages alone.
    const persist = () => {
      if (loaded.current === key) save(key, pending.values(), storage.copy);
    };
    const hide = (e: PageTransitionEvent) => {
      if (!e.persisted) persist();
    };
    window.addEventListener("pagehide", hide);
    return () => {
      window.removeEventListener("pagehide", hide);
      persist();
    };
  }, [key, pending, storage]);
  useEffect(() => {
    if (!ready || loaded.current === key) return;
    loaded.current = key;
    const ids = loggedIds(events);
    const copies: string[] = [];
    const submissions = take(key, copies);
    if (copies.length) {
      storage.copy = copies.join("\n\n");
      changed();
    }
    for (const s of submissions) {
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
  }, [ready, key, events, restore, toast, t, pending, uncertain, storage]);
  useEffect(() => {
    if (!pending.size) return;
    for (const id of loggedIds(events)) finish(id, true);
  }, [events, finish, pending]);
  return {
    pending,
    uncertain,
    finish,
    copyOnly: copy ? { text: copy, dismiss } : undefined,
  };
}
