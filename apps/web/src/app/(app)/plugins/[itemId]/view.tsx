"use client";

import { Badge, DetailPage, ObjectMark, versionLabel } from "@capybara-hq/design";
import { useQuery } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { type ReactNode, useEffect, useState } from "react";
import { ErrorFrame } from "../../../../components/ErrorFrame";
import { NoAccess } from "../../../../components/NoAccess";
import { OwnedItemDeleteDialog } from "../../../../components/OwnedItemDeleteDialog";
import { usePagePath, usePathWord } from "../../../../components/shell/path";
import { useRouter } from "../../../../i18n/navigation";
import {
  descriptionOf,
  displayNameOf,
  type OrgCatalogDetail,
  orgIconUrl,
  ownedBy,
} from "../../../../lib/catalog";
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
import { usePageQuery } from "../../../../lib/query/page-query";
import { useWorkspace } from "../../../../lib/query/workspace";
import { useUrlTab } from "../../../../lib/url-tab";
import NotFound from "../../not-found";
import { OrgContents, OrgPackagePermissions, OwnVersions } from "./DetailTabs";
import { Overview } from "./OverviewTab";

/**
 * `/plugins/[itemId]`: a plugin package of the org's Plugins surface (plugin package and extension
 * spec §1): the nameplate, then the tabs Overview, Components, Permissions (org admins), and
 * Versions (the org's own upload, org admins). Overview is all `FormSection`s: plugin status (an
 * org admin's plugin switch: turning it on goes through the review page when the plugin brings an
 * extension or connector templates, off opens the uninstall preview, a builtin plugin's switch is
 * disabled with why, a plugin not offered asks for access; the org's own upload's Shareable
 * switch; a member reads the state) with the link to the extension page, details, this org's
 * installs (org admins) and the connectors made from its templates. Components holds the plugin's
 * components in the org and the latest version's contents, whose extension row links to the
 * extension page (one several plugins ship too). Permissions shows what the extension declares and
 * the approval the platform gave; Versions shows the versions the org uploaded. Its extension is
 * configured on its own page; an old `?tab=extension` link goes on there, its query and hash kept.
 * Members read the overview and the components with no switch and no admin-only read; guests get
 * the no-access state. From the query cache (the layout prefetched it on a first load); a missing
 * item is the not-found state.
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
      // The org role alone, as the kernel's org guard decides (no super admin bypass)
      admin={roleAtLeast(ws.role, "admin")}
      initialTab={tab}
      retiredTab={retiredTab}
    />
  );
}

/** The overview's loading shape: the status section, the facts, then the sections. */
const OVERVIEW_SHAPE = [
  { kind: "card" as const, card: { field: { control: "switch" as const } } },
  { kind: "key-value" as const, rows: 2 },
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

function renderActiveTab({
  pending,
  active,
  orgId,
  detail,
  ext,
  extensionsLoaded,
  admin,
  canonical,
  linked,
}: {
  pending: boolean;
  active: PluginDetailTab;
  orgId: string;
  detail: OrgCatalogDetail;
  ext: OrgExtension | undefined;
  extensionsLoaded: boolean;
  admin: boolean;
  canonical: boolean;
  linked: OrgExtension | undefined;
}): ReactNode {
  if (pending) return null;
  switch (active) {
    case "components":
      return <OrgContents orgId={orgId} detail={detail} extension={ext} admin={admin} />;
    case "permissions":
      return <OrgPackagePermissions detail={detail} extension={ext} loaded={extensionsLoaded} />;
    case "versions":
      return <OwnVersions item={detail.item} />;
    default:
      return (
        <Overview
          orgId={orgId}
          detail={detail}
          admin={admin}
          own={canonical ? ext : undefined}
          linked={linked}
        />
      );
  }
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
  // Its extension as the org sees it: the one it ships, or one several plugins ship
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
        description: descriptionOf(item, locale),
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
      {renderActiveTab({
        pending,
        active,
        orgId,
        detail,
        ext,
        extensionsLoaded: extensions.data !== undefined,
        admin,
        canonical,
        linked,
      })}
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
