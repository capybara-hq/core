"use client";

import { OverviewPage, Stack } from "@capybara-hq/design";
import { NoAccess } from "../../../../components/NoAccess";
import { usePagePath, usePathWord } from "../../../../components/shell/path";
import { useAdmin } from "../../../../lib/query/workspace";
import { UsageSection } from "../overview/UsageSection";
import { CounterSection } from "./CounterSection";

export default function AdminUsageView() {
  const gate = useAdmin();
  const usage = usePathWord("admin")("usage");
  const path = usePagePath("admin", usage);
  if (gate.kind === "pending") return null;
  if (gate.kind === "noAccess") return <NoAccess need={gate.need} />;
  return (
    <OverviewPage header={{ path, title: usage.label }}>
      <Stack gap={16}>
        <UsageSection showSources />
        <CounterSection />
      </Stack>
    </OverviewPage>
  );
}
