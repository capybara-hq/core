"use client";

import {
  DangerConfirm,
  DangerZone,
  DangerZoneItem,
  Field,
  FormSection,
  formatBytes,
  Input,
  RadioGroup,
  Select,
  SettingsPage,
  Stack,
  SwitchField,
  Text,
  useToast,
} from "@capybara-hq/design";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { useState } from "react";
import { ErrorFrame } from "../../../../components/ErrorFrame";
import { ExtensionSlot } from "../../../../components/extension-ui/ExtensionSlot";
import { NoAccess } from "../../../../components/NoAccess";
import { OrgNetworkSection } from "../../../../components/OrgNetworkAllowances";
import {
  BudgetFields,
  EffectiveLimit,
  UsageFigures,
} from "../../../../components/settings/BudgetFields";
import { CompactionSection } from "../../../../components/settings/CompactionSection";
import { LoopDetectionSection } from "../../../../components/settings/LoopDetectionSection";
import { PromptCacheSection } from "../../../../components/settings/PromptCacheSection";
import {
  RetentionConfirmation,
  RetentionSection,
} from "../../../../components/settings/RetentionSection";
import { useOrgSettingsNav } from "../../../../components/settings-nav";
import { usePagePath, usePathWord } from "../../../../components/shell/path";
import { useSession } from "../../../../components/shell/session";
import { timeZoneOptions } from "../../../../lib/account-preferences";
import { ApiClientError } from "../../../../lib/api";
import { navigateBrowser } from "../../../../lib/browser";
import { type CompactionSettingsPatch, effectiveCompaction } from "../../../../lib/compaction";
import { LOOP_DEFAULTS, type LoopSettings } from "../../../../lib/loop-detection";
import { myRole } from "../../../../lib/members";
import {
  type BudgetDraft,
  draftOf,
  orgBudgetKeys,
  readBudgets,
  validCount,
} from "../../../../lib/model-budgets";
import {
  canUpdateOrg,
  type OrgSettings,
  type OrgSettingsPatch,
  type OrgSettingsResponse,
  updateOrgSettings,
} from "../../../../lib/org-settings";
import { deleteOrg } from "../../../../lib/orgs";
import { browserQueryClient } from "../../../../lib/query/client";
import { useAppMutation } from "../../../../lib/query/mutation";
import { usePageQuery } from "../../../../lib/query/page-query";
import { deletionPreviewQuery, orgSettingsQuery } from "../../../../lib/query/settings";
import { resetSession, useWorkspace } from "../../../../lib/query/workspace";
import {
  ORG_RETENTION_FIELDS,
  type OrgRetention,
  type RetentionDraft,
  readRetentionDraft,
  retentionConfirmationRequired,
} from "../../../../lib/retention";
import { HOME_PATH } from "../../../../lib/routes";
import { broadcastSession } from "../../../../lib/session-sync";
import { useErrorMessage } from "../../../../lib/use-error-message";
import NotFound from "../../not-found";

/**
 * `/settings/organization`：组织设置（SettingsPage）——工具搜索开关、IM 语言（机器人固定话术的语言）、
 * the org's default time zone (run context spec §3.3),
 * the Platform tool's org switch (on / read-only / off);
 * 沙箱的设置在 `/settings/sandbox`。
 * 成员可看，管理员可改；有改动时出现 ActionRow。From the query cache (the layout prefetched it on a
 * first load); a save writes the answer into the cache (the sandbox page shares it).
 */
export default function OrganizationSettingsView() {
  const ws = useWorkspace({ min: "member", setup: "step" });
  if (ws.kind === "pending" || ws.kind === "noOrg") return null;
  if (ws.kind === "noAccess") return <NoAccess need={ws.need} />;
  return <OrganizationSettings key={ws.orgId} orgId={ws.orgId} />;
}

/**
 * The page's draft: an edit of one of the plain fields, or of the compaction override (null: follow
 * the platform again).
 */
type OrgDraft = Pick<
  Partial<OrgSettings>,
  | "toolSearch"
  | "locale"
  | "platformTool"
  | "timeZone"
  | "externalSharing"
  | "promptSuggestions"
  | "channelsMemberConnect"
> & {
  budgets?: Partial<Record<(typeof orgBudgetKeys)[number], BudgetDraft>>;
  cap?: string;
  retention?: RetentionDraft<keyof OrgRetention>;
  compaction?: CompactionSettingsPatch | null;
  loopDetection?: Partial<LoopSettings> | null;
  /** null: follow the platform again; `{}`: follow turned off, nothing chosen yet. */
  promptCache?: { longTtl?: boolean } | null;
};

function OrganizationSettings({ orgId }: { orgId: string }) {
  const scope = usePagePath("org");
  const pw = usePathWord("org");
  const t = useTranslations("orgSettings");
  const tb = useTranslations("modelBudgets");
  const tc = useTranslations("common");
  const tloop = useTranslations("loopDetection");
  const tcp = useTranslations("compaction");
  const tpc = useTranslations("promptCache");
  const tps = useTranslations("promptSuggestions");
  const toast = useToast();
  const errorMessage = useErrorMessage();
  const nav = useOrgSettingsNav();
  const { me } = useSession();
  const manage = canUpdateOrg(me);
  const qc = useQueryClient();
  const read = usePageQuery(orgSettingsQuery(orgId));
  const [draft, setDraft] = useState<OrgDraft>({});
  const [retentionConfirmation, setRetentionConfirmation] = useState<OrgSettingsPatch>();
  // PATCH updates the settings and effective values. The storage count comes from GET.
  const update = useAppMutation({
    fn: (patch: OrgSettingsPatch) => updateOrgSettings(orgId, patch),
    invalidates: (patch) =>
      patch.modelBudgets !== undefined || patch.memberRunConcurrency !== undefined
        ? [orgSettingsQuery(orgId).queryKey]
        : [],
    onSuccess: (res) =>
      qc.setQueryData<OrgSettingsResponse>(orgSettingsQuery(orgId).queryKey, (old) => ({
        ...old,
        ...res,
      })),
  });
  const header = {
    path: [...scope, pw("settings", "/settings/organization"), pw("organization")],
    title: t("title"),
  };
  if (read.kind === "notFound") return <NotFound />;
  if (read.kind === "error") return <ErrorFrame reset={read.retry} />;
  if (read.kind === "loading") {
    return (
      <SettingsPage
        header={header}
        nav={nav}
        activeNav="organization"
        // The sections say for themselves that they load: tool search (two radio cards, and the
        // read-only note for a member) and the IM locale (a select). The owner's danger zone needs
        // only the session: it renders for real.
        loading={{}}
      >
        <FormSection
          id="tool-search"
          title={t("toolSearch.title")}
          description={t("toolSearch.description")}
          loading={{ fields: [{ control: "radio-cards", options: 2, help: !manage }] }}
        />
        <FormSection
          id="im-locale"
          title={t("locale.title")}
          description={t("locale.description")}
          loading={{ fields: [{ control: "select" }] }}
        />
        <FormSection
          id="time-zone"
          title={t("timeZone.title")}
          description={t("timeZone.description")}
          loading={{ fields: [{ control: "select" }] }}
        />
        <FormSection
          id="platform-tool"
          title={t("platformTool.title")}
          description={t("platformTool.description")}
          loading={{ fields: [{ control: "select", help: true }] }}
        />
        <FormSection
          id="external-sharing"
          title={t("externalSharing.label")}
          description={t("externalSharing.help")}
          loading={{ fields: [{ control: "switch" }] }}
        />
        <FormSection
          id="prompt-suggestions"
          title={tps("title")}
          description={tps("description")}
          loading={{ fields: [{ control: "switch" }] }}
        />
        <FormSection
          id="member-channels"
          title={t("memberChannels.title")}
          description={t("memberChannels.description")}
          loading={{ fields: [{ control: "switch" }] }}
        />
        <FormSection
          id="compaction"
          title={tcp("title")}
          description={tcp("description")}
          loading={{
            // row for row with the loaded section: follow checkbox, enabled switch, four numbers
            fields: [
              { control: "radios", options: 1 },
              { control: "switch", help: true },
              { control: "input", help: true },
              { control: "input", help: true },
              { control: "input", help: true },
              { control: "input", help: true },
              { control: "switch", help: true },
              { control: "input", help: true },
              { control: "input", help: true },
            ],
          }}
        />
        <FormSection
          id="loop-detection"
          title={tloop("title")}
          description={tloop("description")}
          loading={{
            fields: [
              { control: "radios", options: 1 },
              { control: "switch" },
              { control: "input" },
              { control: "input" },
              { control: "input" },
              { control: "input" },
              { control: "switch" },
              { control: "input" },
            ],
          }}
        />
        <FormSection
          id="prompt-cache"
          title={tpc("title")}
          description={tpc("description")}
          loading={{
            fields: [
              { control: "radios", options: 1 },
              { control: "switch", help: true },
            ],
          }}
        />
        {manage && (
          <FormSection
            id="model-budgets"
            title={tb("title")}
            description={tb("description")}
            loading={{ fields: Array.from({ length: 7 }, () => ({ control: "input" as const })) }}
          />
        )}
        <RetentionSection scope="org" />
        {manage ? (
          <FormSection
            id="file-library-storage"
            title={t("fileLibraryStorage")}
            loading={{ fields: [{ control: "text" }] }}
          />
        ) : null}
        {myRole(me) === "owner" ? <DeleteOrg orgId={orgId} /> : null}
      </SettingsPage>
    );
  }

  const { fileLibraryBytes, settings: saved } = read.data;
  const toolSearch = draft.toolSearch ?? saved.toolSearch ?? "on";
  const locale = draft.locale ?? saved.locale ?? "en";
  const platformTool = draft.platformTool ?? saved.platformTool;
  const timeZone = draft.timeZone ?? saved.timeZone ?? "UTC";
  // External sharing: off unless the org turned it on, and never on while the platform denies it
  const platformDeniesSharing = read.data.deployment.externalSharing?.value === "deny";
  const savedSharing = saved.externalSharing ?? "off";
  const externalSharing = draft.externalSharing ?? savedSharing;
  // Prompt suggestions: on unless the org turned them off, and never on while the platform has
  // them off (the switch is locked then)
  const platformSuggestionsOff = read.data.deployment.promptSuggestions === "off";
  const savedSuggestions = saved.promptSuggestions ?? "on";
  const promptSuggestions = draft.promptSuggestions ?? savedSuggestions;
  // Members' channel connections (workspace nav spec §4.1): on unless the org turned them off
  const savedMemberChannels = saved.channelsMemberConnect ?? "on";
  const memberChannels = draft.channelsMemberConnect ?? savedMemberChannels;
  // For both overrides, absent and null follow the platform.
  // The draft holds only the fields the admin set, merged over the stored override, so fields
  // left alone keep following the platform; the fields show the values the org actually gets.
  const loopDraft = draft.loopDetection;
  const followLoop =
    loopDraft === null || (loopDraft === undefined && saved.loopDetection === undefined);
  const loop = {
    ...(read.data.deployment.loopDetection ?? LOOP_DEFAULTS),
    ...(!followLoop && saved.loopDetection),
    ...loopDraft,
  };
  const platformCompaction = read.data.deployment.compaction;
  const compactionDraft = draft.compaction;
  const compactionOverride =
    compactionDraft === undefined
      ? saved.compaction
      : compactionDraft === null
        ? undefined
        : { ...saved.compaction, ...compactionDraft };
  const compaction = effectiveCompaction(platformCompaction, compactionOverride);
  const followingPlatform = compactionOverride === undefined;
  // An empty draft (follow turned off, nothing edited yet) is no change: the kernel treats an
  // empty override as following the platform anyway.
  const compactionPatch =
    compactionDraft === undefined ||
    (compactionDraft !== null && Object.keys(compactionDraft).length === 0)
      ? undefined
      : compactionDraft;
  // The prompt cache override, the same way: absent follows the platform; an empty draft is no change.
  const platformLongTtl = read.data.deployment.promptCache?.longTtl ?? false;
  const cacheDraft = draft.promptCache;
  let cacheOverride = saved.promptCache; // no draft: the stored override
  if (cacheDraft === null)
    cacheOverride = undefined; // follow chosen: no override
  else if (cacheDraft !== undefined) cacheOverride = { ...saved.promptCache, ...cacheDraft };
  const cacheFollowing = cacheOverride === undefined;
  const longTtl = cacheOverride?.longTtl ?? platformLongTtl;
  const promptCachePatch =
    cacheDraft === undefined || (cacheDraft !== null && cacheDraft.longTtl === undefined)
      ? undefined
      : cacheDraft;
  // Submit only the fields that changed
  const currency = read.data.modelBudgetUsage?.priceCurrency ?? "USD";
  const budget = readBudgets(orgBudgetKeys, saved.modelBudgets, draft.budgets ?? {}, currency);
  const cap = draft.cap ?? saved.memberRunConcurrency?.toString() ?? "";
  const retention = readRetentionDraft(ORG_RETENTION_FIELDS, saved.retention, draft.retention);
  const patch: OrgSettingsPatch = {
    ...(Object.keys(retention.patch).length > 0 && { retention: retention.patch }),
    ...(budget.changed && {
      modelBudgets: Object.keys(budget.budgets).length ? budget.budgets : null,
    }),
    ...(cap !== (saved.memberRunConcurrency?.toString() ?? "") && {
      memberRunConcurrency: cap === "" ? null : Number(cap),
    }),
    ...(toolSearch !== saved.toolSearch ? { toolSearch } : {}),
    ...(locale !== (saved.locale ?? "en") ? { locale } : {}),
    ...(platformTool !== saved.platformTool ? { platformTool } : {}),
    // UTC is the default: choosing it clears the setting
    ...(timeZone !== (saved.timeZone ?? "UTC")
      ? { timeZone: timeZone === "UTC" ? null : timeZone }
      : {}),
    ...(externalSharing !== savedSharing ? { externalSharing } : {}),
    // on is the default: turning it back on clears the setting (following the platform again)
    ...(promptSuggestions !== savedSuggestions
      ? { promptSuggestions: promptSuggestions === "on" ? null : "off" }
      : {}),
    // on is the default: turning it back on clears the setting
    ...(memberChannels !== savedMemberChannels
      ? { channelsMemberConnect: memberChannels === "on" ? null : "off" }
      : {}),
    ...(loopDraft === null || (loopDraft && Object.keys(loopDraft).length > 0)
      ? { loopDetection: loopDraft }
      : {}),
    ...(compactionPatch !== undefined ? { compaction: compactionPatch } : {}),
    ...(promptCachePatch !== undefined ? { promptCache: promptCachePatch } : {}),
  };
  const unsaved =
    Object.keys(patch).length + (retention.errors > 0 && patch.retention === undefined ? 1 : 0);
  const dirty = unsaved > 0;

  async function save(attempt: OrgSettingsPatch) {
    try {
      await update.mutateAsync(attempt);
      setRetentionConfirmation(undefined);
      setDraft({});
      toast.success(t("saved"));
    } catch (e) {
      if (retentionConfirmationRequired(e) && !attempt.confirmRetentionShortening) {
        setRetentionConfirmation(attempt);
        return;
      }
      const message = errorMessage(e);
      if (attempt.confirmRetentionShortening) throw new Error(message);
      toast.error(message);
    }
  }

  return (
    <SettingsPage
      header={header}
      nav={nav}
      activeNav="organization"
      {...(dirty
        ? {
            actionRow: {
              unsaved,
              cancel: { label: tc("cancel"), onSelect: () => setDraft({}) },
              primary: {
                label: t("save"),
                onSelect: () => void save(patch),
                loading: update.isPending,
                disabled: !budget.valid || !validCount(cap) || retention.errors > 0,
              },
            },
          }
        : {})}
    >
      <FormSection
        id="tool-search"
        title={t("toolSearch.title")}
        description={t("toolSearch.description")}
      >
        <Stack gap={8}>
          <RadioGroup
            label={t("toolSearch.title")}
            variant="card"
            value={toolSearch}
            disabled={!manage}
            onChange={(v) =>
              setDraft((d) => ({ ...d, toolSearch: v as OrgSettings["toolSearch"] }))
            }
            options={(["on", "off"] as const).map((v) => ({
              value: v,
              label: t(`toolSearch.${v}`),
              description: t(`toolSearch.${v}Hint`),
            }))}
          />
          {!manage && (
            <Text variant="small" tone="muted">
              {t("readonly")}
            </Text>
          )}
        </Stack>
      </FormSection>
      <FormSection id="im-locale" title={t("locale.title")} description={t("locale.description")}>
        <Field label={t("locale.label")}>
          <Select
            value={locale}
            disabled={!manage}
            onChange={(e) =>
              setDraft((d) => ({ ...d, locale: e.target.value as OrgSettings["locale"] }))
            }
            options={(["en", "zh"] as const).map((v) => ({
              value: v,
              label: tc(`localeName.${v}`),
            }))}
          />
        </Field>
      </FormSection>
      <FormSection
        id="time-zone"
        title={t("timeZone.title")}
        description={t("timeZone.description")}
      >
        <Field label={t("timeZone.label")}>
          <Select
            name="timeZone"
            value={timeZone}
            disabled={!manage}
            onChange={(e) => setDraft((d) => ({ ...d, timeZone: e.target.value }))}
            options={timeZoneOptions(saved.timeZone ?? null)}
          />
        </Field>
      </FormSection>
      <FormSection
        id="platform-tool"
        title={t("platformTool.title")}
        description={t("platformTool.description")}
      >
        <Field label={t("platformTool.label")} help={t("platformTool.help")}>
          <Select
            value={platformTool}
            disabled={!manage}
            onChange={(e) =>
              setDraft((d) => ({
                ...d,
                platformTool: e.target.value as NonNullable<OrgSettings["platformTool"]>,
              }))
            }
            options={(["on", "read-only", "off"] as const).map((v) => ({
              value: v,
              label: t(`platformTool.${v}`),
            }))}
          />
        </Field>
      </FormSection>
      <FormSection
        id="external-sharing"
        title={t("externalSharing.label")}
        description={t("externalSharing.help")}
      >
        <Stack gap={4}>
          <SwitchField
            label={t("externalSharing.label")}
            checked={externalSharing === "on" && !platformDeniesSharing}
            disabled={!manage || platformDeniesSharing}
            onChange={(on) => setDraft((d) => ({ ...d, externalSharing: on ? "on" : "off" }))}
          />
          {platformDeniesSharing && (
            <Text variant="small" tone="muted">
              {t("externalSharing.platformDenied")}
            </Text>
          )}
        </Stack>
      </FormSection>
      <FormSection id="prompt-suggestions" title={tps("title")} description={tps("description")}>
        <Stack gap={4}>
          <SwitchField
            label={tps("title")}
            checked={promptSuggestions === "on" && !platformSuggestionsOff}
            disabled={!manage || platformSuggestionsOff}
            onChange={(on) => setDraft((d) => ({ ...d, promptSuggestions: on ? "on" : "off" }))}
          />
          {platformSuggestionsOff && (
            <Text variant="small" tone="muted">
              {tps("platformOff")}
            </Text>
          )}
        </Stack>
      </FormSection>
      <FormSection
        id="member-channels"
        title={t("memberChannels.title")}
        description={t("memberChannels.description")}
      >
        <SwitchField
          label={t("memberChannels.label")}
          checked={memberChannels === "on"}
          disabled={!manage}
          onChange={(on) => setDraft((d) => ({ ...d, channelsMemberConnect: on ? "on" : "off" }))}
        />
      </FormSection>
      <CompactionSection
        value={compaction}
        disabled={!manage || followingPlatform}
        follow={{
          checked: followingPlatform,
          disabled: !manage,
          onChange: (next) =>
            setDraft((d) => {
              const { compaction: current, ...rest } = d;
              // following: clear a stored override (nothing to do when there is none); not
              // following: keep the stored override (no change) or start an empty draft
              const compaction = next
                ? saved.compaction === undefined
                  ? undefined
                  : null
                : (current ?? (saved.compaction === undefined ? {} : undefined));
              return compaction === undefined ? rest : { ...rest, compaction };
            }),
        }}
        onChange={(p) =>
          // only the fields the admin edits: the rest keep following the platform (or the stored
          // override), and a later platform change reaches the org
          setDraft((d) => ({ ...d, compaction: { ...(d.compaction ?? {}), ...p } }))
        }
      />
      <LoopDetectionSection
        value={loop}
        disabled={!manage}
        follow={{
          checked: followLoop,
          onChange: (follow) =>
            setDraft(({ loopDetection: current, ...rest }) => {
              if (follow)
                return saved.loopDetection === undefined ? rest : { ...rest, loopDetection: null };
              if (saved.loopDetection !== undefined) return rest;
              return { ...rest, loopDetection: current ?? {} };
            }),
        }}
        onChange={(patch) =>
          setDraft((d) => ({ ...d, loopDetection: { ...d.loopDetection, ...patch } }))
        }
      />
      <PromptCacheSection
        longTtl={longTtl}
        disabled={!manage || cacheFollowing}
        follow={{
          checked: cacheFollowing,
          disabled: !manage,
          onChange: (next) =>
            setDraft((d) => {
              const { promptCache: current, ...rest } = d;
              // following: clear a stored override (nothing to do when there is none); not
              // following: keep the stored override (no change) or start an empty draft
              const hasStored = saved.promptCache !== undefined;
              let promptCache: OrgDraft["promptCache"];
              if (next) promptCache = hasStored ? null : undefined;
              else promptCache = current ?? (hasStored ? undefined : {});
              return promptCache === undefined ? rest : { ...rest, promptCache };
            }),
        }}
        onChange={(next) => setDraft((d) => ({ ...d, promptCache: { longTtl: next } }))}
      />
      {manage && (
        <FormSection id="model-budgets" title={tb("title")} description={tb("description")}>
          {orgBudgetKeys.map((key) => (
            <BudgetFields
              key={key}
              title={tb(key)}
              currency={currency}
              draft={draft.budgets?.[key] ?? draftOf(saved.modelBudgets?.[key])}
              onChange={(next) =>
                setDraft((old) => ({ ...old, budgets: { ...old.budgets, [key]: next } }))
              }
            />
          ))}
          <Field
            label={tb("concurrency")}
            help={tb("capHelp", {
              value: read.data.deployment.memberRunConcurrency || tb("unlimited"),
            })}
            {...(!validCount(cap) && { error: tb("invalid.tokens") })}
          >
            <Input value={cap} onChange={(e) => setDraft({ ...draft, cap: e.target.value })} />
          </Field>
          {read.data.effectiveModelBudgets && (
            <>
              <EffectiveLimit
                title={tb("effectiveOrg")}
                budget={read.data.effectiveModelBudgets.org}
              />
              <EffectiveLimit
                title={tb("effectiveMember")}
                budget={read.data.effectiveModelBudgets.member}
              />
            </>
          )}
          {read.data.modelBudgetUsage && (
            <UsageFigures scope="org" usage={read.data.modelBudgetUsage} />
          )}
        </FormSection>
      )}
      <RetentionSection
        scope="org"
        saved={saved.retention}
        draft={draft.retention}
        deployment={read.data.deployment.retention}
        effective={read.data.effectiveRetention}
        disabled={!manage || update.isPending}
        onChange={(field, value) =>
          setDraft((old) => ({ ...old, retention: { ...old.retention, [field]: value } }))
        }
      />
      {manage && fileLibraryBytes !== undefined ? (
        <FormSection id="file-library-storage" title={t("fileLibraryStorage")}>
          <Text>{formatBytes(fileLibraryBytes)}</Text>
        </FormSection>
      ) : null}
      {manage ? <OrgNetworkSection orgId={orgId} /> : null}
      {manage ? <ExtensionSlot slot="org.settings.section" args={{ orgId }} /> : null}
      {myRole(me) === "owner" ? <DeleteOrg orgId={orgId} /> : null}
      {retentionConfirmation && (
        <RetentionConfirmation
          onClose={() => setRetentionConfirmation(undefined)}
          onConfirm={() => save({ ...retentionConfirmation, confirmRetentionShortening: true })}
        />
      )}
    </SettingsPage>
  );
}

/**
 * 删除组织 (owners only, `org.delete`): the danger zone at the bottom of 通用, confirmed by typing
 * the org's slug; afterwards no org is current, so the org chooser opens.
 */
function DeleteOrg({ orgId }: { orgId: string }) {
  const t = useTranslations("orgLifecycle");
  const toast = useToast();
  const { me } = useSession();
  const errorMessage = useErrorMessage();
  const [open, setOpen] = useState(false);
  const common = useTranslations("common");
  const [changed, setChanged] = useState(0);
  const previewQuery = useQuery({
    ...deletionPreviewQuery(orgId),
    enabled: open,
    gcTime: 0,
    refetchOnWindowFocus: false,
  });
  const data = previewQuery.data;
  const preview =
    previewQuery.isSuccess &&
    !previewQuery.isFetching &&
    data &&
    Number.isSafeInteger(data.count) &&
    data.count >= 0 &&
    /^[0-9a-f]{64}$/.test(data.revision)
      ? data
      : undefined;
  // The cache is dropped as a whole after it (`resetSession`): nothing to invalidate.
  const remove = useAppMutation({ fn: deleteOrg, invalidates: () => [] });
  const org = me.memberships.find((m) => m.orgId === orgId);
  if (org === undefined) return null;
  return (
    <>
      <DangerZone title={t("danger.title")}>
        <DangerZoneItem
          title={t("delete.item")}
          description={t("delete.hint")}
          action={{
            label: t("delete.action"),
            onSelect: () => {
              setChanged(0);
              setOpen(true);
            },
          }}
        />
      </DangerZone>
      <DangerConfirm
        open={open}
        onOpenChange={setOpen}
        title={t("delete.title")}
        key={changed}
        confirmDisabled={!preview}
        description={
          <Stack gap={8}>
            <Text variant="prose">{t("delete.description", { name: org.name })}</Text>
            {changed > 0 && <Text variant="prose">{t("delete.changed")}</Text>}
            <Text variant="prose">
              {preview
                ? t("delete.cloud", { count: preview.count })
                : previewQuery.isFetching
                  ? common("loading")
                  : t("delete.unavailable")}
            </Text>
            <Text variant="prose">{t("delete.credentials")}</Text>
            <Text variant="prose">{t("delete.candidates")}</Text>
          </Stack>
        }
        confirmName={org.slug}
        confirmLabel={t("delete.confirm")}
        onConfirm={async () => {
          try {
            if (!preview) return;
            await remove.mutateAsync({ orgId, preview });
          } catch (e) {
            if (e instanceof ApiClientError && e.code === "org.deletion_preview_changed") {
              setChanged((value) => value + 1);
              await previewQuery.refetch();
              return;
            }
            // DangerConfirm shows the message: the localized one, never the kernel's English
            throw new Error(errorMessage(e));
          }
          // The kernel cleared the current org with the org: a full navigation home (the org
          // chooser covers it), told to the other tabs (ruling R4). The dialog stays busy until
          // the unload.
          toast.success(t("delete.done"));
          broadcastSession("org-switched");
          // The browser's one client (the provider's): drop the old org's cache before leaving.
          await resetSession(browserQueryClient(), () => navigateBrowser(HOME_PATH));
          await new Promise<never>(() => {});
        }}
      />
    </>
  );
}
