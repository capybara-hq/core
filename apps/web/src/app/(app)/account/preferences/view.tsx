"use client";

import {
  Field,
  FormSection,
  Select,
  SettingsPage,
  Stack,
  SwitchField,
  Text,
  useToast,
} from "@capybara-hq/design";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { useState } from "react";
import { ErrorFrame } from "../../../../components/ErrorFrame";
import { useAccountNav } from "../../../../components/settings-nav";
import { usePagePath, usePathWord } from "../../../../components/shell/path";
import { builtinChoice, type ThemeChoice, ThemePicker } from "../../../../components/ThemePicker";
import { type Preferences, putPreferences } from "../../../../lib/account-preferences";
import { effectiveCompaction } from "../../../../lib/compaction";
import { preferencesQuery } from "../../../../lib/query/account";
import { retryOnMountOf } from "../../../../lib/query/client";
import { useAppMutation } from "../../../../lib/query/mutation";
import { usePageQuery } from "../../../../lib/query/page-query";
import { orgSettingsQuery } from "../../../../lib/query/settings";
import { meQuery } from "../../../../lib/query/shell";
import {
  cachedOrgThemesKeys,
  orgThemesQuery,
  platformThemeQuery,
} from "../../../../lib/query/themes";
import { type OrgThemes, themeName } from "../../../../lib/themes";
import { useErrorMessage } from "../../../../lib/use-error-message";
import { useTimeZoneOptions } from "../../../../lib/use-time-zone-options";

/** The select's value for "follow the browser" (no zone stored; never an IANA name). */
const FOLLOW = "browser";

/** The theme picker's value for 默认 (follow the org; never a theme id). */
const DEFAULT_THEME = "default";

/** 外观's loading shape: a row of theme cards. */
const THEME_CARDS = [{ control: "radio-cards" as const, options: 3 }];

/**
 * `/account/preferences`: the person's preferences (SettingsPage). 外观 (themes spec §7, §10): 默认
 * (follow the org) or a theme on in the current org, one pick for every org; hidden when the org
 * locks it, with one line saying the org sets it. 时区: 跟随浏览器 (the default: every message sends
 * the browser's zone) or a zone that overrides it; the agents date their answers by it. Not tied to
 * an org, only signed in (外观 needs a current org). From the query cache (the layout prefetched
 * it on a first load); a save writes the answer into the cache.
 */
export default function PreferencesView() {
  const me = useQuery(meQuery()).data;
  if (me === undefined) return null;
  return <PreferencesForm accountId={me.account.id} orgId={me.currentOrgId} />;
}

function PreferencesForm({ accountId, orgId }: { accountId: string; orgId: string | null }) {
  const scope = usePagePath("home");
  const pw = usePathWord("home");
  const t = useTranslations("preferences");
  const ta = useTranslations("appearance.personal");
  const tc = useTranslations("common");
  const toast = useToast();
  const errorMessage = useErrorMessage();
  const nav = useAccountNav();
  const qc = useQueryClient();
  const read = usePageQuery(preferencesQuery(accountId));
  const zones = useTimeZoneOptions(read.kind === "ready" ? read.data.timeZone : null);
  const tq = orgThemesQuery(orgId ?? "");
  const themes = useQuery({
    ...tq,
    enabled: orgId !== null,
    retryOnMount: retryOnMountOf(tq.queryKey),
  }).data;
  const sq = orgSettingsQuery(orgId ?? "");
  const settingsRead = useQuery({
    ...sq,
    enabled: orgId !== null,
    retryOnMount: retryOnMountOf(sq.queryKey),
  });
  const orgSettings = settingsRead.data;
  // the switch waits for the org's answer; with no org, or when the read fails (a guest may not
  // read it), it stays editable: the kernel enforces the org's setting anyway
  const orgSettingsPending = orgId !== null && settingsRead.isPending;
  // the org's effective switch: its override over the platform's
  const orgIdleOff =
    orgSettings !== undefined &&
    effectiveCompaction(orgSettings.deployment.compaction, orgSettings.settings.compaction)
      .idleEnabled === false;
  const [draft, setDraft] = useState<string | undefined>(undefined);
  const [themeDraft, setThemeDraft] = useState<string | null | undefined>(undefined);
  const [idleDraft, setIdleDraft] = useState<"off" | null | undefined>(undefined);
  const update = useAppMutation({
    fn: (prefs: Partial<Preferences>) => putPreferences(prefs),
    // a theme pick changes the resolved theme of every org (the page repaints with it; another
    // org cached in this tab refetches when it is viewed)
    invalidates: (prefs) => (prefs.theme === undefined ? [] : cachedOrgThemesKeys(qc)),
    onSuccess: (res) => qc.setQueryData(preferencesQuery(accountId).queryKey, res),
  });
  const header = {
    path: [...scope, pw("preferences")],
    title: t("title"),
  };
  if (read.kind === "error") return <ErrorFrame reset={read.retry} />;
  if (read.kind === "loading" || read.kind === "notFound") {
    return (
      <SettingsPage header={header} nav={nav} activeNav="preferences" loading={{}}>
        {orgId !== null && (
          <FormSection
            id="appearance"
            title={ta("title")}
            description={ta("description")}
            loading={{ fields: THEME_CARDS }}
          />
        )}
        <FormSection
          id="time-zone"
          title={t("timeZone.title")}
          description={t("timeZone.description")}
          loading={{ fields: [{ control: "select", help: true }] }}
        />
        <FormSection
          id="idle-compaction"
          title={t("idleCompaction.title")}
          loading={{ fields: [{ control: "switch" }] }}
        />
      </SettingsPage>
    );
  }
  const saved = read.data.timeZone ?? FOLLOW;
  const value = draft ?? saved;
  const savedTheme = read.data.theme ?? null;
  const theme = themeDraft !== undefined ? themeDraft : savedTheme;
  const zoneDirty = value !== saved;
  const themeDirty = theme !== savedTheme;
  const savedIdle = read.data.idleCompaction ?? null;
  const idle = idleDraft !== undefined ? idleDraft : savedIdle;
  const idleDirty = idle !== savedIdle;
  const dirty = zoneDirty || themeDirty || idleDirty;

  async function save() {
    try {
      await update.mutateAsync({
        ...(zoneDirty ? { timeZone: value === FOLLOW ? null : value } : {}),
        ...(themeDirty ? { theme } : {}),
        ...(idleDirty ? { idleCompaction: idle } : {}),
      });
      setDraft(undefined);
      setThemeDraft(undefined);
      setIdleDraft(undefined);
      toast.success(t("saved"));
    } catch (e) {
      toast.error(errorMessage(e));
    }
  }

  return (
    <SettingsPage
      header={header}
      nav={nav}
      activeNav="preferences"
      {...(dirty
        ? {
            actionRow: {
              unsaved: (zoneDirty ? 1 : 0) + (themeDirty ? 1 : 0) + (idleDirty ? 1 : 0),
              cancel: {
                label: tc("cancel"),
                onSelect: () => {
                  setDraft(undefined);
                  setThemeDraft(undefined);
                  setIdleDraft(undefined);
                },
              },
              primary: { label: t("save"), onSelect: () => void save(), loading: update.isPending },
            },
          }
        : {})}
    >
      {orgId !== null && <ThemeSection themes={themes} value={theme} onChange={setThemeDraft} />}
      <FormSection
        id="time-zone"
        title={t("timeZone.title")}
        description={t("timeZone.description")}
      >
        <Field label={t("timeZone.label")} help={t("timeZone.help")}>
          <Select
            name="timeZone"
            value={value}
            onChange={(e) => setDraft(e.target.value)}
            options={[{ value: FOLLOW, label: t("timeZone.follow") }, ...zones]}
          />
        </Field>
      </FormSection>
      <FormSection id="idle-compaction" title={t("idleCompaction.title")}>
        {orgIdleOff ? (
          <Text variant="prose" tone="muted">
            {t("idleCompaction.orgOff")}
          </Text>
        ) : (
          <SwitchField
            label={t("idleCompaction.label")}
            checked={idle !== "off"}
            disabled={orgSettingsPending}
            onChange={(on) => setIdleDraft(on ? null : "off")}
          />
        )}
      </FormSection>
    </SettingsPage>
  );
}

/**
 * 外观: the person's theme cards (默认 first: the org's default applies), or the org's lock line.
 * A pick not on in this org is shown as 默认 with a line saying so (the kernel skips it).
 */
function ThemeSection({
  themes,
  value,
  onChange,
}: {
  /** The current org's themes; undefined while they load. */
  themes: OrgThemes | undefined;
  value: string | null;
  onChange(v: string | null): void;
}) {
  const t = useTranslations("appearance.personal");
  const locale = useLocale();
  const pq = platformThemeQuery();
  const platformDefault = useQuery({ ...pq, retryOnMount: retryOnMountOf(pq.queryKey) }).data;
  if (themes === undefined) {
    return (
      <FormSection
        id="appearance"
        title={t("title")}
        description={t("description")}
        loading={{ fields: THEME_CARDS }}
      />
    );
  }
  const locked = themes.org.personal === "locked";
  const listed = value === null || themes.themes.some((x) => x.id === value);
  // 默认 is what the org gives: its default when on, else the platform default, else the built-in
  const orgDefault =
    themes.themes.find((x) => x.id === themes.org.id) ??
    (platformDefault == null ? undefined : themes.themes.find((x) => x.id === platformDefault.id));
  const choices: ThemeChoice[] = [
    orgDefault === undefined
      ? builtinChoice(DEFAULT_THEME, t("default"))
      : {
          value: DEFAULT_THEME,
          // named by the theme it resolves to, so it is not a second card of that theme (#1725)
          name: t("defaultNamed", { name: themeName(orgDefault, locale) }),
          swatches: orgDefault.swatches,
        },
    ...themes.themes.map((x) => ({
      value: x.id,
      name: themeName(x, locale),
      swatches: x.swatches,
    })),
  ];
  return (
    <FormSection id="appearance" title={t("title")} description={t("description")}>
      {locked ? (
        <Text variant="prose" tone="muted">
          {t("locked")}
        </Text>
      ) : (
        <Stack gap={12}>
          {!listed && <Text tone="warn">{t("unavailable")}</Text>}
          <ThemePicker
            label={t("label")}
            value={value === null || !listed ? DEFAULT_THEME : value}
            choices={choices}
            onChange={(v) => onChange(v === DEFAULT_THEME ? null : v)}
          />
        </Stack>
      )}
    </FormSection>
  );
}
