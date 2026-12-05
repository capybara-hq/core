"use client";

import { useQuery } from "@tanstack/react-query";
import { membersConnectChannels } from "../../lib/org-settings";
import { channelsQuery } from "../../lib/query/channels";
import { retryOnMountOf } from "../../lib/query/client";
import { orgSettingsQuery } from "../../lib/query/settings";
import { AgentChannels } from "../AgentChannels";
import { AgentSectionFrame, useAgentPage } from "./frame";

/**
 * 渠道 Channels (agent profile design §3.2): the IM connections bound to this agent, as cards on
 * the page ground (maintainer decision 2026-11-08).
 * Bindings are saved on their own channel pages, so the section has no save of its own. The
 * agent's owner may connect it while the org lets members connect channels (workspace nav spec
 * §4.1).
 */
export function ChannelsSection() {
  const { orgId, agent } = useAgentPage();
  const q = channelsQuery(orgId);
  const channels = useQuery({ ...q, retryOnMount: retryOnMountOf(q.queryKey) });
  const sq = orgSettingsQuery(orgId);
  const settings = useQuery({ ...sq, retryOnMount: retryOnMountOf(sq.queryKey) }).data?.settings;
  if (channels.data === undefined && channels.error === null) {
    return (
      <AgentSectionFrame loading>
        <AgentChannels agentId={agent.id} channels={null} loading />
      </AgentSectionFrame>
    );
  }
  return (
    <AgentSectionFrame>
      <AgentChannels
        agentId={agent.id}
        channels={channels.data?.channels.filter((c) => c.agentId === agent.id) ?? null}
        ownerAccountId={agent.ownerAccountId}
        membersConnect={membersConnectChannels(settings)}
      />
    </AgentSectionFrame>
  );
}
