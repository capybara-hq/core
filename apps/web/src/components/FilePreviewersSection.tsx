"use client";

import {
  Button,
  EmptyState,
  FormSection,
  Icon,
  IconButton,
  ItemList,
  ItemListItem,
  Stack,
  Switch,
  Text,
  TextLink,
  useToast,
} from "@capybara-hq/design";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { useState } from "react";
import { extensionLabel } from "../lib/extension-label";
import { extensionHref } from "../lib/plugin-surface";
import { type OrgFilePreviewer, putOrgFilePreviewers, reorder } from "../lib/previewers";
import { orgExtensionsQuery } from "../lib/query/channels";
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
  const extensions = useQuery(orgExtensionsQuery(orgId));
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

  const labelOf = (plugin: string) => {
    const extension = extensions.data?.extensions.find((item) => item.plugin === plugin);
    return extensionLabel({ name: plugin, displayName: extension?.displayName }, locale);
  };
  // One ItemList row per previewer (#1725): the type, where it comes from by the extension's
  // display name, and on the row's end its state (members) or its switch and order (admins).
  return (
    <FormSection
      id="file-previewers"
      title={t("title")}
      description={canEdit ? t("description") : t("descriptionReadonly")}
      flush
    >
      <ItemList label={t("title")} inset="flush">
        {items.map((p, i) => {
          const name = p.title[locale];
          return (
            <ItemListItem
              key={`${p.plugin}/${p.id}`}
              title={name}
              meta={
                <TextLink href={extensionHref({ plugin: p.plugin })}>
                  {t("source", { plugin: labelOf(p.plugin) })}
                </TextLink>
              }
              actions={
                canEdit ? (
                  <Stack direction="row" gap={4} align="center">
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
                    <Switch
                      label={t("enableLabel", { name })}
                      checked={!p.disabled}
                      disabled={busy}
                      onChange={(on) =>
                        void save(
                          body(items.map((x, j) => (j === i ? { ...x, disabled: !on } : x))),
                        )
                      }
                    />
                  </Stack>
                ) : (
                  <Text variant="small" tone="muted">
                    {p.disabled ? t("off") : t("on")}
                  </Text>
                )
              }
            />
          );
        })}
      </ItemList>
    </FormSection>
  );
}
