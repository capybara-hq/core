"use client";

import { FormSection } from "@capybara-hq/design";
import { useTranslations } from "next-intl";
import { joinInstructionFiles, readInstructionFiles } from "../../../lib/instruction-files";
import { useInstructionFilesEditor } from "../../agent/InstructionFilesEditor";
import { useTemplatePage, useTemplateSave, withDefinition } from "../frame";
import { EditFrame } from "./shared";

/** Prompt: the agent page's file editor; the save writes the files and their join. */
export function PromptEdit() {
  const t = useTranslations("agents.templatePage");
  const tp = useTranslations("agents.page.prompt");
  const { template, definition } = useTemplatePage();
  const save = useTemplateSave();
  const files = useInstructionFilesEditor(
    readInstructionFiles(definition),
    save.pending,
    save.begin,
  );

  async function onSave() {
    if (save.pending || !files.check()) return;
    const r = await save.send(
      withDefinition(template, {
        instructionFiles: files.files,
        instructions: joinInstructionFiles(files.files),
      }),
    );
    if (r.saved) files.saved();
  }

  return (
    <EditFrame
      save={save}
      unsaved={files.unsaved}
      errors={files.errors}
      onSave={() => void onSave()}
      onDiscard={files.discard}
    >
      <FormSection
        id="prompt"
        layout="stacked"
        title={t("sections.prompt")}
        description={tp("hint")}
      >
        {files.editor}
      </FormSection>
    </EditFrame>
  );
}
