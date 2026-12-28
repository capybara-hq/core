"use client";

import { Card, Stack, Text } from "@capybara-hq/design";
import { useTranslations } from "next-intl";
import type { ToolIssue } from "../../lib/connectors";

export function IssuesCard({ issues }: { issues: ToolIssue[] }) {
  const t = useTranslations("connectors");
  if (issues.length === 0) return null;
  return (
    <Card tone="danger" title={t("wizard.issuesTitle")}>
      <Stack gap={4}>
        {issues.map((i) => (
          <Text key={i.name} tone="warn" icon="circle-alert">
            {`${i.name}: ${i.reason}`}
          </Text>
        ))}
      </Stack>
    </Card>
  );
}
