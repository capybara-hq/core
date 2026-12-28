"use client";

import { Stack } from "@capybara-hq/design";
import type { ReactNode } from "react";
import { useSectionActionRow } from "../../agent/definition-save";
import { type TemplateSave, TemplateSaveFeedback, TemplateSectionFrame } from "../frame";

/** Lines of a textarea as a list: trimmed, empty ones and repeats dropped. */
export const linesOf = (text: string): string[] => [
  ...new Set(
    text
      .split("\n")
      .map((s) => s.trim())
      .filter((s) => s !== ""),
  ),
];

export const textOf = (list: readonly string[] | undefined) => (list ?? []).join("\n");

/** The common shape of an editing section: feedback above its one box, the action row. */
export function EditFrame({
  save,
  unsaved,
  errors,
  onSave,
  onDiscard,
  disabled,
  extra,
  children,
}: {
  save: TemplateSave;
  unsaved: number;
  errors: number;
  onSave(): void;
  onDiscard(): void;
  disabled?: boolean;
  extra?: string[];
  children: ReactNode;
}) {
  const actionRow = useSectionActionRow();
  const discard = () => {
    onDiscard();
    save.clear();
  };
  return (
    <TemplateSectionFrame
      dirty={unsaved > 0}
      actionRow={actionRow({
        unsaved,
        errors: errors + (save.error ? 1 : 0),
        pending: save.pending,
        onDiscard: discard,
        onSave,
        ...(disabled !== undefined ? { disabled } : {}),
      })}
    >
      <Stack gap={16}>
        <TemplateSaveFeedback
          save={save}
          onReload={() => void save.reload(onDiscard)}
          {...(extra !== undefined ? { extra } : {})}
        />
        {children}
      </Stack>
    </TemplateSectionFrame>
  );
}
