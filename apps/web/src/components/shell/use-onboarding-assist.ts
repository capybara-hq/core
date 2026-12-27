"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useLocale } from "next-intl";
import { useCallback, useState } from "react";
import { labelLocale } from "../../lib/extension-label";
import { orderAgents } from "../../lib/new-conversation-agent";
import { agentsQuery } from "../../lib/query/agents";
import { retryOnMountOf } from "../../lib/query/client";
import { orgSettingsQuery } from "../../lib/query/settings";
import { conversationGroupsQuery } from "../../lib/query/shell";

/** The checklist only offers a write-oriented draft when the home agent can use Platform. */
export function useOnboardingAssist(orgId: string | null) {
  const locale = labelLocale(useLocale());
  const qc = useQueryClient();
  const [openedOrg, setOpenedOrg] = useState<string | null>(null);
  const enabled = orgId !== null && openedOrg === orgId;
  const agentsQ = agentsQuery(orgId ?? "");
  const settingsQ = orgSettingsQuery(orgId ?? "");
  const groupsQ = conversationGroupsQuery(orgId ?? "");
  const agents = useQuery({
    ...agentsQ,
    enabled,
    retryOnMount: retryOnMountOf(agentsQ.queryKey),
  });
  const settings = useQuery({
    ...settingsQ,
    enabled,
    retryOnMount: retryOnMountOf(settingsQ.queryKey),
  });
  const groups = useQuery({
    ...groupsQ,
    enabled,
    retryOnMount: retryOnMountOf(groupsQ.queryKey),
  });
  const onOpen = useCallback(() => {
    if (orgId === null) return;
    setOpenedOrg(orgId);
    for (const query of [
      agentsQuery(orgId),
      orgSettingsQuery(orgId),
      conversationGroupsQuery(orgId),
    ]) {
      void qc.refetchQueries(
        { queryKey: query.queryKey, stale: true, type: "active" },
        { cancelRefetch: false },
      );
    }
  }, [orgId, qc]);
  const agent =
    agents.isSuccess && groups.isSuccess && !agents.isFetching && !groups.isFetching
      ? orderAgents(agents.data.agents, groups.data.recentAgentIds, locale).ordered[0]
      : undefined;
  const available =
    enabled &&
    settings.isSuccess &&
    !settings.isFetching &&
    settings.data.settings?.platformTool === "on" &&
    agent !== undefined &&
    agent.definition.toolPolicies?.Platform !== "deny" &&
    !agent.definition.disabledTools?.some(
      (tool) => tool.kind === "builtin" && tool.name === "Platform",
    );
  return { available, onOpen };
}
