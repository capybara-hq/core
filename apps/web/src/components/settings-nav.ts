"use client";

import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { useContext } from "react";
import { setupReady } from "../lib/agents";
import { myRole, roleAtLeast } from "../lib/members";
import { canUpdateOrg } from "../lib/org-settings";
import { readinessQuery } from "../lib/query/shell";
import { SessionContext } from "./shell/session";

type NavGroup = {
  group: string;
  items: { id: string; label: string; href: string; disabled?: string }[];
};

/**
 * Every page of the organization settings' second-level navigation, whoever sees it (the path
 * level: each is a sibling of the first, so none draws a path row; a test keeps the list in step
 * with {@link useOrgSettingsNav}).
 */
export const ORG_SETTINGS_HREFS = [
  "/settings/organization",
  "/settings/appearance",
  "/settings/navigation",
  "/settings/members",
  "/settings/models",
  "/settings/tokens",
  "/settings/shares",
  "/settings/audit",
  "/settings/sandbox",
  "/settings/security",
  "/settings/automations",
] as const;

/** Every page of the personal settings' navigation (see {@link useAccountNav}). */
export const ACCOUNT_HREFS = [
  "/account/profile",
  "/account/preferences",
  "/account/connections",
  "/account/grants",
  "/account/identities",
  "/account/notifications",
  "/account/shares",
] as const;

/**
 * The organization settings' second-level navigation (`/settings/*`): Organization [General,
 * Appearance, Navigation, Members, Models, Service tokens, Shares, Audit log] and Capabilities
 * [Sandbox, Security, Automations] (plugins and extensions are the workspace's Plugins and Extensions
 * pages). Members see General, Appearance, Members and Sandbox (read-only); the rest is for
 * admins; guests never open these pages. This only hides items, the kernel decides. Groups without items are dropped.
 * While the org is not ready (no model or no agent) every page opens in the setup frame except
 * Automations, which waits for an agent: it stays listed, disabled with that reason (#1226).
 */
export function useOrgSettingsNav(): NavGroup[] {
  const t = useTranslations("connections.nav");
  const session = useContext(SessionContext);
  const admin = session !== null && canUpdateOrg(session.me);
  const member = session !== null && roleAtLeast(myRole(session.me), "member");
  // the org's readiness from the cache (the layout prefetched it; `useWorkspace` reads the same)
  const orgId = session?.me.currentOrgId ?? null;
  const readiness = useQuery({ ...readinessQuery(orgId ?? ""), enabled: orgId !== null }).data;
  const inSetup = readiness !== undefined && !setupReady(readiness);
  const groups: NavGroup[] = [
    {
      group: t("groupOrg"),
      items: [
        { id: "organization", label: t("general"), href: "/settings/organization" },
        // members read it (roles everywhere); admins change it
        ...(member
          ? [{ id: "appearance", label: t("appearance"), href: "/settings/appearance" }]
          : []),
        // where the org's plugin pages sit in the sidebar: admins (members see the result)
        ...(admin
          ? [{ id: "navigation", label: t("navigation"), href: "/settings/navigation" }]
          : []),
        ...(member ? [{ id: "members", label: t("members"), href: "/settings/members" }] : []),
        ...(admin ? [{ id: "models", label: t("models"), href: "/settings/models" }] : []),
        // org.tokens.manage: admins
        ...(admin ? [{ id: "tokens", label: t("tokens"), href: "/settings/tokens" }] : []),
        // every shared link of the org: admins (members see their own under Personal)
        ...(admin ? [{ id: "shares", label: t("shares"), href: "/settings/shares" }] : []),
        // org.update: admins (the org's audit log)
        ...(admin ? [{ id: "audit", label: t("audit"), href: "/settings/audit" }] : []),
      ],
    },
    {
      group: t("groupCapabilities"),
      items: [
        { id: "sandbox", label: t("sandbox"), href: "/settings/sandbox" },
        ...(admin
          ? [
              { id: "security", label: t("security"), href: "/settings/security" },
              // automations.manage: admins (every task of the org and the §9 settings)
              {
                id: "automations",
                label: t("automations"),
                href: "/settings/automations",
                ...(inSetup ? { disabled: t("automationsNeedAgent") } : {}),
              },
            ]
          : []),
      ],
    },
  ];
  return groups.filter((g) => g.items.length > 0);
}

/** Where `account` in a personal settings page's path leads: the first page of its nav. */
export const ACCOUNT_HOME = "/account/profile";

/** The personal settings' navigation (`/account/*`): one group. */
export function useAccountNav(): NavGroup[] {
  const t = useTranslations("connections.nav");
  return [
    {
      group: t("groupPersonal"),
      items: [
        { id: "profile", label: t("profile"), href: ACCOUNT_HOME },
        { id: "preferences", label: t("preferences"), href: "/account/preferences" },
        { id: "connections", label: t("connections"), href: "/account/connections" },
        { id: "grants", label: t("grants"), href: "/account/grants" },
        { id: "identities", label: t("identities"), href: "/account/identities" },
        { id: "notifications", label: t("notifications"), href: "/account/notifications" },
        { id: "myShares", label: t("myShares"), href: "/account/shares" },
      ],
    },
  ];
}
