"use client";

import { Field, FormSection, Select } from "@capybara-hq/design";
import { useQuery } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { TEMPLATE_EFFORTS, type TemplateEffort } from "../../../lib/agent-templates";
import { AGENT_TIERS, type AgentTier } from "../../../lib/agents";
import { labelLocale, modelLabel } from "../../../lib/extension-label";
import { retryOnMountOf } from "../../../lib/query/client";
import { modelsQuery } from "../../../lib/query/conversation";
import { useSectionDraft } from "../../agent/useSectionDraft";
import { useTemplatePage, useTemplateSave, withDefinition } from "../frame";
import { EditFrame } from "./shared";

/** Model: the tier, an optional concrete model (`modelRef`, ruling P4-4) and the effort. */
export function ModelEdit() {
  const t = useTranslations("agents.templatePage");
  const lang = labelLocale(useLocale());
  const { orgId, template, definition } = useTemplatePage();
  const save = useTemplateSave();
  const mq = modelsQuery(orgId);
  const models = useQuery({ ...mq, retryOnMount: retryOnMountOf(mq.queryKey) });
  const saved = {
    model: definition.model ?? "standard",
    modelRef: definition.modelRef ?? "",
    effort: definition.effort ?? "",
  };
  const draft = useSectionDraft(saved);
  const d = draft.draft;
  const options = (models.data?.providers ?? []).flatMap((p) =>
    p.models.map((m) => ({
      value: `${p.provider}/${m.id}`,
      label: modelLabel(
        { name: p.provider, displayName: p.displayName },
        m.displayName || m.id,
        lang,
      ),
    })),
  );
  // a saved model the org cannot use now stays selectable as it is
  const known = options.some((o) => o.value === d.modelRef);
  const unsaved = [
    d.model !== saved.model,
    d.modelRef !== saved.modelRef,
    d.effort !== saved.effort,
  ].filter(Boolean).length;
  const edit = (patch: Partial<typeof saved>) => {
    save.begin();
    draft.set(patch);
  };

  async function onSave() {
    if (save.pending) return;
    const r = await save.send(
      withDefinition(template, {
        model: d.model as AgentTier,
        modelRef: d.modelRef === "" ? undefined : d.modelRef,
        effort: d.effort === "" ? undefined : (d.effort as TemplateEffort),
      }),
    );
    if (r.saved) draft.reset();
  }

  return (
    <EditFrame
      save={save}
      unsaved={unsaved}
      errors={0}
      onSave={() => void onSave()}
      onDiscard={draft.reset}
    >
      <FormSection id="model" title={t("sections.model")} description={t("model.hint")}>
        <Field label={t("model.tier")} help={t("model.tierHelp")}>
          <Select
            name="tier"
            disabled={save.pending}
            value={d.model}
            onChange={(e) => edit({ model: e.target.value as AgentTier })}
            options={AGENT_TIERS.map((x) => ({ value: x, label: t(`tier.${x}`) }))}
          />
        </Field>
        <Field label={t("model.modelRef")} optional help={t("model.modelRefHelp")}>
          <Select
            name="modelRef"
            disabled={save.pending}
            value={d.modelRef}
            onChange={(e) => edit({ modelRef: e.target.value })}
            options={[
              { value: "", label: t("model.noModelRef") },
              ...options,
              ...(d.modelRef !== "" && !known
                ? [{ value: d.modelRef, label: t("model.unavailableModel", { model: d.modelRef }) }]
                : []),
            ]}
          />
        </Field>
        <Field label={t("model.effort")} optional>
          <Select
            name="effort"
            disabled={save.pending}
            value={d.effort}
            onChange={(e) => edit({ effort: e.target.value as TemplateEffort | "" })}
            options={[
              { value: "", label: t("model.noEffort") },
              ...TEMPLATE_EFFORTS.map((x) => ({ value: x, label: t(`effort.${x}`) })),
            ]}
          />
        </Field>
      </FormSection>
    </EditFrame>
  );
}
