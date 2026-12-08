"use client";

import {
  Button,
  Callout,
  EmptyState,
  FormSection,
  ListPage,
  LoadingFormSection,
  type PageHeaderProps,
  Stack,
  Text,
  TextLink,
} from "@capybara-hq/design";
import { useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import type { ComponentProps, ComponentType, ReactNode } from "react";
import type { ExtensionList } from "../../../../components/AdminExtensionPanels";
import { AdminModelServices } from "../../../../components/AdminModelServices";
import { ErrorFrame } from "../../../../components/ErrorFrame";
import { NoAccess } from "../../../../components/NoAccess";
import { usePurposeDrafts } from "../../../../components/PurposeEditor";
import { usePagePath, usePathWord } from "../../../../components/shell/path";
import {
  type AdminProvider,
  type ModelsTab,
  type PurposeTarget,
  type PurposeView,
  parseModelsTab,
  putAdminPurpose,
} from "../../../../lib/models";
import {
  adminExtensionsQuery,
  adminModelsQuery,
  adminPurposesQuery,
} from "../../../../lib/query/admin";
import { platformCapabilityQuery } from "../../../../lib/query/capability-admin";
import { keys } from "../../../../lib/query/keys";
import { useAppMutation } from "../../../../lib/query/mutation";
import { usePageQuery } from "../../../../lib/query/page-query";
import { useAdmin } from "../../../../lib/query/workspace";
import type { Me } from "../../../../lib/session";
import { useUrlTab } from "../../../../lib/url-tab";
import NotFound from "../../not-found";
import { ProvidersSection } from "../capabilities/ProviderControls";

/**
 * The purposes while they load, as PurposeEditor draws them: the kernel's ten (eval, title,
 * command review, web extraction, compaction, the three sub-agent tiers, image generation,
 * vision), each its own section (a title and its one line over the model select), so the count,
 * and with it the template's columns, does not change on load.
 */
const LOADING_PURPOSES = [
  "eval",
  "title",
  "review",
  "web_fetch",
  "compaction",
  "subagent_fast",
  "subagent_standard",
  "subagent_capable",
  "image",
  "vision",
];

/** The Model services rows while they load: a name over its id and version. */
const LOADING_SERVICES = [{ lines: 2 }, { lines: 2 }];

/** The installed and available model services, and the platform's purpose defaults. */
export default function AdminModelsView({
  tab = "models",
  capability = false,
  frame: Frame = LegacyModelsFrame,
}: {
  tab?: ModelsTab;
  capability?: boolean;
  frame?: ComponentType<ModelsFrameProps>;
}) {
  const gate = useAdmin();
  if (gate.kind === "pending") return null;
  if (gate.kind === "noAccess") return <NoAccess need={gate.need} />;
  return <AdminModelsRead me={gate.me} initialTab={tab} capability={capability} frame={Frame} />;
}

function AdminModelsRead({
  me,
  initialTab,
  capability,
  frame: Frame,
}: {
  me: Me;
  initialTab: ModelsTab;
  capability: boolean;
  frame: ComponentType<ModelsFrameProps>;
}) {
  const scope = usePagePath("admin");
  const pw = usePathWord("admin");
  const t = useTranslations("models");
  const models = usePageQuery(adminModelsQuery());
  const purposes = usePageQuery(adminPurposesQuery());
  const extensions = usePageQuery(adminExtensionsQuery());
  const [tab, setTab] = useUrlTab(initialTab, parseModelsTab, "models");
  const header = {
    path: [...scope, pw("models")],
    title: t("admin.title"),
    tabs: (["models", "purposes"] as const).map((id) => ({
      id,
      label: t(`tabs.${id}`),
      onSelect: () => setTab(id),
    })),
    activeTab: tab,
    description: t("admin.pageDescription"),
  };
  {
    const reads = [models, purposes, extensions] as const;
    if (reads.some((r) => r.kind === "notFound")) return <NotFound />;
    for (const r of reads) if (r.kind === "error") return <ErrorFrame reset={r.retry} />;
    if (reads.some((r) => r.kind === "loading")) {
      return (
        <Frame header={header} loading>
          {tab === "models" ? (
            <FormSection
              id="services"
              layout="stacked"
              title={t("admin.setup.title")}
              description={t("admin.setup.description")}
              loading={{ items: LOADING_SERVICES }}
            />
          ) : (
            LOADING_PURPOSES.map((key) => (
              <LoadingFormSection key={key} fields={[{ control: "select" }]} />
            ))
          )}
        </Frame>
      );
    }
  }
  return (
    <ModelsBody
      header={header}
      tab={tab}
      providers={models.kind === "ready" ? models.data.providers : []}
      purposes={purposes.kind === "ready" ? purposes.data.purposes : []}
      extensions={extensions.kind === "ready" ? extensions.data : undefined}
      orgId={me.currentOrgId}
      capability={capability}
      frame={Frame}
    />
  );
}

function ModelsBody({
  header,
  tab,
  providers,
  purposes,
  extensions,
  orgId,
  capability,
  frame: Frame,
}: {
  header: PageHeaderProps;
  tab: ModelsTab;
  providers: AdminProvider[];
  purposes: PurposeView[];
  extensions: ExtensionList | undefined;
  orgId: string | null;
  capability: boolean;
  frame: ComponentType<ModelsFrameProps>;
}) {
  const t = useTranslations("models");
  const qc = useQueryClient();
  const okProviders = providers.filter((p) => p.status === "ok" && p.available !== false);
  // The answer is the saved purpose: it replaces that purpose in the cache (a functional update:
  // the ActionRow saves several purposes at once). The current org's purposes show the deployment
  // default, so they are read again.
  const put = useAppMutation({
    fn: (v: { purpose: string; target: PurposeTarget | null }) =>
      putAdminPurpose(v.purpose, v.target),
    invalidates: () => [
      keys.deployment().platformAuditAll(),
      ...(orgId === null
        ? []
        : [keys.org(orgId).orgPurposes(), keys.org(orgId).purposeAvailability()]),
    ],
  });
  const replacePurpose = (v: PurposeView) =>
    qc.setQueryData<{ purposes: PurposeView[] }>(adminPurposesQuery().queryKey, (d) =>
      d === undefined
        ? d
        : { ...d, purposes: d.purposes.map((p) => (p.purpose === v.purpose ? v : p)) },
    );
  const { sections, actionRow } = usePurposeDrafts({
    purposes,
    providers: okProviders,
    scope: "deployment",
    save: (purpose, target) => put.mutateAsync({ purpose, target }).then((r) => r.purpose),
    onSaved: replacePurpose,
  });

  if (tab === "purposes") {
    // The drafts live in this component: a switch to the models tab and back keeps them. One section per
    // purpose, siblings, so the template counts them (three or more stand in columns).
    return (
      <Frame header={header} actionRow={actionRow}>
        {sections.length > 0 ? sections : <EmptyState text={t("purpose.none")} />}
      </Frame>
    );
  }

  return (
    <Frame header={header}>
      {extensions === undefined ? null : capability ? (
        <CapabilityModelServices
          extensions={extensions.extensions}
          drainSeconds={extensions.drainSeconds}
          providers={providers}
          orgId={orgId}
        />
      ) : (
        <AdminModelServices
          extensions={extensions.extensions}
          providers={providers}
          drainSeconds={extensions.drainSeconds}
          orgId={orgId}
        />
      )}
    </Frame>
  );
}

export type ModelsFrameProps = {
  header: PageHeaderProps;
  loading?: boolean;
  actionRow?: ComponentProps<typeof ListPage>["actionRow"];
  children: ReactNode;
};

function LegacyModelsFrame({ header, loading, actionRow, children }: ModelsFrameProps) {
  return (
    <ListPage
      header={header}
      {...(loading ? { loading: { keep: true } } : {})}
      {...(actionRow === undefined ? {} : { actionRow })}
    >
      {children}
    </ListPage>
  );
}

function CapabilityModelServices(props: ComponentProps<typeof AdminModelServices>) {
  const t = useTranslations("platformCapability");
  const ta = useTranslations("models.admin");
  const status = useTranslations("models.serviceStatus");
  const common = useTranslations("common");
  const read = usePageQuery(platformCapabilityQuery("model-provider"));
  if (read.kind === "loading") {
    return (
      <FormSection id="providers" title={t("providers")} loading={{ items: LOADING_SERVICES }} />
    );
  }
  if (read.kind !== "ready") {
    return (
      <FormSection id="providers" title={t("providers")}>
        <Callout
          tone="fail"
          {...(read.kind === "error"
            ? { action: { label: common("retry"), onSelect: read.retry } }
            : {})}
        >
          {t("loadFailed")}
        </Callout>
      </FormSection>
    );
  }

  const modelOf = new Map(props.providers.map((provider) => [provider.plugin, provider]));
  const extensionOf = new Map(props.extensions.map((extension) => [extension.name, extension]));
  const labels = read.data.providers.map(({ extension }) => {
    const known = extensionOf.get(extension);
    const model = modelOf.get(extension);
    return {
      name: extension,
      displayName: known?.displayName ?? model?.displayName ?? null,
      icon: known?.icon ?? model?.icon ?? null,
    };
  });
  return (
    <AdminModelServices
      {...props}
      providerSetup={{
        registered: new Set(read.data.providers.map(({ extension }) => extension)),
        render: (configure) => (
          <ProvidersSection
            point="model-provider"
            providers={read.data.providers}
            extensions={labels}
            orgId={props.orgId}
            details={({ extension }, label) => {
              const model = modelOf.get(extension);
              const known = extensionOf.get(extension);
              const state =
                model?.status === "error"
                  ? status("connectionFailed")
                  : model?.status === "org_configured"
                    ? status("orgConfigured")
                    : model === undefined
                      ? null
                      : status("modelCount", { count: model.models.length });
              return (
                <Stack direction="row" gap={8} align="center">
                  {state !== null && (
                    <Text variant="small" tone={model?.status === "error" ? "fail" : "muted"}>
                      {state}
                    </Text>
                  )}
                  {known !== undefined && (
                    <TextLink href={`/admin/capabilities/models/${encodeURIComponent(extension)}`}>
                      {t("modelDetails")}
                    </TextLink>
                  )}
                  {known?.configurable && (
                    <Button
                      density="dense"
                      aria-label={ta("setup.configureLabel", { plugin: label })}
                      onClick={() => configure(extension)}
                    >
                      {ta("setup.configure")}
                    </Button>
                  )}
                </Stack>
              );
            }}
          />
        ),
      }}
    />
  );
}
