"use client";

import { Sheet, Stack, versionLabel } from "@capybara-hq/design";
import { useQuery } from "@tanstack/react-query";
import { useLocale } from "next-intl";
import { useMemo } from "react";
import type { AdminExtension } from "../lib/admin-extensions";
import { type CapabilityGroup, capabilitySections, pointName } from "../lib/capability-sections";
import { extensionLabel, labelLocale } from "../lib/extension-label";
import { adminDeploymentExtensionHref } from "../lib/plugin-surface";
import { extensionConfigQuery } from "../lib/query/admin";
import { retryOnMountOf } from "../lib/query/client";
import { ExtensionStatusMark } from "./AdminExtensionParts";
import { deploymentForm } from "./config-form/deployment";
import {
  CapabilitySheetBody,
  ConfigReadState,
  useCapabilityConfig,
  useCapabilityTitle,
} from "./plugins/ExtensionCapabilitySection";

/**
 * One model service in a Sheet (multi-capability extension pages spec §4): the extension page's
 * 模型服务 section drawn as a Sheet. The status line, the model-provider fields as a divided
 * region (their save in the footer) and the org copies of those fields; the extension page
 * (lifecycle, replicas, permissions, its other capabilities) opens from the head.
 * english-comments-ok: quotes the zh UI labels the spec names.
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
  const lang = labelLocale(useLocale());
  const titleOf = useCapabilityTitle();
  const fq = extensionConfigQuery(plugin.name);
  const read = useQuery({
    ...fq,
    enabled: plugin.configurable,
    retryOnMount: retryOnMountOf(fq.queryKey),
  });
  const view = read.data;
  const schema = useMemo(
    () => (view?.configurable && view.fields.length > 0 ? deploymentForm(view).schema : null),
    [view],
  );
  const groups = useMemo(
    () => capabilitySections(schema, plugin.provides),
    [schema, plugin.provides],
  );
  const point =
    plugin.provides.find((p) => pointName(p) === "model-provider") ?? "model-provider@2";
  // The model provider's fields; an unhinted package with several points keeps them in 配置 (english-comments-ok: zh UI label)
  const group: CapabilityGroup = groups.find((g) => g.id === point) ??
    groups.find((g) => g.id === "config") ?? { id: point, fields: [] };
  const label = extensionLabel(plugin, lang);
  const config = useCapabilityConfig(
    {
      extension: plugin,
      group,
      groups,
      schema,
      label,
      drainSeconds,
      orgId,
      orgsHref: null,
    },
    { sheet: true },
  );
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
        {plugin.configurable && view === undefined ? (
          <ConfigReadState failed={read.isError} retry={() => void read.refetch()} />
        ) : (
          <CapabilitySheetBody config={config} title={titleOf(group.id)} />
        )}
      </Stack>
    </Sheet>
  );
}
