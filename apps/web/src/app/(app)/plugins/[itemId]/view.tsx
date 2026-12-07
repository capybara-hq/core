"use client";

import {
  Badge,
  Button,
  ContentSection,
  DateTime,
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
import { type ReactNode, useEffect, useState } from "react";
import { ComponentSection, useOwnerLabel } from "../../../../components/CatalogParts";
import { ComponentSwitchList, useComponentSwitch } from "../../../../components/ComponentSwitch";
import { ErrorFrame } from "../../../../components/ErrorFrame";
import { FormError } from "../../../../components/form-error";
import { NoAccess } from "../../../../components/NoAccess";
import { OwnedItemDeleteDialog } from "../../../../components/OwnedItemDeleteDialog";
import { PluginInstallsSection } from "../../../../components/PluginInstallCards";
import { usePluginActions, usePluginState } from "../../../../components/PluginSwitch";
import { fromOrgDetail } from "../../../../components/plugin-contents/from-org";
import { PluginContents } from "../../../../components/plugin-contents/PluginContents";
import { ExtensionRowLink } from "../../../../components/plugin-contents/rows";
import {
  declaredOfView,
  PackagePermissions,
  realmsOfDisclosure,
} from "../../../../components/plugins/PackagePermissions";
import {
  type PluginStatus,
  PluginStatusText,
  usePluginStatus,
} from "../../../../components/plugins/PluginStatus";
import { usePagePath, usePathWord } from "../../../../components/shell/path";
import { useOrgExtensionActions } from "../../../../components/useOrgExtensionActions";
import { useRouter } from "../../../../i18n/navigation";
import {
  descriptionOf,
  displayNameOf,
  type FullAccessDisclosure,
  type OrgCatalogDetail,
  type OrgCatalogItem,
  orgIconUrl,
  ownedBy,
  setOwnedShareable,
} from "../../../../lib/catalog";
import { componentLabel } from "../../../../lib/components";
import { personalConnectors } from "../../../../lib/connectors";
import type { OrgExtension } from "../../../../lib/extensions";
import { roleAtLeast } from "../../../../lib/members";
import {
  canonicalItemOf,
  extensionHref,
  type PluginDetailTab,
  parsePluginDetailTab,
  retiredTabTarget,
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
 * `/plugins/[itemId]`: a plugin package of the org's Plugins surface (plugin package and extension
 * spec §1): the nameplate, then the tabs 概览 · 组件 · 权限 (org admins) · 版本 (the org's own upload,
 * org admins). 概览 is all `FormSection`s: 插件状态 (an org admin's plugin switch: turning it on goes
 * through the review page when the plugin brings an extension or connector templates, off opens the
 * uninstall preview, a builtin plugin's switch is disabled with why, a plugin not offered asks for
 * access; the org's own upload's Shareable switch; a member reads the state) with the link to the
 * extension page, 详情, this org's installs (org admins) and the connectors made from its templates.
 * 组件 holds the plugin's components in the org and the latest version's contents, whose extension
 * row links to the extension page (one several plugins ship too). 权限 shows what the extension
 * declares and the approval the platform gave; 版本 the versions the org uploaded. Its extension is
 * configured on its own page; an old `?tab=extension` link goes on there, its query and hash kept.
 * Members read the overview and the components with no switch and no admin-only read; guests get
 * the no-access state. From the query cache (the layout prefetched it on a first load); a missing
 * item is the not-found state. english-comments-ok: quotes the zh UI labels the spec names.
 */
export default function PluginItemView({
  itemId,
  tab = "overview",
  retiredTab = false,
}: {
  itemId: string;
  tab?: PluginDetailTab;
  /** The URL asked for the retired extension tab (`?tab=extension`): go on to the extension page. */
  retiredTab?: boolean;
}) {
  const ws = useWorkspace({ min: "member", setup: "step" });
  if (ws.kind === "pending" || ws.kind === "noOrg") return null;
  if (ws.kind === "noAccess") return <NoAccess need={ws.need} />;
  return (
    <CatalogItem
      key={itemId}
      orgId={ws.orgId}
      itemId={itemId}
      // the org role alone, as the kernel's org guard decides (no super admin bypass)
      admin={roleAtLeast(ws.role, "admin")}
      initialTab={tab}
      retiredTab={retiredTab}
    />
  );
}

/** The overview's loading shape: the status section, the facts, then the sections. */
const OVERVIEW_SHAPE = [
  { kind: "card" as const, card: { field: { control: "switch" as const } } },
  { kind: "key-value" as const, rows: 3 },
  { kind: "list" as const },
];

function CatalogItem({
  orgId,
  itemId,
  admin,
  initialTab,
  retiredTab,
}: {
  orgId: string;
  itemId: string;
  admin: boolean;
  initialTab: PluginDetailTab;
  retiredTab: boolean;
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
        loading={{ content: OVERVIEW_SHAPE }}
      />
    );
  }
  return (
    <CatalogItemDetail
      orgId={orgId}
      detail={read.data}
      admin={admin}
      initialTab={initialTab}
      retiredTab={retiredTab}
    />
  );
}

function CatalogItemDetail({
  orgId,
  detail,
  admin,
  initialTab,
  retiredTab,
}: {
  orgId: string;
  detail: OrgCatalogDetail;
  admin: boolean;
  initialTab: PluginDetailTab;
  retiredTab: boolean;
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
  const eq = orgExtensionsQuery(orgId);
  const extensions = useQuery({ ...eq, retryOnMount: retryOnMountOf(eq.queryKey) });
  // its extension as the org sees it: the one it ships, or one several plugins ship
  const ext =
    detail.extension === null
      ? undefined
      : extensions.data?.extensions.find((e) => e.plugin === detail.extension);
  // The plugin ships it as its one canonical source (else several plugins ship it)
  const canonical = ext !== undefined && canonicalItemOf(ext) === item.id;
  const shared =
    ext !== undefined && !canonical && (ext.sourceItemIds ?? []).length > 1 ? ext : undefined;
  const linked = canonical ? ext : shared;
  const name = displayNameOf(item, locale);
  // Permissions for org admins (members get no permission view), Versions for the org's own upload
  const tabs: PluginDetailTab[] = [
    "overview",
    "components",
    ...(admin ? (["permissions"] as const) : []),
    ...(admin && owned ? (["versions"] as const) : []),
  ];
  const [tab, setTab] = useUrlTab<PluginDetailTab>(initialTab, parsePluginDetailTab, "overview");
  const active = tabs.includes(tab) ? tab : "overview";
  // An old `?tab=extension` link goes on to the extension page, its query and hash kept; the
  // overview waits for the extensions instead of painting first
  const forward = retiredTab ? ext : undefined;
  const waiting =
    retiredTab && detail.extension !== null && extensions.data === undefined && !extensions.isError;
  useEffect(() => {
    if (forward === undefined) return;
    router.replace(
      retiredTabTarget(extensionHref(forward), window.location.search, window.location.hash),
    );
  }, [forward, router]);
  const pending = waiting || forward !== undefined;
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
        ...(owned && admin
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
      {...(pending
        ? {}
        : {
            tabs: {
              label: t("detail.tabsLabel"),
              items: tabs.map((x) => ({ id: x, label: t(`detail.tabs.${x}`) })),
              value: active,
              onChange: (x: string) => setTab(parsePluginDetailTab(x)),
            },
          })}
      {...(pending ? { loading: { content: OVERVIEW_SHAPE } } : {})}
    >
      {pending ? null : active === "components" ? (
        <Stack gap={24}>
          <OrgComponentsSection orgId={orgId} itemId={item.id} admin={admin} />
          <OrgContents orgId={orgId} detail={detail} extension={ext} admin={admin} />
        </Stack>
      ) : active === "permissions" ? (
        <OrgPackagePermissions
          detail={detail}
          extension={ext}
          loaded={extensions.data !== undefined}
        />
      ) : active === "versions" ? (
        <OwnVersions item={item} />
      ) : (
        <Overview
          orgId={orgId}
          detail={detail}
          admin={admin}
          own={canonical ? ext : undefined}
          linked={linked}
        />
      )}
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
 * 概览: all `FormSection`s (one section kind per tab): 插件状态 with the link to the extension page,
 * 详情, this org's installs (org admins) and the connectors made from its templates.
 * english-comments-ok: quotes the zh UI labels the spec names.
 */
function Overview({
  orgId,
  detail,
  admin,
  own,
  linked,
}: {
  orgId: string;
  detail: OrgCatalogDetail;
  admin: boolean;
  /** Its own extension, when it is the extension's canonical plugin. */
  own: OrgExtension | undefined;
  /** The extension page it links to: its own, or one several plugins ship (kernel `sourceItemIds`). */
  linked: OrgExtension | undefined;
}) {
  const t = useTranslations("catalog.org");
  const tp = useTranslations("plugins");
  const tx = useTranslations("extensionPage");
  const locale = useLocale();
  const statusOf = usePluginStatus();
  const ownerLabel = useOwnerLabel(orgId);
  const item = detail.item;
  const description = descriptionOf(item, locale);
  const status = statusOf(item, own);
  // its extension is configured (and read) on its own page
  const extensionLink =
    linked === undefined ? null : (
      <Text>
        <TextLink href={extensionHref(linked)}>
          {own !== undefined ? tx("open") : tp("details.sharedExtension")}
        </TextLink>
      </Text>
    );
  return (
    <Stack gap={24}>
      {admin ? (
        <BundleSection orgId={orgId} item={item}>
          {extensionLink}
        </BundleSection>
      ) : (
        <MemberStatusSection item={item} status={status}>
          {extensionLink}
        </MemberStatusSection>
      )}
      <FormSection id="plugin-details" title={tp("details.title")}>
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
                // a member reads the state; its links lead to where an org admin acts
                v: admin ? (
                  <PluginStatusText status={status} name={displayNameOf(item, locale)} />
                ) : (
                  <Text tone={status.tone}>{status.label}</Text>
                ),
              },
              ...(item.setup !== undefined
                ? [{ k: t("detail.fields.setup"), v: t(`detail.setup.${item.setup}`) }]
                : []),
            ]}
          />
        </Stack>
      </FormSection>
      {admin && <PluginInstallsSection orgId={orgId} itemId={item.id} />}
      <OrgConnectorsSection orgId={orgId} itemId={item.id} admin={admin} />
    </Stack>
  );
}

/**
 * A member's 插件状态: the plugin's state in this org in words (no switch: org admins manage it),
 * a builtin plugin's line, a failed setup, and the link to the extension page (`children`).
 * english-comments-ok: quotes the zh UI label.
 */
function MemberStatusSection({
  item,
  status,
  children,
}: {
  item: OrgCatalogItem;
  status: PluginStatus;
  children: ReactNode;
}) {
  const t = useTranslations("plugins");
  return (
    // no description: the plugin's switch is the org admins' (what switching does is theirs)
    <FormSection id="plugin-status" title={t("bundle.title")}>
      <Stack gap={12}>
        <Text tone={status.tone}>{status.label}</Text>
        {item.builtin && (
          <Text variant="prose" tone="muted">
            {t("bundle.locked")}
          </Text>
        )}
        {item.setup === "install_failed" && (
          <Text variant="prose" tone="fail" icon="circle-x">
            {t("bundle.setupFailed")}
          </Text>
        )}
        <Text variant="prose" tone="muted">
          {t("bundle.memberReadOnly")}
        </Text>
        {children}
      </Stack>
    </FormSection>
  );
}

/**
 * 权限 (org admins; spec §1, §4): what the extension of the version the org runs declares, read-only
 * (the org's extension view; a member's projection has none), where it runs and the version the
 * platform approved (its full-access disclosure). A plugin without an extension says so; one whose
 * extension is not on the deployment has no running version to show.
 * english-comments-ok: quotes the zh UI label.
 */
function OrgPackagePermissions({
  detail,
  extension,
  loaded,
}: {
  detail: OrgCatalogDetail;
  extension: OrgExtension | undefined;
  /** The org's extensions answered. */
  loaded: boolean;
}) {
  const t = useTranslations("packagePermissions");
  if (detail.extension === null) {
    return (
      <PackagePermissions
        audience="org"
        version={detail.item.latestVersion}
        declared={null}
        realms={[]}
      />
    );
  }
  if (extension === undefined) {
    return loaded ? (
      <FormSection id="package-permissions" title={t("declared.title")}>
        <Text tone="muted">{t("declared.noVersion")}</Text>
      </FormSection>
    ) : (
      <FormSection id="package-permissions" title={t("declared.title")} loading={{ fields: 3 }}>
        {null}
      </FormSection>
    );
  }
  const declared = declaredOfView(extension.permissions).filter(
    ({ category }) => category !== "silentTools",
  );
  const disclosure = detail.fullAccessDisclosure ?? null;
  return (
    <>
      <PackagePermissions
        audience="org"
        version={extension.version}
        toolDefaults={new Map(Object.entries(extension.toolDefaults ?? {}))}
        declared={declared}
        realms={realmsOfDisclosure(disclosure, declared)}
      />
      {disclosure !== null && <PlatformApproval disclosure={disclosure} />}
    </>
  );
}

/**
 * The approval the platform gave (its full-access disclosure): the version, who approved it and
 * when, and why it runs with full access; a form section like the tab's others.
 */
function PlatformApproval({ disclosure }: { disclosure: FullAccessDisclosure }) {
  const t = useTranslations("packagePermissions.grants");
  const td = useTranslations("pluginFullAccessDisclosure");
  const version = versionLabel(disclosure.approvedRevision.version);
  return (
    <FormSection id="package-grants" title={t("title")}>
      <Stack gap={12}>
        <Text>{t("orgApproved", { version })}</Text>
        <KeyValue
          keyWidth="12ch"
          rows={[
            { k: td("revision"), v: version },
            { k: td("approvedBy"), v: td(`authority.${disclosure.approverAuthority}`) },
            { k: td("approvedAt"), v: <DateTime value={disclosure.approvedAt} /> },
          ]}
        />
        {disclosure.reasons.map((reason) => (
          <Text key={reason} variant="prose" tone="muted">
            {td(`reason.${reason}`)}
          </Text>
        ))}
      </Stack>
    </FormSection>
  );
}

/**
 * 版本 (the org's own upload, org admins): the versions the org uploaded, newest first as the kernel
 * lists them, the latest and the one this org runs marked. A new version is uploaded from the
 * plugin list. english-comments-ok: quotes the zh UI label.
 */
function OwnVersions({ item }: { item: OrgCatalogItem }) {
  const t = useTranslations("plugins.versions");
  const installed = item.installed?.version ?? null;
  return (
    <ContentSection title={t("title")} count={item.versions.length} description={t("description")}>
      <ItemList
        label={t("title")}
        rows={item.versions.map((v) => ({
          id: v,
          title: versionLabel(v),
          ...(v === installed
            ? { status: { label: t("installed"), tone: "accent" as const } }
            : v === item.latestVersion
              ? { status: { label: t("latest") } }
              : {}),
        }))}
      />
    </ContentSection>
  );
}

/**
 * An org admin's 插件状态: the plugin's own switch (the bundle: switching it on installs the plugin
 * in the org, through the review page when it asks for one; off opens the uninstall preview), its
 * state lines (built in and locked, setup failed, a pending request, not offered with Request),
 * the link to the extension page (`children`) and, for the org's own upload, the Shareable switch.
 * english-comments-ok: quotes the zh UI label.
 */
function BundleSection({
  orgId,
  item,
  children,
}: {
  orgId: string;
  item: OrgCatalogItem;
  children: ReactNode;
}) {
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
        {children}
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
function OrgComponentsSection({
  orgId,
  itemId,
  admin,
}: {
  orgId: string;
  itemId: string;
  admin: boolean;
}) {
  const t = useTranslations("orgComponents");
  const q = orgComponentsQuery(orgId, { itemId });
  const read = useQuery({ ...q, retryOnMount: retryOnMountOf(q.queryKey) });
  if (read.data === undefined) {
    return read.error === null ? null : <Text tone="muted">{t("unavailable")}</Text>;
  }
  return (
    <ComponentSection title={t("inOrg")} count={read.data.components.length} empty={t("noneInOrg")}>
      <ComponentSwitchList orgId={orgId} admin={admin} components={read.data.components} />
    </ComponentSection>
  );
}

/**
 * The latest version's contents (the shared contents view, detail stage, org audience): the
 * extension, skills, agent templates, connector templates and dependencies. The descriptions of
 * the skills and agent templates come from the org's components, the extension's name, what it
 * provides and whether it needs config from the org's extensions (read by members too). The
 * extension row says its state in the org and links to its page (the one it ships or one several
 * plugins ship); an extension the org's list does not have (not on the deployment) has no page.
 */
function OrgContents({
  orgId,
  detail,
  extension,
  admin,
}: {
  orgId: string;
  detail: OrgCatalogDetail;
  extension: OrgExtension | undefined;
  admin: boolean;
}) {
  const locale = useLocale();
  const cq = orgComponentsQuery(orgId, { itemId: detail.item.id });
  const components = useQuery({ ...cq, retryOnMount: retryOnMountOf(cq.queryKey) });
  // the state words only (a member's say who configures it)
  const { rows } = useOrgExtensionActions({
    orgId,
    canEdit: admin,
    extensions: extension === undefined ? [] : [extension],
    onOpen: () => {},
  });
  const state = rows[0]?.state;
  const model = fromOrgDetail(detail, components.data?.components ?? [], extension, locale, {
    extension: (e) =>
      e === undefined ? null : (
        <ExtensionRowLink
          href={extensionHref(e)}
          {...(state !== undefined && { state: state.label, tone: state.tone })}
        />
      ),
  });
  return <PluginContents model={model} audience="org" stage="detail" />;
}

/**
 * This organization's connectors: the connectors made from this plugin's connector templates
 * (matched by `platformTemplateId` to the template's platform component), each with its state and
 * a link to its page. A connector that needs each person's own credential shows the viewer's own
 * connection (connected or not, from its detail as the connectors page reads it); a member not
 * yet connected gets Connect, a link to the connector's page. Org admins also get a Create button on a
 * template with no connector (the connectors page's create-from-template action: the switch-on,
 * which makes it as an install would). A flush `FormSection` of the overview; nothing to show: the
 * section is left out.
 */
function OrgConnectorsSection({
  orgId,
  itemId,
  admin,
}: {
  orgId: string;
  itemId: string;
  admin: boolean;
}) {
  const t = useTranslations("catalog.org.detail.connectors");
  const tco = useTranslations("connectors");
  const tn = useTranslations("connections");
  const locale = useLocale();
  const cq = orgComponentsQuery(orgId, { itemId });
  const components = useQuery({ ...cq, retryOnMount: retryOnMountOf(cq.queryKey) });
  const lq = connectorsQuery(orgId);
  const connectors = useQuery({ ...lq, retryOnMount: retryOnMountOf(lq.queryKey) });
  const { actionsOf, createConnectorOf, dialog, error } = useComponentSwitch({ orgId, admin });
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
    <FormSection id="plugin-connectors" title={t("title")} flush>
      {error !== undefined && <FormError message={error.message} extra={error.extra} />}
      <ItemList label={t("title")} inset="flush" rows={rows} />
      {dialog}
    </FormSection>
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
