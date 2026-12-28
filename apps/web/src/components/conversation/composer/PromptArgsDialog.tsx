"use client";

import { Button, Dialog, Field, Input, Stack } from "@capybara-hq/design";
import { useTranslations } from "next-intl";
import type { ConnectorPrompt } from "../../../lib/connectors";
import { promptCommand } from "./draft";

export function PromptArgsDialog({
  prompt,
  args,
  rendering,
  onChangeArgs,
  onClose,
  onInsert,
}: {
  prompt: ConnectorPrompt | null;
  args: Record<string, string>;
  rendering: boolean;
  onChangeArgs: (next: Record<string, string>) => void;
  onClose: () => void;
  onInsert: (prompt: ConnectorPrompt, values: Record<string, string>) => void;
}) {
  const t = useTranslations("chat");
  const tc = useTranslations("common");
  const missingArgs =
    prompt?.arguments.filter((a) => a.required && (args[a.name] ?? "").trim() === "") ?? [];

  return (
    <Dialog
      open={prompt !== null}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title={prompt ? promptCommand(prompt) : ""}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            {tc("cancel")}
          </Button>
          <Button
            variant="primary"
            loading={rendering}
            disabled={missingArgs.length > 0}
            onClick={() => prompt && onInsert(prompt, args)}
          >
            {t("insertPrompt")}
          </Button>
        </>
      }
    >
      <Stack gap={12}>
        {prompt?.arguments.map((a) => (
          <Field
            key={a.name}
            label={a.name}
            {...(a.required ? { required: true } : {})}
            {...(a.description ? { help: a.description } : {})}
          >
            <Input
              value={args[a.name] ?? ""}
              onChange={(e) => onChangeArgs({ ...args, [a.name]: e.target.value })}
            />
          </Field>
        ))}
      </Stack>
    </Dialog>
  );
}
