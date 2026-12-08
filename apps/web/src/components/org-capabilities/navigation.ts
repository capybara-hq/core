"use client";

import type { SettingsNavGroup } from "@capybara-hq/design";
import { useTranslations } from "next-intl";
import { useContext } from "react";
import {
  activeCapabilitySection,
  canReadOrgSurface,
  ORG_CAPABILITY_SECTIONS,
  ORG_CUSTOMIZE_RESOURCES,
} from "../../lib/capability-routes";
import { SessionContext } from "../shell/session";

const customizePages = [...ORG_CUSTOMIZE_RESOURCES, ...ORG_CAPABILITY_SECTIONS];

/** The sidebar's Customize entry covers the landing page and every secondary route. */
export const ORG_CUSTOMIZE_HREFS = ["/capabilities", ...customizePages.map(({ href }) => href)];

/** The most specific Customize page for an address, including package and extension details. */
export function orgCustomizePageOf(pathname: string): string | undefined {
  return activeCapabilitySection(pathname, customizePages)?.id;
}

/** Secondary navigation shared by the pages in the org's Customize area. */
export function useOrgCapabilityNav(): SettingsNavGroup[] {
  const t = useTranslations("capabilityEntry");
  const me = useContext(SessionContext)?.me ?? null;
  const visible = (entries: typeof ORG_CAPABILITY_SECTIONS | typeof ORG_CUSTOMIZE_RESOURCES) =>
    [...entries]
      // Guests keep their existing personal connections entry.
      .filter(({ id, min }) =>
        canReadOrgSurface(me, me?.currentOrgId ?? null, id === "connectors" ? "guest" : min),
      )
      .map(({ id, href }) => ({ id, href, label: t(id) }));
  return [
    { group: t("customize"), items: visible(ORG_CUSTOMIZE_RESOURCES) },
    { group: t("hub"), items: visible(ORG_CAPABILITY_SECTIONS) },
  ].filter(({ items }) => items.length > 0);
}
