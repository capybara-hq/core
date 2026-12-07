"use client";

import type { PageHeaderProps } from "@capybara-hq/design";
import { useTranslations } from "next-intl";
import { usePagePath } from "../../../../components/shell/path";

export function useMarketplaceHead(activeTab: "browse" | "sources"): PageHeaderProps {
  const entry = useTranslations("capabilityEntry");
  const t = useTranslations("platformCapability.market");
  const title = entry("marketplace");
  const path = usePagePath("admin", { label: title });
  return {
    path,
    title,
    tabs: [
      { id: "browse", label: t("browse"), href: "/admin/marketplace" },
      { id: "sources", label: t("sources"), href: "/admin/marketplace/sources" },
    ],
    activeTab,
  };
}
