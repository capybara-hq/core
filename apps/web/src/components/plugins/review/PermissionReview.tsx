"use client";

import { Callout, Checkbox, CodeBlock, ContentSection, Stack, Text } from "@capybara-hq/design";
import { useLocale, useTranslations } from "next-intl";
import {
  type FullAccessAcknowledgement,
  ISOLATION_GUIDANCE,
  ISOLATION_HOST_CHECK,
  type PermissionReviewRow,
  permissionUpgradeDiff,
  REVIEW_REALMS,
  REVIEW_RISKS,
  type RevisionPermissionReview,
} from "../../../lib/permission-review";

export function PermissionReview({
  review,
  checked,
  onChange,
  disabled,
}: {
  review: RevisionPermissionReview;
  checked?: FullAccessAcknowledgement | undefined;
  onChange: (checked: FullAccessAcknowledgement) => void;
  disabled?: boolean;
}) {
  const t = useTranslations("catalog.admin.permissionReview");
  const zh = useLocale().startsWith("zh");
  const { display } = review;
  const selected = checked?.reviewHash === review.hash ? checked.realms : [];
  const diff = permissionUpgradeDiff(display);
  const purpose = (row: PermissionReviewRow) => (zh ? row.zh : row.en);

  return (
    <Stack gap={16}>
      {diff && (
        <ContentSection title={t("changes")}>
          <Stack gap={8}>
            {diff.broadened.length > 0 && <Text variant="h3">{t("broadened")}</Text>}
            {diff.broadened.map((row) => (
              <Text key={row.key} variant="prose">
                {purpose(row)}
              </Text>
            ))}
            {diff.publisherChanged && <Callout tone="warn">{t("publisherChanged")}</Callout>}
            {diff.scopeWidened && (
              <Callout tone="warn">
                {t("scopeWidened", { scope: t(`scope.${display.approvalScope.mode}`) })}
              </Callout>
            )}
            {diff.changed.length > 0 && <Text variant="h3">{t("purposeChanged")}</Text>}
            {diff.changed.map((row) => (
              <Text key={row.key} variant="prose">
                {purpose(row)}
              </Text>
            ))}
            {diff.removed.length > 0 && <Text variant="h3">{t("removed")}</Text>}
            {diff.removed.map((key) => (
              <Text key={key} variant="small" pre>
                {key}
              </Text>
            ))}
            {diff.broadened.length === 0 &&
              !diff.publisherChanged &&
              !diff.scopeWidened &&
              diff.changed.length === 0 &&
              diff.removed.length === 0 && (
                <Text variant="prose" tone="muted">
                  {t("unchanged")}
                </Text>
              )}
          </Stack>
        </ContentSection>
      )}
      <ContentSection title={t("title")}>
        <Stack gap={12}>
          {display.missingPurposes.length > 0 && (
            <Callout tone="warn">
              {t("missingPurposes", { count: display.missingPurposes.length })}
            </Callout>
          )}
          {display.unknownKeys.length > 0 && (
            <Callout tone="warn">{t("unknownKeys", { count: display.unknownKeys.length })}</Callout>
          )}
          <Text variant="prose" tone="muted">
            {t("offeredTo", { scope: t(`scope.${display.approvalScope.mode}`) })}
          </Text>
          <Text variant="prose" tone="muted">
            {t("publisherEvidence", { evidence: t(`publisher.${display.publisher.evidence}`) })}
          </Text>
          {REVIEW_REALMS.map((realm) => {
            const forcing = display.execution.realms[realm];
            const requiresAcknowledgement = review.acknowledge.includes(realm);
            if (forcing === undefined && !requiresAcknowledgement) return null;
            const realmLabel = t(`realm.${realm}`);
            return (
              <Stack gap={8} key={realm}>
                <Text variant="h3">{t("realmTitle", { realm: realmLabel })}</Text>
                <Callout tone="warn">{t(`realmWarning.${realm}`)}</Callout>
                {forcing?.includes("host.no-isolation") && (
                  <>
                    <Callout
                      tone="warn"
                      action={{ label: t("hostGuidance"), href: ISOLATION_GUIDANCE }}
                    >
                      {t("hostNoIsolation")}
                    </Callout>
                    <CodeBlock text={ISOLATION_HOST_CHECK} language="sh" copyable />
                  </>
                )}
                {requiresAcknowledgement && (
                  <Checkbox
                    checked={selected.includes(realm)}
                    disabled={disabled ?? false}
                    label={t("acknowledge", { realm: realmLabel })}
                    onChange={(value) =>
                      onChange({
                        reviewHash: review.hash,
                        realms: value
                          ? [...selected, realm]
                          : selected.filter((entry) => entry !== realm),
                      })
                    }
                  />
                )}
              </Stack>
            );
          })}
          {REVIEW_RISKS.map((risk) => {
            const rows = display.rows.filter((row) => (row.risk ?? "unknown") === risk);
            if (rows.length === 0) return null;
            return (
              <Stack gap={8} key={risk}>
                <Text variant="h3">{t(`risk.${risk}`)}</Text>
                {rows.map((row) => (
                  <Stack gap={4} key={row.key}>
                    <Text variant="small" pre>
                      {row.key}
                    </Text>
                    <Text variant="prose">{purpose(row)}</Text>
                    {!zh && row.reason && (
                      <Text variant="prose" tone="muted">
                        {row.reason}
                      </Text>
                    )}
                  </Stack>
                ))}
              </Stack>
            );
          })}
        </Stack>
      </ContentSection>
    </Stack>
  );
}
