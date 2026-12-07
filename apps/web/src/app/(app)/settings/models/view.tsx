"use client";

import {
  EmptyState,
  FormSection,
  LinkButton,
  type PageHeaderProps,
  SettingsPage,
} from "@capybara-hq/design";
import { useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import type { ComponentProps, ReactNode } from "react";
import { ErrorFrame } from "../../../../components/ErrorFrame";
import { NoAccess } from "../../../../components/NoAccess";
import {
  modelProvidersOf,
  moreModelPluginsIn,
  OrgModelProviders,
} from "../../../../components/OrgModelProviders";
import { useOrgCapabilityNav } from "../../../../components/org-capabilities/navigation";
import { usePurposeDrafts } from "../../../../components/PurposeEditor";
import { useOrgSettingsNav } from "../../../../components/settings-nav";
import { usePagePath, usePathWord } from "../../../../components/shell/path";
import type { ProviderModels } from "../../../../lib/agents";
import type { OrgExtension } from "../../../../lib/extensions";
import {
  type ModelsTab,
  type OrgModelProvider,
  type PurposeTarget,
  type PurposeView,
  parseModelsTab,
  putOrgPurpose,
} from "../../../../lib/models";
import { orgExtensionsQuery } from "../../../../lib/query/channels";
import { allModelsQuery } from "../../../../lib/query/conversation";
import { keys } from "../../../../lib/query/keys";
import { useAppMutation } from "../../../../lib/query/mutation";
import { usePageQuery } from "../../../../lib/query/page-query";
import { modelsCatalogQuery, orgPurposesQuery } from "../../../../lib/query/settings";
import { useWorkspace } from "../../../../lib/query/workspace";
import { useUrlTab } from "../../../../lib/url-tab";
import NotFound from "../../not-found";

type RenderSettings = (props: ComponentProps<typeof SettingsPage>) => ReactNode;

/** The organization model services and purpose defaults. */
function ModelSettingsFrame({ header, ...props }: ComponentProps<typeof SettingsPage>) {
  return <SettingsPage {...props} header={{ ...header, path: header.path }} />;
}

export default function OrgModelsView({ tab = "models" }: { tab?: ModelsTab }) {
  return <OrgModelsRoute tab={tab} render={ModelSettingsFrame} />;
}

export function OrgModelsRoute({
  tab,
  capability = false,
  render,
}: {
  tab: ModelsTab;
  capability?: boolean;
  render: RenderSettings;
}) {
  const ws = useWorkspace({ min: "admin", setup: "step" });
  if (ws.kind === "pending" || ws.kind === "noOrg") return null;
  if (ws.kind === "noAccess") return <NoAccess need={ws.need} />;
  return (
    <OrgModels
      orgId={ws.orgId}
      superAdmin={ws.me.account.isSuperAdmin}
      initialTab={tab}
      capability={capability}
      render={render}
    />
  );
}

/**
 * The purposes while they load, as PurposeEditor draws them: the kernel's ten (eval, title,
 * command review, web extraction, the three sub-agent tiers, image generation, vision,
 * compaction), each its own section (a title and its one line over the model select, whose
 * default option names the deployment default).
 */
const LOADING_PURPOSES = Array.from({ length: 10 }, () => ({
  fields: [{ control: "select" as const }],
}));

type Header = {
  path: { label: string; href?: string }[];
  title: string;
  tabs: NonNullable<PageHeaderProps["tabs"]>;
  activeTab: ModelsTab;
  description: string;
};

/** The Model services rows while they load: a name over its id and version. */
const LOADING_PROVIDERS = [{ lines: 2 }, { lines: 2 }];

function OrgModels({
  orgId,
  superAdmin,
  initialTab,
  capability,
  render: Frame,
}: {
  orgId: string;
  superAdmin: boolean;
  initialTab: ModelsTab;
  capability: boolean;
  render: RenderSettings;
}) {
  const scope = usePagePath("org");
  const pw = usePathWord("org");
  const t = useTranslations("models");
  const settingsNav = useOrgSettingsNav();
  const capabilityNav = useOrgCapabilityNav();
  const nav = capability ? capabilityNav : settingsNav;
  const tc = useTranslations("capabilityEntry");
  const purposes = usePageQuery(orgPurposesQuery(orgId));
  const models = usePageQuery(allModelsQuery(orgId));
  const catalog = usePageQuery(modelsCatalogQuery(orgId));
  const extensions = usePageQuery(orgExtensionsQuery(orgId));
  const [tab, setTab] = useUrlTab(initialTab, parseModelsTab, "models");
  const header: Header = {
    path: capability
      ? [...scope, { label: tc("customize"), href: "/capabilities" }, pw("models")]
      : [...scope, pw("settings", "/settings/organization"), pw("models")],
    title: capability ? tc("customize") : t("org.pageTitle"),
    tabs: (["models", "purposes"] as const).map((id) => ({
      id,
      label: t(`tabs.${id}`),
      onSelect: () => setTab(id),
    })),
    activeTab: tab,
    description: t("org.pageDescription"),
  };
  const reads = [purposes, models, catalog, extensions] as const;
  if (reads.some((r) => r.kind === "notFound")) return <NotFound />;
  for (const r of reads) if (r.kind === "error") return <ErrorFrame reset={r.retry} />;
  if (
    purposes.kind !== "ready" ||
    models.kind !== "ready" ||
    catalog.kind !== "ready" ||
    extensions.kind !== "ready"
  ) {
    return tab === "models" ? (
      <Frame header={header} nav={nav} activeNav="models">
        <FormSection
          id="providers"
          title={t("org.providers.title")}
          description={t("org.providers.description")}
          loading={{ items: LOADING_PROVIDERS }}
        />
      </Frame>
    ) : (
      <Frame
        header={header}
        nav={nav}
        activeNav="models"
        loading={{ sections: LOADING_PURPOSES }}
      />
    );
  }
  return (
    <ModelsBody
      orgId={orgId}
      capability={capability}
      nav={nav}
      render={Frame}
      superAdmin={superAdmin}
      header={header}
      purposes={purposes.data.purposes}
      providers={models.data.providers}
      catalog={catalog.data.providers}
      extensions={extensions.data.extensions}
    />
  );
}

function ModelsBody({
  orgId,
  superAdmin,
  header,
  capability,
  render: Frame,
  nav,
  purposes,
  providers,
  catalog,
  extensions,
}: {
  orgId: string;
  superAdmin: boolean;
  header: Header;
  capability: boolean;
  render: RenderSettings;
  nav: ReturnType<typeof useOrgSettingsNav>;
  purposes: PurposeView[];
  providers: ProviderModels[];
  catalog: OrgModelProvider[];
  extensions: OrgExtension[];
}) {
  const t = useTranslations("models");
  const tc = useTranslations("orgCapability.models");
  const qc = useQueryClient();
  const key = orgPurposesQuery(orgId).queryKey;
  // The answer is the saved purpose: it replaces that purpose in the cache (a functional update:
  // the ActionRow saves several purposes at once).
  const put = useAppMutation({
    fn: (v: { purpose: string; target: PurposeTarget | null }) =>
      putOrgPurpose(orgId, v.purpose, v.target),
    invalidates: () => [keys.org(orgId).purposeAvailability()],
  });
  const replace = (v: PurposeView) =>
    qc.setQueryData<{ purposes: PurposeView[] }>(key, (d) =>
      d === undefined
        ? d
        : { ...d, purposes: d.purposes.map((p) => (p.purpose === v.purpose ? v : p)) },
    );
  const { sections, actionRow } = usePurposeDrafts({
    purposes,
    providers,
    scope: "org",
    save: (purpose, target) => put.mutateAsync({ purpose, target }).then((r) => r.purpose),
    onSaved: replace,
  });

  if (header.activeTab === "purposes") {
    // The drafts live in this component: a switch to the models tab and back keeps them. One section per
    // purpose (a SettingsPage always stacks them: its sub-nav is the title column).
    return (
      <Frame
        header={header}
        nav={nav}
        activeNav="models"
        {...(actionRow !== undefined ? { actionRow } : {})}
      >
        {sections.length > 0 ? sections : <EmptyState text={t("purpose.none")} />}
      </Frame>
    );
  }

  const services = modelProvidersOf(extensions).filter(
    (extension) => !capability || catalog.some((provider) => provider.plugin === extension.plugin),
  );
  const morePlugins = moreModelPluginsIn(extensions);
  if (capability && services.length === 0) {
    return (
      <Frame header={header} nav={nav} activeNav="models">
        <EmptyState
          text={tc("none")}
          action={<LinkButton href="/plugins/extensions">{tc("extensions")}</LinkButton>}
        />
      </Frame>
    );
  }
  if (services.length === 0 && morePlugins) {
    // Offered but not installed here: the Plugins page enables them
    return (
      <Frame header={header} nav={nav} activeNav="models">
        <EmptyState
          text={t("org.noInstalledProviders")}
          action={<LinkButton href="/plugins">{t("org.toPlugins")}</LinkButton>}
        />
      </Frame>
    );
  }
  if (services.length === 0) {
    // Nothing to turn on here: a super admin deploys a model service first (only they get the link)
    return (
      <Frame header={header} nav={nav} activeNav="models">
        <EmptyState
          text={t("org.noProviders")}
          {...(superAdmin
            ? {
                action: (
                  <LinkButton
                    href={capability ? "/admin/capabilities/models" : "/admin/models"}
                    variant="primary"
                  >
                    {t("org.toAdminModels")}
                  </LinkButton>
                ),
              }
            : {})}
        />
      </Frame>
    );
  }
  return (
    <Frame header={header} nav={nav} activeNav="models">
      <OrgModelProviders
        orgId={orgId}
        superAdmin={superAdmin}
        providers={services}
        catalog={catalog}
        morePlugins={morePlugins}
        capability={capability}
      />
    </Frame>
  );
}
