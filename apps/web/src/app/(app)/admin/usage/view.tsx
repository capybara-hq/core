"use client";

import { OverviewPage } from "@capybara-hq/design";
import { useTranslations } from "next-intl";
import { NoAccess } from "../../../../components/NoAccess";
import { usePagePath } from "../../../../components/shell/path";
import { useAdmin } from "../../../../lib/query/workspace";
import { UsageSection } from "../overview/UsageSection";

export default function AdminUsageView() {
  const gate = useAdmin();
  const t = useTranslations("admin.overview.usage");
  const path = usePagePath("admin");
  if (gate.kind === "pending") return null;
  if (gate.kind === "noAccess") return <NoAccess need={gate.need} />;
  const title = t("page.title");
  return (
    <OverviewPage header={{ path: [...path, { label: title }], title }}>
      <UsageSection showSources />
    </OverviewPage>
  );
}
