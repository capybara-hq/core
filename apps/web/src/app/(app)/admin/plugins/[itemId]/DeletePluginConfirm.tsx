"use client";

import { Callout, DangerConfirm, Stack, Text, useToast } from "@capybara-hq/design";
import { useQuery } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { Link, useRouter } from "../../../../../i18n/navigation";
import type { AdminExtension } from "../../../../../lib/admin-extensions";
import { ApiClientError } from "../../../../../lib/api";
import { type CatalogItem, removeCatalogItem } from "../../../../../lib/catalog";
import { extensionLabel, labelLocale } from "../../../../../lib/extension-label";
import { adminExtensionHref } from "../../../../../lib/plugin-surface";
import { adminExtensionQuery, catalogItemQuery } from "../../../../../lib/query/admin";
import { pluginScopeChangeKeys } from "../../../../../lib/query/catalog";
import { retryOnMountOf } from "../../../../../lib/query/client";
import { useAppMutation } from "../../../../../lib/query/mutation";
import { useErrorMessage } from "../../../../../lib/use-error-message";

function formatDeleteError(
  error: unknown,
  item: CatalogItem,
  enabledExtension: AdminExtension | null,
  lang: ReturnType<typeof labelLocale>,
  t: ReturnType<typeof useTranslations<"catalog.admin">>,
  errorMessage: (e: unknown) => string,
): string {
  if (error instanceof ApiClientError && error.code === "catalog.extension_enabled") {
    const detail = error.rawDetails[0] as
      | { extension?: string; displayName?: { zh: string; en: string } | null }
      | undefined;
    const label =
      enabledExtension !== null
        ? extensionLabel(enabledExtension, lang)
        : extensionLabel(
            { name: detail?.extension ?? item.name, displayName: detail?.displayName ?? null },
            lang,
          );
    return t("detail.deleteExtensionEnabled", { name: label });
  }
  return errorMessage(error);
}

function DeleteExtensionNotice({
  enabledExtension,
  hasExtension,
  lang,
  onClose,
}: {
  enabledExtension: AdminExtension | null;
  hasExtension: boolean;
  lang: ReturnType<typeof labelLocale>;
  onClose: () => void;
}) {
  const t = useTranslations("catalog.admin");
  if (enabledExtension !== null) {
    return (
      <Callout tone="warn">
        <Stack gap={4}>
          <Text>
            {t("detail.deleteExtensionEnabled", {
              name: extensionLabel(enabledExtension, lang),
            })}
          </Text>
          <Text>
            <Link href={adminExtensionHref(enabledExtension)} onClick={onClose}>
              {t("detail.deleteConfirm.openExtension")}
            </Link>
          </Text>
        </Stack>
      </Callout>
    );
  }
  if (!hasExtension) return null;
  return (
    <Text variant="small" tone="muted">
      {t("detail.deleteConfirm.extensionNote")}
    </Text>
  );
}

/** Delete confirmation dialog for a catalog plugin item, warning when its extension is enabled. */
export function DeletePluginConfirm({
  open,
  onOpenChange,
  item,
  orgId,
  extName,
  deleted,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  item: CatalogItem;
  orgId: string | null;
  extName: string | null;
  deleted: boolean;
}) {
  const t = useTranslations("catalog.admin");
  const locale = useLocale();
  const lang = labelLocale(locale);
  const toast = useToast();
  const router = useRouter();
  const errorMessage = useErrorMessage();
  const remove = useAppMutation({
    fn: () => removeCatalogItem(item.id),
    invalidates: () => pluginScopeChangeKeys(orgId),
    forgetsOnLeave: () => [catalogItemQuery(item.id).queryKey],
  });
  // The plugin's extension on the deployment: while it is enabled the delete is refused (409
  // catalog.extension_enabled), so the confirm says so up front. Not installed: a 404, no data.
  const eq = adminExtensionQuery(extName ?? item.name);
  const deployed = useQuery({
    ...eq,
    enabled: extName !== null && !deleted,
    retry: false,
    retryOnMount: retryOnMountOf(eq.queryKey),
  }).data;
  const enabledExtension =
    deployed !== undefined && deployed.desired?.state === "enabled" ? deployed : null;

  return (
    <DangerConfirm
      open={open}
      onOpenChange={onOpenChange}
      title={t("detail.deleteConfirm.title", { name: item.name })}
      description={
        <Stack gap={8}>
          <Text>{t("detail.deleteConfirm.hint")}</Text>
          <DeleteExtensionNotice
            enabledExtension={enabledExtension}
            hasExtension={extName !== null}
            lang={lang}
            onClose={() => onOpenChange(false)}
          />
        </Stack>
      }
      confirmName={item.name}
      confirmLabel={t("detail.deleteConfirm.confirm")}
      confirmDisabled={enabledExtension !== null}
      onConfirm={async () => {
        await remove.mutateAsync(undefined).catch((e: unknown) => {
          throw new Error(formatDeleteError(e, item, enabledExtension, lang, t, errorMessage));
        });
        toast.success(t("detail.deletedToast", { name: item.name }));
        router.push("/admin/plugins");
      }}
    />
  );
}
