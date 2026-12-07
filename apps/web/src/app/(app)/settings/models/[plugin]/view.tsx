"use client";

import {
  Button,
  Card,
  DetailPage,
  EmptyState,
  ErrorDetail,
  LinkButton,
  ObjectMark,
  Stack,
  Text,
  versionLabel,
} from "@capybara-hq/design";
import { useQuery } from "@tanstack/react-query";
import { notFound } from "next/navigation";
import { useTranslations } from "next-intl";
import type { ComponentProps, ReactNode } from "react";
import { ErrorFrame } from "../../../../../components/ErrorFrame";
import { ModelCatalog } from "../../../../../components/ModelCatalog";
import { useModelDisabling } from "../../../../../components/ModelDisabling";
import { NoAccess } from "../../../../../components/NoAccess";
import {
  modelProvidersOf,
  OrgModelServiceSwitch,
  useOrgModelServiceActions,
} from "../../../../../components/OrgModelProviders";
import { usePagePath, usePathWord } from "../../../../../components/shell/path";
import type { OrgModelProvider } from "../../../../../lib/models";
import { extensionHref } from "../../../../../lib/plugin-surface";
import { orgExtensionsQuery } from "../../../../../lib/query/channels";
import { retryOnMountOf } from "../../../../../lib/query/client";
import { keys } from "../../../../../lib/query/keys";
import { usePageQuery } from "../../../../../lib/query/page-query";
import { modelsCatalogQuery, orgPurposesQuery } from "../../../../../lib/query/settings";
import { useWorkspace } from "../../../../../lib/query/workspace";

type RenderDetail = (props: ComponentProps<typeof DetailPage>) => ReactNode;

function ModelDetailFrame({ header, ...props }: ComponentProps<typeof DetailPage>) {
  return <DetailPage {...props} header={{ ...header, path: header.path }} />;
}

export default function OrgModelProviderView({ plugin }: { plugin: string }) {
  return <OrgModelProviderRoute plugin={plugin} render={ModelDetailFrame} />;
}

export function OrgModelProviderRoute({
  plugin,
  capability = false,
  render,
}: {
  plugin: string;
  capability?: boolean;
  render: RenderDetail;
}) {
  const ws = useWorkspace({ min: "admin", setup: "step" });
  if (ws.kind === "pending" || ws.kind === "noOrg") return null;
  if (ws.kind === "noAccess") return <NoAccess need={ws.need} />;
  return (
    <OrgModelServiceDetail
      key={plugin}
      plugin={plugin}
      orgId={ws.orgId}
      capability={capability}
      render={render}
    />
  );
}

function OrgModelServiceDetail({
  plugin,
  orgId,
  capability,
  render: Frame,
}: {
  plugin: string;
  orgId: string;
  capability: boolean;
  render: RenderDetail;
}) {
  const pw = usePathWord("org");
  const tc = useTranslations("capabilityEntry");
  const path = usePagePath(
    "org",
    capability
      ? { label: tc("customize"), href: "/capabilities" }
      : pw("settings", "/settings/organization"),
    pw("models", capability ? "/capabilities/models" : "/settings/models"),
  );
  const t = useTranslations("models");
  const extensions = usePageQuery(orgExtensionsQuery(orgId));
  const catalog = usePageQuery(modelsCatalogQuery(orgId));
  const services = extensions.kind === "ready" ? modelProvidersOf(extensions.data.extensions) : [];
  const actions = useOrgModelServiceActions(orgId, services);
  const row = actions.rows.find((entry) => entry.ext.plugin === plugin);

  if (extensions.kind === "notFound" || catalog.kind === "notFound") notFound();
  if (extensions.kind === "error") return <ErrorFrame reset={extensions.retry} />;
  if (extensions.kind === "ready" && (row === undefined || row.unavailable)) notFound();
  if (catalog.kind === "error") return <ErrorFrame reset={catalog.retry} />;
  if (catalog.kind === "loading" || row === undefined) {
    return (
      <Frame
        header={{
          path: [...path, { label: plugin }],
          title: "",
          loading: { title: true, avatar: true, actions: 2 },
        }}
        loading={{ content: [{ kind: "lines" }, { kind: "lines", lines: 3 }] }}
      />
    );
  }

  const provider = catalog.data.providers.find((entry) => entry.plugin === plugin);
  if (capability && provider === undefined) notFound();
  const name = row.label;
  // Configuration lives on the extension's tab of the Plugins surface
  const configHref = extensionHref(row.ext);
  const pending = actions.busy[plugin] !== undefined;
  const configure = t("org.providers.configure");
  const status = provider?.status ?? (row.needsConfig ? "needs_config" : undefined);

  let content = <EmptyState text={t("catalog.none")} />;
  if (!row.ext.enabled) {
    content = (
      <Card>
        <Stack gap={16} align="start">
          <Text variant="prose">{t("org.detail.disabled", { provider: name })}</Text>
          {!row.locked && (
            <Button
              variant="primary"
              loading={pending}
              disabled={pending}
              onClick={() => void actions.toggle(row, true)}
            >
              {t("org.detail.enable")}
            </Button>
          )}
        </Stack>
      </Card>
    );
  } else if (status === "needs_config") {
    content = (
      <Card>
        <Stack gap={16} align="start">
          <Text variant="prose">{t("org.detail.needsConfig", { provider: name })}</Text>
          {row.overrides && (
            <LinkButton variant="primary" href={configHref}>
              {configure}
            </LinkButton>
          )}
        </Stack>
      </Card>
    );
  } else if (provider?.status === "error") {
    content = (
      <Stack gap={16} align="start">
        <ErrorDetail
          summary={t("admin.providerError", { provider: name })}
          {...(provider.error === undefined ? {} : { detail: provider.error })}
        />
        {row.overrides && (
          <LinkButton variant="primary" href={configHref}>
            {t("org.detail.checkConfig")}
          </LinkButton>
        )}
      </Stack>
    );
  } else if (provider?.status === "ok") {
    content = <OrgModelTables provider={provider} name={name} orgId={orgId} />;
  }

  return (
    <Frame
      header={{
        path: [...path, { label: name }],
        title: name,
        description: `${plugin} · ${versionLabel(row.ext.version)}`,
        avatar: <ObjectMark text={name} image={row.ext.icon ?? provider?.icon ?? null} size={40} />,
        ...(row.overrides
          ? { actions: [{ label: configure, variant: "primary", href: configHref }] }
          : {}),
        ...(capability
          ? {}
          : {
              controls: (
                <Stack direction="row" gap={8} align="center">
                  <Text variant="small">{t("org.detail.enable")}</Text>
                  <OrgModelServiceSwitch row={row} actions={actions} />
                </Stack>
              ),
            }),
      }}
    >
      <Stack gap={16}>
        {actions.problems}
        {content}
      </Stack>
      {actions.switchOffDialog}
    </Frame>
  );
}

function OrgModelTables({
  provider,
  name,
  orgId,
}: {
  provider: OrgModelProvider;
  name: string;
  orgId: string;
}) {
  const t = useTranslations("models.catalog");
  const query = orgPurposesQuery(orgId);
  const purposes = useQuery({ ...query, retryOnMount: retryOnMountOf(query.queryKey) });
  const disabling = useModelDisabling({
    scope: { orgId },
    purposes: purposes.data?.purposes ?? [],
    invalidates: () => [
      keys.org(orgId).models(),
      keys.org(orgId).modelsCatalog(),
      keys.org(orgId).purposeAvailability(),
    ],
  });
  return (
    <Stack gap={16}>
      {disabling.notice}
      <Text variant="prose" tone="muted">
        {t("orgDescription")}
      </Text>
      <ModelCatalog
        provider={name}
        models={provider.models}
        pending={disabling.pending}
        onChange={(change) => disabling.change(provider.provider, change)}
      />
    </Stack>
  );
}
