"use client";

import {
  DetailPage,
  Field,
  FormPage,
  FormSection,
  Input,
  Stack,
  Text,
  Textarea,
  useToast,
} from "@capybara-hq/design";
import { useTranslations } from "next-intl";
import { useState } from "react";
import { ErrorFrame } from "../../../../../components/ErrorFrame";
import { FormError } from "../../../../../components/form-error";
import { NoAccess } from "../../../../../components/NoAccess";
import { usePagePath } from "../../../../../components/shell/path";
import { useRouter } from "../../../../../i18n/navigation";
import { isErasureDispositionBlocker, recordErasureDisposition } from "../../../../../lib/admin";
import { erasureRequestQuery } from "../../../../../lib/query/admin";
import { keys } from "../../../../../lib/query/keys";
import { useAppMutation } from "../../../../../lib/query/mutation";
import { usePageQuery } from "../../../../../lib/query/page-query";
import { useAdmin } from "../../../../../lib/query/workspace";
import { useErrorMessage } from "../../../../../lib/use-error-message";
import NotFound from "../../../not-found";

export default function ErasureRequestView({ workId }: { workId: string }) {
  const gate = useAdmin();
  if (gate.kind === "pending") return null;
  if (gate.kind === "noAccess") return <NoAccess need={gate.need} />;
  return <ErasureDispositionForm workId={workId} />;
}

function ErasureDispositionForm({ workId }: { workId: string }) {
  const t = useTranslations("admin.erasureEvidence");
  const path = usePagePath("admin");
  const router = useRouter();
  const toast = useToast();
  const message = useErrorMessage();
  const read = usePageQuery({
    ...erasureRequestQuery(workId),
    refetchInterval: (q) => (q.state.error || q.state.data?.stage !== "pending" ? false : 5000),
  });
  const [evidence, setEvidence] = useState("");
  const [reason, setReason] = useState("");
  const save = useAppMutation({
    fn: (input: Parameters<typeof recordErasureDisposition>[1]) =>
      recordErasureDisposition(workId, input),
    invalidates: () => {
      const deployment = keys.deployment();
      return [
        deployment.erasureRequest(workId),
        deployment.accountErasure(workId),
        deployment.adminHealth(),
        deployment.platformAuditAll(),
      ];
    },
    onSuccess: () => {
      setEvidence("");
      setReason("");
      toast.success(t("recorded"));
    },
  });

  const header = { path: [...path], title: t("title"), description: t("receipt", { workId }) };
  const goBack = () => router.push("/admin");
  if (read.kind === "notFound") return <NotFound />;
  if (read.kind === "error") return <ErrorFrame reset={read.retry} />;
  const blocker = read.kind === "ready" ? read.data.blockedReason : null;
  if (
    read.kind === "ready" &&
    (read.data.stage !== "pending" || !isErasureDispositionBlocker(blocker))
  ) {
    return (
      <DetailPage
        header={{
          path: header.path,
          title: header.title,
          description: header.description,
          actions: [{ label: t("back"), href: "/admin", variant: "default" }],
        }}
      >
        <Text variant="prose">{t("unavailable")}</Text>
      </DetailPage>
    );
  }
  const submit = () => {
    if (isErasureDispositionBlocker(blocker)) {
      save.mutate({ blocker, evidence: evidence.trim(), reason: reason.trim() });
    }
  };
  return (
    <FormPage
      create
      header={header}
      loading={read.kind === "loading"}
      actionRow={{
        cancel: { label: t("back"), onSelect: goBack },
        primary: {
          label: t("record"),
          onSelect: submit,
          disabled: !evidence.trim() || !reason.trim() || save.isPending,
          loading: save.isPending,
        },
      }}
    >
      <FormSection
        id="external-evidence"
        title={isErasureDispositionBlocker(blocker) ? t(`blockers.${blocker}`) : t("title")}
        description={t("instructions")}
        {...(read.kind === "loading" && { loading: { fields: 2 } })}
      >
        <Stack gap={12}>
          <Field label={t("evidence")} help={t("evidenceHelp")}>
            <Input
              maxLength={255}
              value={evidence}
              onChange={(event) => setEvidence(event.target.value)}
            />
          </Field>
          <Field label={t("reason")}>
            <Textarea
              maxLength={500}
              value={reason}
              onChange={(event) => setReason(event.target.value)}
            />
          </Field>
          {save.error && <FormError message={message(save.error)} />}
        </Stack>
      </FormSection>
    </FormPage>
  );
}
