"use client";

import { Field, Input, Segmented, Select, Slider, Switch } from "@capybara-hq/design";
import { useTranslations } from "next-intl";
import type { ReactElement } from "react";
import type { ModelParameter, ParamValue } from "../lib/agents";

type Params = Record<string, ParamValue>;

/** 插件提供的 `{ zh, en }` 文案：取当前语言，缺失时回退到 en。 */
function text(t: { zh: string; en: string }, locale: string): string {
  return (t as Record<string, string | undefined>)[locale] || t.en;
}

/** 输入框的数字：空串或非有限数视为未设置。 */
function toNumber(raw: string): number | undefined {
  if (raw.trim() === "") return undefined;
  const n = Number(raw);
  return Number.isFinite(n) ? n : undefined;
}

/**
 * 滑块步长：整数为 1；否则约百分之一的范围，取 10 的整数次幂（如 0..2 → 0.01）。
 * 小数位数按 `ceil(-log10(raw))` 推出并限制在 0..10，再由 toFixed 得到不含浮点误差的步长
 * （极小的范围如 0..1e-6 得到 1e-8，而不是被指数写法误判为整数步长）。
 */
function sliderStep(min: number, max: number, integer: boolean): number {
  if (integer) return 1;
  const raw = (max - min) / 100;
  if (!(raw > 0) || !Number.isFinite(raw)) return 0.01;
  if (raw >= 1) return 10 ** Math.floor(Math.log10(raw));
  const decimals = Math.min(10, Math.max(0, Math.ceil(-Math.log10(raw) - 1e-9)));
  return Number((10 ** -decimals).toFixed(decimals));
}

type ParamSchema = {
  type?: unknown;
  enum?: unknown;
  minimum?: number;
  maximum?: number;
  maxLength?: number;
};

type ParamTranslator = ReturnType<typeof useTranslations<"agents.params">>;

function renderSegmentedParam(args: {
  p: ModelParameter;
  knob: "effort" | "thinking";
  enumValues: string[];
  label: string;
  own: ParamValue | undefined;
  set(key: string, v: ParamValue | undefined): void;
  t: ParamTranslator;
}): ReactElement<Record<string, unknown>> {
  const { p, knob, enumValues, label, own, set, t } = args;
  const optionLabel = (v: string) => (t.has(`${knob}.${v}`) ? t(`${knob}.${v}`) : v);
  return (
    <Segmented
      fill
      label={label}
      value={typeof own === "string" ? own : ""}
      onChange={(v) => set(p.key, v === "" ? undefined : v)}
      options={[
        // First segment ("default"): selected means unset (all parameters are optional)
        {
          value: "",
          label:
            p.default === undefined
              ? t("default")
              : t("defaultValue", { value: optionLabel(String(p.default)) }),
        },
        ...enumValues.map((v) => ({ value: v, label: optionLabel(v) })),
      ]}
    />
  );
}

function renderSliderParam(args: {
  p: ModelParameter;
  label: string;
  min: number;
  max: number;
  integer: boolean;
  own: ParamValue | undefined;
  defaultText: string;
  set(key: string, v: ParamValue | undefined): void;
}): ReactElement<Record<string, unknown>> {
  return (
    <Slider
      label={args.label}
      min={args.min}
      max={args.max}
      step={sliderStep(args.min, args.max, args.integer)}
      value={typeof args.own === "number" ? args.own : undefined}
      placeholder={args.defaultText}
      withInput
      onChange={(n) => args.set(args.p.key, n)}
    />
  );
}

function renderInputParam(args: {
  p: ModelParameter;
  s: ParamSchema;
  isNumber: boolean;
  own: ParamValue | undefined;
  set(key: string, v: ParamValue | undefined): void;
}): ReactElement<Record<string, unknown>> {
  const placeholder = args.p.default === undefined ? undefined : String(args.p.default);
  if (args.isNumber) {
    return (
      <Input
        type="number"
        min={args.s.minimum}
        max={args.s.maximum}
        step={args.s.type === "integer" ? 1 : "any"}
        placeholder={placeholder}
        value={typeof args.own === "number" ? args.own : ""}
        onChange={(e) => args.set(args.p.key, toNumber(e.target.value))}
      />
    );
  }
  // Strings without enum, and schemas outside the supported subset: text input
  return (
    <Input
      type="text"
      maxLength={args.s.maxLength}
      placeholder={placeholder}
      value={typeof args.own === "string" ? args.own : ""}
      onChange={(e) => args.set(args.p.key, e.target.value === "" ? undefined : e.target.value)}
    />
  );
}

function renderParamControl(args: {
  p: ModelParameter;
  label: string;
  isSet: boolean;
  own: ParamValue | undefined;
  defaultText: string;
  set(key: string, v: ParamValue | undefined): void;
  t: ParamTranslator;
}): ReactElement<Record<string, unknown>> {
  const { p, label, isSet, own, defaultText, set, t } = args;
  const s = p.schema as ParamSchema;
  const enumValues = s.type === "string" && Array.isArray(s.enum) ? (s.enum as string[]) : null;
  const isNumber = s.type === "number" || s.type === "integer";

  if ((p.standard === "effort" || p.standard === "thinking") && enumValues !== null) {
    return renderSegmentedParam({ p, knob: p.standard, enumValues, label, own, set, t });
  }
  if (p.standard === "temperature" && isNumber) {
    return renderSliderParam({
      p,
      label,
      min: s.minimum ?? 0,
      max: s.maximum ?? 2,
      integer: s.type === "integer",
      own,
      defaultText,
      set,
    });
  }
  if (enumValues) {
    return (
      <Select
        value={typeof own === "string" ? own : ""}
        onChange={(e) => set(p.key, e.target.value === "" ? undefined : e.target.value)}
        options={[
          { value: "", label: defaultText },
          ...enumValues.map((v) => ({ value: v, label: v })),
        ]}
      />
    );
  }
  if (s.type === "boolean") {
    const current = isSet ? own : p.default;
    return <Switch label={label} checked={current === true} onChange={(v) => set(p.key, v)} />;
  }
  if (
    p.standard !== "maxOutputTokens" &&
    isNumber &&
    s.minimum !== undefined &&
    s.maximum !== undefined
  ) {
    return renderSliderParam({
      p,
      label,
      min: s.minimum,
      max: s.maximum,
      integer: s.type === "integer",
      own,
      defaultText,
      set,
    });
  }
  return renderInputParam({ p, s, isNumber, own, set });
}

/**
 * Renders model parameter controls (design system Field + control) from model declarations.
 * Only keys modified by the user enter `value` (omitted keys fall back to kernel defaults);
 * modified fields show a reset action (`Field onReset`).
 * - Standard knobs: `effort` / `thinking` use Segmented (first segment is default),
 *   `temperature` uses Slider with numeric input, `maxOutputTokens` uses numeric Input.
 * - Vendor-specific parameters by schema: enum -> Select, boolean -> Switch,
 *   bounded number -> Slider, others -> Input.
 * Unset sliders do not pretend to hold a value (centered thumb, placeholder shows default, spec §6.2).
 * `errors` is keyed by parameter key and shown on the corresponding Field.
 */
export function ModelParams({
  parameters,
  value,
  onChange,
  locale,
  errors = {},
}: {
  parameters: ModelParameter[];
  value: Params;
  onChange: (next: Params) => void;
  locale: string;
  errors?: Record<string, string>;
}) {
  const t = useTranslations("agents.params");

  /** Sets a key; `undefined` clears it back to unset (not submitted). */
  const set = (key: string, v: ParamValue | undefined) => {
    const next = { ...value };
    if (v === undefined) delete next[key];
    else next[key] = v;
    onChange(next);
  };

  return parameters.map((p) => {
    const label = text(p.label, locale);
    const error = errors[p.key];
    // Whether the user explicitly set this key (unset keys are omitted so the kernel applies defaults).
    const isSet = Object.hasOwn(value, p.key);
    const own = isSet ? value[p.key] : undefined;
    const defaultText =
      p.default === undefined ? t("default") : t("defaultValue", { value: String(p.default) });

    return (
      <div key={p.key} data-param={p.key}>
        <Field
          label={label}
          {...(p.description ? { help: text(p.description, locale) } : {})}
          {...(error !== undefined ? { error } : {})}
          {...(isSet ? { onReset: () => set(p.key, undefined) } : {})}
        >
          {renderParamControl({ p, label, isSet, own, defaultText, set, t })}
        </Field>
      </div>
    );
  });
}
