"use client";

import { type PendingAction, PendingActions, Prose, RunDivider, Stack } from "@capybara-hq/design";
import { useTranslations } from "next-intl";
import { type ReactNode, useState } from "react";
import type { PendingEntry } from "../../../lib/process";
import type { TimelineEntry } from "../../../lib/timeline";
import { useConnectConnector } from "../../ConnectCard";
import { InitialPasswordReveal } from "../../InitialPasswordReveal";
import { InvitationLinkReveal } from "../../InvitationLinkReveal";
import { useSession } from "../../shell/session";
import type { EntryContext } from "./types";

/**
 * Adjacent handoffs and reveals (spec §4, must see, non-blocking), where their calls ended the
 * process block: the handoffs as one list (a link opens its page; a connector's connection starts
 * here, as its connect card does), then what a call shows the run's person once.
 */
export function PendingView({ e, c }: { e: PendingEntry; c: EntryContext }): ReactNode {
  const t = useTranslations("chat.handoff");
  const { connect, busy } = useConnectConnector(c.orgId);
  const actions: PendingAction[] = [];
  const reveals: Extract<TimelineEntry, { kind: "reveal" }>[] = [];
  for (const it of e.items) {
    if (it.kind === "reveal") {
      reveals.push(it);
      continue;
    }
    const target = it.target;
    actions.push(
      target.type === "link"
        ? {
            key: it.key,
            icon: { name: "external-link" },
            title: it.title,
            description: t("linkBody"),
            action: { label: t("open"), href: target.url },
          }
        : {
            key: it.key,
            icon: { name: "connector" },
            title: it.title,
            description: t("connectBody"),
            action: {
              label: t("connect"),
              onClick: () => void connect(target.connectorId, it.title),
              busy: busy === target.connectorId,
            },
          },
    );
  }
  return (
    <Stack gap={8}>
      <PendingActions items={actions} />
      {reveals.map((r) => (
        <RevealEntry key={r.key} orgId={c.orgId} conversationId={c.conversationId} entry={r} />
      ))}
    </Stack>
  );
}

/**
 * What a call's result shows its run's person once (the initial password, the invitation link),
 * read by call. Anyone else sees nothing: the kernel refuses them anyway.
 */
export function RevealEntry({
  orgId,
  conversationId,
  entry,
}: {
  orgId: string;
  conversationId: string;
  entry: Extract<TimelineEntry, { kind: "reveal" }>;
}): ReactNode {
  const { me } = useSession();
  if (entry.starterAccountId !== me.account.id) return null;
  const call = { conversationId, runId: entry.runId, callId: entry.callId };
  return entry.reveal === "initial_password" ? (
    <InitialPasswordReveal orgId={orgId} call={call} />
  ) : (
    <InvitationLinkReveal orgId={orgId} call={call} />
  );
}

/**
 * A sub-agent's delivery in its parent (agent map spec §4.5): one notice line ("Scan docs handed
 * back a report"); its text (the report, the note, a finish's reply or error) opens under it, and
 * a delivery without text opens the agent in the map.
 */
export function DeliveryRow({
  e,
  onOpen,
}: {
  e: Extract<TimelineEntry, { kind: "delivery" }>;
  onOpen: ((id: string) => void) | undefined;
}): ReactNode {
  const t = useTranslations("chat.delivery");
  const [open, setOpen] = useState(false);
  const text = t(e.delivery === "finished" ? (e.status ?? "completed") : e.delivery, {
    name: e.name,
  });
  if (e.text === "") {
    return (
      <RunDivider
        kind="notice"
        text={text}
        {...(onOpen ? { action: { onClick: () => onOpen(e.subagentId) } } : {})}
      />
    );
  }
  return (
    <RunDivider
      kind="notice"
      text={text}
      action={{
        label: t(open ? "hide" : "show"),
        expanded: open,
        onClick: () => setOpen((o) => !o),
      }}
    >
      {open ? <Prose markdown={e.text} streaming={false} /> : undefined}
    </RunDivider>
  );
}

function backgroundNoticeText(
  e: Extract<TimelineEntry, { kind: "background" }>,
  tb: ReturnType<typeof useTranslations<"background">>,
): string {
  if (e.status === "end_unknown") return tb("noticeEndUnknown", { description: e.description });
  if (e.exitCode === null) {
    return tb("noticeNoCode", {
      description: e.description,
      status: tb(`status.${e.status}`),
    });
  }
  return tb("notice", {
    description: e.description,
    status: tb(`status.${e.status}`),
    code: e.exitCode,
  });
}

export function BackgroundEntry({
  e,
  onOpenTask,
}: {
  e: Extract<TimelineEntry, { kind: "background" }>;
  onOpenTask: ((taskId: string) => void) | undefined;
}): ReactNode {
  const tb = useTranslations("background");
  return (
    <RunDivider
      kind="notice"
      text={backgroundNoticeText(e, tb)}
      {...(onOpenTask
        ? { action: { label: tb("open"), onClick: () => onOpenTask(e.taskId) } }
        : {})}
    />
  );
}
