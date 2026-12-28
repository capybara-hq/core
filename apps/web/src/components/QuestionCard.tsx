"use client";

import {
  Checkbox,
  Field,
  formatDateTime,
  type IconName,
  Input,
  type PersonLike,
  QuestionBlock,
  type QuestionField,
  type QuestionState,
  RadioGroup,
  Slider,
  Stack,
  Switch,
  useTimeZone,
  useToast,
} from "@capybara-hq/design";
import { useQueryClient } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { type ReactElement, useState } from "react";
import type { FormAnswer, InputForm } from "../lib/conversations";
import { type PersonRef, usePersonLookup, useViewerPerson } from "../lib/people";
import { invalidateLive } from "../lib/query/client";
import { keys } from "../lib/query/keys";
import { useAppMutation } from "../lib/query/mutation";
import {
  answerQuestion,
  answerText,
  enumValues,
  type FormDraft,
  fieldKind,
  formText,
  OTHER,
} from "../lib/questions";
import type { QuestionItem } from "../lib/timeline";
import { useErrorMessage } from "../lib/use-error-message";
import { useSession } from "./shell/session";

type FormField = InputForm["fields"][number];

/** 输入框的数字：空串或非有限数视为未填。 */
function toNumber(raw: string): number | undefined {
  if (raw.trim() === "") return undefined;
  const n = Number(raw);
  return Number.isFinite(n) ? n : undefined;
}

/**
 * 通用 `InputForm` 渲染器（`AskUserQuestion`、插件工具与 MCP elicitation 共用）：
 * 枚举 → RadioGroup（单选）/ Checkbox 组（multiSelect），`allowOther` → 追加「其他」+ Input；
 * 布尔 → Switch；上下限齐全的数字 → Slider（带数值框），其余数字 → 数字 Input；字符串 → Input。
 * 文案取 `label[locale]`，回退 en；纯字符串原样。`missing` 中的字段显示「必填」错误。
 */
type QuestionT = ReturnType<typeof useTranslations<"question">>;

type FieldControlProps = {
  f: FormField;
  label: string;
  v: FormDraft["values"][string];
  disabled: boolean | undefined;
  t: QuestionT;
  setValue(key: string, val: FormDraft["values"][string]): void;
};

type FieldControlResult = {
  control: ReactElement<Record<string, unknown>>;
  showOther: boolean;
};

function renderEnumControl({
  f,
  label,
  v,
  disabled,
  t,
  setValue,
}: FieldControlProps): FieldControlResult {
  const options = enumValues(f).map((o) => ({ value: o, label: o }));
  if (f.allowOther) options.push({ value: OTHER, label: t("other") });
  return {
    control: (
      <RadioGroup
        label={label}
        value={typeof v === "string" ? v : ""}
        onChange={(next) => setValue(f.key, next)}
        options={options}
        {...(disabled ? { disabled } : {})}
      />
    ),
    showOther: v === OTHER,
  };
}

function renderMultiControl({
  f,
  label,
  v,
  disabled,
  t,
  setValue,
}: FieldControlProps): FieldControlResult {
  const picked = Array.isArray(v) ? v : [];
  const toggle = (o: string, on: boolean) =>
    setValue(f.key, on ? [...picked, o] : picked.filter((x) => x !== o));
  const opts = [
    ...enumValues(f).map((o) => ({ value: o, label: o })),
    ...(f.allowOther ? [{ value: OTHER, label: t("other") }] : []),
  ];
  return {
    control: (
      // biome-ignore lint/a11y/useSemanticElements: fieldset has default browser border and padding; apps/web writes no styles, so use role=group
      <div role="group" aria-label={label}>
        <Stack gap={4}>
          {opts.map((o) => (
            <Checkbox
              key={o.value}
              label={o.label}
              checked={picked.includes(o.value)}
              onChange={(on) => toggle(o.value, on)}
              {...(disabled ? { disabled } : {})}
            />
          ))}
        </Stack>
      </div>
    ),
    showOther: picked.includes(OTHER),
  };
}

function renderNumberControl({
  f,
  label,
  v,
  disabled,
  setValue,
}: FieldControlProps): FieldControlResult {
  const s = f.schema as { type?: string; minimum?: number; maximum?: number };
  const integer = s.type === "integer";
  const control =
    typeof s.minimum === "number" && typeof s.maximum === "number" ? (
      <Slider
        label={label}
        min={s.minimum}
        max={s.maximum}
        step={integer ? 1 : Number(((s.maximum - s.minimum) / 100).toPrecision(1)) || 0.01}
        value={typeof v === "number" ? v : undefined}
        withInput
        onChange={(n) => setValue(f.key, n)}
        {...(disabled ? { disabled } : {})}
      />
    ) : (
      <Input
        type="number"
        min={s.minimum}
        max={s.maximum}
        step={integer ? 1 : "any"}
        value={typeof v === "number" ? v : ""}
        disabled={disabled}
        onChange={(e) => setValue(f.key, toNumber(e.target.value))}
      />
    );
  return { control, showOther: false };
}

function renderFieldControl(props: FieldControlProps): FieldControlResult {
  const { f, label, v, disabled, setValue } = props;
  switch (fieldKind(f)) {
    case "enum":
      return renderEnumControl(props);
    case "multi":
      return renderMultiControl(props);
    case "boolean":
      return {
        control: (
          <Switch
            label={label}
            checked={v === true}
            onChange={(on) => setValue(f.key, on)}
            {...(disabled ? { disabled } : {})}
          />
        ),
        showOther: false,
      };
    case "number":
      return renderNumberControl(props);
    default: {
      const maxLength = (f.schema as { maxLength?: number }).maxLength;
      return {
        control: (
          <Input
            type="text"
            maxLength={maxLength}
            value={typeof v === "string" ? v : ""}
            disabled={disabled}
            onChange={(e) => setValue(f.key, e.target.value)}
          />
        ),
        showOther: false,
      };
    }
  }
}

export function InputFormFields({
  form,
  draft,
  onChange,
  missing = [],
  disabled,
}: {
  form: InputForm;
  draft: FormDraft;
  onChange(next: FormDraft): void;
  missing?: string[];
  disabled?: boolean;
}) {
  const t = useTranslations("question");
  const locale = useLocale();
  const setValue = (key: string, v: FormDraft["values"][string]) =>
    onChange({ ...draft, values: { ...draft.values, [key]: v } });
  const setOther = (key: string, text: string) =>
    onChange({ ...draft, other: { ...draft.other, [key]: text } });

  return form.fields.map((f: FormField) => {
    const label = formText(f.label, locale);
    const { control, showOther } = renderFieldControl({
      f,
      label,
      v: draft.values[f.key],
      disabled,
      t,
      setValue,
    });
    const description = formText(f.description, locale);
    return (
      <div key={f.key} data-field={f.key}>
        <Stack gap={4}>
          <Field
            label={label}
            {...(f.required ? { required: true } : {})}
            {...(description !== "" ? { help: description } : {})}
            {...(missing.includes(f.key) ? { error: t("fieldRequired") } : {})}
          >
            {control}
          </Field>
          {showOther && (
            <Input
              aria-label={t("otherLabel", { field: label })}
              placeholder={t("otherPlaceholder")}
              value={draft.other[f.key] ?? ""}
              disabled={disabled}
              onChange={(e) => setOther(f.key, e.target.value)}
            />
          )}
        </Stack>
      </div>
    );
  });
}

/** Only absolute http(s) addresses (the kernel checks too): `javascript:` and the rest never link. */
export function safeLink(url: string | undefined): string | undefined {
  if (url === undefined) return undefined;
  try {
    const u = new URL(url);
    return u.protocol === "https:" || u.protocol === "http:" ? u.href : undefined;
  } catch {
    return undefined;
  }
}

/** An `InputForm` field as the design `QuestionBlock` takes it (localized). */
export function questionField(f: InputForm["fields"][number], locale: string): QuestionField {
  const s = f.schema as {
    type?: string;
    minimum?: number;
    maximum?: number;
    maxLength?: number;
  };
  const kind = fieldKind(f);
  const description = formText(f.description, locale);
  return {
    key: f.key,
    label: formText(f.label, locale),
    kind,
    ...(description !== "" ? { description } : {}),
    ...(kind === "enum" || kind === "multi" ? { options: enumValues(f) } : {}),
    ...(f.allowOther ? { allowOther: true } : {}),
    ...(f.required ? { required: true } : {}),
    ...(s.type === "integer" ? { integer: true } : {}),
    ...(typeof s.minimum === "number" ? { min: s.minimum } : {}),
    ...(typeof s.maximum === "number" ? { max: s.maximum } : {}),
    ...(typeof s.maxLength === "number" ? { maxLength: s.maxLength } : {}),
    ...(f.choices !== undefined
      ? { choices: f.choices.map((c) => ({ value: c.value, label: formText(c.label, locale) })) }
      : {}),
  };
}

/**
 * The panel a question names, as the card's action: `null` when the page does not offer that
 * panel (not listed, another extension's), so the card shows no action.
 */
export type QuestionPanel = (open: {
  plugin: string;
  contribution: string;
  item?: string;
}) => { label: string; icon?: IconName; onOpen(): void } | null;

/**
 * A question in the conversation (`AskUserQuestion`, an extension's tool, MCP elicitation; design
 * `QuestionBlock`): options plus Other, a URL shown in full and opened in a new window, Answer.
 * Answered, one question / answer line; skipped (a message sent instead), expired or cancelled,
 * its line.
 */
function formatAnswerPairs(
  fields: InputForm["fields"],
  answer: Record<string, unknown>,
  locale: string,
  t: QuestionT,
): [string, string][] {
  return fields
    .filter((f) => Object.hasOwn(answer, f.key))
    .map((f) => {
      const v = answer[f.key] as FormAnswer[string];
      // a button question reads back the pressed button's label
      const choice = f.choices?.find((c) => c.value === v);
      return [
        formText(f.label, locale),
        choice !== undefined
          ? formText(choice.label, locale)
          : answerText(v, { yes: t("yes"), no: t("no") }, t("separator")),
      ];
    });
}

function resolveQuestionState({
  item,
  submitted,
  pending,
  viewer,
  who,
  pairs,
}: {
  item: QuestionItem;
  submitted: FormAnswer | null;
  pending: boolean;
  viewer: PersonLike;
  who(
    id: string | null | undefined,
    byPerson: PersonRef | null | undefined,
  ): PersonLike | string | undefined;
  pairs(answer: Record<string, unknown>): [string, string][];
}): QuestionState {
  const done = item.answered;
  if (done !== null) {
    const w = who(done.byAccountId, done.byPerson);
    switch (done.outcome) {
      case "answered":
        return { kind: "answered", pairs: pairs(done.answer ?? {}), ...(w ? { who: w } : {}) };
      // the run's starter sent a message instead of answering
      case "skipped":
        return { kind: "skipped", ...(w ? { who: w } : {}) };
      case "expired":
        return item.watch === true ? { kind: "expired", wait: true } : { kind: "expired" };
      // a watched wait its watcher ended
      case "woken":
        return { kind: "woken" };
      default:
        return { kind: "cancelled" };
    }
  }
  if (submitted !== null) {
    return { kind: "answered", pairs: pairs(submitted), who: viewer };
  }
  return { kind: "pending", busy: pending };
}

export function QuestionCard({
  orgId,
  item,
  panel,
}: {
  orgId: string;
  item: QuestionItem;
  /** Resolves the panel the question names (`item.open`) to the card's action. */
  panel?: QuestionPanel;
}) {
  const t = useTranslations("question");
  const locale = useLocale();
  const toast = useToast();
  const errorMessage = useErrorMessage();
  const { me } = useSession();
  const lookup = usePersonLookup();
  const viewer = useViewerPerson();
  const tp = useTranslations("people");
  const timeZone = useTimeZone();
  const qc = useQueryClient();
  const [pending, setPending] = useState(false);
  // The answer reaches the log as `question_answered` (and the question's cache entry here).
  const { mutateAsync: postAnswer } = useAppMutation({
    fn: (a: FormAnswer) => answerQuestion(orgId, item.questionId, a),
    invalidates: () => [keys.org(orgId).question(item.questionId)],
  });
  const [submitted, setSubmitted] = useState<FormAnswer | null>(null);
  const done = item.answered;
  const fields = item.form.fields.map((f) => questionField(f, locale));
  // A single choice field draws no label of its own (design QuestionBlock): its label (AskUserQuestion's
  // question) is the block's title then, so the question always shows.
  const only = fields.length === 1 ? fields[0] : undefined;
  // a watched wait's title is the form's (what the agent waits for); its field is the end button
  const title =
    item.watch !== true &&
    only &&
    (only.kind === "enum" || only.kind === "multi") &&
    only.label !== ""
      ? only.label
      : formText(item.form.title, locale) || t("title");
  // The answerer: the viewer ("you") or a person with their avatar, from the thread's people (else
  // the question read); one who left reads "Former member". Nobody (no id): no line.
  const who = (
    id: string | null | undefined,
    byPerson: PersonRef | null | undefined,
  ): PersonLike | string | undefined => {
    if (id === null || id === undefined) return undefined;
    if (id === me.account.id) return viewer;
    const p = lookup(id) ?? byPerson ?? null;
    return p ? { name: p.name, avatarUrl: p.avatarUrl } : { name: tp("departed"), avatarUrl: null };
  };
  const state = resolveQuestionState({
    item,
    submitted,
    pending,
    viewer,
    who,
    pairs: (answer) => formatAnswerPairs(item.form.fields, answer, locale, t),
  });

  async function answer(a: FormAnswer) {
    setPending(true);
    try {
      await postAnswer(a);
      setSubmitted(a);
    } catch (e) {
      toast.error(errorMessage(e));
    } finally {
      invalidateLive(qc, keys.org(orgId).conversationGroupsAll());
      setPending(false);
    }
  }

  const link = safeLink(item.form.url);
  const formBody = formText(item.form.body, locale);
  // a watched wait says until when it waits (the form's own control ends it: one button)
  const until =
    item.watch === true && done === null
      ? t("waitUntil", { time: formatDateTime(item.expiresAt, "compact", timeZone) })
      : "";
  const body = [formBody, until].filter((x) => x !== "").join("\n");
  const action = item.open !== undefined ? (panel?.(item.open) ?? null) : null;
  return (
    <div
      data-role="question"
      data-question-id={item.questionId}
      {...(item.watch === true ? { "data-wait": "" } : {})}
    >
      <QuestionBlock
        title={title}
        {...(link !== undefined ? { url: link } : {})}
        {...(body !== "" ? { body } : {})}
        {...(action !== null
          ? {
              action: {
                label: t("openPanel", { name: action.label }),
                icon: action.icon ?? ("panel-right" as const),
                onClick: action.onOpen,
              },
            }
          : {})}
        fields={fields}
        state={state}
        onAnswer={(a) => void answer(a as FormAnswer)}
      />
    </div>
  );
}
