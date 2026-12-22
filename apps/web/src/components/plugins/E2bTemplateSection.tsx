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
  const applyId = data?.state === "awaiting_apply" ? data.latest?.id : null;
  const busy = data?.state === "building";
  return (
    <ExtensionConfigSection id="e2b-template" title={t("title")} description={t("description")}>
      {data ? (
        <Stack gap={12}>
          <KeyValue
            rows={[
              { k: t("status"), v: t(`state.${data.state}`) },
              ...(data.alias ? [{ k: t("alias"), v: data.alias, mono: true }] : []),
              ...(data.release
                ? [{ k: t("release"), v: versionLabel(data.release), mono: true }]
                : []),
              { k: t("current"), v: versionLabel(data.currentRelease), mono: true },
              ...(data.latest && (busy || applyId || data.state === "failed")
                ? [{ k: t("candidate"), v: data.latest.alias, mono: true }]
                : []),
            ]}
          />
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
              disabled={
                busy ||
                dirty ||
                mutation.isPending ||
                data.state === "unavailable" ||
                applyId === undefined
              }
              onClick={() => {
                if (applyId !== undefined) mutation.mutate(applyId);
              }}
            >
              {applyId ? t("apply") : busy ? t("progress") : data.alias ? t("rebuild") : t("build")}
            </Button>
          </Stack>
        </Stack>
      ) : read.kind === "loading" ? (
        <Skeleton rows={3} />
      ) : (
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
      )}
    </ExtensionConfigSection>
  );
}
