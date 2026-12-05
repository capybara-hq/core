"use client";

import type { SettingsNavGroup } from "@capybara-hq/design";
import { useTranslations } from "next-intl";
import { useContext } from "react";
import { navLevelOf, personalizePagesOf } from "./shell/nav";
import { SessionContext } from "./shell/session";

/** Every page of the Customize section sub-nav, whoever sees it (sibling first-level routes). */
export const PERSONALIZE_HREFS = ["/skills", "/connectors", "/channels", "/plugins"] as const;

/** The Customize section sub-nav (`ListPage.sectionNav`): one group, the pages the person sees. */
export function usePersonalizeNav(): SettingsNavGroup[] {
  const t = useTranslations("nav");
  const session = useContext(SessionContext);
  const level = session === null ? "guest" : navLevelOf(session.me);
  return [
    {
      group: t("personalize"),
      items: personalizePagesOf(level).map((id) => ({ id, label: t(id), href: `/${id}` })),
    },
  ];
}
