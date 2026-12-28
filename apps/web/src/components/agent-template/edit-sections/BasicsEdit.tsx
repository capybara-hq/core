"use client";

import { Field, FormSection, Input, Textarea } from "@capybara-hq/design";
import { useTranslations } from "next-intl";
import { useState } from "react";
import { TEMPLATE_LIMITS } from "../../../lib/agent-templates";
import { useSectionDraft } from "../../agent/useSectionDraft";
import { useTemplatePage, useTemplateSave, withDefinition } from "../frame";
import { EditFrame } from "./shared";

/** Basics: the name (fixed: it is the roster type) and the description. */
export function BasicsEdit() {
  const t = useTranslations("agents.templatePage");
  const { template, definition } = useTemplatePage();
  const save = useTemplateSave();
  const draft = useSectionDraft({ description: definition.description });
  const [checked, setChecked] = useState(false);
  const description = draft.draft.description;
  const empty = description.trim() === "";
  const unsaved = description !== definition.description ? 1 : 0;

  async function onSave() {
    if (save.pending) return;
    setChecked(true);
    if (empty) return;
    const r = await save.send(withDefinition(template, { description: description.trim() }));
    if (r.saved) {
      draft.reset();
      setChecked(false);
    }
  }

  return (
    <EditFrame
      save={save}
      unsaved={unsaved}
      errors={checked && empty ? 1 : 0}
      onSave={() => void onSave()}
      onDiscard={() => {
        draft.reset();
        setChecked(false);
      }}
    >
      <FormSection id="basics" title={t("sections.basics")}>
        <Field label={t("basics.name")} help={t("basics.nameFixed")}>
          <Input name="name" value={template.name} disabled />
        </Field>
        <Field
          label={t("basics.description")}
          required
          count={{ value: description.length, max: TEMPLATE_LIMITS.descriptionChars }}
          {...(checked && empty ? { error: t("basics.descriptionRequired") } : {})}
        >
          <Textarea
            name="description"
            rows={4}
            disabled={save.pending}
            maxLength={TEMPLATE_LIMITS.descriptionChars}
            value={description}
            onChange={(e) => {
              save.begin();
              draft.set({ description: e.target.value });
            }}
          />
        </Field>
      </FormSection>
    </EditFrame>
  );
}
