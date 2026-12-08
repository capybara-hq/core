"use client";

import type { PageHeaderProps } from "@capybara-hq/design";
import { useTranslations } from "next-intl";
import { usePagePath } from "../../../../components/shell/path";
import { PLATFORM_MARKETPLACE_TABS } from "../../../../lib/capability-routes";

export function useMarketplaceHead(activeTab: "browse" | "sources"): PageHeaderProps {
  const entry = useTranslations("capabilityEntry");
  const t = useTranslations("platformCapability.market");
  const sources = useTranslations("catalog.admin.marketplaces");
  const title = entry("marketplace");
  const path = usePagePath("admin", { label: title });
  return {
    path,
    title,
    // one head on both tabs (#1725): the description stays, so the tab row never moves
    description: sources("description"),
    tabs: PLATFORM_MARKETPLACE_TABS.map(({ id, href }) => ({ id, label: t(id), href })),
    activeTab,
  };
}
