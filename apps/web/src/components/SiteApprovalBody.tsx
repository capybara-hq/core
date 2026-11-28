"use client";

import { CodeBlock, Disclosure, Stack, Text } from "@capybara-hq/design";
import { useTranslations } from "next-intl";
import { useState } from "react";
import type { SiteApprovalSummary } from "../lib/conversations";

const PREVIEW_LINES = 40;

export function SiteApprovalBody({
  action,
  detail,
}: {
  action: SiteApprovalSummary["action"];
  detail: string | undefined;
}) {
  const t = useTranslations("approval.site");
  const [expanded, setExpanded] = useState(false);

  if (action !== "evaluate") {
    return (
      <Stack gap={8}>
        {action === "storage-clear" && (
          <Text variant="prose" tone="warn">
            {t("clearWarning")}
          </Text>
        )}
        {detail && <Text variant="prose">{detail}</Text>}
      </Stack>
    );
  }

  if (detail === undefined || detail === "") return null;
  const lines = detail.split(/\r\n|[\r\n\u2028\u2029]/);
  if (lines.length <= PREVIEW_LINES) return <CodeBlock text={detail} framed={false} />;
  return (
    <Stack gap={8}>
      {!expanded && <CodeBlock text={lines.slice(0, PREVIEW_LINES).join("\n")} framed={false} />}
      <Disclosure
        summary={t(expanded ? "showPreview" : "showAll")}
        open={expanded}
        onOpenChange={setExpanded}
      >
        <CodeBlock text={detail} framed={false} />
      </Disclosure>
    </Stack>
  );
}
