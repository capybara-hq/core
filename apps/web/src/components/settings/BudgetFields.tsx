"use client";

import { DateTime, Field, Input, Stack, Subsection, Text } from "@capybara-hq/design";
import { useTranslations } from "next-intl";
import {
  type BudgetDraft,
  type BudgetUsage,
  budgetErrors,
  type EffectiveBudget,
} from "../../lib/model-budgets";

export function BudgetFields({
  title,
  draft,
  currency,
  onChange,
}: {
  title: string;
  draft: BudgetDraft;
  currency: string;
  onChange: (next: BudgetDraft) => void;
}) {
  const t = useTranslations("modelBudgets");
  const errors = budgetErrors(draft);
  return (
    <Subsection title={title}>
      {(["tokens", "amount", "currency"] as const).map((key) => (
        <Field key={key} label={t(key)} {...(errors[key] && { error: t(`invalid.${key}`) })}>
          <Input
            aria-label={t("field", { group: title, field: t(key) })}
            value={draft[key]}
            {...(key === "currency" && { placeholder: currency, maxLength: 3 })}
            onChange={(e) =>
              onChange({
                ...draft,
                [key]: key === "currency" ? e.target.value.toUpperCase() : e.target.value,
              })
            }
          />
        </Field>
      ))}
    </Subsection>
  );
}

export function EffectiveLimit({ budget, title }: { budget: EffectiveBudget; title: string }) {
  const t = useTranslations("modelBudgets");
  return (
    <Subsection title={title}>
      <Text>{t("effectiveTokens", { value: budget.tokens?.toString() ?? t("unlimited") })}</Text>
      <Text>
        {t("effectiveSpend", {
          value: budget.spend ? `${budget.spend.amount} ${budget.spend.currency}` : t("unlimited"),
        })}
      </Text>
      {budget.currencyConflict && <Text variant="prose">{t("conflict")}</Text>}
    </Subsection>
  );
}

export function UsageFigures({ usage, scope }: { usage: BudgetUsage; scope: "org" | "member" }) {
  const t = useTranslations("modelBudgets");
  const totals = usage[scope];
  if (!totals) return null;
  const amounts = { [usage.priceCurrency]: "0", ...totals.amounts };
  return (
    <Subsection title={t("usage")}>
      <Stack gap={4}>
        <Text>
          {t("period")} <DateTime value={usage.periodStart} /> – <DateTime value={usage.resetAt} />
        </Text>
        <Text>{t("usedTokens", { value: totals.tokens })}</Text>
        {Object.entries(amounts).map(([currency, amount]) => (
          <Text key={currency}>{t("priced", { amount, currency })}</Text>
        ))}
        <Text>
          {t("coverage")} <DateTime value={usage.coverageStart} />
        </Text>
        <Text>
          {t("incomplete", {
            unpriced: totals.unpricedTokens,
            unknown: totals.historicalUnknownTokens,
          })}
        </Text>
      </Stack>
    </Subsection>
  );
}
