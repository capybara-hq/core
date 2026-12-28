"use client";

import { Field, FormSection, Input, Select, Stack, Textarea } from "@capybara-hq/design";
import { useLocale, useTranslations } from "next-intl";
import type { Agent, ProviderModels } from "../lib/agents";
import { AUTOMATION_EFFORTS, type Automation } from "../lib/automations";
import { labelLocale } from "../lib/extension-label";
import { pickerOptions } from "../lib/models";
import { type AutomationDraft, type SetDraft, withPick } from "./automation-form/draft";
import { ScheduleSection } from "./automation-form/ScheduleSection";
import { TargetSection } from "./automation-form/TargetSection";

export {
  type AutomationDraft,
  COALESCE_MAX_SECONDS,
  changedCount,
  createBodyOf,
  draftOf,
  draftValid,
  emptyDraft,
  LOADING_SECTIONS,
  patchOf,
} from "./automation-form/draft";
export {
  ApprovedToolsSection,
  NetworkAccessSection,
  useGrantableTools,
} from "./automation-form/GrantsSections";

function BasicSection({
  draft,
  setDraft,
  agents,
  readOnly,
}: {
  draft: AutomationDraft;
  setDraft: SetDraft;
  agents: Agent[];
  readOnly: boolean;
}) {
  const t = useTranslations("automations.form");
  const set = <K extends keyof AutomationDraft>(k: K, v: AutomationDraft[K]) =>
    setDraft((d) => ({ ...d, [k]: v }));
  const agentOptions = agents.map((a) => ({ value: a.id, label: a.definition.name || a.id }));
  if (draft.agentId !== "" && !agentOptions.some((o) => o.value === draft.agentId)) {
    agentOptions.push({ value: draft.agentId, label: draft.agentId });
  }
  // A chat task's agent is its connection's.
  const agentFixed = draft.mode === "chat" && draft.triggerKind !== "event";
  return (
    <FormSection id="basic" title={t("basic")} description={t("basicHint")}>
      <Stack gap={12}>
        <Field label={t("name")} required>
          <Input
            value={draft.name}
            maxLength={200}
            disabled={readOnly}
            onChange={(e) => set("name", e.target.value)}
          />
        </Field>
        <Field
          label={t("agent")}
          required
          {...(agentFixed ? { help: t("chatAgentFixed") } : {})}
          {...(agents.length === 0 ? { error: t("noAgents") } : {})}
        >
          <Select
            value={draft.agentId}
            disabled={readOnly || agentFixed || agentOptions.length === 0}
            onChange={(e) =>
              setDraft((d) => ({ ...d, agentId: e.target.value, conversationId: "" }))
            }
            options={agentOptions}
          />
        </Field>
        <Field label={t("prompt")} required help={t("promptHelp")}>
          <Textarea
            value={draft.prompt}
            rows={5}
            maxLength={20_000}
            disabled={readOnly}
            onChange={(e) => set("prompt", e.target.value)}
          />
        </Field>
      </Stack>
    </FormSection>
  );
}

function ModelSection({
  draft,
  setDraft,
  providers,
  readOnly,
}: {
  draft: AutomationDraft;
  setDraft: SetDraft;
  providers: ProviderModels[];
  readOnly: boolean;
}) {
  const t = useTranslations("automations.form");
  const te = useTranslations("chat.effort");
  const locale = labelLocale(useLocale());
  const set = <K extends keyof AutomationDraft>(k: K, v: AutomationDraft[K]) =>
    setDraft((d) => ({ ...d, [k]: v }));
  const modelOptions = [
    { value: "", label: t("agentDefault") },
    ...pickerOptions(providers, locale),
  ];
  if (draft.model !== "" && !modelOptions.some((o) => o.value === draft.model)) {
    modelOptions.push({ value: draft.model, label: draft.model });
  }
  return (
    <FormSection id="model" title={t("model")} description={t("modelHint")}>
      <Stack gap={12}>
        <Field label={t("modelLabel")}>
          <Select
            name="model"
            value={draft.model}
            disabled={readOnly}
            onChange={(e) => set("model", e.target.value)}
            options={modelOptions}
          />
        </Field>
        <Field label={t("effort")}>
          <Select
            name="effort"
            value={draft.effort}
            disabled={readOnly}
            onChange={(e) => set("effort", e.target.value)}
            options={[
              { value: "", label: t("agentDefault") },
              ...AUTOMATION_EFFORTS.map((e) => ({ value: e, label: te(e) })),
            ]}
          />
        </Field>
      </Stack>
    </FormSection>
  );
}

/**
 * The task form's sections (spec §10): basics (name, agent, prompt), the schedule (presets that
 * write cron, the zone), where runs go and the model. `readOnly`: an org admin looking at another
 * member's task.
 */
export function AutomationFormSections({
  orgId,
  draft,
  setDraft,
  agents,
  providers,
  existing,
  readOnly = false,
  minIntervalMinutes,
  createZone,
}: {
  orgId: string;
  draft: AutomationDraft;
  setDraft: SetDraft;
  agents: Agent[];
  providers: ProviderModels[];
  /** The saved task (edit): its zone, chat and expiry show. */
  existing?: Automation;
  readOnly?: boolean;
  /** The org's shortest interval between runs (the schedule section's hint). */
  minIntervalMinutes?: number;
  /** A new task: the zone it will take (my account's, else the browser's). */
  createZone?: string;
}) {
  return (
    <>
      <BasicSection draft={draft} setDraft={setDraft} agents={agents} readOnly={readOnly} />
      <ScheduleSection
        orgId={orgId}
        draft={draft}
        setDraft={setDraft}
        existing={existing}
        readOnly={readOnly}
        minIntervalMinutes={minIntervalMinutes}
        createZone={createZone}
      />
      <TargetSection
        orgId={orgId}
        draft={draft}
        setDraft={setDraft}
        existing={existing}
        readOnly={readOnly}
      />
      {withPick(draft.mode) && (
        <ModelSection draft={draft} setDraft={setDraft} providers={providers} readOnly={readOnly} />
      )}
    </>
  );
}
