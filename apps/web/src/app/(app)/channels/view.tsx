"use client";

import { ListPage } from "@capybara-hq/design";
import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { useState } from "react";
import { ChannelCard } from "../../../components/ChannelCard";
import { ErrorFrame } from "../../../components/ErrorFrame";
import { NoAccess } from "../../../components/NoAccess";
import { useOrgCapabilityNav } from "../../../components/org-capabilities/navigation";
import { navLevelOf } from "../../../components/shell/nav";
import { usePagePath, usePathWord } from "../../../components/shell/path";
import { channelFailing } from "../../../lib/channels";
import { membersConnectChannels } from "../../../lib/org-settings";
import { agentsQuery } from "../../../lib/query/agents";
import { channelsQuery } from "../../../lib/query/channels";
import { retryOnMountOf } from "../../../lib/query/client";
import { usePageQuery } from "../../../lib/query/page-query";
import { orgSettingsQuery } from "../../../lib/query/settings";
import { useWorkspace } from "../../../lib/query/workspace";
import type { Me } from "../../../lib/session";
import NotFound from "../not-found";

/**
 * `/channels`: the org's channel connections as cards (one of the Customize pages; maintainer
 * decision 2026-11-08,
 * design spec §6.34): each card draws its plugin's icon (the initial without one), the connection
 * name as the link to its detail, the platform's display name (while it fails, the last error, and
 * the platform leads the meta), the bound agent and the unbound-person mode, and the running state
 * (`ChannelCard`, shared with the agent page's 渠道 section). From the query cache
 * (the layout prefetched it on a first load): the connections, and the agents' names by id (a
 * section, display only: a connection shows its agent id when the name is unknown). Members see
 * every connection (others' without config; workspace nav spec §4.1) and open only the ones they
 * made; "Connect channel" shows for admins, and for members while the org lets them connect channels.
 */
export default function ChannelsView() {
  const ws = useWorkspace({ min: "member", setup: "step" });
  if (ws.kind === "pending" || ws.kind === "noOrg") return null;
  if (ws.kind === "noAccess") return <NoAccess need={ws.need} />;
  return <Channels orgId={ws.orgId} me={ws.me} />;
}

function Channels({ orgId, me }: { orgId: string; me: Me }) {
  const scope = usePagePath("org");
  const pw = usePathWord("org");
  const t = useTranslations("channels");
  const [tab, setTab] = useState<"all" | "error">("all");
  const list = usePageQuery(channelsQuery(orgId));
  const agentsQ = agentsQuery(orgId);
  const agents = useQuery({ ...agentsQ, retryOnMount: retryOnMountOf(agentsQ.queryKey) }).data;
  const settingsQ = orgSettingsQuery(orgId);
  const settings = useQuery({ ...settingsQ, retryOnMount: retryOnMountOf(settingsQ.queryKey) }).data
    ?.settings;
  const personalize = useOrgCapabilityNav();
  const sectionNav = { nav: personalize, active: "channels" };
  const manage = navLevelOf(me) === "admin";
  const canConnect = manage || membersConnectChannels(settings);
  if (list.kind === "notFound") return <NotFound />;
  if (list.kind === "error") return <ErrorFrame reset={list.retry} />;
  const all = list.kind === "ready" ? list.data.channels : [];
  const agentNames: Record<string, string> = Object.fromEntries(
    (agents?.agents ?? []).map((a) => [a.id, a.definition.name]),
  );
  const failing = all.filter(channelFailing);
  // A tab only when it holds something different from "all".
  const active = tab === "error" && failing.length > 0 ? "error" : "all";
  const rows = active === "error" ? failing : all;
  // "Connect channel": an admin's form sets the org's policy and inbound mode, so it is absent on a touch
  // device (design §6.72); a member connecting their own agent keeps it
  const connectAction = {
    label: t("new"),
    variant: "primary" as const,
    href: "/channels/new",
    ...(manage && { desktopOnly: true }),
  };
  const header = {
    path: [...scope, pw("channels")],
    title: t("title"),
    ...(canConnect ? { actions: [connectAction] } : {}),
    ...(failing.length > 0
      ? {
          tabs: [
            { id: "all", label: t("tabs.all"), count: all.length, onSelect: () => setTab("all") },
            {
              id: "error",
              label: t("tabs.error"),
              count: failing.length,
              onSelect: () => setTab("error"),
            },
          ],
          activeTab: active,
        }
      : {}),
  };
  const empty =
    all.length === 0
      ? {
          text: t("empty"),
          ...(canConnect ? { action: connectAction } : {}),
        }
      : undefined;
  if (list.kind === "loading")
    return <ListPage header={header} variant="cards" sectionNav={sectionNav} loading />;
  return (
    <ListPage
      header={header}
      variant="cards"
      sectionNav={sectionNav}
      listLabel={t("title")}
      {...(empty ? { empty } : {})}
    >
      {rows.map((c) => (
        <ChannelCard
          key={c.id}
          channel={c}
          agent={c.agentId === null ? "—" : (agentNames[c.agentId] ?? c.agentId)}
          // a member opens only the connections they made
          link={manage || c.createdBy === me.account.id}
        />
      ))}
    </ListPage>
  );
}
