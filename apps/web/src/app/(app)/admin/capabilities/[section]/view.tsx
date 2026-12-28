"use client";

import {
  Callout,
  Field,
  FormSection,
  KeyValue,
  type PageHeaderProps,
  type ProviderMetaPart,
  Select,
  SettingsPage,
  Text,
  useToast,
} from "@capybara-hq/design";
import { useQueries } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import type { ReactNode } from "react";
import {
  ProviderReadState,
  ProviderSection,
} from "../../../../../components/capabilities/ProviderSection";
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
  const t = useTranslations("platformCapability");
  const common = useTranslations("common");
  const channel = useTranslations("extensionCapability.channel");
  const point = section === "push" ? "push-provider" : PLATFORM_PROVIDER_POINTS[section];
  const providers = usePageQuery(platformCapabilityQuery(point));
  const extensions = usePageQuery(adminExtensionsQuery());
  const locale = labelLocale(useLocale());
  const orgForMembers = canReadOrgSurface(me, me.currentOrgId, "admin") ? me.currentOrgId : null;
  // A channel provider's meta is its connection summary (one read per provider).
  const channelNames =
    section === "channels" && providers.kind === "ready"
      ? providers.data.providers.map(({ extension }) => extension)
      : [];
  const summaries = useQueries({ queries: channelNames.map((name) => channelSummaryQuery(name)) });
  if (providers.kind !== "ready" || extensions.kind !== "ready")
    return <ProviderReadState reads={[providers, extensions]} />;
  const extensionOf = new Map(
    extensions.data.extensions.map((extension) => [extension.name, extension]),
  );
  const summaryOf = new Map(channelNames.map((name, i) => [name, summaries[i]]));
  const failed = [...summaryOf.values()].filter((read) => read?.isError === true);
  const meta =
    section === "devices"
      ? (
          provider: { enabled: boolean },
          ctx: { version: ProviderMetaPart[]; problem: ProviderMetaPart[] },
        ): ProviderMetaPart[] => [
          ...ctx.version,
          t(provider.enabled ? "devices.selectable" : "devices.notSelectable"),
          ...ctx.problem,
        ]
      : section === "channels"
        ? (
            provider: { extension: string },
            ctx: { version: ProviderMetaPart[]; problem: ProviderMetaPart[] },
          ): ProviderMetaPart[] => {
            const read = summaryOf.get(provider.extension);
            const summary: ProviderMetaPart[] =
              read?.data !== undefined
                ? [
                    channel("connectionsValue", {
                      connections: read.data.connections,
                      orgs: read.data.orgs,
                    }),
                  ]
                : read?.isError === true
                  ? [{ text: channel("loadFailed"), tone: "fail" }]
                  : [];
            return [...ctx.version, ...summary, ...ctx.problem];
          }
        : undefined;
  return (
    <>
      {failed.length > 0 && (
        <Callout
          tone="fail"
          action={{
            label: common("retry"),
            onSelect: () => {
              for (const read of failed) void read?.refetch();
            },
          }}
        >
          {channel("loadFailed")}
        </Callout>
      )}
      <ProviderSection
        point={point}
        providers={providers.data.providers}
        extensions={extensions.data.extensions}
        orgId={me.currentOrgId}
        {...(meta === undefined ? {} : { meta })}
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

export function PlatformLoginMethodsView() {
  const zh = useLocale() === "zh";
  const t = useTranslations("platformCapability");
  const gate = useAdmin();
  if (gate.kind === "pending") return null;
  if (gate.kind === "noAccess") return <NoAccess need={gate.need} />;
  return (
    <SectionFrame section="loginMethods">
      <LoginMethodsSection />
      <FormSection id="builtin-login" title={t("builtinLogin")}>
        <KeyValue
          wrap
          keyWidth={zh ? "10ch" : "20ch"}
          rows={[{ k: t("passwordLogin"), v: t("passwordPolicy") }]}
        />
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
    const reads = [providers, extensions, allDefaults];
    return reads.some((read) => read.kind === "error" || read.kind === "notFound") ? (
      <ProviderReadState reads={reads} />
    ) : (
      <>
        <FormSection
          id="default-provider"
          title={t("web.defaultTitle")}
          loading={{ fields: [{ control: "select" }] }}
        />
        <ProviderReadState reads={reads} />
      </>
    );
  }
  const defaults = allDefaults.data.points.find((entry) => entry.point === point);
  const saved = defaults?.default ?? null;
  const effective = defaults?.effective ?? null;
  const candidates = defaults?.candidates ?? [];
  const labelOf = (name: string) =>
    extensionLabel(
      extensions.data.extensions.find((extension) => extension.name === name) ?? { name },
      locale,
    );
  const unavailable = saved !== null && !candidates.includes(saved);
  return (
    <>
      {unavailable && (
        <Callout
          tone="warn"
          action={{
            label: t("web.clearDefault"),
            onSelect: () => {
              if (!save.isPending) save.mutate(null);
            },
          }}
        >
          {t("web.unavailableDefault", { name: labelOf(saved) })}
        </Callout>
      )}
      <FormSection id="default-provider" title={t("web.defaultTitle")}>
        <Text variant="prose" tone="muted">
          {effective === null
            ? t("web.noEffective")
            : t(effective === saved ? "web.effectivePlatform" : "web.effectiveOnly", {
                name: labelOf(effective),
              })}
        </Text>
        <Field label={t("web.defaultTitle")}>
          <Select
            value={saved !== null && !unavailable ? saved : ""}
            disabled={save.isPending}
            options={[
              { value: "", label: t("web.noDefault") },
              ...candidates.map((name) => ({ value: name, label: labelOf(name) })),
            ]}
            onChange={(event) => {
              const name = event.target.value;
              if (name === "") save.mutate(null);
              else if (candidates.includes(name)) save.mutate(name);
            }}
          />
        </Field>
      </FormSection>
      <ProviderSection
        point={point}
        providers={providers.data.providers}
        extensions={extensions.data.extensions}
        orgId={orgId}
        disabled={save.isPending}
        meta={(provider, ctx) => [
          ...(saved === provider.extension && !unavailable ? [t("web.default")] : []),
          ...(effective === provider.extension ? [t("web.effective")] : []),
          ...ctx.problem,
        ]}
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
