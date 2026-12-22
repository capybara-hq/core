"use client";

import { Checkbox, Field, FormSection, Input, Stack, SwitchField, Text } from "@capybara-hq/design";
import { useTranslations } from "next-intl";
import { useState } from "react";
import type { LoopSettings } from "../../lib/loop-detection";

const counts = [
  "sameToolThreshold",
  "alternatingCycles",
  "repeatedTextThreshold",
  "repeatedErrorThreshold",
] as const;

function CountField({
  label,
  value,
  disabled,
  onChange,
}: {
  label: string;
  value: number;
  disabled: boolean;
  onChange(value: number): void;
}) {
  const [draft, setDraft] = useState<{ text: string; original: number } | null>(null);
  return (
    <Field label={label}>
      <Input
        value={draft?.text ?? String(value)}
        inputMode="numeric"
        disabled={disabled}
        onChange={(e) => {
          const text = e.target.value;
          const original = draft?.original ?? value;
          setDraft({ text, original });
          const count = Number(text);
          // Reject the entire edit if a later digit invalidates a previously valid prefix.
          const next = /^\d+$/.test(text) && count >= 2 && count <= 32 ? count : original;
          if (next !== value) onChange(next);
        }}
        onBlur={() => setDraft(null)}
      />
    </Field>
  );
}

export function LoopDetectionSection({
  value,
  disabled = false,
  follow,
  onChange,
}: {
  value: LoopSettings;
  disabled?: boolean;
  follow?: { checked: boolean; onChange(next: boolean): void };
  onChange(patch: Partial<LoopSettings>): void;
}) {
  const t = useTranslations("loopDetection");
  const locked = disabled || follow?.checked === true;
  return (
    <FormSection id="loop-detection" title={t("title")} description={t("description")}>
      <Stack gap={12}>
        {follow && (
          <Checkbox
            label={t("follow")}
            checked={follow.checked}
            disabled={disabled}
            onChange={follow.onChange}
          />
        )}
        <SwitchField
          label={t("enabled")}
          checked={value.enabled}
          disabled={locked}
          onChange={(enabled) => onChange({ enabled })}
        />
        {counts.map((field) => (
          <CountField
            key={field}
            label={t(field)}
            value={value[field]}
            disabled={locked || !value.enabled}
            onChange={(n) => onChange({ [field]: n })}
          />
        ))}
        <SwitchField
          label={t("sideModelEnabled")}
          checked={value.sideModelEnabled}
          disabled={locked || !value.enabled}
          onChange={(sideModelEnabled) => onChange({ sideModelEnabled })}
        />
        <Text variant="small" tone="muted">
          {t("sideModelHint")}
        </Text>
        <CountField
          label={t("noProgressSteps")}
          value={value.noProgressSteps}
          disabled={locked || !value.enabled || !value.sideModelEnabled}
          onChange={(noProgressSteps) => onChange({ noProgressSteps })}
        />
      </Stack>
    </FormSection>
  );
}
