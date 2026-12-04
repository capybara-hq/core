"use client";

import {
  Badge,
  Button,
  ContentSection,
  DetailPage,
  FormSection,
  ItemList,
  type ItemListRow,
  KeyValue,
  LinkButton,
  ObjectMark,
  Stack,
  SwitchField,
  Text,
  TextLink,
  useToast,
  versionLabel,
} from "@capybara-hq/design";
import { useQueries, useQuery } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { useState } from "react";
import { ComponentSection, useOwnerLabel } from "../../../../components/CatalogParts";
import { ComponentSwitchList, useComponentSwitch } from "../../../../components/ComponentSwitch";
import { ErrorFrame } from "../../../../components/ErrorFrame";
import { FormError } from "../../../../components/form-error";
import { useLeaveGuard } from "../../../../components/LeaveGuard";
import { NoAccess } from "../../../../components/NoAccess";
import { OwnedItemDeleteDialog } from "../../../../components/OwnedItemDeleteDialog";
import { PluginInstallsSection } from "../../../../components/PluginInstallCards";
import { usePluginActions, usePluginState } from "../../../../components/PluginSwitch";
import { fromOrgDetail } from "../../../../components/plugin-contents/from-org";
import { PluginContents } from "../../../../components/plugin-contents/PluginContents";
import { OrgExtensionTab } from "../../../../components/plugins/ExtensionTab";
import { PluginStatusText, usePluginStatus } from "../../../../components/plugins/PluginStatus";
import { usePagePath, usePathWord } from "../../../../components/shell/path";
import { useRouter } from "../../../../i18n/navigation";
import {
  descriptionOf,
  displayNameOf,
  type OrgCatalogDetail,
  type OrgCatalogItem,
  orgIconUrl,
  ownedBy,
  setOwnedShareable,
} from "../../../../lib/catalog";
import { componentLabel } from "../../../../lib/components";
import { personalConnectors } from "../../../../lib/connectors";
import { extensionLabel, labelLocale } from "../../../../lib/extension-label";
import type { OrgExtension } from "../../../../lib/extensions";
import {
  canonicalItemOf,
  deploymentExtensionHref,
  type PluginDetailTab,
  parsePluginDetailTab,
} from "../../../../lib/plugin-surface";
import { orgCatalogItemQuery } from "../../../../lib/query/catalog";
import { orgExtensionsQuery } from "../../../../lib/query/channels";
import { retryOnMountOf } from "../../../../lib/query/client";
import { orgComponentsQuery } from "../../../../lib/query/components";
import { connectorQuery, connectorsQuery } from "../../../../lib/query/conversation";
import { keys } from "../../../../lib/query/keys";
import { useAppMutation } from "../../../../lib/query/mutation";
import { usePageQuery } from "../../../../lib/query/page-query";
import { useWorkspace } from "../../../../lib/query/workspace";
import { useUrlTab } from "../../../../lib/url-tab";
import { useErrorMessage } from "../../../../lib/use-error-message";
import NotFound from "../../not-found";

/**
 * `/plugins/[itemId]`: a plugin of the org admin's Plugins surface (org usability spec, layout A:
 * the nameplate, then the tabs, one column, the switch and its configuration first, the facts
 * after). Overview: the plugin's own switch (turning it on goes through the review page when the plugin
 * brings an extension or connector templates; turning it off opens the uninstall preview; a builtin plugin's
 * switch is disabled with why; a plugin not offered to the org asks for access), the org's own
 * upload's Shareable switch, the setup state (a failed setup says so and the install below shows the
 * error and the clean-up), then the plugin's facts, this org's installs, connectors, components
 * and the latest version's contents. Extension (`?tab=extension`, only when the plugin is the
 * extension's one canonical plugin): {@link OrgExtensionTab}, the extension's own switch and the
 * org configuration; it never installs the plugin. An extension several plugins ship is managed
 * on its own page, which the facts link to. Members and guests get the no-access state. From the
 * query cache (the layout prefetched it on a first load); a missing item is the not-found state.
 */
export default function PluginItemView({ itemId, tab }: { itemId: string; tab: PluginDetailTab }) {
  const ws = useWorkspace({ min: "admin", setup: "step" });
  if (ws.kind === "pending" || ws.kind === "noOrg") return null;
  if (ws.kind === "noAccess") return <NoAccess need={ws.need} />;
  return (
    <CatalogItem
      key={itemId}
      orgId={ws.orgId}
      itemId={itemId}
      superAdmin={ws.me.account.isSuperAdmin}
      initialTab={tab}
    />
  );
}

function CatalogItem({
  orgId,
  itemId,
  superAdmin,
  initialTab,
}: {
  orgId: string;
  itemId: string;
  superAdmin: boolean;
  initialTab: PluginDetailTab;
}) {
  const scope = usePagePath("org");
  const pw = usePathWord("org");
  const read = usePageQuery(orgCatalogItemQuery(orgId, itemId));
  if (read.kind === "notFound") return <NotFound />;
  if (read.kind === "error") return <ErrorFrame reset={read.retry} />;
  if (read.kind === "loading") {
    return (
      <DetailPage
        header={{ path: [...scope, pw("plugins", "/plugins")], title: "" }}
        // One column: the switch's section, the facts, then the component sections
        loading={{
          content: [
            { kind: "card", card: { field: { control: "switch" } } },
            { kind: "key-value", rows: 3 },
            { kind: "list" },
            { kind: "list" },
            { kind: "list" },
          ],
        }}
      />
    );
  }
  return (
    <CatalogItemDetail
      orgId={orgId}
      detail={read.data}
      superAdmin={superAdmin}
      initialTab={initialTab}
    />
  );
}

function CatalogItemDetail({
  orgId,
  detail,
  superAdmin,
  initialTab,
}: {
  orgId: string;
  detail: OrgCatalogDetail;
  superAdmin: boolean;
  initialTab: PluginDetailTab;
}) {
  const scope = usePagePath("org");
  const pw = usePathWord("org");
  const t = useTranslations("plugins");
  const tcm = useTranslations("common");
  const locale = useLocale();
  const router = useRouter();
  const item = detail.item;
  const owned = ownedBy(item, orgId);
  const [deleting, setDeleting] = useState(false);
  const [tab, setTab] = useUrlTab<PluginDetailTab>(initialTab, parsePluginDetailTab, "overview");
  const eq = orgExtensionsQuery(orgId);
  const extensions = useQuery({ ...eq, retryOnMount: retryOnMountOf(eq.queryKey) });
  const own =
    detail.extension === null
      ? undefined
      : extensions.data?.extensions.find((e) => e.plugin === detail.extension);
  // The Extension tab belongs to the extension's one canonical plugin
  const canonical = own !== undefined && canonicalItemOf(own) === item.id;
  const active: PluginDetailTab = canonical ? tab : "overview";
  // The switch, its confirmation and the head speak of the extension by a human name: its own
  // display name, else its plugin's (the raw id stays in the details' Extension fact)
  const named =
    own === undefined || own.displayName != null || item.displayName === null
      ? own
      : { ...own, displayName: item.displayName };
  const name = displayNameOf(item, locale);
  const href = `/plugins/${encodeURIComponent(item.id)}`;
  // Unsaved org configuration on the Extension tab: a tab switch or a link out asks first
  const guard = useLeaveGuard();
  // `?tab=extension` while the extensions are on the way: the tab's shape, never Overview first
  const waiting =
    tab === "extension" &&
    detail.extension !== null &&
    extensions.data === undefined &&
    !extensions.isError;
  return (
    <DetailPage
      header={{
        path: [...scope, pw("plugins", "/plugins"), { label: name }],
        avatar: (
          <ObjectMark
            size={40}
            text={name}
            image={detail.hasIcon ? orgIconUrl(orgId, item.id) : null}
          />
        ),
        title: name,
        count: versionLabel(item.latestVersion),
        ...(owned && { status: <Badge>{t("chips.ownUpload")}</Badge> }),
        // The org's own plugin's Delete, in the More menu (a destructive item, spec §6.7)
        ...(owned
          ? {
              actions: [
                {
                  label: tcm("moreActions"),
                  menu: [
                    { label: t("action.delete"), danger: true, onSelect: () => setDeleting(true) },
                  ],
                },
              ],
            }
          : {}),
      }}
      {...(canonical
        ? {
            tabs: {
              label: t("detail.tabsLabel"),
              items: [
                { id: "overview", label: t("detail.tabs.overview") },
                { id: "extension", label: t("detail.tabs.extension") },
              ],
              value: active,
              onChange: (x: string) => guard.attempt(() => setTab(parsePluginDetailTab(x))),
            },
          }
        : {})}
      {...(waiting
        ? {
            loading: {
              content: [
                { kind: "card" as const, card: { field: { control: "switch" as const } } },
                { kind: "key-value" as const, rows: 5 },
              ],
            },
          }
        : {})}
    >
      {active === "extension" && named !== undefined ? (
        <OrgExtensionTab
          orgId={orgId}
          extension={named}
          label={extensionLabel(
            { name: named.plugin, displayName: named.displayName },
            labelLocale(locale),
          )}
          superAdmin={superAdmin}
          setupFailed={item.setup === "install_failed"}
          overviewHref={href}
          onDirty={guard.setDirty}
        />
      ) : (
        <Overview
          orgId={orgId}
          detail={detail}
          own={canonical ? own : undefined}
          shared={
            own !== undefined && !canonical && (own.sourceItemIds ?? []).length > 1
              ? own
              : undefined
          }
        />
      )}
      {guard.dialog}
      {deleting && (
        <OwnedItemDeleteDialog
          orgId={orgId}
          itemId={item.id}
          name={name}
          onClose={() => setDeleting(false)}
          onDeleted={() => router.push("/plugins")}
        />
      )}
    </DetailPage>
  );
}

/**
 * The Overview tab: the plugin's switch section first, then its facts, this org's installs, the
 * connectors made from its templates, its components and the latest version's contents.
 */
function Overview({
  orgId,
  detail,
  own,
  shared,
}: {
  orgId: string;
  detail: OrgCatalogDetail;
  /** Its own extension (the Extension tab's), when it is the extension's canonical plugin. */
  own: OrgExtension | undefined;
  /** Its extension when several plugins ship it (kernel `sourceItemIds`): managed on its own page. */
  shared: OrgExtension | undefined;
}) {
  const t = useTranslations("catalog.org");
  const tp = useTranslations("plugins");
  const locale = useLocale();
  const statusOf = usePluginStatus();
  const ownerLabel = useOwnerLabel(orgId);
  const item = detail.item;
  const description = descriptionOf(item, locale);
  const status = statusOf(item, own);
  return (
    <Stack gap={24}>
      <BundleSection orgId={orgId} item={item} />
      <ContentSection title={tp("details.title")}>
        <Stack gap={12}>
          {description !== "" && (
            <Text variant="prose" tone="muted" pre>
              {description}
            </Text>
          )}
          <KeyValue
            keyWidth="10ch"
            rows={[
              { k: t("detail.fields.publisher"), v: item.publisher || "—" },
              { k: t("detail.fields.owner"), v: ownerLabel(item.owner) },
              {
                k: t("detail.fields.status"),
                v: <PluginStatusText status={status} name={displayNameOf(item, locale)} />,
              },
              ...(item.setup !== undefined
                ? [{ k: t("detail.fields.setup"), v: t(`detail.setup.${item.setup}`) }]
                : []),
              ...(shared !== undefined
                ? [
                    {
                      k: tp("details.extension"),
                      v: (
                        <TextLink href={deploymentExtensionHref(shared.plugin)}>
                          {tp("details.sharedExtension")}
                        </TextLink>
                      ),
                    },
                  ]
                : []),
            ]}
          />
        </Stack>
      </ContentSection>
      <PluginInstallsSection orgId={orgId} itemId={item.id} />
      <OrgConnectorsSection orgId={orgId} itemId={item.id} />
      <OrgComponentsSection orgId={orgId} itemId={item.id} />
      <OrgContents orgId={orgId} detail={detail} />
    </Stack>
  );
}

/**
 * The plugin's own switch (the bundle: switching it on installs the plugin in the org, through
 * the review page when it asks for one; off opens the uninstall preview), its state lines (built in
 * and locked, setup failed, a pending request, not offered with Request) and, for the org's own
 * upload, the Shareable switch.
 */
function BundleSection({ orgId, item }: { orgId: string; item: OrgCatalogItem }) {
  const t = useTranslations("plugins");
  const locale = useLocale();
  const router = useRouter();
  const stateOf = usePluginState();
  const { actionsOf, dialog, error, busy } = usePluginActions({ orgId, admin: true });
  const actions = actionsOf(item);
  const enable = actions.find((a) => a.id === "enable");
  const disable = actions.find((a) => a.id === "disable");
  const request = actions.find((a) => a.id === "request");
  const on = item.state === "on" || (item.state === "needs_config" && item.installed !== null);
  const canSwitch = on ? disable !== undefined : enable !== undefined;
  const change = (next: boolean) => {
    const a = next ? enable : disable;
    if (a?.href !== undefined) router.push(a.href);
    else a?.onSelect?.();
  };
  const state = stateOf(item);
  const lines: { text: string; tone: "muted" | "warn" | "fail" }[] = [
    ...(item.builtin ? [{ text: t("bundle.locked"), tone: "muted" as const }] : []),
    // on, not built in, and still not switchable here: the platform keeps it on for the org
    ...(!item.builtin && on && disable === undefined && item.request === null
      ? [{ text: t("bundle.lockedByPlatform"), tone: "muted" as const }]
      : []),
    ...(item.setup === "install_failed"
      ? [
          { text: t("bundle.setupFailed"), tone: "fail" as const },
          { text: t("bundle.setupFailedNext"), tone: "muted" as const },
        ]
      : []),
    ...(!item.builtin && !canSwitch && (item.request !== null || !on)
      ? [
          {
            text: state.label,
            tone: state.tone === "warn" ? ("warn" as const) : ("muted" as const),
          },
        ]
      : []),
  ];
  return (
    <FormSection id="plugin-status" title={t("bundle.title")} description={t("bundle.description")}>
      <Stack gap={12}>
        {error !== undefined && <FormError message={error.message} extra={error.extra} />}
        <SwitchField
          label={t("bundle.switchLabel", { name: displayNameOf(item, locale) })}
          checked={on}
          disabled={!canSwitch || busy}
          onChange={change}
        />
        {lines.map((l) => (
          <Text
            key={l.text}
            variant="prose"
            tone={l.tone}
            {...(l.tone === "fail" ? { icon: "circle-x" as const } : {})}
          >
            {l.text}
          </Text>
        ))}
        {request?.onSelect !== undefined && (
          <Stack direction="row">
            <Button loading={request.loading === true} onClick={request.onSelect}>
              {request.label}
            </Button>
          </Stack>
        )}
        {ownedBy(item, orgId) && <Shareable orgId={orgId} item={item} />}
      </Stack>
      {dialog}
    </FormSection>
  );
}

/**
 * The plugin's skills, agent templates and connector templates in this org (spec §9, §13.5): each
 * one's state and, for org admins, its own switch (a component of an `all` plugin or scope has
 * none). A section: nothing while it loads, a line when it failed.
 */
function OrgComponentsSection({ orgId, itemId }: { orgId: string; itemId: string }) {
  const t = useTranslations("orgComponents");
  const q = orgComponentsQuery(orgId, { itemId });
  const read = useQuery({ ...q, retryOnMount: retryOnMountOf(q.queryKey) });
  if (read.data === undefined) {
    return read.error === null ? null : <Text tone="muted">{t("unavailable")}</Text>;
  }
  return (
    <ComponentSection title={t("inOrg")} count={read.data.components.length} empty={t("noneInOrg")}>
      <ComponentSwitchList orgId={orgId} admin components={read.data.components} />
    </ComponentSection>
  );
}

/**
 * The latest version's contents (the shared contents view, detail stage, org audience): the
 * extension, skills, agent templates, connector templates and dependencies. The descriptions of
 * the skills and agent templates come from the org's components, the extension's name, what it
 * provides and whether it needs config from the org's extensions (read by members too).
 */
function OrgContents({ orgId, detail }: { orgId: string; detail: OrgCatalogDetail }) {
  const locale = useLocale();
  const cq = orgComponentsQuery(orgId, { itemId: detail.item.id });
  const components = useQuery({ ...cq, retryOnMount: retryOnMountOf(cq.queryKey) });
  const eq = orgExtensionsQuery(orgId);
  const extensions = useQuery({ ...eq, retryOnMount: retryOnMountOf(eq.queryKey) });
  const own = extensions.data?.extensions.find((e) => e.plugin === detail.extension);
  const model = fromOrgDetail(detail, components.data?.components ?? [], own, locale);
  return <PluginContents model={model} audience="org" stage="detail" />;
}

/**
 * This organization's connectors: the connectors made from this plugin's connector templates
 * (matched by `platformTemplateId` to the template's platform component), each with its state and
 * a link to its page. A connector that needs each person's own credential shows the viewer's own
 * connection (connected or not, from its detail as the connectors page reads it); a member not
 * yet connected gets Connect, a link to the connector's page. Org admins also get a Create button on a
 * template with no connector (the connectors page's create-from-template action: the switch-on,
 * which makes it as an install would). Nothing to show: the section is left out.
 */
function OrgConnectorsSection({ orgId, itemId }: { orgId: string; itemId: string }) {
  const t = useTranslations("catalog.org.detail.connectors");
  const tco = useTranslations("connectors");
  const tn = useTranslations("connections");
  const locale = useLocale();
  const cq = orgComponentsQuery(orgId, { itemId });
  const components = useQuery({ ...cq, retryOnMount: retryOnMountOf(cq.queryKey) });
  const lq = connectorsQuery(orgId);
  const connectors = useQuery({ ...lq, retryOnMount: retryOnMountOf(lq.queryKey) });
  const { actionsOf, createConnectorOf, dialog, error } = useComponentSwitch({
    orgId,
    admin: true,
  });
  const templates = (components.data?.components ?? []).filter(
    (c) => c.kind === "connector_template" && c.itemId === itemId,
  );
  const ids = new Set(templates.map((c) => c.id));
  const made = (connectors.data?.connectors ?? []).filter(
    (m) => m.platformTemplateId != null && ids.has(m.platformTemplateId),
  );
  // The personal ones: their details carry the viewer's own credential status
  const personal = personalConnectors(made);
  const details = useQueries({
    queries: personal.map((a) => {
      const q = connectorQuery(orgId, a.id);
      return { ...q, retryOnMount: retryOnMountOf(q.queryKey) };
    }),
  });
  const credentialOf = new Map(
    details.flatMap((d) =>
      d.data === undefined ? [] : [[d.data.id, d.data.credential.status] as const],
    ),
  );
  const rows = templates.flatMap((c): ItemListRow[] => {
    const own = made.filter((m) => m.platformTemplateId === c.id);
    if (own.length > 0) {
      return own.map((m) => {
        const href = `/connectors/${encodeURIComponent(m.id)}`;
        const usable = m.status !== "disabled" && m.setup !== "needs_config";
        const mine = usable ? credentialOf.get(m.id) : undefined;
        return {
          id: m.id,
          mark: { text: m.name, image: m.icon ?? null },
          title: m.name,
          href,
          status:
            m.status === "disabled"
              ? { label: tco("status.disabled") }
              : m.setup === "needs_config"
                ? { label: tco("setup.needsConfig") }
                : mine === "connected"
                  ? { label: tn("connected") }
                  : mine === "missing"
                    ? { label: tn("missing"), tone: "accent" as const }
                    : { label: t("available") },
          // Connecting happens on the connector's page (its connect flow and credential sheet)
          ...(mine === "missing" && {
            actions: <LinkButton href={href}>{tn("oauthConnect")}</LinkButton>,
          }),
        };
      });
    }
    // No connector yet: an org admin creates it (on: the create action; off: the switch-on)
    const create = createConnectorOf(c) ?? actionsOf(c).find((a) => a.id === "enable");
    if (create?.onSelect === undefined) return [];
    const name = componentLabel(c, locale);
    return [
      {
        id: `template:${c.id}`,
        mark: { text: name, image: c.icon ?? null },
        title: name,
        meta: t("noConnector"),
        actions: (
          <Button loading={create.loading === true} onClick={create.onSelect}>
            {t("create")}
          </Button>
        ),
      },
    ];
  });
  if (rows.length === 0 && error === undefined) return null;
  return (
    <ContentSection title={t("title")}>
      {error !== undefined && <FormError message={error.message} extra={error.extra} />}
      <ItemList label={t("title")} rows={rows} />
      {dialog}
    </ContentSection>
  );
}

/**
 * The org's own plugin (spec §14, P3-17 to P3-19): the Shareable switch with its help text, inside the
 * plugin's switch section (its Delete, which opens {@link OwnedItemDeleteDialog} with the preview, is
 * the head's ⋯ menu item).
 */
function Shareable({ orgId, item }: { orgId: string; item: OrgCatalogItem }) {
  const t = useTranslations("plugins");
  const locale = useLocale();
  const toast = useToast();
  const errorMessage = useErrorMessage();
  const [error, setError] = useState<string>();
  const name = displayNameOf(item, locale);
  // 可共享 is copied to the plugin's components (P3-2): the plugin and its components read again
  const share = useAppMutation({
    fn: (shareable: boolean) => setOwnedShareable(orgId, item.id, shareable),
    invalidates: () => [
      keys.org(orgId).catalog(),
      keys.org(orgId).catalogItemsAll(),
      keys.org(orgId).componentsAll(),
    ],
  });
  const toggle = async (next: boolean) => {
    setError(undefined);
    try {
      await share.mutateAsync(next);
      toast.success(next ? t("toast.shareOn", { name }) : t("toast.shareOff", { name }));
    } catch (e) {
      setError(errorMessage(e));
    }
  };
  return (
    <Stack gap={8}>
      <SwitchField
        label={t("owned.shareable")}
        checked={item.shareable}
        onChange={(next) => void toggle(next)}
        disabled={share.isPending}
      />
      <Text variant="prose" tone="muted">
        {t("owned.shareableHelp")}
      </Text>
      {error !== undefined && <FormError message={error} />}
    </Stack>
  );
}
