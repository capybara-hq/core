"use client";

import {
  Callout,
  Field,
  FormPage,
  FormSection,
  Input,
  RadioGroup,
  SwitchField,
  TextLink,
  useToast,
} from "@capybara-hq/design";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { useState } from "react";
import { platformOwned } from "../../../../components/AdminComponents";
import { AppIconSection } from "../../../../components/AppIconSection";
import { ErrorFrame } from "../../../../components/ErrorFrame";
import { NoAccess } from "../../../../components/NoAccess";
import { BudgetFields } from "../../../../components/settings/BudgetFields";
import { CompactionSection } from "../../../../components/settings/CompactionSection";
import { LoopDetectionSection } from "../../../../components/settings/LoopDetectionSection";
import { PromptCacheSection } from "../../../../components/settings/PromptCacheSection";
import {
  RetentionConfirmation,
  RetentionSection,
} from "../../../../components/settings/RetentionSection";
import { usePagePath, usePathWord } from "../../../../components/shell/path";
import { builtinChoice, type ThemeChoice, ThemePicker } from "../../../../components/ThemePicker";
import {
  UiPlacementSection,
  UiReplacementsSection,
} from "../../../../components/UiArrangementSection";
import {
  type ClientExtensionsSetting,
  type CustomPolicy,
  type DeploymentSettings,
  type DeploymentSettingsPatch,
  updateDeploymentSettings,
} from "../../../../lib/admin";
import type { CompactionSettingsPatch } from "../../../../lib/compaction";
import { componentName, type PlatformComponent } from "../../../../lib/components";
import type { LoopSettings } from "../../../../lib/loop-detection";
import { type BudgetDraft, draftOf, platformBudgetKeys } from "../../../../lib/model-budgets";
import type { PermissionProfile } from "../../../../lib/permissions";
import {
  deploymentSettingsQuery,
  invalidateDeviceModes,
  invalidateOrgSettings,
  settingsChangeKeys,
} from "../../../../lib/query/admin";
import { retryOnMountOf } from "../../../../lib/query/client";
import { invalidateClientSets } from "../../../../lib/query/client-extensions";
import { adminComponentsQuery } from "../../../../lib/query/components";
import { useAppMutation } from "../../../../lib/query/mutation";
import { usePageQuery } from "../../../../lib/query/page-query";
import { invalidatePlatformTheme } from "../../../../lib/query/themes";
import { useAdmin } from "../../../../lib/query/workspace";
import {
  type PlatformRetention,
  type RetentionDraft,
  retentionConfirmationRequired,
} from "../../../../lib/retention";
import { useSecureCookiesBlocked } from "../../../../lib/secure-origin";
import { themeOffOrgs } from "../../../../lib/themes";
import { useErrorMessage } from "../../../../lib/use-error-message";
import NotFound from "../../not-found";
import { AdminSettingsLoading } from "./SettingsLoading";
import {
  AllowedProfilesSection,
  AttributionSection,
  ClientCodeSection,
  DeviceNetworkSection,
  SharingSection,
} from "./SettingsSections";
import {
  type AttributionDraft,
  computeDeploymentSettingsState,
  type NetworkDraft,
  type SharingDraft,
  type Simple,
} from "./settings-patch";

const POLICIES = ["allow", "deny"] as const;

/** The picker's value for the built-in theme (never a theme id). */
const BUILTIN = "builtin";

/**
 * Whether a theme may be the platform default (themes spec §7): platform-owned, effective scope
 * `all`, not disabled and its plugin running. The kernel also needs it on in every org.
 */
const defaultEligible = (c: PlatformComponent): boolean =>
  platformOwned(c) && c.scope === "all" && !c.disabled && !c.pluginStopped;

/**
 * `/admin/settings`: deployment settings (super admins, FormPage) -- who can create orgs, price
 * currency, whether orgs can build custom connectors or skills (`deny` restricts them to platform
 * catalog installs), and appearance: the platform default theme (themes spec §7, §10), built-in
 * theme or a platform-owned theme whose scope is `all` and that is not disabled; the kernel
 * refuses one off in some org with the orgs (shown). The app icon: the platform icon (mobile
 * layout spec §10.2.1, `AppIconSection`), saved per action. Plugin UI code: the client code kill
 * switch and the plugins whose client code alone is stopped (client extensions spec §10.2); a save
 * that changes it marks every cached client set stale. The device sandbox: the network mode and
 * host list each show their source. A startup setting is shown read-only with its source. Per-org
 * limits live on the orgs page; an org's own settings stay under `/settings/*`. The ActionRow
 * shows once something changed and saves only those. From the query cache (the layout prefetched
 * it on a first load); a save writes the answered settings into the cache.
 */
export default function AdminSettingsView() {
  const gate = useAdmin();
  if (gate.kind === "pending") return null;
  if (gate.kind === "noAccess") return <NoAccess need={gate.need} />;
  return <AdminSettingsRead />;
}

function AdminSettingsRead() {
  const scope = usePagePath("admin");
  const pw = usePathWord("admin");
  const t = useTranslations("admin.settings");
  const read = usePageQuery(deploymentSettingsQuery());
  const header = { path: [...scope, pw("settings")], title: t("title") };
  if (read.kind === "notFound") return <NotFound />;
  if (read.kind === "error") return <ErrorFrame reset={read.retry} />;
  if (read.kind === "loading") return <AdminSettingsLoading header={header} />;
  return <AdminSettings header={header} saved={read.data} />;
}

function affectsOrgSettings(patch: DeploymentSettingsPatch): boolean {
  return (
    patch.attribution !== undefined ||
    patch.priceCurrency !== undefined ||
    patch.modelBudgets !== undefined ||
    patch.compaction !== undefined ||
    patch.loopDetection !== undefined ||
    patch.promptCache !== undefined ||
    patch.promptSuggestions !== undefined ||
    patch.retention !== undefined
  );
}

function useDeploymentSettingsMutation() {
  const qc = useQueryClient();
  // The answer is the settings as they are now: it replaces the cached ones.
  return useAppMutation({
    fn: async (patch: DeploymentSettingsPatch) => {
      const r = await updateDeploymentSettings(patch);
      const queryKey = deploymentSettingsQuery().queryKey;
      await qc.cancelQueries({ queryKey, exact: true });
      qc.setQueryData(queryKey, r);
      // Platform default theme: every org's resolved theme falls back to it.
      if (patch.uiTheme !== undefined) await invalidatePlatformTheme(qc);
      // Kill switch: open pages drop (or pick up) client code at their next shell read.
      if (patch.clientExtensions !== undefined) await invalidateClientSets(qc);
      // Platform device sandbox settings bound every org's and device's sandbox.
      if (patch.devicesNetwork !== undefined || patch.devicesAllowedProfiles !== undefined) {
        await invalidateDeviceModes(qc);
      }
      // Organizations and their member budgets inherit the platform's policy and pricing currency.
      if (affectsOrgSettings(patch)) await invalidateOrgSettings(qc);
      return r;
    },
    invalidates: (patch) => settingsChangeKeys(patch),
  });
}

function AdminSettings({
  header,
  saved,
}: {
  header: { path: { label: string; href?: string }[]; title: string };
  saved: DeploymentSettings;
}) {
  const t = useTranslations("admin.settings");
  const tb = useTranslations("modelBudgets");
  const ta = useTranslations("appearance");
  const tps = useTranslations("promptSuggestions");
  const locale = useLocale();
  const tc = useTranslations("common");
  const toast = useToast();
  const errorMessage = useErrorMessage();
  const update = useDeploymentSettingsMutation();

  const [draft, setDraft] = useState<Partial<Simple>>({});
  const [retentionDraft, setRetentionDraft] = useState<RetentionDraft<keyof PlatformRetention>>({});
  const [retentionConfirmation, setRetentionConfirmation] = useState<DeploymentSettingsPatch>();
  const [budgetDraft, setBudgetDraft] = useState<
    Partial<Record<(typeof platformBudgetKeys)[number], BudgetDraft>>
  >({});
  const [themeDraft, setThemeDraft] = useState<string | null | undefined>(undefined);
  const [clientDraft, setClientDraft] = useState<ClientExtensionsSetting | undefined>(undefined);
  const [attributionDraft, setAttributionDraft] = useState<AttributionDraft>({});
  const [networkDraft, setNetworkDraft] = useState<NetworkDraft>({});
  const [profilesDraft, setProfilesDraft] = useState<PermissionProfile[]>();
  const [loopDraft, setLoopDraft] = useState<Partial<LoopSettings>>({});
  const [compactionDraft, setCompactionDraft] = useState<CompactionSettingsPatch>({});
  const [promptCacheDraft, setPromptCacheDraft] = useState<boolean | undefined>(undefined);
  const [suggestionsDraft, setSuggestionsDraft] = useState<"on" | "off" | undefined>(undefined);
  const [sharingDraft, setSharingDraft] = useState<SharingDraft>({});
  const [pending, setPending] = useState(false);
  const httpBlocked = useSecureCookiesBlocked();

  const cq = adminComponentsQuery("theme");
  const eligible = (
    useQuery({ ...cq, retryOnMount: retryOnMountOf(cq.queryKey) }).data?.components ?? []
  ).filter(defaultEligible);
  const themeChoices: ThemeChoice[] = [
    builtinChoice(BUILTIN, ta("builtin")),
    ...eligible.map((c) =>
      c.theme === undefined
        ? builtinChoice(c.id, c.name)
        : { value: c.id, name: componentName(c, locale), swatches: c.theme.swatches },
    ),
  ];

  const computed = computeDeploymentSettingsState(saved, {
    simple: draft,
    retention: retentionDraft,
    budget: budgetDraft,
    theme: themeDraft,
    client: clientDraft,
    attribution: attributionDraft,
    network: networkDraft,
    profiles: profilesDraft,
    loop: loopDraft,
    compaction: compactionDraft,
    promptCache: promptCacheDraft,
    suggestions: suggestionsDraft,
    sharing: sharingDraft,
  });

  const resetDrafts = () => {
    setDraft({});
    setThemeDraft(undefined);
    setBudgetDraft({});
    setRetentionDraft({});
    setClientDraft(undefined);
    setAttributionDraft({});
    setNetworkDraft({});
    setProfilesDraft(undefined);
    setCompactionDraft({});
    setLoopDraft({});
    setPromptCacheDraft(undefined);
    setSuggestionsDraft(undefined);
    setSharingDraft({});
  };

  async function save(attempt: DeploymentSettingsPatch) {
    setPending(true);
    try {
      await update.mutateAsync(attempt);
      setRetentionConfirmation(undefined);
      resetDrafts();
      toast.success(t("saved"));
    } catch (e) {
      if (retentionConfirmationRequired(e) && !attempt.confirmRetentionShortening) {
        setRetentionConfirmation(attempt);
        return;
      }
      const off = themeOffOrgs(e);
      const message =
        off.length > 0
          ? ta("platform.notAvailable", { orgs: off.join(locale === "zh" ? "、" : ", ") })
          : errorMessage(e);
      if (attempt.confirmRetentionShortening) throw new Error(message);
      toast.error(message);
    } finally {
      setPending(false);
    }
  }

  const value = <K extends keyof Simple>(k: K): Simple[K] | undefined => draft[k] ?? saved[k];
  const policy = (key: "customConnectors" | "customSkills") => (
    <FormSection id={key} title={t(`${key}.title`)} description={t(`${key}.description`)}>
      <RadioGroup
        label={t(`${key}.title`)}
        variant="card"
        value={value(key) ?? "allow"}
        onChange={(v) => setDraft((d) => ({ ...d, [key]: v as CustomPolicy }))}
        options={POLICIES.map((p) => ({
          value: p,
          label: t(p),
          description: t(`${key}.${p}Hint`),
        }))}
      />
    </FormSection>
  );

  return (
    <FormPage
      header={header}
      actionRow={{
        unsaved: computed.unsaved,
        ...(computed.errors > 0 && { errors: computed.errors }),
        cancel: { label: tc("cancel"), onSelect: resetDrafts },
        primary: {
          label: t("save"),
          onSelect: () => void save(computed.patch),
          loading: pending,
          disabled: computed.errors > 0 || computed.unsaved === 0,
        },
      }}
    >
      {httpBlocked && <Callout tone="warn">{t("insecureOrigin")}</Callout>}
      <FormSection
        id="org-creation"
        title={t("orgCreation.title")}
        description={t("orgCreation.description")}
      >
        <RadioGroup
          label={t("orgCreation.title")}
          variant="card"
          value={value("orgCreation") ?? "anyone"}
          onChange={(v) => setDraft((d) => ({ ...d, orgCreation: v as Simple["orgCreation"] }))}
          options={(["anyone", "super_admin"] as const).map((v) => ({
            value: v,
            label: t(`orgCreation.${v}`),
            description: t(`orgCreation.${v}Hint`),
          }))}
        />
      </FormSection>
      <FormSection
        id="official-publisher-proof"
        title={t("publisherProof.title")}
        description={t("publisherProof.description")}
      >
        <RadioGroup
          label={t("publisherProof.title")}
          variant="card"
          value={value("officialPublisherProof") ?? "require"}
          onChange={(v) =>
            setDraft((d) => ({
              ...d,
              officialPublisherProof: v as Simple["officialPublisherProof"],
            }))
          }
          options={(["require", "pin-only"] as const).map((v) => ({
            value: v,
            label: t(`publisherProof.${v}`),
            description: t(`publisherProof.${v}Hint`),
          }))}
        />
      </FormSection>
      <FormSection id="login-methods" title={t("loginMethodsMoved.title")}>
        <TextLink href="/admin/capabilities/login-methods">{t("loginMethodsMoved.link")}</TextLink>
      </FormSection>
      <FormSection
        id="currency"
        title={t("currency.title")}
        description={t("currency.description")}
      >
        <Field
          label={t("currency.label")}
          help={t("currency.help")}
          {...(computed.currencyValid ? {} : { error: t("currency.invalid") })}
        >
          <Input
            value={computed.currency}
            maxLength={3}
            onChange={(e) =>
              setDraft((d) => ({ ...d, priceCurrency: e.target.value.toUpperCase() }))
            }
          />
        </Field>
      </FormSection>
      <FormSection id="model-budgets" title={tb("title")} description={tb("description")}>
        {platformBudgetKeys.map((key) => (
          <BudgetFields
            key={key}
            title={tb(key)}
            currency={computed.currency}
            draft={budgetDraft[key] ?? draftOf(saved.modelBudgets?.[key])}
            onChange={(next) => setBudgetDraft((old) => ({ ...old, [key]: next }))}
          />
        ))}
      </FormSection>
      <RetentionSection
        scope="platform"
        saved={saved.retention}
        draft={retentionDraft}
        disabled={pending}
        onChange={(field, value) => setRetentionDraft((old) => ({ ...old, [field]: value }))}
      />
      {policy("customConnectors")}
      {policy("customSkills")}
      {saved.devicesAllowedProfiles !== undefined && computed.profiles !== undefined && (
        <AllowedProfilesSection
          value={computed.profiles}
          source={saved.devicesAllowedProfiles.source}
          onChange={setProfilesDraft}
        />
      )}
      {saved.devicesNetwork !== undefined && computed.network !== null && (
        <DeviceNetworkSection
          pending={pending}
          saved={saved.devicesNetwork}
          value={computed.network}
          onChange={(edit) => setNetworkDraft((d) => ({ ...d, ...edit }))}
        />
      )}
      {saved.attribution !== undefined && computed.attribution !== null && (
        <AttributionSection
          saved={saved.attribution}
          value={computed.attribution.value}
          onChange={(d) => setAttributionDraft((cur) => ({ ...cur, ...d }))}
        />
      )}
      <FormSection id="prompt-suggestions" title={tps("title")} description={tps("description")}>
        <SwitchField
          label={tps("title")}
          checked={computed.promptSuggestions === "on"}
          onChange={(on) => setSuggestionsDraft(on ? "on" : "off")}
        />
      </FormSection>
      <CompactionSection
        value={computed.compaction}
        onChange={(d) => setCompactionDraft((cur) => ({ ...cur, ...d }))}
      />
      <LoopDetectionSection
        value={{ ...computed.savedLoop, ...loopDraft }}
        onChange={(patch) => setLoopDraft((current) => ({ ...current, ...patch }))}
      />
      <PromptCacheSection longTtl={computed.longTtl} onChange={setPromptCacheDraft} />
      {saved.externalSharing !== undefined && saved.shareMaxExpiryDays !== undefined && (
        <SharingSection
          saved={saved}
          shown={computed.sharing}
          onChange={(d) => setSharingDraft((cur) => ({ ...cur, ...d }))}
        />
      )}
      <FormSection
        id="appearance"
        title={ta("platform.title")}
        description={ta("platform.description")}
      >
        <ThemePicker
          label={ta("platform.label")}
          value={computed.uiTheme ?? BUILTIN}
          choices={themeChoices}
          onChange={(v) => setThemeDraft(v === BUILTIN ? null : v)}
        />
      </FormSection>
      <AppIconSection />
      <ClientCodeSection value={computed.client} onChange={setClientDraft} />
      <UiReplacementsSection scope={{ kind: "platform" }} canEdit />
      <UiPlacementSection scope={{ kind: "platform" }} canEdit />
      {retentionConfirmation && (
        <RetentionConfirmation
          onClose={() => setRetentionConfirmation(undefined)}
          onConfirm={() => save({ ...retentionConfirmation, confirmRetentionShortening: true })}
        />
      )}
    </FormPage>
  );
}
