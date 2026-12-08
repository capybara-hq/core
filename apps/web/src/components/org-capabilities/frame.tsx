"use client";

import type { SettingsPage } from "@capybara-hq/design";
import { useTranslations } from "next-intl";
import type { ComponentProps } from "react";
import type { ORG_CAPABILITY_SECTIONS } from "../../lib/capability-routes";
import { usePagePath } from "../shell/path";
import { useOrgCapabilityNav } from "./navigation";

type Section = (typeof ORG_CAPABILITY_SECTIONS)[number]["id"];

export function useOrgCapabilityFrame(section: Section): Pick<
  ComponentProps<typeof SettingsPage>,
  "nav" | "activeNav"
> & {
  path: { label: string; href?: string }[];
  title: string;
} {
  const t = useTranslations("capabilityEntry");
  const path = usePagePath("org");
  const nav = useOrgCapabilityNav();
  return {
    path: [...path, { label: t("customize"), href: "/capabilities" }, { label: t(section) }],
    title: t("customize"),
    nav,
    activeNav: section,
  };
}
