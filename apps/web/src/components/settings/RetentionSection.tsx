"use client";

import { ConfirmDialog, Field, FormSection, Input, Text } from "@capybara-hq/design";
import { useTranslations } from "next-intl";
import {
  ORG_RETENTION_FIELDS,
  type OrgRetention,
  PLATFORM_RETENTION_FIELDS,
  type PlatformRetention,
  RETENTION_MAX_DAYS,
  type RetentionDraft,
  retentionDays,
} from "../../lib/retention";

type FieldName = keyof PlatformRetention;
type Props = {
  disabled?: boolean;
  saved?: Partial<PlatformRetention> | undefined;
  draft?: RetentionDraft<FieldName> | undefined;
  onChange?(field: FieldName, value: string): void;
} & ({ scope: "platform" } | { scope: "org"; deployment?: OrgRetention; effective?: OrgRetention });

export function RetentionSection(props: Props) {
  const t = useTranslations("retention");
  const fields = props.scope === "platform" ? PLATFORM_RETENTION_FIELDS : ORG_RETENTION_FIELDS;
  const daysLabel = (days: number | null | undefined) =>
    days == null ? t("off") : t("days", { days });
  const onChange = props.onChange;
  return (
    <FormSection
      id="retention"
      title={t("title")}
      description={t(`description.${props.scope}`)}
      {...(onChange === undefined && {
        loading: { fields: fields.map(() => ({ control: "input", help: props.scope === "org" })) },
      })}
    >
      {onChange !== undefined &&
        fields.map((field) => {
          const value = props.draft?.[field] ?? props.saved?.[field]?.toString() ?? "";
          const help =
            props.scope === "org" && field !== "platformAuditDays"
              ? t("orgHelp", {
                  platform: daysLabel(props.deployment?.[field]),
                  effective: daysLabel(props.effective?.[field]),
                })
              : undefined;
          return (
            <Field
              key={field}
              label={t(field)}
              {...(help !== undefined && { help })}
              {...(retentionDays(value) === undefined && {
                error: t("invalid", { max: RETENTION_MAX_DAYS }),
              })}
            >
              <Input
                inputMode="numeric"
                value={value}
                placeholder={props.scope === "org" ? t("inherit") : t("off")}
                disabled={props.disabled}
                onChange={(event) => onChange(field, event.target.value)}
              />
            </Field>
          );
        })}
    </FormSection>
  );
}

export function RetentionConfirmation({
  onClose,
  onConfirm,
}: {
  onClose(): void;
  onConfirm(): Promise<void>;
}) {
  const t = useTranslations("retention.confirmation");
  return (
    <ConfirmDialog
      danger
      open
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
      title={t("title")}
      description={<Text variant="prose">{t("description")}</Text>}
      confirmLabel={t("confirm")}
      onConfirm={onConfirm}
    />
  );
}
