"use client";

import { FormPage, FormSection } from "@capybara-hq/design";
import { useTranslations } from "next-intl";
import { RetentionSection } from "../../../../components/settings/RetentionSection";
import { platformBudgetKeys } from "../../../../lib/model-budgets";

/** A card radio group of two options (each section except currency). */
const RADIOS = [{ control: "radio-cards" as const, options: 2 }];

/** Loading skeleton for `/admin/settings`. */
export function AdminSettingsLoading({
  header,
}: {
  header: { path: { label: string; href?: string }[]; title: string };
}) {
  const t = useTranslations("admin.settings");
  const tb = useTranslations("modelBudgets");
  const tc = useTranslations("common");
  const ta = useTranslations("appearance.platform");
  const tk = useTranslations("admin.settings.clientCode");
  const tloop = useTranslations("loopDetection");
  const tcp = useTranslations("compaction");
  const tpc = useTranslations("promptCache");
  const tps = useTranslations("promptSuggestions");
  const tsh = useTranslations("admin.settings.sharing");

  const section = (id: string, key: string, fields: typeof RADIOS | [{ help: true }]) => (
    <FormSection
      id={id}
      title={t(`${key}.title`)}
      description={t(`${key}.description`)}
      loading={{ fields }}
    />
  );

  return (
    <FormPage
      header={header}
      loading
      actionRow={{
        cancel: { label: tc("cancel"), onSelect: () => {} },
        primary: { label: t("save"), onSelect: () => {} },
      }}
    >
      {section("org-creation", "orgCreation", RADIOS)}
      <FormSection
        id="login-methods"
        title={t("loginMethodsMoved.title")}
        loading={{ fields: [{}] }}
      />
      {section("currency", "currency", [{ help: true }])}
      <FormSection
        id="model-budgets"
        title={tb("title")}
        description={tb("description")}
        loading={{
          fields: Array.from({ length: platformBudgetKeys.length * 3 }, () => ({
            control: "input" as const,
          })),
        }}
      />
      <RetentionSection scope="platform" />
      {section("customConnectors", "customConnectors", RADIOS)}
      {section("customSkills", "customSkills", RADIOS)}
      <FormSection
        id="allowed-profiles"
        title={t("allowedProfiles.title")}
        description={t("allowedProfiles.description")}
        loading={{
          fields: [
            { control: "switch" },
            { control: "switch" },
            { control: "switch" },
            { control: "text" },
          ],
        }}
      />
      <FormSection
        id="device-network"
        title={t("deviceNetwork.title")}
        description={t("deviceNetwork.description")}
        loading={{
          fields: [
            { control: "radio-cards", options: 2 },
            { control: "text" },
            { control: "textarea", rows: 6, help: true },
            { control: "text" },
          ],
        }}
      />
      <FormSection
        id="prompt-suggestions"
        title={tps("title")}
        description={tps("description")}
        loading={{ fields: [{ control: "switch" }] }}
      />
      <FormSection
        id="compaction"
        title={tcp("title")}
        description={tcp("description")}
        loading={{
          fields: [
            { control: "switch", help: true },
            { control: "input", help: true },
            { control: "input", help: true },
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
        loading={{ fields: [{ control: "switch", help: true }] }}
      />
      <FormSection
        id="sharing"
        title={tsh("title")}
        description={tsh("description")}
        loading={{
          fields: [
            { control: "switch", help: true },
            { control: "input", help: true },
            { control: "textarea", rows: 6, help: true },
          ],
        }}
      />
      <FormSection
        id="appearance"
        title={ta("title")}
        description={ta("description")}
        loading={{ fields: [{ control: "radio-cards", options: 3 }] }}
      />
      <FormSection
        id="client-code"
        flush
        title={tk("title")}
        description={tk("description")}
        loading={{ items: [{ lines: 1, buttons: 1 }] }}
      />
    </FormPage>
  );
}
