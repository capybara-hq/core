"use client";

import { FormSection } from "@capybara-hq/design";
import { useTranslations } from "next-intl";
import { useState } from "react";
import { sameJson } from "../../agent/definition-parts";
import {
  QUICK_ACTIONS_MAX,
  type QuickActionEntry,
  QuickActionsEditor,
  quickActionEntries,
  quickActionInvalid,
  quickActionsOf,
} from "../../agent/QuickActionsEditor";
import { useSectionDraft } from "../../agent/useSectionDraft";
import { useTemplatePage, useTemplateSave, withDefinition } from "../frame";
import { EditFrame } from "./shared";

/** Quick actions: the agent page's editor over `quickActions`. */
export function QuickActionsEdit() {
  const t = useTranslations("agents.templatePage");
  const tq = useTranslations("agents.page.quickActions");
  const { template, definition } = useTemplatePage();
  const save = useTemplateSave();
  const saved = { items: quickActionEntries(definition.quickActions ?? []) };
  const draft = useSectionDraft<{ items: QuickActionEntry[] }>(saved);
  const [checked, setChecked] = useState(false);
  const items = draft.draft.items;
  const bad = items.filter((e) => quickActionInvalid(e).title || quickActionInvalid(e).body);
  const unsaved =
    draft.dirty && !sameJson(quickActionsOf(items), quickActionsOf(saved.items)) ? 1 : 0;

  async function onSave() {
    if (save.pending) return;
    setChecked(true);
    if (bad.length > 0) return;
    const list = quickActionsOf(items);
    const r = await save.send(
      withDefinition(template, {
        quickActions: list.length === 0 && definition.quickActions === undefined ? undefined : list,
      }),
    );
    if (r.saved) {
      draft.reset();
      setChecked(false);
    }
  }

  return (
    <EditFrame
      save={save}
      unsaved={unsaved}
      errors={checked ? bad.length : 0}
      onSave={() => void onSave()}
      onDiscard={() => {
        draft.reset();
        setChecked(false);
      }}
    >
      <FormSection
        id="quick-actions"
        title={t("sections.quick-actions")}
        description={tq("hint", { max: QUICK_ACTIONS_MAX })}
      >
        <QuickActionsEditor
          items={items}
          edit={(fn) => {
            save.begin();
            draft.set((d) => ({ items: fn(d.items) }));
          }}
          pending={save.pending}
          checked={checked}
        />
      </FormSection>
    </EditFrame>
  );
}
