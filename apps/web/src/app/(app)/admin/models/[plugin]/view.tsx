"use client";

import {
  Button,
  Card,
  DetailPage,
  EmptyState,
  ErrorDetail,
  ObjectMark,
  type PageHeaderProps,
  Stack,
  Text,
  versionLabel,
} from "@capybara-hq/design";
import { useQuery } from "@tanstack/react-query";
import { notFound } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import { type ComponentProps, type ComponentType, useState } from "react";
import { ErrorFrame } from "../../../../../components/ErrorFrame";
import { useModelDisabling } from "../../../../../components/ModelDisabling";
import { ModelServiceSheet } from "../../../../../components/ModelServiceSheet";
import { NoAccess } from "../../../../../components/NoAccess";
import { usePagePath, usePathWord } from "../../../../../components/shell/path";
import { extensionLabel, labelLocale } from "../../../../../lib/extension-label";
import { type AdminModels, type AdminProvider, isModelService } from "../../../../../lib/models";
import { adminExtensionHref } from "../../../../../lib/plugin-surface";
import {
  adminExtensionsQuery,
  adminModelsQuery,
  adminPurposesQuery,
} from "../../../../../lib/query/admin";
import { retryOnMountOf } from "../../../../../lib/query/client";
import { keys } from "../../../../../lib/query/keys";
import { usePageQuery } from "../../../../../lib/query/page-query";
import { useAdmin } from "../../../../../lib/query/workspace";
import { ProviderModels } from "../ProviderModels";

export default function AdminModelProviderView({
  plugin,
  capability = false,
  frame: Frame = LegacyModelDetailFrame,
}: {
  plugin: string;
  capability?: boolean;
  frame?: ComponentType<ModelDetailFrameProps>;
}) {
  const gate = useAdmin();
  if (gate.kind === "pending") return null;
  if (gate.kind === "noAccess") return <NoAccess need={gate.need} />;
  return (
    <ModelServiceDetail
      key={plugin}
      plugin={plugin}
      orgId={gate.me.currentOrgId}
      capability={capability}
      frame={Frame}
    />
  );
}

function ModelServiceDetail({
  plugin,
  orgId,
  capability,
  frame: Frame,
}: {
  plugin: string;
  orgId: string | null;
  capability: boolean;
  frame: ComponentType<ModelDetailFrameProps>;
}) {
  const pw = usePathWord("admin");
  const scope = usePagePath(
    "admin",
    pw("models", capability ? "/admin/capabilities/models" : "/admin/models"),
  );
  const t = useTranslations("models");
  const lang = labelLocale(useLocale());
  const models = usePageQuery(adminModelsQuery());
  const extensions = usePageQuery(adminExtensionsQuery());
  const [configuring, setConfiguring] = useState(false);
  const openConfig = () => setConfiguring(true);

  if (models.kind === "notFound" || extensions.kind === "notFound") notFound();
  if (extensions.kind === "error") return <ErrorFrame reset={extensions.retry} />;
  if (models.kind === "error") return <ErrorFrame reset={models.retry} />;
  if (extensions.kind === "loading" || models.kind === "loading") {
    return (
      <Frame
        header={{
          path: [...scope, { label: plugin }],
          title: "",
          loading: { title: true, avatar: true, actions: 2 },
        }}
        loading={{ content: [{ kind: "lines" }, { kind: "lines", lines: 3 }] }}
      />
    );
  }

  const extension = extensions.data.extensions.find((entry) => entry.name === plugin);
  const provider = models.data.providers.find((entry) => entry.plugin === plugin);
  if (extension === undefined || !isModelService(extension, provider)) notFound();

  const name = extensionLabel(extension, lang);
  const actions: PageHeaderProps["actions"] = [
    {
      label: t("admin.detail.extension"),
      variant: "default",
      href: adminExtensionHref({ name: plugin }),
    },
  ];
  if (extension.configurable) {
    actions.push({
      label: t("admin.detail.configure"),
      variant: "primary",
      onSelect: openConfig,
    });
  }

  let content = (
    <EmptyState
      text={extension.status === "enabled" ? t("catalog.none") : t("admin.detail.unavailable")}
    />
  );
  if (extension.status === "enabled" && provider !== undefined) {
    switch (provider.status) {
      case "ok":
        content = <ModelTables provider={provider} name={name} data={models.data} orgId={orgId} />;
        break;
      case "org_configured":
        content = (
          <Card>
            <Stack gap={16} align="start">
              <Text variant="prose">{t("admin.detail.orgConfigured", { provider: name })}</Text>
              {extension.configurable && (
                <Button variant="primary" onClick={openConfig}>
                  {t("admin.detail.configurePlatform")}
                </Button>
              )}
            </Stack>
          </Card>
        );
        break;
      case "error":
        content = (
          <Stack gap={16} align="start">
            <ErrorDetail
              summary={t("admin.providerError", { provider: name })}
              {...(provider.error === undefined ? {} : { detail: provider.error })}
            />
            {extension.configurable && (
              <Button variant="primary" onClick={openConfig}>
                {t("admin.detail.checkConfig")}
              </Button>
            )}
          </Stack>
        );
        break;
    }
  }
  return (
    <Frame
      header={{
        path: [...scope, { label: name }],
        title: name,
        description: `${plugin} · ${versionLabel(extension.version)}`,
        avatar: (
          <ObjectMark text={name} image={extension.icon ?? provider?.icon ?? null} size={40} />
        ),
        actions,
      }}
    >
      {content}
      {configuring && extension.configurable && (
        <ModelServiceSheet
          plugin={extension}
          drainSeconds={extensions.data.drainSeconds}
          orgId={orgId}
          onClose={() => setConfiguring(false)}
        />
      )}
    </Frame>
  );
}

export type ModelDetailFrameProps = ComponentProps<typeof DetailPage>;

function LegacyModelDetailFrame({ header, ...props }: ModelDetailFrameProps) {
  return <DetailPage {...props} header={{ ...header, path: header.path }} />;
}

function ModelTables({
  provider,
  name,
  data,
  orgId,
}: {
  provider: AdminProvider;
  name: string;
  data: AdminModels;
  orgId: string | null;
}) {
  const t = useTranslations("models.admin");
  const query = adminPurposesQuery();
  const purposes = useQuery({ ...query, retryOnMount: retryOnMountOf(query.queryKey) });
  const disabling = useModelDisabling({
    scope: "platform",
    purposes: purposes.data?.purposes ?? [],
    invalidates: () => [
      keys.deployment().adminModels(),
      keys.deployment().adminOverview(),
      keys.deployment().platformAuditAll(),
      ...(orgId === null ? [] : [keys.org(orgId).models(), keys.org(orgId).modelsCatalog()]),
    ],
  });
  return (
    <Stack gap={16}>
      {disabling.notice}
      <Text variant="prose" tone="muted">
        {t("providers.description", { currency: data.currency })}
      </Text>
      <ProviderModels
        provider={provider}
        name={name}
        data={data}
        pending={disabling.pending}
        onDisable={disabling.change}
      />
    </Stack>
  );
}
