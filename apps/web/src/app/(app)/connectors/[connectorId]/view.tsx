"use client";

import {
  Button,
  Callout,
  Card,
  CopyCode,
  DangerConfirm,
  DetailPage,
  EmptyState,
  Field,
  Grid,
  Icon,
  Input,
  KeyValue,
  LinkButton,
  type MenuItem,
  ObjectMark,
  Select,
  Stack,
  StatusMark,
  Subsection,
  Switch,
  Text,
  Textarea,
  ToolPolicyList,
  type ToolPolicyRow,
  useToast,
  versionLabel,
} from "@capybara-hq/design";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { type ReactNode, useState } from "react";
import { usePersonalConnections } from "../../../../components/ConnectionActions";
import {
  ConnectorEndpointCard,
  useConnectorTemplate,
} from "../../../../components/ConnectorEndpointCard";
import {
  buildCredential,
  buildOAuthClient,
  CredentialFields,
  EMPTY_CREDENTIAL,
  EMPTY_OAUTH_CLIENT,
  OAuthClientFields,
} from "../../../../components/ConnectorForm";
import { useMemberGuides } from "../../../../components/ConnectorGuides";
import { ErrorFrame } from "../../../../components/ErrorFrame";
import { NoAccess } from "../../../../components/NoAccess";
import { SetupGuideSection } from "../../../../components/SetupGuideSection";
import { usePagePath, usePathWord } from "../../../../components/shell/path";
import { useRouter } from "../../../../i18n/navigation";
import { displayNameOf } from "../../../../lib/catalog";
import {
  ackConnectorGuide,
  CONNECTOR_DESCRIPTION_MAX,
  type ConnectorDetail,
  type ConnectorTool,
  canManageConnectors,
  connectorDescriptionOf,
  deleteConnector,
  ownershipOf,
  refreshConnector,
  reviewTool,
  setGitPushPolicy,
  setOrgCredential,
  type ToolDefinition,
  type ToolPolicy,
  templateDescriptionOf,
  type UpdateConnectorInput,
  updateConnector,
} from "../../../../lib/connectors";
import { labelLocale } from "../../../../lib/extension-label";
import { orgCatalogItemQuery } from "../../../../lib/query/catalog";
import { retryOnMountOf } from "../../../../lib/query/client";
import { connectorQuery } from "../../../../lib/query/conversation";
import { keys } from "../../../../lib/query/keys";
import { useAppMutation } from "../../../../lib/query/mutation";
import { usePageQuery } from "../../../../lib/query/page-query";
import { setupGuideQuery } from "../../../../lib/query/setup";
import { useWorkspace } from "../../../../lib/query/workspace";
import { toolDisplayName, toolTooltip } from "../../../../lib/tool-key";
import { useErrorMessage } from "../../../../lib/use-error-message";
import NotFound from "../../not-found";

const TABS = ["tools", "review", "credentials", "settings"] as const;
/** The tabs, and the Setup guide tab for org admins on a connector whose template has a setup guide. */
type Tab = (typeof TABS)[number] | "guide";
const isTab = (v: string | undefined): v is Tab =>
  v === "guide" || (TABS as readonly string[]).includes(v ?? "");
const POLICIES = ["allow", "ask", "deny"] as const satisfies readonly ToolPolicy[];

/** Saves a change to the connector; resolves with the connector the kernel answered. */
type Update = (input: UpdateConnectorInput) => Promise<ConnectorDetail>;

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
      {tab === "guide" && guide !== null ? (
        <GuideTab orgId={orgId} app={app} guide={guide} onSaved={saved} />
      ) : tab === "tools" ? (
        <ToolsTab
          app={app}
          manage={manage}
          update={update}
          refresh={{ onRefresh: () => void onRefresh(), refreshing: refresh.isPending }}
          onOpenReview={() => setTab("review")}
        />
      ) : tab === "review" ? (
        <ReviewTab orgId={orgId} app={app} manage={manage} onSaved={saved} />
      ) : tab === "credentials" ? (
        <CredentialsTab orgId={orgId} app={app} manage={manage} update={update} onSaved={saved} />
      ) : (
        <SettingsTab orgId={orgId} app={app} manage={manage} update={update} onSaved={saved} />
      )}
    </DetailPage>
  );
}

/**
 * The plugin's display name for the drift notice, from the org's catalog; when the item cannot be
 * read, the plugin's name from the guide rendered for the connector (the guide tab's read).
 */
function usePluginLabel(
  orgId: string,
  connectorId: string,
  guide: NonNullable<ConnectorDetail["setupGuide"]>,
): string | undefined {
  const locale = useLocale();
  const q = orgCatalogItemQuery(orgId, guide.itemId);
  const read = useQuery({ ...q, retryOnMount: retryOnMountOf(q.queryKey) });
  const gq = setupGuideQuery(orgId, guide, {
    connectorId,
    audience: "admin",
    locale: labelLocale(locale),
  });
  const fallback = useQuery({
    ...gq,
    enabled: read.isError,
    retryOnMount: retryOnMountOf(gq.queryKey),
  }).data?.plugin;
  const item = read.data?.item;
  return item === undefined ? fallback : displayNameOf(item, locale);
}

/**
 * On the other tabs, the plugin changed the template's setup since the connector was set up: the
 * notice, leading to the Setup guide tab where "I've updated the app" records it.
 */
function GuideDriftCallout({
  orgId,
  connectorId,
  guide,
  drift,
  onOpen,
}: {
  orgId: string;
  connectorId: string;
  guide: NonNullable<ConnectorDetail["setupGuide"]>;
  drift: { from: string; to: string };
  onOpen(): void;
}) {
  const t = useTranslations("setupGuide");
  const plugin = usePluginLabel(orgId, connectorId, guide);
  if (plugin === undefined) return null;
  return (
    <Callout tone="warn" action={{ label: t("openGuide"), onSelect: onOpen }}>
      {t("connectorDriftNotice", {
        plugin,
        from: versionLabel(drift.from),
        to: versionLabel(drift.to),
      })}
    </Callout>
  );
}

/**
 * the Setup guide tab (setup guides v2 spec §9.3, §11): the template's guide rendered for this connector, the
 * admin text, with the notice when an upgrade changed its code or checks since the connector was
 * set up and "I've updated the app" (records the shown guide by its hash).
 */
function GuideTab({
  orgId,
  app,
  guide,
  onSaved,
}: {
  orgId: string;
  app: ConnectorDetail;
  guide: NonNullable<ConnectorDetail["setupGuide"]>;
  onSaved(next: ConnectorDetail): void;
}) {
  const t = useTranslations("setupGuide");
  const plugin = usePluginLabel(orgId, app.id, guide);
  const ack = useAppMutation({
    fn: (hash: string) => ackConnectorGuide(orgId, app.id, hash),
    invalidates: () => [keys.org(orgId).connectors()],
    onSuccess: (r) => onSaved(r.connector),
  });
  const drift = app.guideDrift ?? null;
  return (
    <Card title={t("title")}>
      <Stack gap={16}>
        <Text variant="prose" tone="muted">
          {t("connectorHint")}
        </Text>
        <SetupGuideSection
          key={guide.version}
          orgId={orgId}
          guide={guide}
          query={{ connectorId: app.id, audience: "admin" }}
          targetLabel={app.name}
          checks="live"
          {...(plugin !== undefined ? { pluginLabel: plugin } : {})}
          drift={
            drift === null
              ? null
              : {
                  ...drift,
                  onAck: async (hash) => {
                    await ack.mutateAsync(hash);
                  },
                }
          }
        />
      </Stack>
    </Card>
  );
}

/**
 * The connector's facts at the top of the column (spec §5.2). The slug is the head's count and the
 * status the head's mark, so neither is repeated here.
 */
function ConnectorFacts({ app }: { app: ConnectorDetail }) {
  const t = useTranslations("connectors");
  const locale = useLocale();
  const ownership = app.auth.type === "none" ? null : app.auth.ownership;
  // its own description, else its template's; line breaks kept, over the facts
  const description = connectorDescriptionOf(app, locale);
  const facts = (
    <KeyValue
      keyWidth="10ch"
      rows={[
        { k: t("inspector.connector"), v: app.connector },
        { k: t("inspector.endpoint"), v: app.endpoint.url ?? "—" },
        { k: t("inspector.auth"), v: t(`auth.${app.auth.type}`) },
        ...(ownership ? [{ k: t("inspector.ownership"), v: t(`ownership.${ownership}`) }] : []),
        {
          k: t("inspector.credential"),
          v:
            app.credential.ownership === null
              ? t("credential.notNeeded")
              : t(`credential.${app.credential.status}`),
        },
      ]}
    />
  );
  if (description === null) return facts;
  return (
    <Stack gap={12}>
      <Text variant="prose" tone="muted" pre>
        {description}
      </Text>
      {facts}
    </Stack>
  );
}

/** How many tools make the tab draw its filter field (as ToolPolicyList's own, spec §6.36). */
const SEARCH_FROM = 9;

/**
 * The tools tab (spec §6.36): one card, the tools grouped by what they declare into read-only and
 * may-write (the groups of the member's permissions Sheet), one `ToolPolicyList` (`control:
 * "switch"`) each: a row is the tool's display name (its declared title, else the name without the
 * `mcp__<slug>__` prefix; the full key and description in the tooltip), its default policy and its
 * switch. A tool that cannot be switched on (pending review, …) has its switch locked, with a note
 * saying why and a link to the review tab. Many tools get one search field over both groups.
 * Members read: policies as text, disabled tools named in the note. "Refresh tools" sits in the
 * card's head, pending and not pressable while it runs.
 */
function ToolsTab({
  app,
  manage,
  update,
  refresh,
  onOpenReview,
}: {
  app: ConnectorDetail;
  manage: boolean;
  update: Update;
  refresh: { onRefresh(): void; refreshing: boolean };
  onOpenReview(): void;
}) {
  const t = useTranslations("connectors");
  const toast = useToast();
  const errorMessage = useErrorMessage();
  const [busy, setBusy] = useState<string>();
  const [query, setQuery] = useState("");

  async function patch(
    tool: ConnectorTool,
    change: { status?: "enabled" | "disabled"; defaultPolicy?: ToolPolicy },
  ) {
    setBusy(tool.name);
    try {
      await update({ tools: { [tool.name]: change } });
    } catch (e) {
      toast.error(errorMessage(e));
    } finally {
      setBusy(undefined);
    }
  }

  const byName = new Map(app.tools.map((x) => [x.name, x]));
  /** Why a tool cannot be switched on now, with the way to the review tab when it is resolved there. */
  const noteOf = (x: ConnectorTool): ToolPolicyRow["note"] => {
    const review = reviewable(x)
      ? {
          action: {
            label: t("tools.openReview"),
            ariaLabel: t("tools.openReviewLabel", { tool: toolDisplayName(x) }),
            onClick: onOpenReview,
          },
        }
      : {};
    if (x.missing === true) return { text: t("tools.missing"), tone: "warn" };
    if (x.issue !== null) return { text: x.issue, tone: "warn", ...review };
    if (x.status === "pending_review")
      return { text: t("tools.pendingReview"), tone: "warn", ...review };
    if (neverReviewedDisabled(x))
      return { text: t("tools.neverReviewed"), tone: "warn", ...review };
    if ((x.pending ?? null) !== null)
      return { text: t("tools.pendingReview"), tone: "warn", ...review };
    if (!manage && x.status === "disabled") return { text: t("tools.disabled") };
    return undefined;
  };
  const rowOf = (x: ConnectorTool): ToolPolicyRow => {
    const note = noteOf(x);
    return {
      id: x.name,
      label: toolDisplayName(x),
      tooltip: toolTooltip(x),
      checked: x.status === "enabled",
      // a disabled tool switches on only once nothing stands in its way (reviewed, valid, offered)
      checkLocked:
        x.status === "pending_review" ||
        (x.status === "disabled" &&
          (x.issue !== null ||
            x.missing === true ||
            x.reviewedAt === null ||
            (x.pending ?? null) !== null)),
      policy: x.defaultPolicy,
      ...(note !== undefined ? { note } : {}),
    };
  };
  const q = query.trim().toLowerCase();
  const shown =
    q === ""
      ? app.tools
      : app.tools.filter(
          (x) => toolDisplayName(x).toLowerCase().includes(q) || x.name.toLowerCase().includes(q),
        );
  // grouped by what a tool declares, as the member's permissions sheet groups them
  const groups = (["read", "write"] as const).map((g) => ({
    id: g,
    tools: shown.filter((x) => (x.annotations?.readOnlyHint === true) === (g === "read")),
  }));
  const policyOptions = POLICIES.map((p) => ({ value: p, label: t(`policy.${p}`) }));

  return (
    <Card
      title={t("tools.title")}
      {...(manage
        ? {
            actions: (
              <Button density="dense" loading={refresh.refreshing} onClick={refresh.onRefresh}>
                {t("detail.refresh")}
              </Button>
            ),
          }
        : {})}
    >
      {app.tools.length === 0 ? (
        <EmptyState size="panel" text={t("tools.empty")} />
      ) : (
        <Stack gap={12}>
          <Text variant="prose" tone="muted">
            {manage ? t("tools.hintManage") : t("tools.hintRead")}
          </Text>
          {app.tools.length >= SEARCH_FROM ? (
            <Input
              type="search"
              density="dense"
              prefix={<Icon name="search" size={14} />}
              placeholder={t("tools.search")}
              aria-label={t("tools.search")}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          ) : null}
          {shown.length === 0 ? (
            <EmptyState size="panel" text={t("tools.noMatch")} />
          ) : (
            groups.map((g) =>
              g.tools.length === 0 ? null : (
                <Subsection
                  key={g.id}
                  variant="divided"
                  title={t(`tools.groups.${g.id}`)}
                  count={g.tools.length}
                  description={t(`tools.groups.${g.id}Hint`)}
                >
                  <ToolPolicyList
                    label={t(`tools.groups.${g.id}`)}
                    rows={g.tools.map(rowOf)}
                    policyOptions={policyOptions}
                    control="switch"
                    readOnly={!manage}
                    disabled={busy !== undefined}
                    onCheck={(name, on) => {
                      const x = byName.get(name);
                      if (x) void patch(x, { status: on ? "enabled" : "disabled" });
                    }}
                    onPolicy={(name, v) => {
                      const x = byName.get(name);
                      if (x) void patch(x, { defaultPolicy: v as ToolPolicy });
                    }}
                  />
                </Subsection>
              ),
            )
          )}
        </Stack>
      )}
    </Card>
  );
}

/**
 * The guide a configure form shows becomes the one the connector is set up with when the form saves
 * (plugin pages spec §5.3): records its admin hash (`guide-ack`, the same read as the guide shown).
 * Does nothing (and reads nothing) for a connector without a template guide or off the configure form.
 */
function useAckShownGuide(
  orgId: string,
  app: ConnectorDetail,
  configuring: boolean,
  onSaved: (next: ConnectorDetail) => void,
): { ack: () => Promise<void>; ready: boolean } {
  const locale = labelLocale(useLocale());
  const toast = useToast();
  const errorMessage = useErrorMessage();
  const guide = configuring ? (app.setupGuide ?? null) : null;
  const gq = setupGuideQuery(orgId, guide ?? { itemId: "", guideId: "" }, {
    connectorId: app.id,
    audience: "admin",
    locale,
  });
  const shown = useQuery({
    ...gq,
    enabled: guide !== null,
    retryOnMount: retryOnMountOf(gq.queryKey),
  });
  const ack = useAppMutation({
    fn: (hash: string) => ackConnectorGuide(orgId, app.id, hash),
    invalidates: () => [keys.org(orgId).connectors()],
    onSuccess: (r) => onSaved(r.connector),
  });
  const t = useTranslations("connectors.setup");
  return {
    // Saving waits for the guide shown (its hash); a guide that could not be read is not shown
    ready: guide === null || shown.data !== undefined || shown.isError,
    ack: async () => {
      const hash = shown.data?.hash;
      if (guide === null || hash === undefined) return;
      try {
        await ack.mutateAsync(hash);
      } catch (e) {
        // the input is saved; the next save records the guide again
        toast.error(`${t("guideNotRecorded")} ${errorMessage(e)}`);
      }
    },
  };
}

/**
 * credentials. For org admins, a connector that lacks the org input its auth needs (`setup:
 * needs_config`) makes this tab its configure form (plugin pages spec §5.2.4, §5.3): its template's
 * setup guide (the admin text, for this connector), the endpoint fields its template lets the org
 * edit, then the org credential or OAuth client; each save records the guide shown. Nobody connects
 * a personal credential to it meanwhile (it is never called).
 */
function CredentialsTab({
  orgId,
  app,
  manage,
  update,
  onSaved,
}: {
  orgId: string;
  app: ConnectorDetail;
  manage: boolean;
  update: Update;
  onSaved(next: ConnectorDetail): void;
}) {
  const t = useTranslations("connectors");
  const tg = useTranslations("setupGuide");
  const router = useRouter();
  const toast = useToast();
  const errorMessage = useErrorMessage();
  const needsConfig = app.setup === "needs_config";
  const configuring = manage && needsConfig;
  const { template, loading: templateLoading } = useConnectorTemplate(
    orgId,
    configuring ? app : { platformTemplateId: null },
  );
  const { ack: ackShown, ready: ackReady } = useAckShownGuide(orgId, app, configuring, onSaved);
  const configured = configuring ? ackShown : undefined;
  // The form saves only once its guide and its endpoint card are in place
  const blocked = configuring && (!ackReady || templateLoading);
  const guide = configuring ? (app.setupGuide ?? null) : null;
  const [values, setValues] = useState(EMPTY_CREDENTIAL);
  const [pending, setPending] = useState(false);
  // A credential change is not answered with the connector: its status is read again.
  const setCredential = useAppMutation({
    fn: (credential: Parameters<typeof setOrgCredential>[2]) =>
      setOrgCredential(orgId, app.id, credential),
    invalidates: () => [keys.org(orgId).connector(app.id), keys.org(orgId).setupChecksAll()],
  });
  const status = (
    <StatusMark
      status={app.credential.status === "connected" ? "success" : "waiting"}
      label={t(`credential.${app.credential.status}`)}
    />
  );

  if (app.auth.type === "none") {
    return (
      <Card title={t("credential.title")}>
        <Text tone="muted">{t("credential.notNeeded")}</Text>
      </Card>
    );
  }
  const auth = app.auth;
  // The configure form's head: the guide above the input, the editable endpoint
  const withForm = (input: ReactNode) =>
    configuring ? (
      <Stack gap={16}>
        {guide !== null && (
          <Card title={tg("title")}>
            <Stack gap={16}>
              <Text variant="prose" tone="muted">
                {tg("connectorHint")}
              </Text>
              <SetupGuideSection
                key={guide.version}
                orgId={orgId}
                guide={guide}
                query={{ connectorId: app.id, audience: "admin" }}
                targetLabel={app.name}
                checks="live"
              />
            </Stack>
          </Card>
        )}
        {template !== undefined && (
          <ConnectorEndpointCard
            app={app}
            template={template}
            update={update}
            onSaved={ackShown}
            blocked={!ackReady}
          />
        )}
        {input}
      </Stack>
    ) : (
      input
    );
  // Members wait for an org admin; nobody connects to a connector that is never called
  if (needsConfig && !manage) {
    return (
      <Card title={t("credential.title")}>
        <Text tone="muted">{t("setup.needsAdmin")}</Text>
      </Card>
    );
  }

  const personalCard = (
    <Card title={t("credential.personalTitle")} actions={status}>
      <Stack gap={12}>
        <Text variant="prose" tone="muted">
          {t("credential.personalHint")}
        </Text>
        <PersonalConnectionActions orgId={orgId} app={app} />
        <Stack direction="row">
          <Button onClick={() => router.push("/account/connections")}>
            {t("credential.openConnections")}
          </Button>
        </Stack>
      </Stack>
    </Card>
  );

  if (auth.type === "oauth_client") {
    // Client credentials flow: the org token comes from the client, never typed in; an admin may
    // replace the client (the kernel verifies the new one first)
    return withForm(
      <Card title={t("credential.orgTitle")} actions={status}>
        <Stack gap={12}>
          <Text variant="prose" tone="muted">
            {t("credential.oauthOrgHint")}
          </Text>
          {manage && (
            <RotateClient orgId={orgId} app={app} onSaved={configured} blocked={blocked} />
          )}
        </Stack>
      </Card>,
    );
  }

  if (auth.type === "oauth_code") {
    return withForm(
      <Stack gap={16}>
        {!needsConfig && personalCard}
        {manage && (
          <Card title={t("credential.clientTitle")}>
            <Stack gap={16}>
              {app.oauthCallbackUrl != null && (
                <Stack gap={8}>
                  <Text variant="h3">{t("credential.callbackTitle")}</Text>
                  <Text variant="prose" tone="muted">
                    {t("credential.callbackHint")}
                  </Text>
                  <CopyCode value={app.oauthCallbackUrl} label={t("credential.callbackTitle")} />
                </Stack>
              )}
              {auth.client === "manual" ? (
                <RotateClient orgId={orgId} app={app} onSaved={configured} blocked={blocked} />
              ) : (
                <Text tone="muted">{t("credential.clientDcr")}</Text>
              )}
            </Stack>
          </Card>
        )}
      </Stack>,
    );
  }

  if (auth.ownership === "personal") return personalCard;

  const names = auth.type === "headers" ? auth.names : [];
  const credential = buildCredential(auth.type, values, names);

  async function save() {
    if (credential === undefined) return;
    setPending(true);
    try {
      await setCredential.mutateAsync(credential);
      setValues(EMPTY_CREDENTIAL);
      toast.success(t("credential.saved"));
      await configured?.();
    } catch (e) {
      toast.error(errorMessage(e));
    } finally {
      setPending(false);
    }
  }

  return withForm(
    <Card title={t("credential.orgTitle")} actions={status}>
      <Stack gap={12}>
        <Text tone="muted">{t(manage ? "credential.orgHint" : "credential.orgReadonly")}</Text>
        {manage && (
          <>
            <CredentialFields auth={auth} values={values} onChange={setValues} />
            <Stack direction="row">
              <Button
                variant="primary"
                loading={pending}
                disabled={credential === undefined || blocked}
                onClick={() => void save()}
              >
                {t("credential.save")}
              </Button>
            </Stack>
          </>
        )}
      </Stack>
    </Card>,
  );
}

/**
 * The viewer's own connection actions, the ones the connector's card has in its button and ⋯
 * menu (connect, permissions, how to connect, reconnect, update credential, disconnect / clear):
 * every action of a card stays reachable on the object's detail page (responsive spec D3). The
 * org admin's edit-config item is this page's own tabs.
 */
function PersonalConnectionActions({ orgId, app }: { orgId: string; app: ConnectorDetail }) {
  const guides = useMemberGuides(orgId, [app]);
  const connection = usePersonalConnections({
    orgId,
    admin: false,
    page: "account",
    connectors: [app],
    guides,
  });
  const parts = connection.parts(app);
  if (parts === null) return null;
  const items = [
    ...(parts.primary !== undefined ? [parts.primary] : []),
    ...(parts.menu ?? []).filter((m): m is Exclude<MenuItem, "separator"> => m !== "separator"),
  ];
  return (
    <>
      <Stack direction="row" wrap>
        {items.map((item) =>
          "href" in item && item.href !== undefined ? (
            <LinkButton key={item.label} href={item.href}>
              {item.label}
            </LinkButton>
          ) : (
            <Button
              key={item.label}
              {...("loading" in item && item.loading === true ? { loading: true } : {})}
              {...("danger" in item && item.danger === true ? { variant: "danger" as const } : {})}
              disabled={"disabled" in item && item.disabled === true}
              onClick={() => "onSelect" in item && item.onSelect?.()}
            >
              {item.label}
            </Button>
          ),
        )}
      </Stack>
      {connection.overlays}
    </>
  );
}

function SettingsTab({
  orgId,
  app,
  manage,
  update,
  onSaved,
}: {
  orgId: string;
  app: ConnectorDetail;
  manage: boolean;
  update: Update;
  onSaved(next: ConnectorDetail): void;
}) {
  const t = useTranslations("connectors");
  const router = useRouter();
  const toast = useToast();
  const errorMessage = useErrorMessage();
  const locale = useLocale();
  const [name, setName] = useState(app.name);
  const [description, setDescription] = useState(app.description ?? "");
  const [active, setActive] = useState(app.status === "active");
  const [pending, setPending] = useState(false);
  // the template's description stands in while the connector has none of its own
  const fallback = templateDescriptionOf(app, locale);
  // the endpoint fields its template lets the org edit (a needs_config one edits them on its
  // configure form)
  const { template } = useConnectorTemplate(
    orgId,
    manage && app.setup !== "needs_config" ? app : { platformTemplateId: null },
  );
  const [confirm, setConfirm] = useState(false);
  // A delete invalidates the org's connectors (the list this page goes back to) and forgets the
  // connector once this page is left.
  const remove = useAppMutation({
    fn: () => deleteConnector(orgId, app.id),
    invalidates: () => [keys.org(orgId).connectors()],
    forgetsOnLeave: () => [keys.org(orgId).connector(app.id)],
  });
  const descriptionDirty = description.trim() !== (app.description ?? "");
  const dirty =
    name.trim() !== app.name || active !== (app.status === "active") || descriptionDirty;

  async function save() {
    if (name.trim() === "") return;
    setPending(true);
    try {
      await update({
        name: name.trim(),
        status: active ? "active" : "disabled",
        // blank clears it: the pages then show the template's description again
        ...(descriptionDirty && {
          description: description.trim() === "" ? null : description.trim(),
        }),
      });
      toast.success(t("settings.saved"));
    } catch (e) {
      toast.error(errorMessage(e));
    } finally {
      setPending(false);
    }
  }

  return (
    <Stack gap={16}>
      <Card title={t("settings.title")}>
        <Stack gap={12}>
          <Field label={t("form.nameLabel")} required>
            <Input
              value={name}
              maxLength={80}
              disabled={!manage}
              onChange={(e) => setName(e.target.value)}
            />
          </Field>
          <Field
            label={t("form.descriptionLabel")}
            optional
            help={fallback !== null ? t("settings.descriptionFallback") : t("form.descriptionHint")}
            count={{ value: description.length, max: CONNECTOR_DESCRIPTION_MAX }}
          >
            <Textarea
              name="connector-description"
              rows={3}
              maxLength={CONNECTOR_DESCRIPTION_MAX}
              value={description}
              disabled={!manage}
              {...(fallback !== null ? { placeholder: fallback } : {})}
              onChange={(e) => setDescription(e.target.value)}
            />
          </Field>
          <Stack direction="row" gap={12} align="center">
            <Switch
              label={t("settings.activeLabel")}
              checked={active}
              disabled={!manage}
              onChange={setActive}
            />
            <Text>{t("settings.activeLabel")}</Text>
          </Stack>
          {manage && (
            <Stack direction="row">
              <Button
                variant="primary"
                loading={pending}
                disabled={!dirty || name.trim() === ""}
                onClick={() => void save()}
              >
                {t("settings.save")}
              </Button>
            </Stack>
          )}
        </Stack>
      </Card>
      {template !== undefined && (
        <ConnectorEndpointCard key={app.updatedAt} app={app} template={template} update={update} />
      )}
      {app.git !== null && (
        <GitPushCard orgId={orgId} app={app} git={app.git} manage={manage} onSaved={onSaved} />
      )}
      {manage && (
        <Card tone="danger" title={t("settings.dangerTitle")}>
          <Stack gap={12}>
            <Text variant="prose" tone="muted">
              {t("settings.deleteHint")}
            </Text>
            <Stack direction="row">
              <Button variant="danger" onClick={() => setConfirm(true)}>
                {t("settings.delete")}
              </Button>
            </Stack>
          </Stack>
        </Card>
      )}
      <DangerConfirm
        open={confirm}
        onOpenChange={setConfirm}
        title={t("settings.deleteTitle", { name: app.name })}
        description={t("settings.deleteHint")}
        confirmName={app.name}
        confirmLabel={t("settings.delete")}
        onConfirm={async () => {
          try {
            await remove.mutateAsync(undefined);
          } catch (e) {
            // the dialog stays open and shows why (the translated text)
            throw new Error(errorMessage(e));
          }
          setConfirm(false);
          router.push("/connectors");
        }}
      />
    </Stack>
  );
}

/**
 * Git push (sandbox git credentials spec §7): the org's default for pushes through the connector's
 * credential in sandboxes (Allow / Ask / Deny), read on every push. Org admins change it; others
 * read it. A member's "Always allow" for a repository on a personal connector applies over Ask.
 */
function GitPushCard({
  orgId,
  app,
  git,
  manage,
  onSaved,
}: {
  orgId: string;
  app: ConnectorDetail;
  /** The hosts its credential serves (the card shows only for a connector that has them). */
  git: NonNullable<ConnectorDetail["git"]>;
  manage: boolean;
  onSaved(next: ConnectorDetail): void;
}) {
  const t = useTranslations("connectors");
  const toast = useToast();
  const errorMessage = useErrorMessage();
  const saved = app.gitPushPolicy;
  // The pick not yet saved (null: none); without one the select follows the saved value, so a
  // change saved elsewhere (another tab, a refetch) shows at once.
  const [draft, setDraft] = useState<ToolPolicy | null>(null);
  const policy = draft ?? saved;
  const set = useAppMutation({
    fn: (p: ToolPolicy) => setGitPushPolicy(orgId, app.id, p),
    invalidates: () => [keys.org(orgId).connectors()],
    onSuccess: (r) => onSaved(r.connector),
  });

  async function save() {
    try {
      await set.mutateAsync(policy);
      setDraft(null);
      toast.success(t("settings.saved"));
    } catch (e) {
      toast.error(errorMessage(e));
    }
  }

  return (
    <Card title={t("gitPush.title")}>
      <Stack gap={12}>
        <Text variant="prose" tone="muted">
          {t(ownershipOf(app.auth) === "personal" ? "gitPush.hint" : "gitPush.hintShared", {
            hosts: git.hosts.map((h) => h.host).join(", "),
          })}
        </Text>
        <Field label={t("gitPush.label")}>
          <Select
            value={policy}
            disabled={!manage}
            onChange={(e) => {
              const next = e.target.value as ToolPolicy;
              setDraft(next === saved ? null : next);
            }}
            options={POLICIES.map((p) => ({ value: p, label: t(`policy.${p}`) }))}
          />
        </Field>
        {manage && (
          <Stack direction="row">
            <Button
              variant="primary"
              loading={set.isPending}
              disabled={policy === saved}
              onClick={() => void save()}
            >
              {t("settings.save")}
            </Button>
          </Stack>
        )}
      </Stack>
    </Card>
  );
}

/**
 * A tool never reviewed and disabled (a rejected new tool): it cannot be switched on in the tools
 * tab, only approved in the review tab.
 */
const neverReviewedDisabled = (x: ConnectorTool) =>
  x.status === "disabled" && x.reviewedAt === null && x.missing !== true && x.issue === null;

/**
 * The tools the review tab lists: pending review, with a new definition to review (including one
 * disabled as non-compliant, which can only be rejected), and rejected new tools (still approvable).
 */
const reviewable = (x: ConnectorTool) =>
  x.missing !== true &&
  (x.status === "pending_review" || (x.pending ?? null) !== null || neverReviewedDisabled(x));

/**
 * The tab's count (drift detection): tools pending review, plus those disabled with a new definition
 * to review (e.g. a non-compliant one), which only the review tab resolves: admins must notice them.
 */
const reviewCount = (app: ConnectorDetail) =>
  app.tools.filter(
    (x) =>
      x.status === "pending_review" ||
      (x.status === "disabled" && x.missing !== true && (x.pending ?? null) !== null),
  ).length;

/**
 * OAuth client rotation (Ruling A18, `PUT credentials/org`): for the client credentials flow the
 * kernel first gets a token with the new client; a manual client of the code flow is not verified,
 * and a wrong one makes every member reconnect (the hint says so).
 */
function RotateClient({
  orgId,
  app,
  onSaved,
  blocked = false,
}: {
  orgId: string;
  app: ConnectorDetail;
  /** The configure form (no client yet): the button saves the first client, then this runs. */
  onSaved?: (() => Promise<void>) | undefined;
  /** Saving waits (the configure form: until the guide shown can be recorded). */
  blocked?: boolean;
}) {
  const t = useTranslations("connectors");
  const toast = useToast();
  const errorMessage = useErrorMessage();
  const [values, setValues] = useState(EMPTY_OAUTH_CLIENT);
  const [pending, setPending] = useState(false);
  const setClient = useAppMutation({
    fn: (client: Parameters<typeof setOrgCredential>[2]) => setOrgCredential(orgId, app.id, client),
    invalidates: () => [keys.org(orgId).connector(app.id), keys.org(orgId).setupChecksAll()],
  });
  const clientFlow = app.auth.type === "oauth_client";
  // The configure form enters the first client: nothing to replace yet
  const first = onSaved !== undefined;
  const value = buildOAuthClient(values);
  const ready = value !== undefined && (!clientFlow || values.clientSecret !== "");

  async function rotate() {
    if (!ready || value === undefined) return;
    setPending(true);
    try {
      await setClient.mutateAsync(value);
      setValues(EMPTY_OAUTH_CLIENT);
      toast.success(t(first ? "credential.clientSaved" : "credential.rotated"));
      await onSaved?.();
    } catch (e) {
      toast.error(errorMessage(e));
    } finally {
      setPending(false);
    }
  }

  return (
    <Stack gap={12}>
      <Text variant="small" tone={clientFlow ? "muted" : "warn"}>
        {t(clientFlow ? "credential.rotateVerified" : "credential.rotateUnverified")}
      </Text>
      <OAuthClientFields values={values} onChange={setValues} secretRequired={clientFlow} />
      <Stack direction="row">
        <Button
          variant="primary"
          loading={pending}
          disabled={!ready || blocked}
          onClick={() => void rotate()}
        >
          {t(first ? "credential.saveClient" : "credential.rotate")}
        </Button>
      </Stack>
    </Stack>
  );
}

const pretty = (v: unknown) => (v === null || v === undefined ? "" : JSON.stringify(v, null, 2));

/** A read-only code text box (for the JSON comparison). */
function CodeBlock({ label, value }: { label: string; value: string }) {
  return (
    <Field label={label}>
      <Textarea
        code
        readOnly
        rows={Math.min(14, Math.max(3, value.split("\n").length))}
        value={value}
      />
    </Field>
  );
}

/**
 * One comparison of the review: the current (last approved) definition vs the new one; without an
 * old definition (a new tool) only the new side.
 */
function DiffRow({
  label,
  before,
  after,
}: {
  label: string;
  before: string | undefined;
  after: string;
}) {
  const t = useTranslations("connectors.review");
  const changed = before !== undefined && before !== after;
  return (
    <Stack gap={4}>
      {changed && (
        <Text variant="small" tone="warn">
          {t("changed", { field: label })}
        </Text>
      )}
      {before === undefined ? (
        <CodeBlock label={`${label} · ${t("new")}`} value={after} />
      ) : (
        <Grid columns={2} gap={8}>
          <CodeBlock label={`${label} · ${t("current")}`} value={before} />
          <CodeBlock label={`${label} · ${t("new")}`} value={after} />
        </Grid>
      )}
    </Stack>
  );
}

/**
 * The review tab (drift detection): each tool pending review with its old and new definitions
 * (description, inputSchema, annotations, connector routing data); an admin approves (takes the new
 * definition and enables it) or rejects (disables it, keeps the old one); tools the remote no longer
 * offers are listed apart. A tool never reviewed (`reviewedAt` null) has no approved old definition:
 * it shows its full definition as a new tool, without a comparison.
 */
function ReviewTab({
  orgId,
  app,
  manage,
  onSaved,
}: {
  orgId: string;
  app: ConnectorDetail;
  manage: boolean;
  onSaved(app: ConnectorDetail): void;
}) {
  const t = useTranslations("connectors");
  const toast = useToast();
  const errorMessage = useErrorMessage();
  const [busy, setBusy] = useState<string>();
  // The kernel answers a decision with the connector (the caller sets it in the cache).
  const review = useAppMutation({
    fn: (v: { tool: string; action: "approve" | "reject" }) =>
      reviewTool(orgId, app.id, v.tool, v.action),
    invalidates: () => [],
  });
  const pendingTools = app.tools.filter(reviewable);
  const missing = app.tools.filter((x) => x.missing === true);

  async function decide(tool: ConnectorTool, action: "approve" | "reject") {
    setBusy(tool.name);
    try {
      const { connector: next } = await review.mutateAsync({ tool: tool.name, action });
      onSaved(next);
      toast.success(
        t(action === "approve" ? "review.approved" : "review.rejected", {
          tool: toolDisplayName(tool),
        }),
      );
    } catch (e) {
      toast.error(errorMessage(e));
    } finally {
      setBusy(undefined);
    }
  }

  return (
    <Stack gap={16}>
      {pendingTools.length === 0 ? (
        <Card title={t("review.title")}>
          <EmptyState size="panel" text={t("review.empty")} />
        </Card>
      ) : (
        // A standing note about every tool below: the quiet info Callout first in the tab (spec
        // §6.19), not a loose paragraph between the cards
        <Callout tone="info">{t("review.hint")}</Callout>
      )}
      {pendingTools.map((tool) => {
        // reviewed with a new definition -> compare the current (last approved) one with it; never
        // reviewed -> a new tool, its full definition only
        const fresh = tool.reviewedAt === null;
        const next: ToolDefinition = tool.pending ?? tool;
        const before: ToolDefinition | undefined = !fresh && tool.pending ? tool : undefined;
        const rejectedNew = neverReviewedDisabled(tool) && (tool.pending ?? null) === null;
        const name = toolDisplayName(tool);
        return (
          <section key={tool.name} aria-label={name}>
            <Card
              // the display name; the key and the description in its hover text
              title={<Text title={toolTooltip(tool)}>{name}</Text>}
              actions={
                <StatusMark
                  status={rejectedNew ? "cancelled" : "waiting"}
                  label={
                    rejectedNew
                      ? t("review.rejectedNewTool")
                      : before
                        ? t("review.changedTool")
                        : t("review.newTool")
                  }
                />
              }
            >
              <Stack gap={12}>
                {tool.issue !== null && (
                  <Text variant="small" tone="fail" icon="circle-x">
                    {tool.issue}
                  </Text>
                )}
                <DiffRow
                  label={t("review.description")}
                  before={before?.description}
                  after={next.description}
                />
                <DiffRow
                  label={t("review.inputSchema")}
                  before={before && pretty(before.inputSchema)}
                  after={pretty(next.inputSchema)}
                />
                <DiffRow
                  label={t("review.annotations")}
                  before={before && pretty(before.annotations)}
                  after={pretty(next.annotations)}
                />
                {(next.connectorData !== null || (before && before.connectorData !== null)) && (
                  <DiffRow
                    label={t("review.connectorData")}
                    before={before && pretty(before.connectorData)}
                    after={pretty(next.connectorData)}
                  />
                )}
                {manage && (
                  <Stack direction="row" gap={8}>
                    <Button
                      loading={busy === tool.name}
                      disabled={busy !== undefined || tool.issue !== null}
                      aria-label={t("review.approveLabel", { tool: name })}
                      onClick={() => void decide(tool, "approve")}
                    >
                      {t("review.approve")}
                    </Button>
                    {!rejectedNew && (
                      <Button
                        variant="danger"
                        disabled={busy !== undefined}
                        aria-label={t("review.rejectLabel", { tool: name })}
                        onClick={() => void decide(tool, "reject")}
                      >
                        {t("review.reject")}
                      </Button>
                    )}
                  </Stack>
                )}
              </Stack>
            </Card>
          </section>
        );
      })}
      {missing.length > 0 && (
        <Card title={t("review.missingTitle")}>
          <Stack gap={4}>
            <Text variant="small" tone="muted">
              {t("review.missingHint")}
            </Text>
            {missing.map((x) => (
              <Text key={x.name} tone="warn" icon="circle-alert" title={toolTooltip(x)}>
                {toolDisplayName(x)}
              </Text>
            ))}
          </Stack>
        </Card>
      )}
    </Stack>
  );
}
