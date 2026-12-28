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
import { setupReady } from "../../../../../lib/agents";
import type { OrgModelProvider } from "../../../../../lib/models";
import { extensionHref } from "../../../../../lib/plugin-surface";
import { orgExtensionsQuery } from "../../../../../lib/query/channels";
import { retryOnMountOf } from "../../../../../lib/query/client";
import { keys } from "../../../../../lib/query/keys";
import { usePageQuery } from "../../../../../lib/query/page-query";
import { modelsCatalogQuery, orgPurposesQuery } from "../../../../../lib/query/settings";
import { readinessQuery } from "../../../../../lib/query/shell";
import { useWorkspace } from "../../../../../lib/query/workspace";

export default function OrgModelProviderView({ plugin }: { plugin: string }) {
  const ws = useWorkspace({ min: "admin", setup: "step" });
  if (ws.kind === "pending" || ws.kind === "noOrg") return null;
  if (ws.kind === "noAccess") return <NoAccess need={ws.need} />;
  return <OrgModelServiceDetail key={plugin} plugin={plugin} orgId={ws.orgId} />;
}

function OrgModelServiceDetail({ plugin, orgId }: { plugin: string; orgId: string }) {
  const readiness = useQuery(readinessQuery(orgId)).data;
  const setup = readiness !== undefined && !setupReady(readiness);
  const pw = usePathWord("org");
  const tc = useTranslations("capabilityEntry");
  const path = usePagePath(
    "org",
    { label: tc("customize"), href: "/capabilities" },
    pw("models", "/capabilities/models"),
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
      <DetailPage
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
  if (!setup && provider === undefined) notFound();
  const name = row.label;
  // Configuration lives on the extension's tab of the Plugins surface
  const configHref = extensionHref(row.ext);
  const pending = actions.busy[plugin] !== undefined;
  const configure = t("org.providers.configure");
  const status = provider?.status ?? (row.needsConfig ? "needs_config" : undefined);

  return (
    <DetailPage
      header={{
        path: [...path, { label: name }],
        title: name,
        description: `${plugin} · ${versionLabel(row.ext.version)}`,
        avatar: <ObjectMark text={name} image={row.ext.icon ?? provider?.icon ?? null} size={40} />,
        ...(row.overrides
          ? { actions: [{ label: configure, variant: "primary", href: configHref }] }
          : {}),
        ...(!setup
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
        <OrgModelServiceContent
          row={row}
          provider={provider}
          status={status}
          name={name}
          orgId={orgId}
          configHref={configHref}
          configure={configure}
          pending={pending}
          onEnable={() => void actions.toggle(row, true)}
        />
      </Stack>
      {actions.switchOffDialog}
    </DetailPage>
  );
}

type ServiceRow = ReturnType<typeof useOrgModelServiceActions>["rows"][number];

function OrgModelServiceContent({
  row,
  provider,
  status,
  name,
  orgId,
  configHref,
  configure,
  pending,
  onEnable,
}: {
  row: ServiceRow;
  provider: OrgModelProvider | undefined;
  status: OrgModelProvider["status"] | "needs_config" | undefined;
  name: string;
  orgId: string;
  configHref: string;
  configure: string;
  pending: boolean;
  onEnable(): void;
}) {
  const t = useTranslations("models");
  if (!row.ext.enabled) {
    return (
      <Card>
        <Stack gap={16} align="start">
          <Text variant="prose">{t("org.detail.disabled", { provider: name })}</Text>
          {!row.locked && (
            <Button variant="primary" loading={pending} disabled={pending} onClick={onEnable}>
              {t("org.detail.enable")}
            </Button>
          )}
        </Stack>
      </Card>
    );
  }
  if (status === "needs_config") {
    return (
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
  }
  if (provider?.status === "error") {
    return (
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
  }
  if (provider?.status === "ok") {
    return <OrgModelTables provider={provider} name={name} orgId={orgId} />;
  }
  return <EmptyState text={t("catalog.none")} />;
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
