"use client";

import {
  Button,
  EmptyState,
  FormSection,
  Icon,
  IconButton,
  Stack,
  Switch,
  Text,
  TextLink,
  useToast,
} from "@capybara-hq/design";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { useState } from "react";
import { extensionHref } from "../lib/plugin-surface";
import { type OrgFilePreviewer, putOrgFilePreviewers, reorder } from "../lib/previewers";
import { retryOnMountOf } from "../lib/query/client";
import { useAppMutation } from "../lib/query/mutation";
import { orgFilePreviewersQuery } from "../lib/query/settings";
import { uiLocale } from "../lib/ui";
import { useErrorMessage } from "../lib/use-error-message";

/** Ordered file previewers. Members read their state and admins can update it. */
export function FilePreviewersSection({ orgId, canEdit }: { orgId: string; canEdit: boolean }) {
  const t = useTranslations("filePreviewers");
  const tc = useTranslations("common");
  const locale = uiLocale(useLocale());
  const toast = useToast();
  const errorMessage = useErrorMessage();
  const qc = useQueryClient();
  const q = orgFilePreviewersQuery(orgId);
  const read = useQuery({ ...q, retryOnMount: retryOnMountOf(q.queryKey) });
  const items = read.data?.items ?? null;
  // The answer is the new order: it replaces the cached one.
  const put = useAppMutation({
    fn: (next: { plugin: string; id: string; disabled: boolean }[]) =>
      putOrgFilePreviewers(orgId, next),
    invalidates: () => [],
    onSuccess: (r) => qc.setQueryData(q.queryKey, r),
  });
  const [busy, setBusy] = useState(false);
  if (items === null || items.length === 0) {
    if (read.isPending) {
      return (
        <FormSection id="file-previewers" title={t("title")} loading={{ items: [{ lines: 2 }] }} />
      );
    }
    return (
      <EmptyState
        text={read.isError ? errorMessage(read.error) : t("none")}
        {...(read.isError
          ? {
              action: <Button onClick={() => void read.refetch()}>{tc("retry")}</Button>,
            }
          : {})}
      />
    );
  }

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
                  <TextLink href={extensionHref({ plugin: p.plugin })}>
                    {t("source", { plugin: p.plugin })}
                  </TextLink>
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
                <TextLink href={extensionHref({ plugin: p.plugin })}>
                  {t("source", { plugin: p.plugin })}
                </TextLink>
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
