"use client";

import { Button, Field, Input, KeyValueEditor, Stack, Text } from "@capybara-hq/design";
import { useTranslations } from "next-intl";
import type { ReactNode } from "react";
import { type ItemSecretNode, nodeId, type SecretNode } from "../model";
import { edit, fieldOf, type NodeProps, useHelp } from "./context";

function secretPlaceholder(
  clearing: boolean,
  replacing: boolean,
  t: ReturnType<typeof useTranslations<"configForm">>,
): string {
  if (clearing) return t("secretWillClear");
  if (replacing) return "";
  return t("secretSet");
}

/**
 * A secret input. Not set yet: a password input. Set: a read-only input showing "set" with
 * Replace (then a new value) and Clear (unless required); undo returns to keeping it.
 */
function SecretControl({
  label,
  required,
  help,
  error,
  placeholder,
  existing,
  locked,
  disabled,
  op,
  text,
  onChange,
  editor,
}: {
  label: string;
  required: boolean;
  help?: string | undefined;
  error?: string | undefined;
  placeholder?: string | undefined;
  existing: boolean;
  locked: boolean;
  disabled: boolean;
  op: "keep" | "clear" | "set";
  text: string;
  onChange(op: "keep" | "clear" | "set", text: string): void;
  /** Replaces the password input while setting (a record's key / value rows). */
  editor?: ReactNode;
}) {
  const t = useTranslations("configForm");
  const common = {
    label,
    required,
    ...(help !== undefined && { help }),
    ...(error !== undefined && { error }),
  };
  if (locked) {
    return (
      <Field {...common}>
        <Input
          type="password"
          autoComplete="new-password"
          value=""
          placeholder={existing ? t("secretSet") : ""}
          disabled
          onChange={() => {}}
        />
      </Field>
    );
  }
  if (!existing || op === "set") {
    if (editor !== undefined && (op === "set" || !existing)) {
      return (
        <Stack gap={8}>
          <Text>{label}</Text>
          {editor}
          {existing && (
            <Stack direction="row">
              <Button density="dense" disabled={disabled} onClick={() => onChange("keep", "")}>
                {t("cancelReplace")}
              </Button>
            </Stack>
          )}
        </Stack>
      );
    }
    if (!existing) {
      return (
        <Field {...common}>
          <Input
            type="password"
            autoComplete="new-password"
            value={text}
            disabled={disabled}
            {...(placeholder !== undefined && { placeholder })}
            onChange={(e) => onChange("set", e.target.value)}
          />
        </Field>
      );
    }
  }
  const replacing = op === "set";
  const clearing = op === "clear";
  return (
    <Stack gap={8}>
      <Field {...common}>
        <Input
          type="password"
          autoComplete="new-password"
          value={replacing ? text : ""}
          placeholder={secretPlaceholder(clearing, replacing, t)}
          disabled={disabled || !replacing}
          onChange={(e) => onChange("set", e.target.value)}
        />
      </Field>
      <Stack direction="row" gap={8}>
        {replacing || clearing ? (
          <Button
            density="dense"
            disabled={disabled}
            aria-label={t(replacing ? "cancelReplaceLabel" : "undoClearLabel", { field: label })}
            onClick={() => onChange("keep", "")}
          >
            {t(replacing ? "cancelReplace" : "undoClear")}
          </Button>
        ) : (
          <>
            <Button
              density="dense"
              disabled={disabled}
              aria-label={t("replaceLabel", { field: label })}
              onClick={() => onChange("set", "")}
            >
              {t("replace")}
            </Button>
            {!required && (
              <Button
                density="dense"
                variant="danger"
                disabled={disabled}
                aria-label={t("clearLabel", { field: label })}
                onClick={() => onChange("clear", "")}
              >
                {t("clear")}
              </Button>
            )}
          </>
        )}
      </Stack>
    </Stack>
  );
}

export function SecretField({ node, draft, set, segs, ctx }: NodeProps & { node: SecretNode }) {
  const t = useTranslations("configForm");
  const update = edit(set, ctx, segs);
  const help = useHelp(node, segs, ctx);
  const d =
    draft.t === "secret"
      ? draft
      : { t: "secret" as const, op: "keep" as const, text: "", rows: [] };
  const fieldMeta = ctx.meta.get(node.fieldPath);
  const existing = fieldMeta?.secretSet === true;
  const editor =
    node.shape === "record" ? (
      <KeyValueEditor
        label={node.label}
        keyLabel={t("key")}
        valueLabel={t("value")}
        value={d.rows}
        maskValues
        disabled={ctx.disabled}
        onChange={(rows) => update({ ...d, op: "set", rows })}
      />
    ) : undefined;
  return (
    <SecretControl
      label={node.label}
      required={node.required && node.default === undefined}
      help={node.shape === "json" ? [help, t("jsonHint")].filter(Boolean).join(" · ") : help}
      error={ctx.messages.get(nodeId(segs))}
      placeholder={node.placeholder}
      existing={existing}
      locked={fieldMeta?.readonly !== undefined}
      disabled={ctx.disabled}
      op={d.op}
      text={d.text}
      onChange={(op, text) => update({ ...d, op, text, rows: op === "set" ? d.rows : [] })}
      {...(editor !== undefined && { editor })}
    />
  );
}

export function ItemSecretField({
  node,
  draft,
  set,
  segs,
  ctx,
  itemFields = {},
}: NodeProps & { node: ItemSecretNode }) {
  const update = edit(set, ctx, segs);
  const d =
    draft.t === "itemSecret"
      ? draft
      : { t: "itemSecret" as const, op: "keep" as const, text: "", origKey: undefined };
  const fieldMeta = ctx.meta.get(node.path);
  const keys = fieldMeta?.secretKeys ?? [];
  const existing = d.origKey !== undefined && keys.includes(d.origKey);
  const name = fieldOf(itemFields, node.keyBy);
  const locked = fieldMeta?.readonly !== undefined;
  return (
    <SecretControl
      label={node.label}
      required={false}
      help={node.help}
      error={ctx.messages.get(nodeId(segs))}
      placeholder={node.placeholder}
      existing={existing}
      locked={locked}
      disabled={ctx.disabled || (name?.t === "text" && name.text === "" && !existing)}
      op={d.op}
      text={d.text}
      onChange={(op, text) => update({ ...d, op, text })}
    />
  );
}
