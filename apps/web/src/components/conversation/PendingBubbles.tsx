"use client";

import {
  type BubbleAttachment,
  BubbleAttachments,
  Button,
  type ComposerSegment,
  QueuePaused,
  Stack,
  Text,
  UserBubble,
  useToast,
} from "@capybara-hq/design";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import {
  type FocusEvent,
  type MouseEvent,
  type RefObject,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { type ConversationEvent, type QueueItem, resumeQueue } from "../../lib/conversations";
import { invalidateLive, retryOnMountOf } from "../../lib/query/client";
import { queueQuery } from "../../lib/query/conversation";
import { keys } from "../../lib/query/keys";
import { useAppMutation } from "../../lib/query/mutation";
import { skillChipLabel } from "../../lib/skills";
import { useErrorMessage } from "../../lib/use-error-message";
import type { ComposerControl, ComposerMessage } from "./ComposerBar";

type Rejection = { reason: string; dismiss(): void };

/** A message sent from this view that the log does not hold yet (conversation send spec §2.1). */
export type PendingSend = {
  clientMessageId: string;
  retry?: () => void;
  checking?: boolean;
  rejected?: Rejection;
  text: string;
  skill?: string;
  /** The sentence with its inline tokens (absent: `text` alone). */
  segments?: ComposerSegment[];
  files: { name: string; kind: "image" | "file"; type?: string }[];
};

/** The `clientMessageId`s of the log's user messages. */
export function loggedIds(events: readonly ConversationEvent[] | undefined): ReadonlySet<string> {
  const out = new Set<string>();
  for (const e of events ?? [])
    if (
      (e.type === "user_message" || e.type === "external_user_message") &&
      e.payload.clientMessageId !== undefined
    )
      out.add(e.payload.clientMessageId);
  return out;
}

/**
 * This view's pending user bubbles, keyed by `clientMessageId`: one shows from the send until the
 * log holds its `user_message` (the POST's answer or the stream, whichever comes first), and is
 * then left out in the same render, so the text never shows twice. Per view, never cached.
 */
export function usePendingSends(events: readonly ConversationEvent[] | undefined): {
  shown: PendingSend[];
  add(m: ComposerMessage, retry?: () => void, rejected?: Rejection): void;
  drop(clientMessageId: string): void;
  check(clientMessageId: string): void;
} {
  const [list, setList] = useState<PendingSend[]>([]);
  const logged = useMemo(() => loggedIds(events), [events]);
  const shown = useMemo(() => list.filter((p) => !logged.has(p.clientMessageId)), [list, logged]);
  // A late stream receipt also releases the retry closure and its original files.
  useEffect(() => {
    if (list.some((p) => logged.has(p.clientMessageId))) {
      setList((cur) => cur.filter((p) => !logged.has(p.clientMessageId)));
    }
  }, [list, logged]);
  const add = useCallback((m: ComposerMessage, retry?: () => void, rejected?: Rejection) => {
    const p: PendingSend = {
      clientMessageId: m.clientMessageId,
      ...(retry ? { retry } : {}),
      ...(rejected ? { rejected } : {}),
      text: m.text,
      ...(m.display?.skill !== undefined ? { skill: m.display.skill } : {}),
      ...(m.display?.segments !== undefined ? { segments: m.display.segments } : {}),
      files: m.display?.files ?? [],
    };
    setList((cur) => [...cur.filter((x) => x.clientMessageId !== p.clientMessageId), p]);
  }, []);
  const drop = useCallback(
    (id: string) => setList((cur) => cur.filter((x) => x.clientMessageId !== id)),
    [],
  );
  const check = useCallback(
    (id: string) =>
      setList((cur) => cur.map((p) => (p.clientMessageId === id ? { ...p, checking: true } : p))),
    [],
  );
  return { shown, add, drop, check };
}

/** The pending bubbles after the thread: the user bubble in the queued pattern's pending look. */
export function PendingBubbles({
  items,
  composer,
  readOnly,
}: {
  readOnly?: boolean | undefined;
  items: readonly PendingSend[];
  composer?: RefObject<ComposerControl | null>;
}) {
  const t = useTranslations();
  const prefix = useId();
  const alertId = (p: PendingSend) => `${prefix}-delivery-${encodeURIComponent(p.clientMessageId)}`;
  const removedFocus = useRef(false);
  const focused = useRef<HTMLElement | null>(null);
  // Pointer focus precedes click, which a drag may cancel entirely. A press also
  // ends any earlier keyboard recovery, even when it lands on the waiting message.
  const pressed = useRef<HTMLDivElement | null>(null);
  const endPress = () => {
    pressed.current = null;
  };
  const rememberAction = (event: FocusEvent<HTMLButtonElement>) => {
    const button = event.currentTarget;
    focused.current = pressed.current?.contains(button) ? null : button;
    endPress();
  };

  // The keyed bubble survives a retry while its actions disappear. Keep keyboard focus
  // there until Retry returns, unless the user has moved on. Taps must not open the keyboard.
  const prepareAction = (event: MouseEvent<HTMLButtonElement>) => {
    const button = event.currentTarget;
    if (document.activeElement !== button) return;
    focused.current = event.detail === 0 ? button.closest<HTMLElement>("[data-pending]") : null;
    focused.current?.focus({ preventScroll: true });
  };
  const focusRetry = (button: HTMLButtonElement | null) => {
    const bubble = focused.current;
    if (
      button &&
      bubble === document.activeElement &&
      button.closest("[data-pending]") === bubble
    ) {
      button.focus();
    }
  };
  const watchRemoval = useCallback((bubble: HTMLDivElement | null) => {
    if (!bubble) return;
    return () => {
      if (pressed.current === bubble) pressed.current = null;
      if (!bubble.contains(focused.current)) return;
      removedFocus.current = focused.current === document.activeElement;
      focused.current = null;
    };
  }, []);

  // Capture focus before DOM removal (including a late receipt), but only hand it back
  // after commit if this conversation is still mounted and nothing else has taken focus.
  useEffect(() => {
    if (!removedFocus.current) return;
    removedFocus.current = false;
    if (document.activeElement === document.body) composer?.current?.focus();
  });
  if (items.length === 0) return null;
  return (
    <Stack gap={12}>
      {items.map((p) => (
        <div
          key={p.clientMessageId}
          data-pending={p.clientMessageId}
          ref={watchRemoval}
          tabIndex={-1}
          onPointerDownCapture={(event) => {
            focused.current = null;
            pressed.current = event.currentTarget;
          }}
          onPointerUp={endPress}
          onPointerCancel={endPress}
          onPointerLeave={endPress}
        >
          <UserBubble
            {...(p.segments !== undefined ? { segments: p.segments } : { text: p.text })}
            queued
            {...(p.skill !== undefined ? { skill: p.skill } : {})}
            {...(p.files.length > 0
              ? {
                  attachments: (
                    <BubbleAttachments
                      items={p.files.map(
                        (f, i): BubbleAttachment => ({
                          id: `${p.clientMessageId}:${i}`,
                          kind: f.kind,
                          name: f.name,
                          ...(f.type !== undefined ? { type: f.type } : {}),
                        }),
                      )}
                    />
                  ),
                }
              : {})}
          />
          {p.checking && (
            <div role="status">
              <Text variant="small" tone="muted">
                {t("chat.deliveryChecking")}
              </Text>
            </div>
          )}
          {p.retry && (
            <Stack direction="row" align="center" gap={8} wrap>
              <div role="alert" id={alertId(p)}>
                <Stack direction="row" gap={8} wrap>
                  <Text variant="small" tone="warn">
                    {p.rejected ? t("chat.deliveryRejected") : t("chat.deliveryUnknown")}
                  </Text>{" "}
                  {p.rejected && (
                    <Text variant="small" pre>
                      {p.rejected.reason}
                    </Text>
                  )}
                </Stack>
              </div>
              {!readOnly && (
                <Button
                  variant="ghost"
                  density="dense"
                  aria-describedby={alertId(p)}
                  ref={focusRetry}
                  onFocus={rememberAction}
                  onClickCapture={prepareAction}
                  onClick={p.retry}
                >
                  {t("common.retry")}
                </Button>
              )}
              {p.rejected && (
                <Button
                  variant="ghost"
                  density="dense"
                  onFocus={rememberAction}
                  onClickCapture={prepareAction}
                  onClick={p.rejected.dismiss}
                >
                  {t("chat.dismissRejected")}
                </Button>
              )}
            </Stack>
          )}
        </div>
      ))}
    </Stack>
  );
}

const NO_ITEMS: readonly QueueItem[] = [];

/**
 * Messages an older version queued (`GET …/queue`; run input spec 2026-11-07 D3): nothing is
 * queued any more, but the kernel still sends these leftovers one per run after the turn. Until
 * the log holds one (its `clientMessageId`) it shows as a pending bubble, the interjection's
 * 待处理 look, with no actions. A leftover queue a failed or stopped run paused keeps
 * "Continue sending", the only way it ever drains.
 */
export function useLeftovers(
  orgId: string,
  conversationId: string,
  events: readonly ConversationEvent[] | undefined,
): { items: readonly QueueItem[]; paused: boolean; pauseReason?: string } {
  const query = queueQuery(orgId, conversationId);
  const read = useQuery({ ...query, retryOnMount: retryOnMountOf(query.queryKey) }).data;
  const logged = useMemo(() => loggedIds(events), [events]);
  const all = read?.items ?? NO_ITEMS;
  const items = useMemo(() => all.filter((it) => !logged.has(it.clientMessageId)), [all, logged]);
  return {
    items,
    paused: read?.paused ?? false,
    ...(read?.pauseReason !== undefined ? { pauseReason: read.pauseReason } : {}),
  };
}

/** The leftover queued messages after the thread, as pending bubbles. */
export function LeftoverBubbles({
  readOnly,
  orgId,
  conversationId,
  events,
}: {
  readOnly: boolean;
  orgId: string;
  conversationId: string;
  events: readonly ConversationEvent[] | undefined;
}) {
  const t = useTranslations("chat");
  const toast = useToast();
  const errorMessage = useErrorMessage();
  const left = useLeftovers(orgId, conversationId, events);
  const qc = useQueryClient();
  const c = keys.org(orgId).conversation(conversationId);
  const resume = useAppMutation({
    fn: () => resumeQueue(orgId, conversationId),
    invalidates: () => [c.queue()],
    onError: (error) => {
      if (error.status !== 409 || error.code !== "conversation.direct_disabled") return;
      invalidateLive(qc, c.row());
      invalidateLive(qc, c.queue());
    },
  });
  if (left.items.length === 0) return null;
  return (
    <Stack gap={12}>
      {left.items.map((it) => (
        <div key={it.id} data-leftover={it.id}>
          <UserBubble
            text={it.text}
            queued
            {...(it.skill !== undefined ? { skill: skillChipLabel(it.skill.name) } : {})}
            details={
              <Text variant="small" tone="faint">
                {t("interjectionPending")}
              </Text>
            }
            {...(it.files.length > 0
              ? {
                  attachments: (
                    <BubbleAttachments
                      items={it.files.map((f) => ({
                        id: f.attachmentId,
                        kind: f.mediaType.startsWith("image/") ? "image" : "file",
                        name: f.name,
                      }))}
                    />
                  ),
                }
              : {})}
          />
        </div>
      ))}
      {left.paused && !readOnly ? (
        <QueuePaused
          count={left.items.length}
          busy={resume.isPending}
          {...(left.pauseReason === "direct_disabled" ||
          left.pauseReason === "author_cannot_send" ||
          left.pauseReason === "skill_not_invocable"
            ? { text: t(`queuePaused.${left.pauseReason}`) }
            : {})}
          onContinue={() =>
            resume.mutateAsync(undefined).catch((e) => toast.error(errorMessage(e)))
          }
        />
      ) : null}
    </Stack>
  );
}
