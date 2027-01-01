"use client";

import { ContentSection, DateTime, KeyValue, Stack, Text, versionLabel } from "@capybara-hq/design";
import { useFormatter, useTranslations } from "next-intl";
import type { FullAccessDisclosure } from "../../../../../lib/catalog";

export function FullAccessDisclosureSection({ disclosure }: { disclosure: FullAccessDisclosure }) {
  const t = useTranslations("pluginFullAccessDisclosure");
  const format = useFormatter();
  return (
    <ContentSection title={t("title")}>
      <Stack gap={12}>
        <KeyValue
          wrap
          keyWidth="12ch"
          rows={[
            { k: t("revision"), v: versionLabel(disclosure.approvedRevision.version) },
            {
              k: t("realms"),
              v: format.list(disclosure.realms.map((realm) => t(`realm.${realm}`))),
            },
            { k: t("approvedBy"), v: t(`authority.${disclosure.approverAuthority}`) },
            { k: t("approvedAt"), v: <DateTime value={disclosure.approvedAt} /> },
          ]}
        />
        {disclosure.reasons.map((reason) => (
          <Text key={reason} variant="prose" tone="muted">
            {t(`reason.${reason}`)}
          </Text>
        ))}
      </Stack>
    </ContentSection>
  );
}
