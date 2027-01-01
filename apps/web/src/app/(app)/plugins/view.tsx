"use client";

import { ListPage, ObjectCard, versionLabel } from "@capybara-hq/design";
import { useQuery } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { useEffect, useState } from "react";
import { ErrorFrame } from "../../../components/ErrorFrame";
import { NoAccess } from "../../../components/NoAccess";
import { OrgPluginUploadDialog } from "../../../components/OrgPluginUploadDialog";
import { useOrgCapabilityNav } from "../../../components/org-capabilities/navigation";
import { useComponentsLabel } from "../../../components/PluginsHead";
import { restoreFilterFocus } from "../../../components/paged-table";
import { usePluginStatus } from "../../../components/plugins/PluginStatus";
import { navLevelOf } from "../../../components/shell/nav";
import { usePagePath, usePathWord } from "../../../components/shell/path";
import { useRouter } from "../../../i18n/navigation";
import { descriptionOf, displayNameOf, type OrgCatalogItem, ownedBy } from "../../../lib/catalog";
import { matchesSearch } from "../../../lib/extension-capabilities";
import type { OrgExtension } from "../../../lib/extensions";
import { useHashItem } from "../../../lib/hash-item";
import { canonicalItemOf, extensionHref } from "../../../lib/plugin-surface";
import { orgCatalogQuery } from "../../../lib/query/catalog";
import { orgExtensionsQuery } from "../../../lib/query/channels";
import { retryOnMountOf } from "../../../lib/query/client";
import { usePageQuery } from "../../../lib/query/page-query";
import { useWorkspace } from "../../../lib/query/workspace";
import type { Me } from "../../../lib/session";
import NotFound from "../not-found";

/** The org's package inventory, with read-only access for members. */
export default function PluginsView({ staging }: { staging: string | null }) {
  // members read the list (workspace nav spec §4.2); management stays the org admins'
  const ws = useWorkspace({ min: "member", setup: "step" });
  if (ws.kind === "pending" || ws.kind === "noOrg") return null;
  if (ws.kind === "noAccess") return <NoAccess need={ws.need} />;
  return <Plugins orgId={ws.orgId} me={ws.me} staging={staging} />;
}

function Plugins({ orgId, me, staging }: { orgId: string; me: Me; staging: string | null }) {
  const scope = usePagePath("org");
  const pw = usePathWord("org");
  const t = useTranslations("plugins");
  const manage = navLevelOf(me) === "admin";
  const personalize = useOrgCapabilityNav();
  const sectionNav = { nav: personalize, active: "plugins" };
  const [search, setSearch] = useState("");
  const [uploading, setUploading] = useState(staging !== null);
  const list = usePageQuery(orgCatalogQuery(orgId));
  const eq = orgExtensionsQuery(orgId);
  const extensions = useQuery({ ...eq, retryOnMount: retryOnMountOf(eq.queryKey) });
  useExtensionHashRedirect(extensions.data?.extensions);
  if (list.kind === "notFound") return <NotFound />;
  if (list.kind === "error") return <ErrorFrame reset={list.retry} />;
  const items = list.kind === "ready" ? list.data.items : [];
  const header = {
    path: [...scope, pw("plugins")],
    title: t("title"),
    description: manage ? t("description") : t("memberDescription"),
    // Upload (spec §14): a .tgz plugin package, or a skill .zip (org admins)
    ...(manage
      ? {
          actions: [
            {
              label: t("upload.action"),
              variant: "primary" as const,
              // configuration: absent on a touch device (design §6.72)
              desktopOnly: true,
              onSelect: () => setUploading(true),
            },
          ],
        }
      : {}),
    search: { label: t("search"), value: search, onChange: setSearch },
  };
  if (list.kind === "loading")
    return <ListPage header={header} sectionNav={sectionNav} variant="cards" loading />;
  const upload = manage && uploading && (
    <OrgPluginUploadDialog
      orgId={orgId}
      me={me}
      {...(staging !== null ? { stagingId: staging } : {})}
      onClose={() => setUploading(false)}
    />
  );
  return (
    <>
      <PluginList
        orgId={orgId}
        header={header}
        sectionNav={sectionNav}
        manage={manage}
        items={items}
        extensions={extensions.data?.extensions}
        search={search}
        clearSearch={() => {
          restoreFilterFocus(t("search"));
          setSearch("");
        }}
      />
      {upload}
    </>
  );
}

/**
 * An old link to an extension (the `#plugin=<name>` of the retired `/extensions` page's Sheet,
 * kept by the redirect) goes on to the extension's page once the extensions are read.
 */
function useExtensionHashRedirect(extensions: readonly OrgExtension[] | undefined) {
  const hash = useHashItem("plugin");
  const router = useRouter();
  const target = hash.id === null ? undefined : extensions?.find((e) => e.plugin === hash.id);
  const href = target === undefined ? null : extensionHref(target);
  useEffect(() => {
    if (href !== null) router.replace(href);
  }, [href, router]);
}

function PluginList({
  orgId,
  header,
  sectionNav,
  manage,
  items,
  extensions,
  search,
  clearSearch,
}: {
  orgId: string;
  header: Parameters<typeof ListPage>[0]["header"];
  sectionNav: NonNullable<Parameters<typeof ListPage>[0]["sectionNav"]>;
  /** Whether the viewer can open package management links. */
  manage: boolean;
  items: OrgCatalogItem[];
  extensions: OrgExtension[] | undefined;
  search: string;
  clearSearch(): void;
}) {
  const t = useTranslations("plugins");
  const locale = useLocale();
  const componentsLabel = useComponentsLabel();
  const query = search.trim();
  const availability = (i: OrgCatalogItem) => {
    if (ownedBy(i, orgId)) return t("availability.ownUpload");
    return i.scope === "all" ? t("availability.all") : t("availability.choice");
  };
  const statusOf = usePluginStatus();
  // The plugin's own extension (the one it ships as its canonical source), by item
  const own = new Map(
    (extensions ?? []).flatMap((e) => {
      const item = canonicalItemOf(e);
      return item === null ? [] : [[item, e] as const];
    }),
  );
  const status = (i: OrgCatalogItem) => statusOf(i, own.get(i.id));
  // What needs the org admin first (a failed setup, needs configuration, an extension turned off),
  // then the rest in the kernel's order
  const shown = items
    .filter((i) => matchesSearch(query, displayNameOf(i, locale), i.name))
    .map((i, at) => ({ i, at, rank: status(i).rank === 0 ? 0 : 1 }))
    .sort((a, b) => a.rank - b.rank || a.at - b.at)
    .map((r) => r.i);
  /**
   * The card's one action for an org admin (#1766): where a status that needs them is fixed, else
   * Enable for a plugin offered to the org and still off (the retired Imported tab's action).
   */
  const primaryOf = (i: OrgCatalogItem, href: string) => {
    if (!manage) return undefined;
    const s = status(i);
    if (s.href !== undefined) return { label: t("action.fix"), href: s.href, desktopOnly: true };
    return i.state === "off" && i.switchable && i.request === null
      ? { label: t("action.enable"), href: `${href}/enable`, desktopOnly: true }
      : undefined;
  };
  let emptyProps: Partial<Pick<Parameters<typeof ListPage>[0], "empty">> = {};
  if (items.length === 0) {
    emptyProps = { empty: { text: t("empty") } };
  } else if (shown.length === 0) {
    emptyProps = {
      empty: {
        text: t("noResults", { query }),
        action: { label: t("clearSearch"), variant: "default", onSelect: clearSearch },
      },
    };
  }
  return (
    <ListPage
      header={header}
      sectionNav={sectionNav}
      variant="cards"
      listLabel={t("title")}
      {...emptyProps}
    >
      {shown.map((i) => {
        const name = displayNameOf(i, locale);
        // a member opens it too: the plugin page is read-only for members (spec §1 "Members")
        const href = `/plugins/${encodeURIComponent(i.id)}`;
        const upgrade = i.installed?.upgradeAvailable ?? null;
        const s = status(i);
        const primary = primaryOf(i, href);
        return (
          <ObjectCard
            key={i.id}
            title={name}
            href={href}
            avatar={{ image: i.icon ?? null }}
            description={descriptionOf(i, locale)}
            meta={[
              // a builtin plugin's state already reads built in
              ...(i.builtin ? [] : [availability(i)]),
              componentsLabel(i.componentCounts),
              ...(upgrade !== null
                ? [
                    {
                      label: t("chips.upgrade", { version: versionLabel(upgrade) }),
                      tone: "warn" as const,
                    },
                  ]
                : []),
            ].filter((part) => part !== "")}
            state={{ label: s.label, tone: s.tone }}
            {...(primary !== undefined ? { primary } : {})}
          />
        );
      })}
    </ListPage>
  );
}
