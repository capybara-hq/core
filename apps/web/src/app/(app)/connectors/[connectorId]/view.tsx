"use client";

import { DetailPage, ObjectMark, StatusMark, useToast } from "@capybara-hq/design";
import { useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { type ReactNode, useState } from "react";
import { ErrorFrame } from "../../../../components/ErrorFrame";
import { NoAccess } from "../../../../components/NoAccess";
import { usePagePath, usePathWord } from "../../../../components/shell/path";
import {
  type ConnectorDetail,
  canManageConnectors,
  refreshConnector,
  type UpdateConnectorInput,
  updateConnector,
} from "../../../../lib/connectors";
import { connectorQuery } from "../../../../lib/query/conversation";
import { keys } from "../../../../lib/query/keys";
import { useAppMutation } from "../../../../lib/query/mutation";
import { usePageQuery } from "../../../../lib/query/page-query";
import { useWorkspace } from "../../../../lib/query/workspace";
import { useErrorMessage } from "../../../../lib/use-error-message";
import NotFound from "../../not-found";
import { ConnectorFacts } from "./_sections/ConnectorFacts";
import { CredentialsTab } from "./_sections/CredentialsTab";
import { GuideDriftCallout, GuideTab } from "./_sections/GuideTab";
import { ReviewTab } from "./_sections/ReviewTab";
import { SettingsTab } from "./_sections/SettingsTab";
import { isTab, reviewCount, TABS, type Tab, type Update } from "./_sections/shared";
import { ToolsTab } from "./_sections/ToolsTab";

/**
 * `/connectors/[connectorId]`: a connector's detail (DetailPage, one centred column): the facts
 * (connector, endpoint, auth, credential) first, then the tabs: tools (on / off, default policies),
 * review (old and new definitions side by side), credentials (with OAuth client rotation), settings
 * (rename, on / off, delete). From the query cache (the layout prefetched it
 * on a first load); a missing connector is the not-found state. A change the kernel answers with
 * the connector replaces the cached one; a credential change reads it again.
 */
export default function ConnectorView({
  connectorId,
  tab,
}: {
  connectorId: string;
  /**
   * `?tab=<id>`: open on that tab (`guide`: the Setup guide tab, the member sheet's link for org admins;
   * `settings`: the cards' Edit config).
   */
  tab?: string | undefined;
}) {
  const ws = useWorkspace({ setup: "step" });
  if (ws.kind === "pending" || ws.kind === "noOrg") return null;
  if (ws.kind === "noAccess") return <NoAccess need={ws.need} />;
  return (
    <Connector
      key={connectorId}
      orgId={ws.orgId}
      connectorId={connectorId}
      manage={canManageConnectors(ws.me)}
      initialTab={isTab(tab) ? tab : "tools"}
    />
  );
}

function renderConnectorTab({
  tab,
  orgId,
  app,
  guide,
  manage,
  update,
  onSaved,
  refresh,
  onOpenReview,
}: {
  tab: Tab;
  orgId: string;
  app: ConnectorDetail;
  guide: NonNullable<ConnectorDetail["setupGuide"]> | null;
  manage: boolean;
  update: Update;
  onSaved(next: ConnectorDetail): void;
  refresh: { onRefresh(): void; refreshing: boolean };
  onOpenReview(): void;
}): ReactNode {
  if (tab === "guide" && guide !== null) {
    return <GuideTab orgId={orgId} app={app} guide={guide} onSaved={onSaved} />;
  }
  switch (tab) {
    case "tools":
      return (
        <ToolsTab
          app={app}
          manage={manage}
          update={update}
          refresh={refresh}
          onOpenReview={onOpenReview}
        />
      );
    case "review":
      return <ReviewTab orgId={orgId} app={app} manage={manage} onSaved={onSaved} />;
    case "credentials":
      return (
        <CredentialsTab orgId={orgId} app={app} manage={manage} update={update} onSaved={onSaved} />
      );
    default:
      return (
        <SettingsTab orgId={orgId} app={app} manage={manage} update={update} onSaved={onSaved} />
      );
  }
}

function Connector({
  orgId,
  connectorId,
  manage,
  initialTab,
}: {
  orgId: string;
  connectorId: string;
  manage: boolean;
  initialTab: Tab;
}) {
  const scope = usePagePath("org");
  const pw = usePathWord("org");
  const t = useTranslations("connectors");
  const toast = useToast();
  const errorMessage = useErrorMessage();
  const qc = useQueryClient();
  const [requested, setTab] = useState<Tab>(initialTab);
  const read = usePageQuery(connectorQuery(orgId, connectorId));
  const key = connectorQuery(orgId, connectorId).queryKey;
  const saved = (next: ConnectorDetail) => qc.setQueryData(key, next);
  // The kernel answers a change with the connector: it replaces the cached one; the list (names,
  // status) is read again when shown, and so are the setup checks' states (a new input reruns them).
  const save = useAppMutation({
    fn: (input: UpdateConnectorInput) => updateConnector(orgId, connectorId, input),
    invalidates: () => [keys.org(orgId).connectors(), keys.org(orgId).setupChecksAll()],
    onSuccess: (r) => saved(r.connector),
  });
  const update: Update = (input) => save.mutateAsync(input).then((r) => r.connector);
  const refresh = useAppMutation({
    fn: () => refreshConnector(orgId, connectorId),
    invalidates: () => [],
    onSuccess: (r) => saved(r.connector),
  });

  async function onRefresh() {
    try {
      await refresh.mutateAsync(undefined);
      toast.success(t("detail.refreshed"));
    } catch (e) {
      toast.error(errorMessage(e));
    }
  }

  if (read.kind === "notFound") return <NotFound />;
  if (read.kind === "error") return <ErrorFrame reset={read.retry} />;
  if (read.kind === "loading") {
    return (
      <DetailPage
        header={{
          path: [...scope, pw("connectors", "/connectors")],
          title: "",
          // the template's plugin mark keeps its place
          loading: { title: true, avatar: true },
        }}
        tabs={{
          label: t("detail.tabsLabel"),
          items: TABS.map((id) => ({ id, label: t(`detail.tabs.${id}`) })),
          value: requested === "guide" ? "tools" : requested,
          onChange: (id) => setTab(id as Tab),
        }}
        // The facts (connector, endpoint, auth, credential; ownership comes with the data), then
        // the tools tab's card
        loading={{
          facts: { rows: 4, keyWidth: "10ch" },
          content: [
            // the tools card: its title (and, for a manager, the refresh button) over the rows
            { kind: "card", card: { lines: 6, actions: manage ? 1 : 0 } },
          ],
        }}
      />
    );
  }
  const app = read.data;
  // the Setup guide tab: the admin text with the drift notice, for those who manage connectors (members read
  // the member text on their connection's How to connect sheet)
  const guide = manage ? (app.setupGuide ?? null) : null;
  const tabs: Tab[] = guide !== null ? [...TABS, "guide"] : [...TABS];
  const tab: Tab = tabs.includes(requested) ? requested : "tools";

  return (
    <DetailPage
      header={{
        path: [...scope, pw("connectors", "/connectors"), { label: app.name }],
        // its template's plugin icon (the name's initial without one)
        avatar: <ObjectMark size={40} text={app.name} image={app.icon ?? null} />,
        title: app.name,
        count: app.slug,
        status:
          app.status === "active" ? (
            <StatusMark status="success" label={t("status.active")} />
          ) : (
            <StatusMark status="cancelled" label={t("status.disabled")} />
          ),
      }}
      tabs={{
        label: t("detail.tabsLabel"),
        items: tabs.map((id) => ({
          id,
          label: t(`detail.tabs.${id}`),
          ...(id === "tools" ? { count: app.tools.length } : {}),
          ...(id === "review" && reviewCount(app) > 0 ? { count: reviewCount(app) } : {}),
        })),
        value: tab,
        onChange: (id) => setTab(id as Tab),
      }}
      facts={<ConnectorFacts app={app} />}
    >
      {guide !== null && tab !== "guide" && app.guideDrift ? (
        <GuideDriftCallout
          orgId={orgId}
          connectorId={app.id}
          guide={guide}
          drift={app.guideDrift}
          onOpen={() => setTab("guide")}
        />
      ) : null}
      {renderConnectorTab({
        tab,
        orgId,
        app,
        guide,
        manage,
        update,
        onSaved: saved,
        refresh: { onRefresh: () => void onRefresh(), refreshing: refresh.isPending },
        onOpenReview: () => setTab("review"),
      })}
    </DetailPage>
  );
}
