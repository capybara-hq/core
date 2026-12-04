"use client";

import { Sheet, Stack, Subsection, versionLabel } from "@capybara-hq/design";
import { useQueryClient } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import type { AdminExtension } from "../lib/admin-extensions";
import { extensionLabel, labelLocale } from "../lib/extension-label";
import { adminDeploymentExtensionHref } from "../lib/plugin-surface";
import { adminExtensionsQuery, extensionChangeKeys } from "../lib/query/admin";
import { keys } from "../lib/query/keys";
import { ExtensionStatusMark } from "./AdminExtensionParts";
import { useDeploymentConfig } from "./ExtensionDeploymentConfig";

/**
 * One model service's deployment config in a Sheet: the status line, the config form (its save
 * in the footer) and the org copies; its extension page (lifecycle, replicas, permissions) opens
 * from the head.
 */
export function ModelServiceSheet({
  plugin,
  drainSeconds,
  orgId,
  onClose,
}: {
  plugin: AdminExtension;
  drainSeconds: number;
  orgId: string | null;
  onClose(): void;
}) {
  const t = useTranslations("admin.extensions");
  const lang = labelLocale(useLocale());
  const qc = useQueryClient();
  // A save may change the extension's state, the platform's models and the org's readiness.
  const config = useDeploymentConfig({
    name: plugin.name,
    drainSeconds,
    pending: plugin.status === "pending_config",
    enabled: plugin.configurable,
    sheet: true,
    onChanged: () => {
      for (const queryKey of [
        adminExtensionsQuery().queryKey,
        keys.deployment().adminModels(),
        ...extensionChangeKeys(orgId),
      ])
        void qc.invalidateQueries({ queryKey });
    },
  });
  const label = extensionLabel(plugin, lang);
  return (
    <Sheet
      open
      onOpenChange={(o) => {
        if (!o) onClose();
      }}
      title={label}
      mark={{ text: label, image: plugin.icon ?? null }}
      meta={[plugin.displayName ? plugin.name : null, versionLabel(plugin.version)]
        .filter((x): x is string => x !== null)
        .join(" · ")}
      width={720}
      openHref={adminDeploymentExtensionHref(plugin.name)}
      dirty={config.dirty}
      {...(config.save !== null ? { footer: config.save } : {})}
    >
      <Stack gap={16}>
        <ExtensionStatusMark status={plugin.status} orgsNeedingConfig={plugin.orgsNeedingConfig} />
        {config.notice}
        {config.form !== null && (
          <Subsection title={t("detail.sections.config")} variant="divided">
            {config.form}
          </Subsection>
        )}
        {config.copies}
      </Stack>
    </Sheet>
  );
}
