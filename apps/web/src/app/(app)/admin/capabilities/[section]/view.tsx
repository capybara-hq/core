"use client";

import {
  Button,
  Callout,
  FormSection,
  KeyValue,
  type PageHeaderProps,
  SettingsPage,
  Skeleton,
  Stack,
  Text,
  useToast,
} from "@capybara-hq/design";
import { useLocale, useTranslations } from "next-intl";
import type { ReactNode } from "react";
import { LoginMethodsSection } from "../../../../../components/LoginMethodsSection";
import { NoAccess } from "../../../../../components/NoAccess";
import { DirectoryOrgsSection } from "../../../../../components/plugins/DirectoryOrgs";

import { canReadOrgSurface } from "../../../../../lib/capability-routes";
import { extensionLabel, labelLocale } from "../../../../../lib/extension-label";
import type { ModelsTab } from "../../../../../lib/models";
import {
  PLATFORM_PROVIDER_POINTS,
  type PlatformProviderSection,
  platformWebTab,
} from "../../../../../lib/platform-capability-sections";
import { adminExtensionsQuery, channelSummaryQuery } from "../../../../../lib/query/admin";
import {
  type PlatformWebPoint,
  platformCapabilityChangeKeys,
  platformCapabilityQuery,
  platformPointDefaultsQuery,
  setPlatformPointDefault,
} from "../../../../../lib/query/capability-admin";
import { useAppMutation } from "../../../../../lib/query/mutation";
import { usePageQuery } from "../../../../../lib/query/page-query";
import { useAdmin } from "../../../../../lib/query/workspace";
import type { Me } from "../../../../../lib/session";
import { useUrlTab } from "../../../../../lib/url-tab";
import { useErrorMessage } from "../../../../../lib/use-error-message";
import { type PlatformSection, useCapabilityFrame } from "../CapabilityFrame";
import PlatformHubView from "../models/view";
import { ProvidersSection } from "../ProviderControls";

export function PlatformProvidersView({ section }: { section: PlatformProviderSection }) {
  const gate = useAdmin();
  if (gate.kind === "pending") return null;
  if (gate.kind === "noAccess") return <NoAccess need={gate.need} />;
  return (
    <SectionFrame section={section}>
      <PlatformProviderContents section={section} me={gate.me} />
    </SectionFrame>
  );
}

export function PlatformProviderContents({
  section,
  me,
}: {
  section: PlatformProviderSection | "push";
  me: Me;
}) {
  const point = section === "push" ? "push-provider" : PLATFORM_PROVIDER_POINTS[section];
  const providers = usePageQuery(platformCapabilityQuery(point));
  const extensions = usePageQuery(adminExtensionsQuery());
  const locale = labelLocale(useLocale());
  const orgForMembers = canReadOrgSurface(me, me.currentOrgId, "admin") ? me.currentOrgId : null;
  if (providers.kind !== "ready" || extensions.kind !== "ready")
    return <ProviderReadState reads={[providers, extensions]} />;
  const extensionOf = new Map(
    extensions.data.extensions.map((extension) => [extension.name, extension]),
  );
  return (
    <>
      <ProvidersSection
        point={point}
        providers={providers.data.providers}
        extensions={extensions.data.extensions}
        orgId={me.currentOrgId}
        {...(section === "channels"
          ? { details: (provider) => <ChannelConnections name={provider.extension} /> }
          : {})}
      />
      {section === "directory" &&
        providers.data.providers.map((provider) => (
          <DirectoryOrgsSection
            key={provider.extension}
            plugin={provider.extension}
            label={extensionLabel(
              extensionOf.get(provider.extension) ?? { name: provider.extension },
              locale,
            )}
            hub={{ orgForMembers }}
          />
        ))}
    </>
  );
}

function SectionFrame({
  section,
  tabs,
  activeTab,
  children,
}: {
  section: Exclude<PlatformSection, "models">;
  tabs?: PageHeaderProps["tabs"];
  activeTab?: string;
  children: ReactNode;
}) {
  const t = useTranslations("platformCapability");
  const { path, title, ...frame } = useCapabilityFrame(section);
  const header = {
    path,
    title,
    description: t(`description.${section}`),
    ...(tabs === undefined ? {} : { tabs }),
    ...(activeTab === undefined ? {} : { activeTab }),
  };
  return (
    <SettingsPage {...frame} header={header}>
      {children}
    </SettingsPage>
  );
}

function ProviderReadState({ reads }: { reads: readonly { kind: string; retry?: () => void }[] }) {
  const t = useTranslations("platformCapability");
  const common = useTranslations("common");
  const problem = reads.find((read) => read.kind === "error" || read.kind === "notFound");
  return problem === undefined ? (
    <FormSection
      id="providers"
      title={t("providers")}
      loading={{ items: [{ lines: 2 }, { lines: 2 }] }}
    />
  ) : (
    <FormSection id="providers" title={t("providers")}>
      <Callout
        tone="fail"
        {...(problem.retry === undefined
          ? {}
          : { action: { label: common("retry"), onSelect: problem.retry } })}
      >
        {t("loadFailed")}
      </Callout>
    </FormSection>
  );
}

function ChannelConnections({ name }: { name: string }) {
  const t = useTranslations("extensionCapability.channel");
  const common = useTranslations("common");
  const read = usePageQuery(channelSummaryQuery(name));
  if (read.kind === "notFound") return null;
  if (read.kind === "error") {
    return (
      <Callout tone="fail" action={{ label: common("retry"), onSelect: read.retry }}>
        {t("loadFailed")}
      </Callout>
    );
  }
  if (read.kind === "loading") return <Skeleton rows={1} />;
  return (
    <Text variant="small" tone="muted">
      {t("connectionsValue", { connections: read.data.connections, orgs: read.data.orgs })}
    </Text>
  );
}

export function PlatformLoginMethodsView() {
  const t = useTranslations("platformCapability");
  const gate = useAdmin();
  if (gate.kind === "pending") return null;
  if (gate.kind === "noAccess") return <NoAccess need={gate.need} />;
  return (
    <SectionFrame section="loginMethods">
      <LoginMethodsSection />
      <FormSection id="builtin-login" title={t("builtinLogin")}>
        <KeyValue rows={[{ k: t("passwordLogin"), v: t("passwordPolicy") }]} />
      </FormSection>
    </SectionFrame>
  );
}

type WebTab = "search" | "fetch";

export function PlatformWebToolsView({ initial }: { initial: WebTab }) {
  const gate = useAdmin();
  if (gate.kind === "pending") return null;
  if (gate.kind === "noAccess") return <NoAccess need={gate.need} />;
  return <PlatformWebToolsRead initial={initial} orgId={gate.me.currentOrgId} />;
}

function PlatformWebToolsRead({ initial, orgId }: { initial: WebTab; orgId: string | null }) {
  const t = useTranslations("platformCapability");
  const [tab, setTab] = useUrlTab(initial, platformWebTab, "search");
  const tabs = (["search", "fetch"] as const).map((id) => ({
    id,
    label: t(`web.${id}`),
    onSelect: () => setTab(id),
  }));
  return (
    <SectionFrame section="webTools" tabs={tabs} activeTab={tab}>
      <WebProviders key={tab} point={tab === "search" ? "web-search" : "web-fetch"} orgId={orgId} />
    </SectionFrame>
  );
}

function WebProviders({ point, orgId }: { point: PlatformWebPoint; orgId: string | null }) {
  const t = useTranslations("platformCapability");
  const locale = labelLocale(useLocale());
  const errorMessage = useErrorMessage();
  const toast = useToast();
  const providers = usePageQuery(platformCapabilityQuery(point));
  const extensions = usePageQuery(adminExtensionsQuery());
  const allDefaults = usePageQuery(platformPointDefaultsQuery());
  const save = useAppMutation({
    fn: (extension: string | null) => setPlatformPointDefault(point, extension),
    invalidates: (extension) => [...platformCapabilityChangeKeys(orgId, point, extension)],
    onError: (error) => toast.error(errorMessage(error)),
  });
  if (providers.kind !== "ready" || extensions.kind !== "ready" || allDefaults.kind !== "ready") {
    return <ProviderReadState reads={[providers, extensions, allDefaults]} />;
  }
  const defaults = allDefaults.data.points.find((entry) => entry.point === point);
  const saved = defaults?.default ?? null;
  const effective = defaults?.effective ?? null;
  const candidates = new Set(defaults?.candidates ?? []);
  return (
    <>
      {saved !== null && !candidates.has(saved) && (
        <Callout
          tone="warn"
          action={{
            label: t("web.clearDefault"),
            onSelect: () => {
              if (!save.isPending) save.mutate(null);
            },
          }}
        >
          {t("web.unavailableDefault", {
            name: extensionLabel(
              extensions.data.extensions.find(({ name }) => name === saved) ?? { name: saved },
              locale,
            ),
          })}
        </Callout>
      )}
      <ProvidersSection
        point={point}
        providers={providers.data.providers}
        extensions={extensions.data.extensions}
        orgId={orgId}
        disabled={save.isPending}
        details={(provider, name) =>
          // the state and its action share one line, the button at its own width (#1725)
          saved === provider.extension && candidates.has(provider.extension) ? (
            <Stack direction="row" gap={8} align="center">
              <Text variant="small" tone="muted">
                {t("web.default")}
              </Text>
              <Button
                variant="ghost"
                density="dense"
                disabled={save.isPending}
                onClick={() => save.mutate(null)}
              >
                {t("web.clearDefault")}
              </Button>
            </Stack>
          ) : provider.effective && candidates.has(provider.extension) ? (
            <Stack direction="row" gap={8} align="center">
              {effective === provider.extension && (
                <Text variant="small" tone="muted">
                  {t("web.effective")}
                </Text>
              )}
              <Button
                variant="ghost"
                density="dense"
                disabled={save.isPending}
                aria-label={t("web.setDefaultLabel", { name })}
                onClick={() => save.mutate(provider.extension)}
              >
                {t("web.setDefault")}
              </Button>
            </Stack>
          ) : null
        }
      />
    </>
  );
}

export default function PlatformCapabilitySectionView({
  section,
  modelsTab,
  webTab,
}: {
  section: PlatformSection;
  modelsTab: ModelsTab;
  webTab: WebTab;
}) {
  switch (section) {
    case "models":
      return <PlatformHubView tab={modelsTab} />;
    case "loginMethods":
      return <PlatformLoginMethodsView />;
    case "webTools":
      return <PlatformWebToolsView initial={webTab} />;
    default:
      return <PlatformProvidersView section={section} />;
  }
}
