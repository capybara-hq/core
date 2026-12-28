"use client";

import { Button, KeyValue, Skeleton, Stack, Text, versionLabel } from "@capybara-hq/design";
import { useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { useEffect, useRef } from "react";
import { buildE2bTemplate } from "../../lib/admin-extensions";
import { e2bTemplateQuery, extensionChangeKeys } from "../../lib/query/admin";
import { keys } from "../../lib/query/keys";
import { useAppMutation } from "../../lib/query/mutation";
import { usePageQuery } from "../../lib/query/page-query";
import { useErrorMessage } from "../../lib/use-error-message";
import { FormError } from "../form-error";
import { ExtensionConfigSection } from "./ExtensionTab";

type TemplateData = NonNullable<
  Extract<
    ReturnType<typeof usePageQuery<Awaited<ReturnType<typeof buildE2bTemplate>>>>,
    { kind: "ready" }
  >["data"]
>;

function actionLabelKey(
  applyId: string | null | undefined,
  busy: boolean,
  hasAlias: boolean,
): "apply" | "progress" | "rebuild" | "build" {
  if (applyId) return "apply";
  if (busy) return "progress";
  return hasAlias ? "rebuild" : "build";
}

function buildTemplateRows(
  data: TemplateData,
  busy: boolean,
  applyId: string | null | undefined,
  t: ReturnType<typeof useTranslations<"admin.extensions.e2bTemplate">>,
) {
  const rows: { k: string; v: string; mono?: boolean }[] = [
    { k: t("status"), v: t(`state.${data.state}`) },
  ];
  if (data.alias) rows.push({ k: t("alias"), v: data.alias, mono: true });
  if (data.release) rows.push({ k: t("release"), v: versionLabel(data.release), mono: true });
  rows.push({ k: t("current"), v: versionLabel(data.currentRelease), mono: true });
  if (data.latest && (busy || applyId || data.state === "failed")) {
    rows.push({ k: t("candidate"), v: data.latest.alias, mono: true });
  }
  return rows;
}

function E2bTemplateReady({
  data,
  dirty,
  mutation,
  describeError,
}: {
  data: TemplateData;
  dirty: boolean;
  mutation: {
    error: { code: string } | null;
    isPending: boolean;
    mutate: (applyId: string | null) => void;
  };
  describeError: ReturnType<typeof useErrorMessage>;
}) {
  const t = useTranslations("admin.extensions.e2bTemplate");
  const applyId = data.state === "awaiting_apply" ? data.latest?.id : null;
  const busy = data.state === "building";
  const disabled =
    busy || dirty || mutation.isPending || data.state === "unavailable" || applyId === undefined;
  return (
    <Stack gap={12}>
      <KeyValue rows={buildTemplateRows(data, busy, applyId, t)} />
      {data.unavailable && <Text variant="prose">{t(`unavailable.${data.unavailable}`)}</Text>}
      {data.state === "failed" && data.latest?.failure && (
        <FormError message={t(`failure.${data.latest.failure}`)} extra={[t("retained")]} />
      )}
      {mutation.error && (
        <FormError
          message={
            mutation.error.code === "extension.e2b_template_unavailable"
              ? t("conflict")
              : describeError(mutation.error)
          }
        />
      )}
      {dirty && <Text variant="prose">{t("unsaved")}</Text>}
      <Stack direction="row">
        <Button
          variant="primary"
          loading={mutation.isPending}
          disabled={disabled}
          onClick={() => {
            if (applyId !== undefined) mutation.mutate(applyId);
          }}
        >
          {t(actionLabelKey(applyId, busy, Boolean(data.alias)))}
        </Button>
      </Stack>
    </Stack>
  );
}

export function E2bTemplateSection({ dirty, orgId }: { dirty: boolean; orgId: string | null }) {
  const t = useTranslations("admin.extensions.e2bTemplate");
  const te = useTranslations("admin.extensions");
  const describeError = useErrorMessage();
  const qc = useQueryClient();
  const query = e2bTemplateQuery();
  const read = usePageQuery({
    ...query,
    refetchInterval: (q) => (q.state.data?.state === "building" ? 3000 : false),
  });
  const data = read.kind === "ready" ? read.data : null;
  const mutation = useAppMutation({
    fn: buildE2bTemplate,
    invalidates: () => [keys.deployment().platformAuditAll()],
    onSuccess: (next) => {
      qc.setQueryData(query.queryKey, next);
      void qc.invalidateQueries({ queryKey: query.queryKey });
    },
    onError: () => void qc.invalidateQueries({ queryKey: query.queryKey }),
  });
  // Application may be asynchronous. Never reset the form while it contains edits.
  const applied =
    data?.latest?.phase === "applied" && data.alias === data.latest.alias ? data.latest.id : null;
  const refreshed = useRef<string | null>(null);
  useEffect(() => {
    if (dirty || !applied || refreshed.current === applied) return;
    refreshed.current = applied;
    for (const queryKey of [
      keys.deployment().extensionConfig("device-e2b"),
      keys.deployment().extensions(),
      keys.deployment().extension("device-e2b"),
      ...extensionChangeKeys(orgId),
    ])
      void qc.invalidateQueries({ queryKey });
  }, [applied, dirty, qc, orgId]);

  let content: React.ReactNode;
  if (data) {
    content = (
      <E2bTemplateReady
        data={data}
        dirty={dirty}
        mutation={mutation}
        describeError={describeError}
      />
    );
  } else if (read.kind === "loading") {
    content = <Skeleton rows={3} />;
  } else {
    content = (
      <Stack gap={8}>
        <FormError message={te("loadFailed")} />
        {read.kind === "error" && (
          <Stack direction="row">
            <Button density="dense" onClick={read.retry}>
              {te("retry")}
            </Button>
          </Stack>
        )}
      </Stack>
    );
  }
  return (
    <ExtensionConfigSection id="e2b-template" title={t("title")} description={t("description")}>
      {content}
    </ExtensionConfigSection>
  );
}
