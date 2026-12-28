"use client";
import { Button, Dialog, Text } from "@capybara-hq/design";
import { useTranslations } from "next-intl";
import { useState } from "react";
import { clientError } from "../../lib/api";
import { type Member, updateMemberBudget } from "../../lib/members";
import { type BudgetDraft, draftOf, type ModelBudget, readBudgets } from "../../lib/model-budgets";
import { memberBudgetQuery } from "../../lib/query/members";
import { useAppMutation } from "../../lib/query/mutation";
import { usePageQuery } from "../../lib/query/page-query";
import { useErrorMessage } from "../../lib/use-error-message";
import { FormError } from "../form-error";
import { BudgetFields, EffectiveLimit, UsageFigures } from "./BudgetFields";

export function MemberBudgetDialog({
  orgId,
  member,
  onClose,
}: {
  orgId: string;
  member: Member;
  onClose: () => void;
}) {
  const t = useTranslations("modelBudgets");
  const tc = useTranslations("common");
  const errorMessage = useErrorMessage();
  const query = memberBudgetQuery(orgId, member.account.id);
  const read = usePageQuery(query);
  const [draft, setDraft] = useState<BudgetDraft>();
  const mutation = useAppMutation({
    fn: (budget: ModelBudget | null) => updateMemberBudget(orgId, member.account.id, budget),
    invalidates: () => [query.queryKey],
    onSuccess: onClose,
  });
  const data = read.kind === "ready" ? read.data : undefined;
  const currency = data?.modelBudgetUsage.priceCurrency ?? "USD";
  const fields = draft ?? draftOf(data?.budget);
  const { budgets, valid, changed } = readBudgets(
    ["member"],
    { member: data?.budget ?? {} },
    { member: fields },
    currency,
  );
  return (
    <Dialog
      open
      title={t("editMember", { name: member.account.displayName })}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            {tc("cancel")}
          </Button>
          <Button
            variant="primary"
            disabled={!data || !changed || !valid}
            loading={mutation.isPending}
            onClick={() => mutation.mutate(budgets.member ?? null)}
          >
            {t("save")}
          </Button>
        </>
      }
    >
      {(() => {
        if (data) {
          return (
            <>
              <Text variant="prose">{t("description")}</Text>
              <BudgetFields
                title={t("member")}
                currency={currency}
                draft={fields}
                onChange={setDraft}
              />
              <EffectiveLimit title={t("effectiveMember")} budget={data.effective} />
              <UsageFigures usage={data.modelBudgetUsage} scope="member" />
            </>
          );
        }
        if (read.kind === "loading") return <Text>{tc("loading")}</Text>;
        return (
          <FormError
            message={errorMessage(read.kind === "error" ? clientError(read.code) : undefined)}
          />
        );
      })()}
      {mutation.error && <FormError message={errorMessage(mutation.error)} />}
    </Dialog>
  );
}
