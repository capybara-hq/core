"use client";

import {
  formatWorkspaceCopy,
  Text,
  untitledLabel,
  useDesignLocale,
  useDesignT,
  useNow,
  useTimeZone,
  WorkspaceHome,
  type WorkspaceOnboardingCard,
  workspaceTimeFormatter,
} from "@capybara-hq/design";
import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { useContext, useRef } from "react";
import { useRouter } from "../../i18n/navigation";
import { agentsQuery } from "../../lib/query/agents";
import { drawerRecentQuery } from "../../lib/query/shell";
import { newConversationPath } from "../../lib/routes";
import { PendingBubbles } from "../conversation/PendingBubbles";
import { useSession } from "../shell/session";
import { item, RunningContext } from "./DirectFrame";
import { useComputer } from "./use-computer";
import { useDirectFirst } from "./use-direct-first";
import { localTool } from "./use-direct-lists";
import { useDirectOptions } from "./use-direct-options";

function useGreeting() {
  const now = useNow();
  const zone = useTimeZone();
  const hour =
    Number(
      new Intl.DateTimeFormat("en", { hour: "numeric", hourCycle: "h23", timeZone: zone }).format(
        now,
      ),
    ) % 24;
  const t = useDesignT();
  const { me } = useSession();
  const key = "ws.greeting.evening";
  const later = hour < 18 ? t("ws.greeting.afternoon") : t(key);
  return formatWorkspaceCopy(hour < 12 ? t("ws.greeting.morning") : later, {
    name: me.account.displayName,
  });
}

export function DirectHome({ orgId, id }: { orgId: string; id: string }) {
  const labels = useTranslations();
  const t = useDesignT();
  const router = useRouter();
  const locale = useDesignLocale();
  const zone = useTimeZone();
  const { me } = useSession();
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const computer = useComputer(orgId);
  const options = useDirectOptions(orgId, undefined, computer);
  const first = useDirectFirst(orgId, id, options);
  const recent = useQuery(drawerRecentQuery(orgId));
  const agents = useQuery(agentsQuery(orgId));
  const cards: WorkspaceOnboardingCard[] = [
    {
      id: "focus",
      title: t("ws.onboarding.chatTitle"),
      description: t("ws.onboarding.chatDesc"),
      onSelect: () => inputRef.current?.focus(),
    },
    {
      id: "device",
      title: t("ws.onboarding.computerTitle"),
      description: t("ws.onboarding.computerDesc"),
      onSelect: () => router.push("/devices"),
    },
  ];
  if (me.memberships.some((m) => m.orgId === orgId && m.role !== "guest"))
    cards.push({
      id: "bot",
      title: t("ws.onboarding.botTitle"),
      description: t("ws.onboarding.botDesc"),
      onSelect: () => router.push("/agents/new"),
    });
  const other = item("other", labels("direct.other"), () => router.push("/?classic=1"));
  const who = (agents.data?.agents ?? []).map((a) =>
    item(a.id, a.definition.name, () => router.push(newConversationPath(a.id))),
  );
  const formatTime = workspaceTimeFormatter(locale, useNow(), zone);
  const running = useContext(RunningContext);
  const recentItems = recent.data?.conversations.slice(0, 3).map((row) => ({
    id: row.id,
    tool:
      row.external?.extension === "local-agents" ? localTool(row.external.targetKey) : undefined,
    title: row.title || untitledLabel(new Date(row.createdAt), locale, zone),
    colored: running.has(row.id) || !!row.unread,
    meta: running.has(row.id) ? t("ws.status.working") : formatTime(new Date(row.updatedAt)),
    onSelect: () => router.push(`/chat/${encodeURIComponent(row.id)}`),
  }));
  const retry = recent.isError
    ? {
        message: labels("direct.loadFailed"),
        actionLabel: labels("common.retry"),
        onAction: () => void recent.refetch(),
      }
    : undefined;
  return (
    <WorkspaceHome
      greeting={useGreeting()}
      pending={
        first.bubble && (
          <>
            <PendingBubbles items={[first.bubble]} readOnly={options.blocked} />
            {first.sending && (
              <div role="status">
                <Text variant="small" tone="muted">
                  {labels("direct.sending")}
                </Text>
              </div>
            )}
          </>
        )
      }
      extraNotice={computer.extraNotice}
      recentTitle={t("ws.section.recent")}
      recentItems={recentItems}
      onboardingCards={
        recentItems?.length === 0 && agents.data?.agents.length === 0 ? cards : undefined
      }
      modelNotice={first.notice ?? options.notice ?? computer.notice ?? retry}
      composer={{
        ...options.controls,
        ...first.editor,
        inputRef,
        placeholder: t("ws.composer.homePlaceholder"),
        extras: [
          { id: "who", icon: "channel", label: t("ws.directChat"), menuItems: [...who, other] },
          computer.chip,
          ...options.extras,
        ],
      }}
    />
  );
}
