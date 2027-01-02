"use client";

import { type TitleBarMenuItem, useToast } from "@capybara-hq/design";
import { useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { useEffect, useRef, useState } from "react";
import type { ExternalDisplayState } from "../../../lib/conversations";
import { compactConversation } from "../../../lib/conversations";
import { renameWithRow } from "../../../lib/query/conversation";
import { keys as queryKeys } from "../../../lib/query/keys";
import { useAppMutation } from "../../../lib/query/mutation";
import { browserShare, shareOrCopy } from "../../../lib/share";
import { useShareCapability } from "../../../lib/shell";
import { AWAIT_RUN_MS, type FailedRun, type RunStats } from "../../../lib/timeline";
import { useErrorMessage } from "../../../lib/use-error-message";
import { type ComposerMessage, newClientMessageId } from "../ComposerBar";
import type { usePendingSends } from "../PendingBubbles";
import type { SendResult, useConversation } from "../useConversation";
import type { useSelection } from "../useSelection";
import { useMessageRecovery } from "./useMessageRecovery";

/**
 * The time `awaitingRun` reads, re-rendering once when the awaited message's run is overdue
 * ({@link AWAIT_RUN_MS} after it): the working line and the running mode then follow the log.
 */
export function useAwaitBackstop(sentAt: number | undefined): number {
  const [, setTick] = useState(0);
  const due = sentAt === undefined ? null : sentAt + AWAIT_RUN_MS + 1;
  useEffect(() => {
    if (due === null) return;
    const wait = due - Date.now();
    if (wait <= 0) return;
    const id = setTimeout(() => setTick((n) => n + 1), wait);
    return () => clearTimeout(id);
  }, [due]);
  return Date.now();
}

export function useProjectInspect() {
  const [projectOpen, setProjectOpen] = useState(true);
  const projectNotice = useRef<HTMLDivElement>(null);
  const projectScrollFrame = useRef<number | null>(null);
  useEffect(
    () => () => {
      if (projectScrollFrame.current !== null) cancelAnimationFrame(projectScrollFrame.current);
    },
    [],
  );
  const inspectProject = () => {
    setProjectOpen(true);
    if (projectScrollFrame.current !== null) cancelAnimationFrame(projectScrollFrame.current);
    // Let disclosure layout and follow-bottom observers settle before moving the viewport.
    projectScrollFrame.current = requestAnimationFrame(() => {
      projectScrollFrame.current = requestAnimationFrame(() => {
        projectScrollFrame.current = null;
        projectNotice.current?.scrollIntoView?.({ block: "nearest" });
      });
    });
  };
  return { projectOpen, setProjectOpen, projectNotice, inspectProject };
}

export function resolveStatusText(opts: {
  isExternal: boolean;
  externalState: ExternalDisplayState;
  running: boolean;
  waiting: boolean;
  delivery: string | null;
  last: RunStats["last"];
  t: ReturnType<typeof useTranslations<"chat">>;
}): string {
  const { isExternal, externalState, running, waiting, delivery, last, t } = opts;
  if (isExternal) {
    return externalState === "ended" ? t("external.ended") : t(`status.${externalState}`);
  }
  if (running) return t("status.running");
  if (waiting) return t("status.waiting");
  if (delivery) return delivery;
  if (last === "aborted") return t("status.stopped");
  if (last === "failed") return t("status.failed");
  return t("status.idle");
}

export function resolveRunState(opts: {
  isExternal: boolean;
  externalWaiting: boolean;
  waiting: boolean;
  running: boolean;
  statusFailed: boolean;
}): "waiting" | "running" | "failed" | "idle" {
  if (opts.isExternal ? opts.externalWaiting : opts.waiting) return "waiting";
  if (opts.running) return "running";
  if (opts.statusFailed) return "failed";
  return "idle";
}

export function useConversationActions(opts: {
  orgId: string;
  conversationId: string;
  conv: ReturnType<typeof useConversation>;
  selection: ReturnType<typeof useSelection>;
  pending: ReturnType<typeof usePendingSends>;
  sentHere: Map<string, number>;
  isRoot: boolean;
  active: boolean;
  accountId: string;
}) {
  const { orgId, conversationId, conv, selection, pending, sentHere, isRoot, active, accountId } =
    opts;
  const t = useTranslations("chat");
  const qc = useQueryClient();
  const toast = useToast();
  const shareCap = useShareCapability();
  const errorMessage = useErrorMessage();
  const [renaming, setRenaming] = useState(false);
  const [renameBusy, setRenameBusy] = useState(false);

  // Keep an ambiguous submission separate from any text typed after it. The retry
  // holds the same id, files, inline references and selection as the original.
  const sending = useRef(new Set<string>());
  const recovery = useMessageRecovery(
    JSON.stringify([accountId, orgId, conversationId]),
    conv.events,
    conv.readsSettled,
    ({ message, pick }) => pending.add(message, () => void send(message, pick, true)),
  );
  const send = async (
    m: ComposerMessage,
    pick = selection.pending,
    again = false,
  ): Promise<SendResult> => {
    const id = m.clientMessageId;
    if (sending.current.has(id)) return { ok: false, error: undefined, unconfirmed: true };
    sending.current.add(id);
    sentHere.set(id, Date.now());
    recovery.pending.set(id, { message: m, pick });
    pending.add(m);
    try {
      const r = await conv.send({ ...m, ...pick }, again ? "pending" : "composer", () => {
        if (!recovery.pending.has(id)) return;
        recovery.uncertain.add(id);
        pending.check(id);
      });
      if (r.ok || !r.unconfirmed) recovery.finish(id, r.ok);
      if (!r.ok) sentHere.delete(id);
      if (!r.ok && (r.unconfirmed || again)) {
        pending.add(
          m,
          () => void send(m, pick, true),
          r.unconfirmed
            ? undefined
            : { reason: r.reason ?? errorMessage(r.error), dismiss: () => pending.drop(id) },
        );
      } else {
        pending.drop(id);
      }
      if (r.ok) selection.sent(pick);
      return r;
    } finally {
      sending.current.delete(id);
    }
  };

  // Only the latest failed run can be retried. A second failure of the same
  // message has a different run key even though retryOf stays the same.
  const retryState = useRef<{
    key: string;
    id: string;
    busy: boolean;
    pick: typeof selection.pending;
  } | null>(null);
  const retry = (d: FailedRun) => {
    if (d.retry === null || d.retried) return;
    const key = JSON.stringify([orgId, conversationId, d.key]);
    if (retryState.current?.key !== key)
      retryState.current = { key, id: newClientMessageId(), busy: false, pick: selection.pending };
    const attempt = retryState.current;
    if (attempt.busy) return;
    attempt.busy = true;
    const { id: clientMessageId, pick } = attempt;
    sentHere.set(clientMessageId, Date.now());
    void conv
      .send({
        text: d.retry.text,
        clientMessageId,
        files: d.retry.files.map((f) => f.attachmentId),
        ...(d.retry.tokens !== undefined ? { tokens: d.retry.tokens } : {}),
        retryOf: d.retry.seq,
        ...(d.retry.skill !== undefined ? { skill: { name: d.retry.skill } } : {}),
        ...pick,
      })
      .then((r) => {
        if (r.ok) selection.sent(pick);
        else {
          sentHere.delete(clientMessageId);
          attempt.busy = false;
          if (!r.unconfirmed && retryState.current === attempt) retryState.current = null;
        }
      });
  };

  // The answer is the new row; the sidebar shows the title too. The row takes the title before
  // the kernel answers, so the stream's `changed: title` for this rename finds it unchanged and
  // reads the sidebar's groups no second time (the invalidation below is the one read).
  const renameMutation = useAppMutation({
    fn: (title: string) => renameWithRow(qc, orgId, conversationId, title),
    invalidates: () => [queryKeys.org(orgId).conversationGroupsAll()],
  });
  const rename = async (title: string) => {
    setRenameBusy(true);
    try {
      await renameMutation.mutateAsync(title);
      setRenaming(false);
    } catch (e) {
      toast.error(errorMessage(e));
    } finally {
      setRenameBusy(false);
    }
  };

  // Manual compaction (context compaction spec §4.10): the title menu's entry and the composer's
  // /compact share one request. Its progress and its end come from the stream (`compaction`
  // frames, then the run's events).
  const compactMutation = useAppMutation({
    fn: () => compactConversation(orgId, conversationId),
    invalidates: () => [],
  });
  // Where compaction is possible: an eval conversation never renders this page (the kernel answers
  // 404; the trajectory viewer shows it), and a sub-agent's is refused (conversation.read_only).
  const canCompact =
    isRoot &&
    conv.conversation?.kind === "chat" &&
    !conv.conversation.directReadOnly &&
    conv.conversation.accountId === accountId;
  // Settle with the same promise as the usage panel. A later mutation observer notification
  // would briefly remove the retry button after rejection, losing its keyboard focus.
  const [compactPending, setCompactPending] = useState(false);
  const compactBusy = active || conv.compaction !== null || compactPending;
  // One synchronous guard across the title menu, usage panel and slash command.
  const compactInFlight = useRef(false);
  const compact = async () => {
    if (!canCompact || compactBusy || compactInFlight.current) {
      toast.error(t("compactBusy"));
      return;
    }
    compactInFlight.current = true;
    setCompactPending(true);
    try {
      await compactMutation.mutateAsync();
    } finally {
      compactInFlight.current = false;
      setCompactPending(false);
    }
  };
  const compactItem: TitleBarMenuItem[] = canCompact
    ? [
        {
          id: "compact",
          label: t("compact"),
          icon: "chevrons-up-down",
          disabled: compactBusy,
          onSelect: () => {
            void compact().catch((e: unknown) => toast.error(errorMessage(e)));
          },
        },
      ]
    : [];

  const menu: TitleBarMenuItem[] = [
    { id: "rename", label: t("rename"), icon: "square-pen", onSelect: () => setRenaming(true) },
    {
      id: "copy-link",
      label: t("copyLink"),
      icon: "link",
      onSelect: () =>
        void shareOrCopy(
          { url: window.location.href },
          {
            share: shareCap,
            webShare: browserShare(),
            copy: (text) => navigator.clipboard.writeText(text),
          },
        ).then(
          (done) => {
            if (done === "copied") toast.success(t("copied"));
          },
          () => {},
        ),
    },
    ...compactItem,
  ];

  return {
    send,
    copyOnly: recovery.copyOnly,
    retry,
    renaming,
    setRenaming,
    renameBusy,
    rename,
    canCompact,
    compactBusy,
    compact,
    menu,
  };
}
