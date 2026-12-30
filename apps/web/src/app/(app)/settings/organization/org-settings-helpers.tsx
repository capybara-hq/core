"use client";

import {
  Field,
  FormSection,
  Input,
  RadioGroup,
  Select,
  SettingsPage,
  Stack,
  SwitchField,
  Text,
} from "@capybara-hq/design";
import { useTranslations } from "next-intl";
import type { Dispatch, ReactNode, SetStateAction } from "react";
import {
  BudgetFields,
  EffectiveLimit,
  UsageFigures,
} from "../../../../components/settings/BudgetFields";
import { RetentionSection } from "../../../../components/settings/RetentionSection";
import { type CompactionSettingsPatch, effectiveCompaction } from "../../../../lib/compaction";
import { LOOP_DEFAULTS, type LoopSettings } from "../../../../lib/loop-detection";
import {
  type BudgetDraft,
  draftOf,
  orgBudgetKeys,
  readBudgets,
  validCount,
} from "../../../../lib/model-budgets";
import type {
  OrgSettings,
  OrgSettingsPatch,
  OrgSettingsResponse,
} from "../../../../lib/org-settings";
import {
  ORG_RETENTION_FIELDS,
  type OrgRetention,
  type RetentionDraft,
  readRetentionDraft,
} from "../../../../lib/retention";
import { useTimeZoneOptions } from "../../../../lib/use-time-zone-options";

/**
 * The page's draft: an edit of one of the plain fields, or of the compaction override (null: follow
 * the platform again).
 */
export type OrgDraft = Pick<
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

function resolveCompactionOverride(
  saved: OrgSettings["compaction"],
  draft: CompactionSettingsPatch | null | undefined,
) {
  if (draft === undefined) return saved;
  if (draft === null) return undefined;
  return { ...saved, ...draft };
}

function resolveCacheOverride(
  saved: OrgSettings["promptCache"],
  draft: { longTtl?: boolean } | null | undefined,
) {
  if (draft === null) return undefined;
  if (draft !== undefined) return { ...saved, ...draft };
  return saved;
}

export function toggleCompactionFollow(
  d: OrgDraft,
  savedCompaction: OrgSettings["compaction"],
  next: boolean,
): OrgDraft {
  const { compaction: current, ...rest } = d;
  let compaction: OrgDraft["compaction"];
  if (next) {
    compaction = savedCompaction === undefined ? undefined : null;
  } else {
    compaction = current ?? (savedCompaction === undefined ? {} : undefined);
  }
  return compaction === undefined ? rest : { ...rest, compaction };
}

export function togglePromptCacheFollow(
  d: OrgDraft,
  savedPromptCache: OrgSettings["promptCache"],
  next: boolean,
): OrgDraft {
  const { promptCache: current, ...rest } = d;
  const hasStored = savedPromptCache !== undefined;
  let promptCache: OrgDraft["promptCache"];
  if (next) promptCache = hasStored ? null : undefined;
  else promptCache = current ?? (hasStored ? undefined : {});
  return promptCache === undefined ? rest : { ...rest, promptCache };
}

type PatchBuildArgs = {
  saved: OrgSettings;
  toolSearch: OrgSettings["toolSearch"];
  locale: OrgSettings["locale"];
  platformTool: OrgSettings["platformTool"];
  timeZone: string;
  externalSharing: NonNullable<OrgSettings["externalSharing"]>;
  savedSharing: NonNullable<OrgSettings["externalSharing"]>;
  promptSuggestions: NonNullable<OrgSettings["promptSuggestions"]>;
  savedSuggestions: NonNullable<OrgSettings["promptSuggestions"]>;
  memberChannels: NonNullable<OrgSettings["channelsMemberConnect"]>;
  savedMemberChannels: NonNullable<OrgSettings["channelsMemberConnect"]>;
  loopDraft: Partial<LoopSettings> | null | undefined;
  compactionPatch: CompactionSettingsPatch | null | undefined;
  promptCachePatch: { longTtl?: boolean } | null | undefined;
  budget: ReturnType<typeof readBudgets<(typeof orgBudgetKeys)[number]>>;
  cap: string;
  retention: ReturnType<typeof readRetentionDraft<keyof OrgRetention>>;
};

function applyGeneralPatch(patch: OrgSettingsPatch, args: PatchBuildArgs) {
  const { saved } = args;
  if (args.toolSearch !== saved.toolSearch) patch.toolSearch = args.toolSearch;
  if (args.locale !== (saved.locale ?? "en")) patch.locale = args.locale;
  if (args.platformTool !== saved.platformTool) patch.platformTool = args.platformTool;
  if (args.timeZone !== (saved.timeZone ?? "UTC")) {
    patch.timeZone = args.timeZone === "UTC" ? null : args.timeZone;
  }
  if (args.externalSharing !== args.savedSharing) patch.externalSharing = args.externalSharing;
  if (args.promptSuggestions !== args.savedSuggestions) {
    patch.promptSuggestions = args.promptSuggestions === "on" ? null : "off";
  }
  if (args.memberChannels !== args.savedMemberChannels) {
    patch.channelsMemberConnect = args.memberChannels === "on" ? null : "off";
  }
}

function buildOrgSettingsPatch(args: PatchBuildArgs): OrgSettingsPatch {
  const patch: OrgSettingsPatch = {};
  if (Object.keys(args.retention.patch).length > 0) patch.retention = args.retention.patch;
  if (args.budget.changed) {
    patch.modelBudgets = Object.keys(args.budget.budgets).length ? args.budget.budgets : null;
  }
  if (args.cap !== (args.saved.memberRunConcurrency?.toString() ?? "")) {
    patch.memberRunConcurrency = args.cap === "" ? null : Number(args.cap);
  }
  applyGeneralPatch(patch, args);
  if (args.loopDraft === null || (args.loopDraft && Object.keys(args.loopDraft).length > 0)) {
    patch.loopDetection = args.loopDraft;
  }
  if (args.compactionPatch !== undefined) patch.compaction = args.compactionPatch;
  if (args.promptCachePatch !== undefined) patch.promptCache = args.promptCachePatch;
  return patch;
}

function deriveOverrideState(data: OrgSettingsResponse, draft: OrgDraft) {
  const { settings: saved } = data;
  const loopDraft = draft.loopDetection;
  const followLoop =
    loopDraft === null || (loopDraft === undefined && saved.loopDetection === undefined);
  const loop = {
    ...(data.deployment.loopDetection ?? LOOP_DEFAULTS),
    ...(!followLoop && saved.loopDetection),
    ...loopDraft,
  };

  const compactionDraft = draft.compaction;
  const compactionOverride = resolveCompactionOverride(saved.compaction, compactionDraft);
  const compaction = effectiveCompaction(data.deployment.compaction, compactionOverride);
  const followingPlatform = compactionOverride === undefined;
  const compactionPatch =
    compactionDraft === undefined ||
    (compactionDraft !== null && Object.keys(compactionDraft).length === 0)
      ? undefined
      : compactionDraft;

  const platformLongTtl = data.deployment.promptCache?.longTtl ?? false;
  const cacheDraft = draft.promptCache;
  const cacheOverride = resolveCacheOverride(saved.promptCache, cacheDraft);
  const cacheFollowing = cacheOverride === undefined;
  const longTtl = cacheOverride?.longTtl ?? platformLongTtl;
  const promptCachePatch =
    cacheDraft === undefined || (cacheDraft !== null && cacheDraft.longTtl === undefined)
      ? undefined
      : cacheDraft;

  return {
    loopDraft,
    followLoop,
    loop,
    compaction,
    followingPlatform,
    compactionPatch,
    cacheFollowing,
    longTtl,
    promptCachePatch,
  };
}

export function deriveOrgSettingsState(data: OrgSettingsResponse, draft: OrgDraft) {
  const { settings: saved } = data;
  const toolSearch = draft.toolSearch ?? saved.toolSearch ?? "on";
  const locale = draft.locale ?? saved.locale ?? "en";
  const platformTool = draft.platformTool ?? saved.platformTool;
  const timeZone = draft.timeZone ?? saved.timeZone ?? "UTC";
  const platformDeniesSharing = data.deployment.externalSharing?.value === "deny";
  const savedSharing = saved.externalSharing ?? "off";
  const externalSharing = draft.externalSharing ?? savedSharing;
  const platformSuggestionsOff = data.deployment.promptSuggestions === "off";
  const savedSuggestions = saved.promptSuggestions ?? "on";
  const promptSuggestions = draft.promptSuggestions ?? savedSuggestions;
  const savedMemberChannels = saved.channelsMemberConnect ?? "on";
  const memberChannels = draft.channelsMemberConnect ?? savedMemberChannels;

  const overrides = deriveOverrideState(data, draft);
  const currency = data.modelBudgetUsage?.priceCurrency ?? "USD";
  const budget = readBudgets(orgBudgetKeys, saved.modelBudgets, draft.budgets ?? {}, currency);
  const cap = draft.cap ?? saved.memberRunConcurrency?.toString() ?? "";
  const retention = readRetentionDraft(ORG_RETENTION_FIELDS, saved.retention, draft.retention);
  const patch = buildOrgSettingsPatch({
    saved,
    toolSearch,
    locale,
    platformTool,
    timeZone,
    externalSharing,
    savedSharing,
    promptSuggestions,
    savedSuggestions,
    memberChannels,
    savedMemberChannels,
    loopDraft: overrides.loopDraft,
    compactionPatch: overrides.compactionPatch,
    promptCachePatch: overrides.promptCachePatch,
    budget,
    cap,
    retention,
  });
  const unsaved =
    Object.keys(patch).length + (retention.errors > 0 && patch.retention === undefined ? 1 : 0);

  return {
    toolSearch,
    locale,
    platformTool,
    timeZone,
    platformDeniesSharing,
    externalSharing,
    platformSuggestionsOff,
    promptSuggestions,
    memberChannels,
    followLoop: overrides.followLoop,
    loop: overrides.loop,
    compaction: overrides.compaction,
    followingPlatform: overrides.followingPlatform,
    cacheFollowing: overrides.cacheFollowing,
    longTtl: overrides.longTtl,
    currency,
    budget,
    cap,
    retention,
    patch,
    unsaved,
    dirty: unsaved > 0,
  };
}

export function OrganizationSettingsLoading({
  header,
  nav,
  manage,
  deleteOrg,
}: {
  header: Parameters<typeof SettingsPage>[0]["header"];
  nav: Parameters<typeof SettingsPage>[0]["nav"];
  manage: boolean;
  deleteOrg: ReactNode;
}) {
  const t = useTranslations("orgSettings");
  const tb = useTranslations("modelBudgets");
  const tloop = useTranslations("loopDetection");
  const tcp = useTranslations("compaction");
  const tpc = useTranslations("promptCache");
  const tps = useTranslations("promptSuggestions");
  return (
    <SettingsPage header={header} nav={nav} activeNav="organization" loading={{}}>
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
      {deleteOrg}
    </SettingsPage>
  );
}

export function GeneralOrgSections({
  manage,
  savedTimeZone,
  state,
  setDraft,
}: {
  manage: boolean;
  savedTimeZone: string | null | undefined;
  state: ReturnType<typeof deriveOrgSettingsState>;
  setDraft: Dispatch<SetStateAction<OrgDraft>>;
}) {
  const t = useTranslations("orgSettings");
  const tc = useTranslations("common");
  const tps = useTranslations("promptSuggestions");
  const zones = useTimeZoneOptions(savedTimeZone ?? null);
  return (
    <>
      <FormSection
        id="tool-search"
        title={t("toolSearch.title")}
        description={t("toolSearch.description")}
      >
        <Stack gap={8}>
          <RadioGroup
            label={t("toolSearch.title")}
            variant="card"
            value={state.toolSearch}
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
            value={state.locale}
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
            value={state.timeZone}
            disabled={!manage}
            onChange={(e) => setDraft((d) => ({ ...d, timeZone: e.target.value }))}
            options={zones}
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
            value={state.platformTool}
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
            checked={state.externalSharing === "on" && !state.platformDeniesSharing}
            disabled={!manage || state.platformDeniesSharing}
            onChange={(on) => setDraft((d) => ({ ...d, externalSharing: on ? "on" : "off" }))}
          />
          {state.platformDeniesSharing && (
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
            checked={state.promptSuggestions === "on" && !state.platformSuggestionsOff}
            disabled={!manage || state.platformSuggestionsOff}
            onChange={(on) => setDraft((d) => ({ ...d, promptSuggestions: on ? "on" : "off" }))}
          />
          {state.platformSuggestionsOff && (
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
          checked={state.memberChannels === "on"}
          disabled={!manage}
          onChange={(on) => setDraft((d) => ({ ...d, channelsMemberConnect: on ? "on" : "off" }))}
        />
      </FormSection>
    </>
  );
}

export function OrgModelBudgetsSection({
  data,
  draft,
  currency,
  cap,
  setDraft,
}: {
  data: OrgSettingsResponse;
  draft: OrgDraft;
  currency: string;
  cap: string;
  setDraft: Dispatch<SetStateAction<OrgDraft>>;
}) {
  const tb = useTranslations("modelBudgets");
  const saved = data.settings;
  return (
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
          value: data.deployment.memberRunConcurrency || tb("unlimited"),
        })}
        {...(!validCount(cap) && { error: tb("invalid.tokens") })}
      >
        <Input value={cap} onChange={(e) => setDraft({ ...draft, cap: e.target.value })} />
      </Field>
      {data.effectiveModelBudgets && (
        <>
          <EffectiveLimit title={tb("effectiveOrg")} budget={data.effectiveModelBudgets.org} />
          <EffectiveLimit
            title={tb("effectiveMember")}
            budget={data.effectiveModelBudgets.member}
          />
        </>
      )}
      {data.modelBudgetUsage && <UsageFigures scope="org" usage={data.modelBudgetUsage} />}
    </FormSection>
  );
}
