"use client";

import { FormSection, Icon, IconButton, Stack, Switch, Text, useToast } from "@capybara-hq/design";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { useState } from "react";
import { type OrgFilePreviewer, putOrgFilePreviewers, reorder } from "../lib/previewers";
import { retryOnMountOf } from "../lib/query/client";
import { useAppMutation } from "../lib/query/mutation";
import { orgFilePreviewersQuery } from "../lib/query/settings";
import { uiLocale } from "../lib/ui";
import { useErrorMessage } from "../lib/use-error-message";

/**
 * The org's file previewers (`file-preview@1`, UI refresh B Task 11) on Org settings › Appearance (workspace
 * nav decision 2026-12-05): one row per previewer of an enabled extension, in the org's order; for
 * an org admin (`canEdit`) with up / down and an enable switch, every change saved at once (PUT);
 * for a member the same rows read-only, each with its state. Hidden when no enabled extension
 * provides one or the list cannot be read.
 * From the query cache (a section of the page's prefetch: hidden while it loads and when it could
 * not be read); a change writes the answer into the cache.
 */
export function FilePreviewersSection({ orgId, canEdit }: { orgId: string; canEdit: boolean }) {
  const t = useTranslations("filePreviewers");
  const locale = uiLocale(useLocale());
  const toast = useToast();
  const errorMessage = useErrorMessage();
  const qc = useQueryClient();
  const q = orgFilePreviewersQuery(orgId);
  const items = useQuery({ ...q, retryOnMount: retryOnMountOf(q.queryKey) }).data?.items ?? null;
  // The answer is the new order: it replaces the cached one.
  const put = useAppMutation({
    fn: (next: { plugin: string; id: string; disabled: boolean }[]) =>
      putOrgFilePreviewers(orgId, next),
    invalidates: () => [],
    onSuccess: (r) => qc.setQueryData(q.queryKey, r),
  });
  const [busy, setBusy] = useState(false);
  if (items === null || items.length === 0) return null;

  async function save(next: { plugin: string; id: string; disabled: boolean }[]) {
    setBusy(true);
    try {
      await put.mutateAsync(next);
    } catch (e) {
      toast.error(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }
  const body = (list: OrgFilePreviewer[]) =>
    list.map((p) => ({ plugin: p.plugin, id: p.id, disabled: p.disabled }));

  return (
    <FormSection
      id="file-previewers"
      title={t("title")}
      description={canEdit ? t("description") : t("descriptionReadonly")}
    >
      {items.map((p, i) => {
        const name = p.title[locale];
        if (!canEdit) {
          return (
            <Stack key={`${p.plugin}/${p.id}`} direction="row" gap={8} align="center">
              <Stack gap={0}>
                <Text>{name}</Text>
                <Text variant="small" tone="muted">
                  {t("source", { plugin: p.plugin })}
                </Text>
              </Stack>
              <Text variant="small" tone="muted">
                {p.disabled ? t("off") : t("on")}
              </Text>
            </Stack>
          );
        }
        return (
          <Stack key={`${p.plugin}/${p.id}`} direction="row" gap={8} align="center">
            <Switch
              label={t("enableLabel", { name })}
              checked={!p.disabled}
              disabled={busy}
              onChange={(on) =>
                void save(body(items.map((x, j) => (j === i ? { ...x, disabled: !on } : x))))
              }
            />
            <Stack gap={0}>
              <Text>{name}</Text>
              <Text variant="small" tone="muted">
                {t("source", { plugin: p.plugin })}
              </Text>
            </Stack>
            <IconButton
              label={t("moveUp", { name })}
              icon={<Icon name="arrow-up" size={14} />}
              disabled={busy || i === 0}
              onClick={() => void save(reorder(items, i, -1))}
            />
            <IconButton
              label={t("moveDown", { name })}
              icon={<Icon name="arrow-down" size={14} />}
              disabled={busy || i === items.length - 1}
              onClick={() => void save(reorder(items, i, 1))}
            />
          </Stack>
        );
      })}
    </FormSection>
  );
}
