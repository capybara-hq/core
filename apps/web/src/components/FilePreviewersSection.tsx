"use client";

import {
  Button,
  EmptyState,
  FormSection,
  Icon,
  IconButton,
  ItemList,
  type ItemListRow,
  ProviderList,
  type ProviderMetaPart,
  type ProviderRow,
  Sheet,
  Stack,
  Switch,
  Text,
  useToast,
} from "@capybara-hq/design";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { useState } from "react";
import { extensionLabel } from "../lib/extension-label";
import { extensionHref } from "../lib/plugin-surface";
import {
  builtinTakes,
  formatGroups,
  formatList,
  type OrgFilePreviewer,
  putOrgFilePreviewers,
  reorderInGroup,
} from "../lib/previewers";
import { orgExtensionsQuery } from "../lib/query/channels";
import { retryOnMountOf } from "../lib/query/client";
import { useAppMutation } from "../lib/query/mutation";
import { orgFilePreviewersQuery } from "../lib/query/settings";
import { uiLocale } from "../lib/ui";
import { useErrorMessage } from "../lib/use-error-message";

type Body = { plugin: string; id: string; disabled: boolean }[];

const keyOf = (p: Pick<OrgFilePreviewer, "plugin" | "id">) => `${p.plugin}/${p.id}`;
const bodyOf = (list: OrgFilePreviewer[]): Body =>
  list.map((p) => ({ plugin: p.plugin, id: p.id, disabled: p.disabled }));

/**
 * The org's file previewers organised by file format (provider list design 2026-12-10 §4): one
 * row per format group (previewers whose declared formats overlap). A group of one previewer is
 * its switch (admins) or its state (members), and says what switching it off leaves (the built-in
 * preview, or a download); a group of several names its first choice and opens its order in a
 * Sheet (reorder for admins, view order for members), where the in-group moves keep the one stored
 * order of every other group.
 */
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
    fn: (next: Body) => putOrgFilePreviewers(orgId, next),
    invalidates: () => [],
    onSuccess: (r) => qc.setQueryData(q.queryKey, r),
  });
  const [busy, setBusy] = useState(false);
  // The open group's order Sheet, by one of its previewers' keys (its members are read live).
  const [open, setOpen] = useState<string | null>(null);
  if (items === null || items.length === 0) {
    if (read.isPending) {
      return <FormSection id="file-previewers" title={t("formats")} loading={{ providers: 3 }} />;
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

  async function save(next: Body) {
    setBusy(true);
    try {
      await put.mutateAsync(next);
    } catch (e) {
      toast.error(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }
  const all = items;
  const extensionOf = (plugin: string) =>
    extensions.data?.extensions.find((item) => item.plugin === plugin);
  const labelOf = (plugin: string) =>
    extensionLabel({ name: plugin, displayName: extensionOf(plugin)?.displayName }, locale);
  const setOn = (p: OrgFilePreviewer, on: boolean) =>
    void save(bodyOf(all.map((x) => (keyOf(x) === keyOf(p) ? { ...x, disabled: !on } : x))));
  const formats = (p: OrgFilePreviewer) => {
    const f = formatList(p.accepts);
    return f.more ? t("formatsMore", { list: f.list, count: f.count }) : f.list;
  };

  const groups = formatGroups(all);
  const rows: ProviderRow[] = groups
    .map((group): ProviderRow => {
      const first = group[0] as OrgFilePreviewer;
      const mark = {
        text: labelOf(first.plugin),
        image: extensionOf(first.plugin)?.icon ?? null,
      };
      if (group.length === 1) {
        const name = first.title[locale];
        const meta: ProviderMetaPart[] = [
          t("source", { plugin: labelOf(first.plugin) }),
          ...(formats(first) === "" ? [] : [formats(first)]),
          t(builtinTakes(first.accepts) ? "offBuiltin" : "offDownload"),
        ];
        return {
          id: keyOf(first),
          mark,
          title: name,
          href: extensionHref({ plugin: first.plugin }),
          meta,
          ...(canEdit
            ? {
                toggle: {
                  checked: !first.disabled,
                  label: t("enableLabel", { name }),
                  disabled: busy,
                  onChange: (on: boolean) => setOn(first, on),
                },
              }
            : { state: { label: first.disabled ? t("off") : t("on") } }),
        };
      }
      const name = group.map((p) => p.title[locale]).join(" / ");
      const preferred = group.find((p) => !p.disabled);
      const allOff = preferred === undefined;
      let stateProp: { state?: { label: string } } = {};
      if (allOff) {
        stateProp = { state: { label: t("off") } };
      } else if (!canEdit) {
        stateProp = { state: { label: t("on") } };
      }
      return {
        id: keyOf(first),
        mark,
        title: name,
        meta: [
          t("ways", { count: group.length }),
          ...(preferred === undefined
            ? []
            : [t("preferred", { plugin: labelOf(preferred.plugin) })]),
        ],
        ...stateProp,
        actions: [
          {
            label: canEdit ? t("reorder") : t("viewOrder"),
            ariaLabel: t(canEdit ? "reorderLabel" : "viewOrderLabel", { name }),
            onSelect: () => setOpen(keyOf(first)),
          },
        ],
      };
    })
    .sort((a, b) => a.title.localeCompare(b.title, locale));
  // the group holding the opened previewer: a move changes which one leads it
  const openGroup = groups.find((g) => g.some((p) => keyOf(p) === open));

  return (
    <>
      <FormSection
        id="file-previewers"
        title={t("formats")}
        description={canEdit ? t("description") : t("descriptionReadonly")}
        flush
      >
        <ProviderList label={t("formats")} rows={rows} />
      </FormSection>
      {openGroup !== undefined && (
        <OrderSheet
          group={openGroup}
          canEdit={canEdit}
          busy={busy}
          labelOf={labelOf}
          onMove={(i, delta) => void save(reorderInGroup(all, openGroup, i, delta))}
          onSwitch={setOn}
          onClose={() => setOpen(null)}
        />
      )}
    </>
  );
}

/**
 * A format group's order (provider list design 2026-12-10 §4.2): its previewers in order, each
 * with its rank, title and extension, ↑ / ↓ and the switch for admins (its state for members);
 * then the "after: built-in preview" line when the built-in previewer also takes these formats.
 */
function OrderSheet({
  group,
  canEdit,
  busy,
  labelOf,
  onMove,
  onSwitch,
  onClose,
}: {
  group: OrgFilePreviewer[];
  canEdit: boolean;
  busy: boolean;
  labelOf(plugin: string): string;
  onMove(i: number, delta: -1 | 1): void;
  onSwitch(p: OrgFilePreviewer, on: boolean): void;
  onClose(): void;
}) {
  const t = useTranslations("filePreviewers");
  const locale = uiLocale(useLocale());
  const name = group.map((p) => p.title[locale]).join(" / ");
  const rows: ItemListRow[] = group.map((p, i) => {
    const title = p.title[locale];
    return {
      id: keyOf(p),
      tag: { label: String(i + 1) },
      title,
      meta: t("source", { plugin: labelOf(p.plugin) }),
      ...(canEdit
        ? {
            actions: (
              <Stack direction="row" gap={4} align="center">
                <IconButton
                  label={t("moveUp", { name: title })}
                  icon={<Icon name="arrow-up" size={14} />}
                  disabled={busy || i === 0}
                  onClick={() => onMove(i, -1)}
                />
                <IconButton
                  label={t("moveDown", { name: title })}
                  icon={<Icon name="arrow-down" size={14} />}
                  disabled={busy || i === group.length - 1}
                  onClick={() => onMove(i, 1)}
                />
                <Switch
                  label={t("enableLabel", { name: title })}
                  checked={!p.disabled}
                  disabled={busy}
                  onChange={(on) => onSwitch(p, on)}
                />
              </Stack>
            ),
          }
        : { status: { label: p.disabled ? t("off") : t("on") } }),
    };
  });
  const builtin = group.some((p) => builtinTakes(p.accepts));
  return (
    <Sheet
      open
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
      title={t("orderTitle", { name })}
      width={480}
    >
      <Stack gap={12}>
        <ItemList label={t("orderTitle", { name })} rows={rows} />
        {builtin && (
          <Text variant="small" tone="muted">
            {t("afterBuiltin")}
          </Text>
        )}
        <Text variant="prose" tone="muted">
          {t("orderHint")}
        </Text>
      </Stack>
    </Sheet>
  );
}
