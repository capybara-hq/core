import { type JSX, type KeyboardEvent, type ReactNode, useRef } from "react";
import { guardRowActivation } from "../../controls/activation";
import { Input } from "../../controls/inputs";
import { Switch } from "../../controls/toggles";
import type { PersonLike } from "../../display/person-name";
import { Icon } from "../../icons/icon";
import type { IconName } from "../../icons/paths";
import { useDesignT } from "../../provider";

/** One field of a question form, already localized (the web maps its `InputForm` fields). */
export type QuestionField = {
  key: string;
  label: string;
  description?: string;
  kind: "enum" | "multi" | "string" | "number" | "boolean";
  /** The choices of `enum` / `multi` fields (the schema enum). */
  options?: string[];
  allowOther?: boolean;
  required?: boolean;
  /** `number`: whole numbers only. */
  integer?: boolean;
  min?: number;
  max?: number;
  /** `string`: the longest answer. */
  maxLength?: number;
  /**
   * Buttons in place of the control (`InputForm` `choices`): on a form's single required
   * single-choice field (`boolean`, or `enum` without Other), one button per choice, the first
   * primary; pressing one answers with its value at once.
   */
  choices?: { value: string | boolean; label: string }[];
};

/**
 * The field a question answers with buttons (see {@link QuestionField.choices}): the form's only
 * field, required, a single choice, with choices. One mechanism for every button question (a
 * confirm Done / Cancel, a one-value "End wait").
 */
export function buttonChoiceField(fields: QuestionField[]): QuestionField | undefined {
  const f = fields.length === 1 ? fields[0] : undefined;
  if (f === undefined || f.required !== true || (f.choices?.length ?? 0) === 0) return undefined;
  if (f.kind === "boolean" || (f.kind === "enum" && f.allowOther !== true)) return f;
  return undefined;
}

export type QuestionAnswer = Record<string, string | number | boolean | string[]>;

export type QuestionState =
  | { kind: "pending"; busy?: boolean }
  | { kind: "answered"; pairs: [string, string][]; who?: string | PersonLike }
  /** The run's starter sent a message instead of answering. */
  | { kind: "skipped"; who?: string | PersonLike }
  /** The run ended (stopped, failed) before an answer. */
  | { kind: "cancelled"; label?: string }
  /** A recorded answer whose delivery could not be confirmed. */
  | { kind: "unconfirmed"; label: string }
  /** `wait`: a watched wait (the agent waited for a condition) that reached its deadline. */
  | { kind: "expired"; wait?: boolean }
  /** A watched wait its watcher ended (the condition held, or it could no longer be watched). */
  | { kind: "woken" };

export type QuestionBlockProps = {
  /** The question (the form title). */
  title: string;
  /** URL mode: a page the person opens in their browser (http(s) only; anything else is hidden). */
  url?: string;
  fields: QuestionField[];
  /** Longer text under the title (`InputForm.body`): the reason, what to do; plain text. */
  body?: string;
  /**
   * A secondary action beside the answer (e.g. opening the panel where the person does what is
   * asked); it does not answer.
   */
  action?: { label: string; icon?: IconName; onClick(): void };
  state: QuestionState;
  onAnswer?(answer: QuestionAnswer): void;
  onSkip?(): void;
  /** Initial values (a restored draft); an `enum` value outside its options fills Other. */
  defaultDraft?: QuestionAnswer;
};

export type Draft = {
  values: Record<string, string | boolean | string[] | undefined>;
  other: Record<string, string>;
  /** `enum` fields whose Other row is picked. */
  otherPicked: Record<string, boolean>;
};

/** Only absolute http(s) addresses; `javascript:` and the rest are never linked. */
export function safeHttpUrl(url: string | undefined): string | undefined {
  if (url === undefined) return undefined;
  try {
    const u = new URL(url);
    return u.protocol === "https:" || u.protocol === "http:" ? url : undefined;
  } catch {
    return undefined;
  }
}

function extractFieldAnswer(field: QuestionField, d: Draft): QuestionAnswer[string] | undefined {
  const v = d.values[field.key];
  const other = (d.other[field.key] ?? "").trim();
  switch (field.kind) {
    case "enum":
      if (d.otherPicked[field.key]) return other || undefined;
      return typeof v === "string" ? v : undefined;
    case "multi": {
      const picked = Array.isArray(v) ? [...v] : [];
      if (d.otherPicked[field.key] && other !== "") picked.push(other);
      return picked.length > 0 ? picked : undefined;
    }
    case "boolean":
      return v === true;
    case "number": {
      const n = typeof v === "string" && v.trim() !== "" ? Number(v) : Number.NaN;
      return Number.isFinite(n) ? n : undefined;
    }
    default:
      return typeof v === "string" && v.trim() !== "" ? v : undefined;
  }
}

export function buildAnswer(
  fields: QuestionField[],
  d: Draft,
): { answer: QuestionAnswer; missing: string[] } {
  const answer: QuestionAnswer = {};
  const missing: string[] = [];
  for (const f of fields) {
    const out = extractFieldAnswer(f, d);
    if (out === undefined) {
      if (f.required) missing.push(f.key);
    } else {
      answer[f.key] = out;
    }
  }
  return { answer, missing };
}

export function initialDraft(fields: QuestionField[], given: QuestionAnswer = {}): Draft {
  const d: Draft = { values: {}, other: {}, otherPicked: {} };
  for (const f of fields) {
    const v = given[f.key];
    switch (f.kind) {
      case "boolean":
        d.values[f.key] = v === true;
        break;
      case "multi": {
        const list = Array.isArray(v) ? v : [];
        const known = list.filter((x) => f.options?.includes(x));
        const extra = list.filter((x) => !f.options?.includes(x));
        d.values[f.key] = known;
        if (extra.length > 0 && f.allowOther) {
          d.otherPicked[f.key] = true;
          d.other[f.key] = extra.join(", ");
        }
        break;
      }
      case "enum":
        if (typeof v === "string" && f.options?.includes(v)) d.values[f.key] = v;
        else if (typeof v === "string" && f.allowOther) {
          d.otherPicked[f.key] = true;
          d.other[f.key] = v;
        }
        break;
      default:
        if (v !== undefined && !Array.isArray(v)) d.values[f.key] = String(v);
    }
  }
  return d;
}

function arrowStep(key: string): number {
  if (key === "ArrowDown" || key === "ArrowRight") return 1;
  if (key === "ArrowUp" || key === "ArrowLeft") return -1;
  return 0;
}

/** One option row: a radio or checkbox drawn as a bordered row (§6.16.12). */
function OptionRow({
  role,
  checked,
  label,
  disabled,
  tabIndex,
  onPick,
  onKeyDown,
  rowRef,
  inner,
  children,
}: {
  /** The choice inside the Other row (the row itself is a plain wrapper, m12). */
  inner?: boolean;
  role: "radio" | "checkbox";
  checked: boolean;
  label: string;
  disabled: boolean;
  tabIndex: number;
  onPick(): void;
  onKeyDown?(e: KeyboardEvent<HTMLDivElement>): void;
  rowRef?(el: HTMLDivElement | null): void;
  children?: ReactNode;
}): JSX.Element {
  return (
    // biome-ignore lint/a11y/useAriaPropsSupportedByRole: role is "radio" or "checkbox", both take aria-checked
    // biome-ignore lint/a11y/noStaticElementInteractions: the row is a radio or checkbox (role above)
    <div
      ref={rowRef}
      role={role}
      aria-checked={checked}
      aria-label={children ? label : undefined}
      aria-disabled={disabled || undefined}
      tabIndex={disabled ? -1 : tabIndex}
      className={inner ? "cb-q-other-choice" : "cb-q-option"}
      data-part="option"
      data-role={role}
      onKeyDownCapture={guardRowActivation}
      onClick={() => {
        if (!disabled) onPick();
      }}
      onKeyDown={(e) => {
        if (e.target !== e.currentTarget || disabled) return;
        if (e.key === " " || e.key === "Enter") {
          e.preventDefault();
          onPick();
          return;
        }
        onKeyDown?.(e);
      }}
    >
      <span className="cb-q-mark" aria-hidden="true">
        {role === "checkbox" && checked ? <Icon name="check" size={12} /> : null}
      </span>
      {children ?? label}
    </div>
  );
}

function OtherOptionRow({
  role,
  otherPicked,
  otherValue,
  disabled,
  tabIndex,
  rowRef,
  onPickOther,
  onKeyDown,
  onOtherChange,
}: {
  role: "radio" | "checkbox";
  otherPicked: boolean;
  otherValue: string;
  disabled: boolean;
  tabIndex: number;
  rowRef(el: HTMLDivElement | null): void;
  onPickOther(): void;
  onKeyDown(e: KeyboardEvent<HTMLDivElement>): void;
  onOtherChange(value: string): void;
}): JSX.Element {
  const t = useDesignT();
  return (
    // The Other row: a radio (or checkbox) and its text box side by side, the box outside the
    // radio, whose children are presentational (m12). Clicking the row's padding picks Other;
    // keys go to the radio.
    // biome-ignore lint/a11y/noStaticElementInteractions: a pointer convenience; the radio inside takes the keys
    // biome-ignore lint/a11y/useKeyWithClickEvents: as above
    <div
      className="cb-q-option"
      data-part="option-other"
      data-role={role}
      data-checked={otherPicked ? "true" : undefined}
      data-disabled={disabled ? "true" : undefined}
      onClick={(e) => {
        if (e.target === e.currentTarget && !disabled) onPickOther();
      }}
    >
      <OptionRow
        inner
        rowRef={rowRef}
        role={role}
        checked={otherPicked}
        label={t("hitl.other")}
        disabled={disabled}
        tabIndex={tabIndex}
        onPick={onPickOther}
        onKeyDown={onKeyDown}
      >
        <span className="cb-q-other-label">{t("hitl.otherLabel")}</span>
      </OptionRow>
      <input
        className="cb-q-other-input"
        aria-label={t("hitl.other")}
        placeholder={t("hitl.otherPlaceholder")}
        value={otherValue}
        disabled={disabled}
        onClick={(e) => e.stopPropagation()}
        onChange={(e) => onOtherChange(e.target.value)}
      />
    </div>
  );
}

function ChoiceField({
  field,
  draft,
  set,
  disabled,
}: {
  field: QuestionField;
  draft: Draft;
  set(next: Draft): void;
  disabled: boolean;
}): JSX.Element {
  const rows = useRef<(HTMLDivElement | null)[]>([]);
  const multi = field.kind === "multi";
  const options = field.options ?? [];
  const v = draft.values[field.key];
  const otherPicked = draft.otherPicked[field.key] === true;
  const isChecked = (o: string) =>
    multi ? Array.isArray(v) && v.includes(o) : !otherPicked && v === o;
  const pick = (o: string) => {
    if (multi) {
      const cur = Array.isArray(v) ? v : [];
      const next = cur.includes(o) ? cur.filter((x) => x !== o) : [...cur, o];
      set({ ...draft, values: { ...draft.values, [field.key]: next } });
    } else {
      set({
        ...draft,
        values: { ...draft.values, [field.key]: o },
        otherPicked: { ...draft.otherPicked, [field.key]: false },
      });
    }
  };
  const pickOther = (on?: boolean) =>
    set({
      ...draft,
      otherPicked: { ...draft.otherPicked, [field.key]: on ?? (multi ? !otherPicked : true) },
    });
  const count = options.length + (field.allowOther ? 1 : 0);
  // Radios: one tab stop (the checked row, else the first); arrows move and pick.
  const checkedIndex = otherPicked ? options.length : options.findIndex((o) => isChecked(o));
  const stop = checkedIndex >= 0 ? checkedIndex : 0;
  const arrows = (i: number) => (e: KeyboardEvent<HTMLDivElement>) => {
    if (multi) return;
    const step = arrowStep(e.key);
    if (step === 0) return;
    e.preventDefault();
    const j = (i + step + count) % count;
    if (j < options.length) pick(options[j] as string);
    else pickOther(true);
    rows.current[j]?.focus();
  };
  const role = multi ? "checkbox" : "radio";
  return (
    // biome-ignore lint/a11y/useAriaPropsSupportedByRole: role is "group" or "radiogroup", both take a label
    <div className="cb-q-options" role={multi ? "group" : "radiogroup"} aria-label={field.label}>
      {options.map((o, i) => (
        <OptionRow
          key={o}
          rowRef={(el) => {
            rows.current[i] = el;
          }}
          role={role}
          checked={isChecked(o)}
          label={o}
          disabled={disabled}
          tabIndex={multi || i === stop ? 0 : -1}
          onPick={() => pick(o)}
          onKeyDown={arrows(i)}
        />
      ))}
      {field.allowOther ? (
        <OtherOptionRow
          role={role}
          otherPicked={otherPicked}
          otherValue={draft.other[field.key] ?? ""}
          disabled={disabled}
          tabIndex={multi || stop === options.length ? 0 : -1}
          rowRef={(el) => {
            rows.current[options.length] = el;
          }}
          onPickOther={() => pickOther()}
          onKeyDown={arrows(options.length)}
          onOtherChange={(value) =>
            set({
              ...draft,
              other: { ...draft.other, [field.key]: value },
              otherPicked: {
                ...draft.otherPicked,
                [field.key]: value !== "" || (multi ? otherPicked : true),
              },
            })
          }
        />
      ) : null}
    </div>
  );
}

function inputExtraProps(field: QuestionField): {
  min?: number | undefined;
  max?: number | undefined;
  step?: number | "any";
  maxLength?: number | undefined;
} {
  if (field.kind === "number") {
    return {
      min: field.min,
      max: field.max,
      step: field.integer ? 1 : "any",
    };
  }
  return { maxLength: field.maxLength };
}

function FieldControl({
  field,
  draft,
  setDraft,
  busy,
  invalid,
}: {
  field: QuestionField;
  draft: Draft;
  setDraft(next: Draft): void;
  busy: boolean;
  invalid: boolean;
}): JSX.Element {
  switch (field.kind) {
    case "enum":
    case "multi":
      return <ChoiceField field={field} draft={draft} set={setDraft} disabled={busy} />;
    case "boolean":
      return (
        <Switch
          label={field.label}
          checked={draft.values[field.key] === true}
          disabled={busy}
          onChange={(on) => setDraft({ ...draft, values: { ...draft.values, [field.key]: on } })}
        />
      );
    default: {
      const raw = draft.values[field.key];
      return (
        <Input
          aria-label={field.label}
          type={field.kind === "number" ? "number" : "text"}
          {...inputExtraProps(field)}
          value={typeof raw === "string" ? raw : ""}
          invalid={invalid}
          disabled={busy}
          onChange={(e) =>
            setDraft({ ...draft, values: { ...draft.values, [field.key]: e.target.value } })
          }
        />
      );
    }
  }
}

export function QuestionFieldItem({
  field,
  single,
  draft,
  setDraft,
  busy,
  err,
}: {
  field: QuestionField;
  single: boolean;
  draft: Draft;
  setDraft(next: Draft): void;
  busy: boolean;
  err: boolean;
}): JSX.Element {
  const t = useDesignT();
  const label = single && (field.kind === "enum" || field.kind === "multi") ? null : field.label;
  return (
    <div className="cb-q-field" data-field={field.key}>
      {label !== null && field.kind !== "boolean" ? (
        <span className="cb-q-label">{label}</span>
      ) : null}
      {field.description ? <span className="cb-muted cb-small">{field.description}</span> : null}
      <FieldControl field={field} draft={draft} setDraft={setDraft} busy={busy} invalid={err} />
      {err ? (
        <span className="cb-q-error" role="alert">
          {t("hitl.required")}
        </span>
      ) : null}
    </div>
  );
}
