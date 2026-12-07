"use client";

import type { SettingsNavGroup } from "@capybara-hq/design";
import { useTranslations } from "next-intl";

import { usePagePath } from "../../../../components/shell/path";
import { PLATFORM_CAPABILITY_SECTIONS } from "../../../../lib/capability-routes";

export type PlatformSection = (typeof PLATFORM_CAPABILITY_SECTIONS)[number]["id"];

export function useCapabilityFrame(section: PlatformSection) {
  const t = useTranslations("capabilityEntry");
  const path = usePagePath(
    "admin",
    { label: t("hub"), href: "/admin/capabilities" },
    { label: t(section) },
  );
  const nav: SettingsNavGroup[] = [
    {
      group: t("hub"),
      items: PLATFORM_CAPABILITY_SECTIONS.map(({ id, href }) => ({ id, href, label: t(id) })),
    },
  ];
  return { path, title: t("hub"), nav, activeNav: section };
}
