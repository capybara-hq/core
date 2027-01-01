"use client";

import { StatusPage } from "@capybara-hq/design";
import { useTranslations } from "next-intl";
import { usePathname } from "../i18n/navigation";
import type { OrgRole } from "../lib/members";
import { activeNavOf, navMessageKey, personalizePageOf } from "./shell/nav";
import { usePagePath } from "./shell/path";

/** The role a page needs: an org role, or `superAdmin` for the admin console. */
export type Need = Exclude<OrgRole, "guest"> | "superAdmin";

/**
 * The one no-access state (web-order spec §9, R2): what the page is, which role it needs and
 * who to ask; never a retry. Drawn by the gates' `noAccess` result (`useWorkspace()`, `useAdmin()`).
 */
export function NoAccess({ need, resource }: { need: Need; resource?: string }) {
  const t = useTranslations();
  const pathname = usePathname();
  const superAdmin = need === "superAdmin";
  const scope = usePagePath(superAdmin ? "admin" : "org");
  // The page's nav label; a route without one (New conversation, an extension page) says no access.
  const section = personalizePageOf(pathname);
  const key = navMessageKey(section ?? activeNavOf(pathname));
  let page: string | undefined;
  if (resource !== undefined) {
    page = resource;
  } else if (superAdmin) {
    page = t("nav.admin");
  } else if (key !== undefined) {
    page = t(`nav.${key}` as "nav.agents");
  } else if (section !== undefined) {
    page = t(`capabilityEntry.${section}`);
  }
  const role = t(`roles.need.${need}`);
  return (
    <StatusPage
      header={{ path: scope, title: page ?? t("roles.noAccess.title") }}
      kind="no-access"
      title={t("roles.noAccess.title")}
      description={t("roles.noAccess.description", {
        page: page ?? t("roles.noAccess.thisPage"),
        role,
      })}
      need={role}
      ask={superAdmin ? t("roles.noAccess.askSuperAdmin") : t("roles.noAccess.askOrg")}
    />
  );
}
