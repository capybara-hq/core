"use client";

import { useLocale } from "next-intl";
import { type UiCompactForm, type UiContributionItem, uiLocale } from "../lib/ui";
import { useOfferedPlatformPages } from "./extension-ui/ClientComponentBlock";
import { usePlatformPages } from "./extension-ui/ExtensionSlot";

/**
 * The admin console's navigation in its four groups (org usability spec "Platform nav", maintainer
 * decision 2026-12-02): Operations, Access, Functions (the extensions' platform pages follow
 * its core entries) and Settings. Agents and Connectors open their instance lists (maintainer
 * decision 2026-12-04). The `match` prefix keeps each item current on its Templates tab and details.
 */
export const ADMIN_GROUPS = [
  {
    id: "operations",
    pages: [
      { id: "overview", href: "/admin" },
      { id: "inbox", href: "/admin/inbox" },
      { id: "audit", href: "/admin/audit" },
    ],
  },
  {
    id: "access",
    pages: [
      { id: "accounts", href: "/admin/accounts" },
      { id: "orgs", href: "/admin/orgs" },
    ],
  },
  {
    id: "functions",
    pages: [
      { id: "marketplace", href: "/admin/marketplace" },
      { id: "plugins", href: "/admin/plugins" },
      { id: "extensions", href: "/admin/plugins/extensions" },
      {
        id: "agents",
        href: "/admin/agents",
        match: "/admin/agents",
      },
      { id: "skills", href: "/admin/skills" },
      {
        id: "connectors",
        href: "/admin/connectors",
        match: "/admin/connectors",
      },
      { id: "capabilities", href: "/admin/capabilities" },
    ],
  },
  {
    id: "settings",
    pages: [
      { id: "themes", href: "/admin/themes" },
      { id: "push", href: "/admin/push" },
      { id: "storage", href: "/admin/storage" },
      { id: "usage", href: "/admin/usage" },
      { id: "capacity", href: "/admin/capacity" },
      { id: "settings", href: "/admin/settings" },
    ],
  },
] as const;

export type AdminGroupId = (typeof ADMIN_GROUPS)[number]["id"];

type AdminPageOf = (typeof ADMIN_GROUPS)[number]["pages"][number];

/** One page of the admin nav: its id, route and the prefix it stays current under. */
export type AdminPage = { id: AdminPageOf["id"]; href: string; match?: string };

/** Every page of the admin nav, in nav order. */
export const ADMIN_PAGES: readonly AdminPage[] = ADMIN_GROUPS.flatMap(
  (g): readonly AdminPage[] => g.pages,
);

/** The admin console route of a platform page (`platform.page`): `/admin/p/<plugin>/<id>`. */
export const adminPageHref = (plugin: string, id: string) =>
  `/admin/p/${encodeURIComponent(plugin)}/${encodeURIComponent(id)}`;

/** An extension page of the admin console (slot `platform.page`), as a nav item. */
export type AdminExtensionPage = {
  id: string;
  label: string;
  href: string;
  compact: UiCompactForm;
};

/** The nav items of `pages`, labelled by title (with the plugin name when two share a title). */
export function adminExtensionItems(
  pages: readonly UiContributionItem[],
  locale: string,
): AdminExtensionPage[] {
  const lang = uiLocale(locale);
  const titles = pages.map((p) => p.title[lang]);
  return pages.map((p) => {
    const title = p.title[lang];
    const shared = titles.filter((x) => x === title).length > 1;
    return {
      id: `${p.plugin}/${p.id}`,
      label: shared ? `${title} · ${p.plugin}` : title,
      href: adminPageHref(p.plugin, p.id),
      compact: p.compact ?? "kept",
    };
  });
}

/**
 * The admin console's extension pages (the extensions' `platform.page` contributions, read while
 * `enabled`; a client component's page only while its code may run); empty while loading, without
 * pages or on a failed read.
 */
export function useAdminExtensionPages(enabled = true): AdminExtensionPage[] {
  const locale = useLocale();
  const { items } = usePlatformPages(enabled);
  return adminExtensionItems(useOfferedPlatformPages(items), locale);
}

export type AdminPageId = AdminPage["id"];
