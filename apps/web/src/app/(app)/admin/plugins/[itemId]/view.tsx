"use client";

import {
  Badge,
  Callout,
  DetailPage,
  ObjectMark,
  Stack,
  Text,
  TextLink,
  useToast,
  versionLabel,
} from "@capybara-hq/design";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { useEffect, useState } from "react";
import { useApplyAppearance } from "../../../../../components/ApplyAppearance";
import { ScopeBadge, useSourceLabel } from "../../../../../components/CatalogParts";
import { ErrorFrame } from "../../../../../components/ErrorFrame";
import { NoAccess } from "../../../../../components/NoAccess";
import { PlatformUpdateDialog } from "../../../../../components/PlatformUpdateDialog";
import {
  PluginDisableDialog,
  PluginScopeDialog,
} from "../../../../../components/PluginScopeDialog";
import {
  manifestCount,
  platformVersionOf,
} from "../../../../../components/plugin-contents/from-manifest";
import { PlatformPackagePermissions } from "../../../../../components/plugins/PackagePermissions";
import { usePagePath, usePathWord } from "../../../../../components/shell/path";
import { useRouter } from "../../../../../i18n/navigation";
import type { AdminExtension } from "../../../../../lib/admin-extensions";
import {
  adminIconUrl,
  type CatalogItem,
  type CatalogItemDetail,
  type CatalogItemVersion,
  compareSemver,
  descriptionOf,
  displayNameOf,
  importMarketplaceEntry,
  importPageHref,
  ownerOrgOf,
  setDisabled,
  shareGated,
} from "../../../../../lib/catalog";
import { extensionLabel, labelLocale } from "../../../../../lib/extension-label";
import { lockWhileRunning } from "../../../../../lib/header-actions";
import {
  ADMIN_PLUGIN_TABS,
  type AdminPluginTab,
  adminExtensionHref,
  parseAdminPluginTab,
  retiredTabTarget,
} from "../../../../../lib/plugin-surface";
import {
  adminExtensionsQuery,
  catalogItemQuery,
  catalogItemsQuery,
  marketplacesQuery,
  stagedImportQuery,
} from "../../../../../lib/query/admin";
import { pluginScopeChangeKeys } from "../../../../../lib/query/catalog";
import { retryOnMountOf } from "../../../../../lib/query/client";
import { useAppMutation } from "../../../../../lib/query/mutation";
import { usePageQuery } from "../../../../../lib/query/page-query";
import { useAdmin } from "../../../../../lib/query/workspace";
import { useUrlTab } from "../../../../../lib/url-tab";
import { useErrorMessage } from "../../../../../lib/use-error-message";
import NotFound from "../../../not-found";
import { DeletePluginConfirm } from "./DeletePluginConfirm";
import { ComponentsTab, OrgsTab, Versions } from "./DetailTabs";
import { PackageFacts } from "./PackageFacts";

const TABS = ADMIN_PLUGIN_TABS;
type Tab = AdminPluginTab;

/**
 * `/admin/plugins/[itemId]`: one plugin (super admins, DetailPage; spec §9). Head: the name, the
 * platform's version, the built-in / Claude Code chips and the scope; actions for scope (the scope
 * dialog with its impact preview), disable (with the same preview) or enable, and one update-to
 * action (maintainer decision 2026-11-13): to the newest version its marketplace has when that is
 * newer than every imported one (stages it and opens the one wizard at
 * `/admin/plugins/import?staging=<id>`: the import review, then the update preview, confirmed
 * together), else to the newest imported version newer than the platform's (the platform update
 * preview dialog, spec §7.1). The Versions tab's row menu moves the platform to any other imported
 * version (update / rollback, the same dialog). A built-in plugin has neither scope nor disable.
 * An org's upload (phase 3) names its owner org, takes no update or version moves (its org uploads
 * its versions), only narrows when its org does not share it, and takes no scope change while its
 * first version waits. Tabs (plugin package and extension spec §1): Components (the plugin
 * contents view of the platform version: its extension, linking to the extension's own page,
 * skills, connector templates, agent templates and themes, each with its scope, its dependencies,
 * and the translation report), Permissions (where the platform version runs, its declared
 * permissions and each revision's grant), Versions (each version's source, origin and import time)
 * and Scope (the scope and the orgs it names, or how many turned it on). The expandable
 * description sits in the header. The centred column starts with the package facts (package,
 * source, publisher, owner, scope, orgs using it, updated, the license, whose full text opens a
 * Dialog) as a KeyValue, then the tab; Delete is the head's overflow menu item. Apply this
 * plugin's appearance (a plugin with a suggested appearance, client extensions spec §6.5) previews
 * the platform changes in a confirm dialog, then applies them. From the query cache (the layout
 * prefetched the reads on a first load): the item (a 404 is the not-found state); the marketplaces,
 * the catalog and the orgs are sections.
 */
export default function PluginDetailGate({
  itemId,
  tab = "components",
  retiredTab = false,
}: {
  itemId: string;
  tab?: AdminPluginTab;
  /** The URL asked for the retired extension tab (`?tab=extension`): go on to the extension page. */
  retiredTab?: boolean;
}) {
  const gate = useAdmin();
  if (gate.kind === "pending") return null;
  if (gate.kind === "noAccess") return <NoAccess need={gate.need} />;
  return (
    <PluginDetailRead
      itemId={itemId}
      orgId={gate.me.currentOrgId}
      initialTab={tab}
      retiredTab={retiredTab}
    />
  );
}

function PluginDetailRead({
  itemId,
  orgId,
  initialTab,
  retiredTab,
}: {
  itemId: string;
  orgId: string | null;
  initialTab: Tab;
  retiredTab: boolean;
}) {
  const scope = usePagePath("admin");
  const pw = usePathWord("admin");
  const t = useTranslations("catalog.admin.detail");
  const read = usePageQuery(catalogItemQuery(itemId));
  if (read.kind === "notFound") return <NotFound />;
  if (read.kind === "error") return <ErrorFrame reset={read.retry} />;
  if (read.kind === "loading") {
    return (
      <DetailPage
        header={{
          path: [...scope, pw("plugins", "/admin/plugins"), { label: itemId }],
          title: "",
        }}
        tabs={{
          label: t("tabsLabel"),
          items: TABS.map((x) => ({ id: x, label: t(`tabs.${x}`) })),
          value: initialTab,
          onChange: () => {},
        }}
        // The facts (a KeyValue of eight), then the contents' sections
        loading={{
          facts: { rows: 8, columns: 2 },
          content: [{ kind: "list" }, { kind: "list" }],
        }}
      />
    );
  }
  return (
    <PluginDetail
      detail={read.data}
      orgId={orgId}
      initialTab={initialTab}
      retiredTab={retiredTab}
    />
  );
}

function buildPluginHeadActions(params: {
  item: CatalogItem;
  deleted: boolean;
  suggests: boolean;
  movable: boolean;
  fetchable: { sourceId: string; version: string } | null;
  updateTo: string | null;
  enabling: boolean;
  staging: boolean;
  appearancePreviewing: boolean;
  t: ReturnType<typeof useTranslations<"catalog.admin">>;
  tcm: ReturnType<typeof useTranslations<"common">>;
  onOpenScope: () => void;
  onEnable: () => void;
  onOpenDisable: () => void;
  onPreviewAppearance: () => void;
  onStageFetchable: (v: { sourceId: string; version: string }) => void;
  onMoveTo: (version: string) => void;
  onOpenDelete: () => void;
}) {
  const { item, deleted, suggests, movable, fetchable, updateTo, t, tcm } = params;
  const actions: Array<
    | {
        label: string;
        variant: "default" | "primary";
        loading?: boolean;
        onSelect: () => void;
      }
    | {
        label: string;
        menu: Array<{ label: string; danger: true; onSelect: () => void }>;
      }
  > = [];

  if (!item.builtin && !deleted) {
    actions.push({
      label: t("detail.actions.scope"),
      variant: "default",
      onSelect: params.onOpenScope,
    });
    if (item.disabled) {
      actions.push({
        label: t("detail.actions.enable"),
        variant: "default",
        loading: params.enabling,
        onSelect: params.onEnable,
      });
    } else {
      actions.push({
        label: t("detail.actions.disable"),
        variant: "default",
        onSelect: params.onOpenDisable,
      });
    }
  }
  if (suggests) {
    actions.push({
      label: t("detail.actions.applyAppearance"),
      variant: "default",
      loading: params.appearancePreviewing,
      onSelect: params.onPreviewAppearance,
    });
  }
  // One update action: the marketplace's newer version through the one wizard, else an imported one
  if (fetchable !== null && movable) {
    actions.push({
      label: t("detail.actions.update", { version: versionLabel(fetchable.version) }),
      variant: "primary",
      loading: params.staging,
      onSelect: () => params.onStageFetchable(fetchable),
    });
  } else if (updateTo !== null && movable) {
    actions.push({
      label: t("detail.actions.update", { version: versionLabel(updateTo) }),
      variant: "primary",
      onSelect: () => params.onMoveTo(updateTo),
    });
  }
  // Delete (a deletable plugin): the head's overflow menu, a destructive item (spec §6.7)
  if (!deleted && !item.builtin) {
    actions.push({
      label: tcm("moreActions"),
      menu: [{ label: t("detail.delete"), danger: true, onSelect: params.onOpenDelete }],
    });
  }
  return actions;
}

function renderPluginNotice(notes: string[]) {
  if (notes.length === 0) return {};
  return {
    notice: (
      <Callout tone="warn">
        {notes.length === 1 ? (
          notes[0]
        ) : (
          <Stack gap={4}>
            {notes.map((n) => (
              <span key={n}>{n}</span>
            ))}
          </Stack>
        )}
      </Callout>
    ),
  };
}

function PluginTabPanel({
  tab,
  detail,
  catalog,
  own,
  shared,
  platformRelease,
  platformVersion,
  movable,
  onMoveTo,
}: {
  tab: Tab;
  detail: CatalogItemDetail;
  catalog: CatalogItem[] | null;
  own: AdminExtension | undefined;
  shared: AdminExtension | undefined;
  platformRelease: CatalogItemVersion | undefined;
  platformVersion: string;
  movable: boolean;
  onMoveTo: (version: string) => void;
}) {
  const t = useTranslations("catalog.admin");
  const locale = useLocale();
  switch (tab) {
    case "components":
      return (
        <>
          {shared !== undefined && (
            <Text variant="prose" tone="muted">
              {t("detail.sharedExtension", {
                name: extensionLabel(shared, labelLocale(locale)),
              })}{" "}
              <TextLink href={adminExtensionHref({ name: shared.name })}>
                {t("detail.openSharedExtension")}
              </TextLink>
            </Text>
          )}
          <ComponentsTab detail={detail} catalog={catalog} extension={own ?? shared} />
        </>
      );
    case "permissions":
      return <PlatformPackagePermissions release={platformRelease} extension={own ?? shared} />;
    case "scope":
      return <OrgsTab item={detail.item} />;
    default:
      return (
        <Versions
          versions={detail.versions}
          platformVersion={platformVersion}
          {...(movable ? { onMove: onMoveTo } : {})}
        />
      );
  }
}

function resolvePluginExtensions(
  extensions: AdminExtension[] | undefined,
  itemId: string,
): { own: AdminExtension | undefined; shared: AdminExtension | undefined } {
  const own = extensions?.find((e) => e.canonicalItemId === itemId);
  if (own !== undefined) return { own, shared: undefined };
  const shared = extensions?.find(
    (e) => (e.canonicalItemId ?? null) === null && (e.sourceItemIds ?? []).includes(itemId),
  );
  return { own: undefined, shared };
}

function resolvePluginUpdateState(detail: CatalogItemDetail) {
  const item = detail.item;
  const platformVersion = item.platformVersion ?? item.latestVersion;
  // The highest imported version newer than the platform's: the platform update (a version that
  // does not compare as semver is never offered).
  const updateTo =
    item.versions
      .filter((v) => (compareSemver(v, platformVersion) ?? 0) > 0)
      .sort((a, b) => compareSemver(b, a) ?? 0)[0] ?? null;
  const latest = detail.versions.find((v) => v.version === item.latestVersion);
  const platformRelease = detail.versions.find((v) => v.version === platformVersion) ?? latest;
  const fetchable =
    item.newerInMarketplace &&
    item.marketplaceId !== null &&
    item.latestMarketplaceVersion !== null &&
    (updateTo === null || (compareSemver(item.latestMarketplaceVersion, updateTo) ?? 0) > 0)
      ? { sourceId: item.marketplaceId, version: item.latestMarketplaceVersion }
      : null;
  return { platformVersion, updateTo, latest, platformRelease, fetchable };
}

function collectPluginNotes(
  item: CatalogItem,
  deleted: boolean,
  t: ReturnType<typeof useTranslations<"catalog.admin">>,
  td: ReturnType<typeof useTranslations<"catalog">>,
): string[] {
  const notes: string[] = [];
  if (shareGated(item)) notes.push(t("detail.notShareableNote"));
  if (item.disabled) notes.push(t("detail.disabledNote"));
  if (item.contentChanged) notes.push(t("detail.contentChanged"));
  if (deleted) notes.push(td("admin.detail.deleted"));
  return notes;
}

function PluginDetail({
  detail,
  orgId,
  initialTab,
  retiredTab,
}: {
  detail: CatalogItemDetail;
  orgId: string | null;
  initialTab: Tab;
  retiredTab: boolean;
}) {
  const scope = usePagePath("admin");
  const pw = usePathWord("admin");
  const t = useTranslations("catalog.admin");
  const td = useTranslations("catalog");
  const locale = useLocale();
  const toast = useToast();
  const router = useRouter();
  const qc = useQueryClient();
  const errorMessage = useErrorMessage();
  const tcm = useTranslations("common");
  // Sections: no data while they load or when they failed (not read again on mount).
  const mq = marketplacesQuery();
  const marketplaces = useQuery({ ...mq, retryOnMount: retryOnMountOf(mq.queryKey) }).data?.items;
  const cq = catalogItemsQuery();
  const catalog =
    useQuery({ ...cq, retryOnMount: retryOnMountOf(cq.queryKey) }).data?.items ?? null;
  const sourceLabel = useSourceLabel(marketplaces ?? []);
  const [tab, setTab] = useUrlTab<Tab>(initialTab, parseAdminPluginTab, "components");
  // The deployment's extensions: the one this plugin ships (its canonical source) and one it
  // shares with other plugins; each is configured on its own page.
  const xq = adminExtensionsQuery();
  const extensions = useQuery({ ...xq, retryOnMount: retryOnMountOf(xq.queryKey) });
  const { own, shared } = resolvePluginExtensions(extensions.data?.extensions, detail.item.id);
  // An old `?tab=extension` link goes on to the extension page, its query and hash kept; the
  // components wait for the extensions instead of painting first.
  const forward = retiredTab ? (own ?? shared) : undefined;
  const waiting = retiredTab && extensions.data === undefined && !extensions.isError;
  useEffect(() => {
    if (forward === undefined) return;
    router.replace(
      retiredTabTarget(adminExtensionHref(forward), window.location.search, window.location.hash),
    );
  }, [forward, router]);
  const [dialog, setDialog] = useState<"scope" | "disable" | null>(null);
  /** The version the platform update dialog moves to (update action, or a Versions row's move). */
  const [moveTo, setMoveTo] = useState<string | null>(null);
  const [confirm, setConfirm] = useState(false);

  const item = detail.item;
  const { platformVersion, updateTo, latest, platformRelease, fetchable } =
    resolvePluginUpdateState(detail);
  const name = displayNameOf(item, locale);
  const extName = latest?.manifest.extension?.manifest?.name ?? null;
  const claudeCode = latest?.sourceFormat === "claude-code";
  const deleted = item.deletedAt !== null;

  const enable = useAppMutation({
    fn: () => setDisabled(item.id, { disabled: false }),
    invalidates: () => pluginScopeChangeKeys(orgId),
  });
  // Stages the newer marketplace version: the answer is the staged import the review page reads.
  const stage = useAppMutation({
    fn: (v: { sourceId: string; version: string }) =>
      importMarketplaceEntry({ sourceId: v.sourceId, name: item.name }, v.version),
    invalidates: () => [],
    onSuccess: (p) => qc.setQueryData(stagedImportQuery(p.stagingId).queryKey, p),
  });
  const run = async (f: () => Promise<void>) => {
    try {
      await f();
    } catch (e) {
      toast.error(errorMessage(e));
    }
  };

  // Apply this plugin's appearance (client extensions spec §6.5): only when suggested and active.
  const appearance = useApplyAppearance(
    { kind: "platform", itemId: item.id },
    name,
    platformRelease?.client != null,
  );
  const suggests = detail.suggestedAppearance != null && !deleted && !item.disabled;
  const owner = ownerOrgOf(item);
  // The platform moves between versions (update action, a Versions row's move): a live, enabled platform plugin.
  const movable = owner === null && !deleted && !item.disabled;
  const headActions = buildPluginHeadActions({
    item,
    deleted,
    suggests,
    movable,
    fetchable,
    updateTo,
    enabling: enable.isPending,
    staging: stage.isPending,
    appearancePreviewing: appearance.previewing,
    t,
    tcm,
    onOpenScope: () => setDialog("scope"),
    onEnable: () =>
      void run(async () => {
        await enable.mutateAsync(undefined);
        toast.success(t("detail.enabledToast", { name }));
      }),
    onOpenDisable: () => setDialog("disable"),
    onPreviewAppearance: appearance.preview,
    onStageFetchable: (v) =>
      void run(async () => {
        const p = await stage.mutateAsync(v);
        router.push(importPageHref(p.stagingId));
      }),
    onMoveTo: setMoveTo,
    onOpenDelete: () => setConfirm(true),
  });

  const description = descriptionOf(item, locale);
  const notes = collectPluginNotes(item, deleted, t, td);
  const redirecting = waiting || forward !== undefined;

  return (
    <>
      <DetailPage
        header={{
          path: [...scope, pw("plugins", "/admin/plugins"), { label: name }],
          avatar: (
            <ObjectMark
              size={40}
              text={name}
              image={detail.hasIcon ? adminIconUrl(item.id) : null}
            />
          ),
          title: name,
          description,
          count: versionLabel(platformVersion),
          status: (
            <Stack direction="row" gap={8} align="center" wrap>
              {item.builtin && <Badge>{t("chips.builtin")}</Badge>}
              {owner !== null && <Badge wrap>{t("chips.owner", { org: owner.name })}</Badge>}
              {claudeCode && <Badge>{t("chips.claudeCode")}</Badge>}
              <ScopeBadge item={item} />
            </Stack>
          ),
          actions: lockWhileRunning(headActions),
          ...renderPluginNotice(notes),
        }}
        {...(redirecting
          ? {}
          : {
              facts: (
                <PackageFacts
                  item={item}
                  latest={latest}
                  release={platformRelease}
                  source={sourceLabel(item)}
                />
              ),
            })}
        tabs={{
          label: t("detail.tabsLabel"),
          items: TABS.map((x) => ({
            id: x,
            label: t(`detail.tabs.${x}`),
            ...(x === "components" && latest !== undefined
              ? { count: manifestCount(platformVersionOf(detail)?.manifest ?? latest.manifest) }
              : {}),
          })),
          value: tab,
          onChange: (x) => setTab(parseAdminPluginTab(x)),
        }}
        {...(redirecting
          ? { loading: { content: [{ kind: "list" as const }, { kind: "list" as const }] } }
          : {})}
      >
        <Stack gap={16}>
          <PluginTabPanel
            tab={tab}
            detail={detail}
            catalog={catalog}
            own={own}
            shared={shared}
            platformRelease={platformRelease}
            platformVersion={platformVersion}
            movable={movable}
            onMoveTo={setMoveTo}
          />
        </Stack>
      </DetailPage>
      {appearance.dialog}
      {dialog === "scope" && (
        <PluginScopeDialog item={item} orgId={orgId} onClose={() => setDialog(null)} />
      )}
      {dialog === "disable" && (
        <PluginDisableDialog item={item} orgId={orgId} onClose={() => setDialog(null)} />
      )}
      {moveTo !== null && (
        <PlatformUpdateDialog
          item={item}
          version={moveTo}
          orgId={orgId}
          onClose={() => setMoveTo(null)}
        />
      )}
      <DeletePluginConfirm
        open={confirm}
        onOpenChange={setConfirm}
        item={item}
        orgId={orgId}
        extName={extName}
        deleted={deleted}
      />
    </>
  );
}
