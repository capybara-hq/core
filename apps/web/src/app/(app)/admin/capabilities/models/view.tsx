"use client";

import {
  EmptyState,
  FormSection,
  LinkButton,
  LoadingFormSection,
  type PageHeaderProps,
  SettingsPage,
} from "@capybara-hq/design";
import { useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import type { ComponentProps } from "react";
import type { ExtensionList } from "../../../../../components/AdminExtensionPanels";
import { useAdminModelServices } from "../../../../../components/AdminModelServices";
import {
  LOADING_PROVIDERS,
  ProviderReadState,
  ProviderSection,
} from "../../../../../components/capabilities/ProviderSection";
import { ErrorFrame } from "../../../../../components/ErrorFrame";
import { NoAccess } from "../../../../../components/NoAccess";
import { usePurposeDrafts } from "../../../../../components/PurposeEditor";
import {
  type AdminProvider,
  type ModelsTab,
  type PurposeTarget,
  type PurposeView,
  parseModelsTab,
  putAdminPurpose,
} from "../../../../../lib/models";
import {
  adminExtensionsQuery,
  adminModelsQuery,
  adminPurposesQuery,
} from "../../../../../lib/query/admin";
import { platformCapabilityQuery } from "../../../../../lib/query/capability-admin";
import { keys } from "../../../../../lib/query/keys";
import { useAppMutation } from "../../../../../lib/query/mutation";
import { usePageQuery } from "../../../../../lib/query/page-query";
import { useAdmin } from "../../../../../lib/query/workspace";
import type { Me } from "../../../../../lib/session";
import { useUrlTab } from "../../../../../lib/url-tab";
import NotFound from "../../../not-found";
import { useCapabilityFrame } from "../CapabilityFrame";

/**
 * The purposes while they load, as PurposeEditor draws them: the kernel's eleven (eval, loop detection, title,
 * command review, web extraction, compaction, the three sub-agent tiers, image generation,
 * vision). Each purpose has its own section beside the capability menu.
 */
const LOADING_PURPOSES = [
  "eval",
  "loop_check",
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

/** The installed and available model services, and the platform's purpose defaults. */
export default function AdminModelsView({ tab = "models" }: { tab?: ModelsTab }) {
  const gate = useAdmin();
  if (gate.kind === "pending") return null;
  if (gate.kind === "noAccess") return <NoAccess need={gate.need} />;
  return <AdminModelsRead me={gate.me} initialTab={tab} />;
}

function AdminModelsRead({ me, initialTab }: { me: Me; initialTab: ModelsTab }) {
  const { path, title, ...frame } = useCapabilityFrame("models");
  const t = useTranslations("models");
  const models = usePageQuery(adminModelsQuery());
  const purposes = usePageQuery(adminPurposesQuery());
  const extensions = usePageQuery(adminExtensionsQuery());
  const [tab, setTab] = useUrlTab(initialTab, parseModelsTab, "models");
  const header = {
    path,
    title,
    tabs: (["models", "purposes"] as const).map((id) => ({
      id,
      label: t(`tabs.${id}`),
      onSelect: () => setTab(id),
    })),
    activeTab: tab,
    description: t("admin.pageDescription"),
  };
  const reads = [models, purposes, extensions] as const;
  if (reads.some((r) => r.kind === "notFound")) return <NotFound />;
  for (const r of reads) if (r.kind === "error") return <ErrorFrame reset={r.retry} />;
  if (models.kind !== "ready" || purposes.kind !== "ready" || extensions.kind !== "ready") {
    return (
      <SettingsPage {...frame} header={header} loading={{}}>
        {tab === "models" ? (
          <FormSection
            id="services"
            title={t("admin.setup.title")}
            description={t("admin.setup.description")}
            loading={{ providers: LOADING_PROVIDERS }}
          />
        ) : (
          LOADING_PURPOSES.map((key) => (
            <LoadingFormSection key={key} fields={[{ control: "select" }]} />
          ))
        )}
      </SettingsPage>
    );
  }
  return (
    <ModelsBody
      header={header}
      tab={tab}
      providers={models.data.providers}
      purposes={purposes.data.purposes}
      extensions={extensions.data}
      orgId={me.currentOrgId}
      frame={frame}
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
  frame,
}: {
  header: PageHeaderProps;
  tab: ModelsTab;
  providers: AdminProvider[];
  purposes: PurposeView[];
  extensions: ExtensionList;
  orgId: string | null;
  frame: Pick<ComponentProps<typeof SettingsPage>, "nav" | "activeNav">;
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
    // Keep purpose drafts when switching between the models and purposes tabs.
    return (
      <SettingsPage {...frame} header={header} {...(actionRow === undefined ? {} : { actionRow })}>
        {sections.length > 0 ? sections : <EmptyState text={t("purpose.none")} />}
      </SettingsPage>
    );
  }

  return (
    <SettingsPage {...frame} header={header}>
      <CapabilityModelServices
        extensions={extensions.extensions}
        drainSeconds={extensions.drainSeconds}
        providers={providers}
        orgId={orgId}
      />
    </SettingsPage>
  );
}

/**
 * The model services tab: one provider list (provider list design 2026-12-10, decision 2):
 * the registered providers with their switch (model count, models and prices, configure), then
 * the installed services that do not serve yet and the marketplace candidates.
 */
function CapabilityModelServices({
  extensions,
  providers,
  drainSeconds,
  orgId,
}: {
  extensions: ExtensionList["extensions"];
  providers: AdminProvider[];
  drainSeconds: number;
  orgId: string | null;
}) {
  const t = useTranslations("platformCapability");
  const ta = useTranslations("models.admin");
  const status = useTranslations("models.serviceStatus");
  const read = usePageQuery(platformCapabilityQuery("model-provider"));
  const registered = new Set(
    read.kind === "ready" ? read.data.providers.map(({ extension }) => extension) : [],
  );
  const services = useAdminModelServices({
    extensions,
    providers,
    drainSeconds,
    orgId,
    registered,
  });
  if (read.kind !== "ready") {
    return <ProviderReadState reads={[read]} id="services" title={ta("setup.title")} />;
  }

  const modelOf = new Map(providers.map((provider) => [provider.plugin, provider]));
  const extensionOf = new Map(extensions.map((extension) => [extension.name, extension]));
  const labels = read.data.providers.map(({ extension }) => {
    const known = extensionOf.get(extension);
    const model = modelOf.get(extension);
    return {
      name: extension,
      displayName: known?.displayName ?? model?.displayName ?? null,
      icon: known?.icon ?? model?.icon ?? null,
      ...(known === undefined ? {} : { status: known.status }),
    };
  });
  return (
    <>
      {services.notice}
      <ProviderSection
        point="model-provider"
        id="services"
        title={ta("setup.title")}
        description={ta("setup.description")}
        providers={read.data.providers}
        extensions={labels}
        orgId={orgId}
        meta={({ extension }, ctx) => {
          const model = modelOf.get(extension);
          let modelMeta: string[] = [];
          if (model?.status === "error") modelMeta = [status("listFailed")];
          else if (model?.status === "org_configured") modelMeta = [status("orgConfigured")];
          else if (model !== undefined) {
            modelMeta = [status("modelCount", { count: model.models.length })];
          }
          return [...modelMeta, ...ctx.problem];
        }}
        state={(provider, ctx) => {
          if (provider.enabled && modelOf.get(provider.extension)?.status === "error") {
            return { label: status("connectionFailed"), tone: "fail" };
          }
          if (!provider.enabled || provider.effective) return undefined;
          if (ctx.extension?.status === "pending_config") {
            return { label: t("needsConfig"), tone: "warn" };
          }
          return { label: t("unavailable"), tone: "warn" };
        }}
        actions={({ extension }, { label }) => {
          const known = extensionOf.get(extension);
          return [
            ...(known === undefined
              ? []
              : [
                  {
                    label: t("modelDetails"),
                    ariaLabel: t("modelDetailsLabel", { name: label }),
                    href: `/admin/capabilities/models/${encodeURIComponent(extension)}`,
                  },
                ]),
            ...(known?.configurable === true
              ? [
                  {
                    label: ta("setup.configure"),
                    ariaLabel: ta("setup.configureLabel", { plugin: label }),
                    onSelect: () => services.configure(extension),
                  },
                ]
              : []),
          ];
        }}
        after={services.rows}
        emptyText={ta("noProviders")}
        emptyAction={
          <LinkButton href="/admin/marketplace" variant="primary">
            {ta("toMarket")}
          </LinkButton>
        }
      />
      {services.sheet}
    </>
  );
}
