"use client";

import {
  Sheet,
  Skeleton,
  Stack,
  Subsection,
  Text,
  TextLink,
  versionLabel,
} from "@capybara-hq/design";
import { useQuery } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { useMemo } from "react";
import type { AdminExtension } from "../lib/admin-extensions";
import { type CapabilityGroup, capabilitySections, pointName } from "../lib/capability-sections";
import { extensionLabel, labelLocale } from "../lib/extension-label";
import { adminExtensionHref } from "../lib/plugin-surface";
import { adminExtensionsQuery, extensionConfigQuery } from "../lib/query/admin";
import { retryOnMountOf } from "../lib/query/client";
import { ExtensionStatusMark } from "./AdminExtensionParts";
import { deploymentForm } from "./config-form/deployment";
import {
  LoginCallback,
  LoginSettings,
  LoginSourceError,
  LoginSwitch,
  useLoginSource,
} from "./LoginSourceSection";
import {
  ConfigReadState,
  useCapabilityConfig,
  useCapabilityList,
  useCapabilityTitle,
} from "./plugins/ExtensionCapabilitySection";

/** The anchor of the 登录 section on the extension page. (english-comments-ok: zh UI label) */
export const LOGIN_SECTION_ANCHOR = "#capability-identity-source";

/**
 * The 登录 Sheet (multi-capability extension pages spec §4, §7; decision 3): a login method of
 * 部署设置 › 登录方式 opened in place, beside the order list. It is the extension page's 登录
 * section drawn as a Sheet: the status line (and the other capabilities the extension provides,
 * on its page), the 登录 region (the switch, unlinked accounts, trusted tenants), the 登录配置
 * region (the identity-source fields, platform only, and the callback URL) with their save in
 * the footer, and 打开扩展页 to `…#capability-identity-source` (also the head's open link).
 * english-comments-ok: quotes the zh UI labels the spec names.
 */
export function LoginMethodSheet({ plugin, onClose }: { plugin: string; onClose(): void }) {
  const t = useTranslations("extensionCapability.sheet");
  const q = adminExtensionsQuery();
  const read = useQuery({ ...q, retryOnMount: retryOnMountOf(q.queryKey) });
  const lang = labelLocale(useLocale());
  const ext = read.data?.extensions.find((e) => e.name === plugin);
  if (ext === undefined) {
    return (
      <Sheet
        open
        onOpenChange={(o) => {
          if (!o) onClose();
        }}
        title={plugin}
        width={720}
      >
        {read.data === undefined ? (
          <Skeleton rows={4} />
        ) : (
          <Text variant="prose" tone="muted">
            {t("notFound")}
          </Text>
        )}
      </Sheet>
    );
  }
  return (
    <LoadedSheet
      ext={ext}
      label={extensionLabel(ext, lang)}
      drainSeconds={read.data?.drainSeconds ?? 0}
      onClose={onClose}
    />
  );
}

function LoadedSheet({
  ext,
  label,
  drainSeconds,
  onClose,
}: {
  ext: AdminExtension;
  label: string;
  drainSeconds: number;
  onClose(): void;
}) {
  const t = useTranslations("extensionCapability.sheet");
  const list = useCapabilityList();
  const titleOf = useCapabilityTitle();
  const fq = extensionConfigQuery(ext.name);
  const configRead = useQuery({
    ...fq,
    enabled: ext.configurable,
    retryOnMount: retryOnMountOf(fq.queryKey),
  });
  const config = configRead.data;
  const configLoading = ext.configurable && config === undefined;
  const schema = useMemo(
    () => (config?.configurable && config.fields.length > 0 ? deploymentForm(config).schema : null),
    [config],
  );
  const groups = useMemo(() => capabilitySections(schema, ext.provides), [schema, ext.provides]);
  const point = ext.provides.find((p) => pointName(p) === "identity-source") ?? "identity-source@1";
  const group: CapabilityGroup = groups.find((g) => g.id === point) ?? { id: point, fields: [] };
  const parts = useCapabilityConfig(
    {
      extension: ext,
      group,
      groups,
      schema,
      label,
      drainSeconds,
      orgId: null,
      orgsHref: null,
    },
    { sheet: true },
  );
  const login = useLoginSource(ext.name, ext.status === "pending_config");
  const others = ext.provides.filter((p) => p !== point).map(titleOf);
  const pageHref = `${adminExtensionHref(ext)}${LOGIN_SECTION_ANCHOR}`;
  return (
    <Sheet
      open
      onOpenChange={(o) => {
        if (!o) onClose();
      }}
      title={label}
      mark={{ text: label, image: ext.icon ?? null }}
      meta={t("meta", { capability: titleOf(point), version: versionLabel(ext.version) })}
      width={720}
      openHref={pageHref}
      dirty={parts.dirty}
      {...(parts.save !== null ? { footer: parts.save } : {})}
    >
      <Stack gap={16}>
        <Stack direction="row" gap={8} align="center" wrap>
          <ExtensionStatusMark status={ext.status} orgsNeedingConfig={ext.orgsNeedingConfig} />
          {others.length > 0 && (
            <Text variant="small" tone="muted">
              {t("alsoProvides", { name: label, capabilities: list(others) })}
            </Text>
          )}
        </Stack>
        <Subsection title={t("loginRegion")} variant="divided">
          {login.kind === "loading" && <Skeleton rows={2} />}
          {login.kind === "error" && <LoginSourceError error={login.error} retry={login.retry} />}
          {login.kind === "pending" && <LoginSwitch source={null} />}
          {login.kind === "ready" && (
            <>
              <LoginSwitch source={login.source} />
              <LoginSettings source={login.source} />
            </>
          )}
        </Subsection>
        {(parts.form !== null || login.kind === "ready" || configLoading) && (
          <Subsection title={t("loginConfig")} description={t("loginConfigHint")} variant="divided">
            {configLoading ? (
              <ConfigReadState
                failed={configRead.isError}
                retry={() => void configRead.refetch()}
              />
            ) : (
              <>
                {parts.notice}
                {parts.form}
              </>
            )}
            {login.kind === "ready" && <LoginCallback source={login.source} />}
          </Subsection>
        )}
        <Text>
          <TextLink href={pageHref}>{t("openPage", { name: label })}</TextLink>
        </Text>
      </Stack>
    </Sheet>
  );
}
