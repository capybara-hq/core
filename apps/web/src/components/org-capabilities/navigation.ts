"use client";

import type { SettingsNavGroup } from "@capybara-hq/design";
import { useTranslations } from "next-intl";
import { useContext } from "react";
import {
  canReadOrgSurface,
  ORG_CAPABILITY_SECTIONS,
  ORG_CUSTOMIZE_RESOURCES,
} from "../../lib/capability-routes";
import { SessionContext } from "../shell/session";

/** Secondary navigation shared by the pages in the org's Customize area. */
export function useOrgCapabilityNav(): SettingsNavGroup[] {
  const t = useTranslations("capabilityEntry");
  const me = useContext(SessionContext)?.me ?? null;
  const visible = (entries: typeof ORG_CAPABILITY_SECTIONS | typeof ORG_CUSTOMIZE_RESOURCES) =>
    [...entries]
      .filter(({ min }) => canReadOrgSurface(me, me?.currentOrgId ?? null, min))
      .map(({ id, href }) => ({ id, href, label: t(id) }));
  return [
    { group: t("customize"), items: visible(ORG_CUSTOMIZE_RESOURCES) },
    { group: t("hub"), items: visible(ORG_CAPABILITY_SECTIONS) },
  ];
}
