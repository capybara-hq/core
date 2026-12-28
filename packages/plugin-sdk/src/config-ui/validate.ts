import { configFieldOwnership } from "./ownership.js";
import {
  enumOf,
  fits,
  isNumberType,
  isObj,
  isScalar,
  itemsOf,
  only,
  POINT_ID_RE,
  properties,
  shapeOf,
  typesOf,
} from "./schema.js";
import {
  CHANNEL_INBOUND_MODES,
  CONFIG_UI_LIMITS,
  type ConfigUiProblem,
  type JsonSchema,
  type ValidateConfigUiOptions,
} from "./types.js";

const WIDGETS = new Set<string>([
  "text",
  "textarea",
  "url",
  "number",
  "select",
  "radio",
  "switch",
  "checkbox",
  "tristate",
  "tags",
  "json",
]);

const HINT_KEYS = new Set([
  "label",
  "help",
  "placeholder",
  "unit",
  "order",
  "section",
  "advanced",
  "widget",
  "options",
  "layout",
  "item",
  "presets",
  "secrets",
  "sections",
  "messages",
  "inboundModes",
  "capability",
]);

/** The only hints a secret node may carry. */
const SECRET_HINT_KEYS = new Set([
  "label",
  "help",
  "placeholder",
  "order",
  "section",
  "advanced",
  "inboundModes",
  "capability",
]);

const ITEM_KEYS = new Set(["title", "subtitle", "addLabel", "reorder"]);

const utf8Bytes = (s: string) => new TextEncoder().encode(s).length;

type ReportFn = (message: string) => void;

interface HintValidationContext {
  schema: JsonSchema;
  level: "deployment" | "connection";
  opts: ValidateConfigUiOptions;
  sectionIds: Set<string>;
}

function checkLocalizedText(
  report: ReportFn,
  value: unknown,
  what: string,
  max: number,
  plainOk = false,
): void {
  if (value === undefined) return;
  if (plainOk && typeof value === "string") {
    if (value.trim() === "") report(`${what} must not be empty`);
    else if (value.length > max) report(`${what} must be at most ${max} characters`);
    return;
  }
  if (!isObj(value)) {
    report(`${what} must be { zh, en }${plainOk ? " or a string" : ""}`);
    return;
  }
  for (const lang of ["zh", "en"] as const) {
    const v = value[lang];
    if (typeof v !== "string" || v.trim() === "") report(`${what}.${lang} must not be empty`);
    else if (v.length > max) report(`${what}.${lang} must be at most ${max} characters`);
  }
  for (const k of Object.keys(value)) {
    if (k !== "zh" && k !== "en") report(`${what} has an unknown key "${k}"`);
  }
}

function resolveSchemaPath(schema: JsonSchema, dotPath: string): JsonSchema | null {
  let node: JsonSchema | null = schema;
  for (const seg of dotPath.split(".")) {
    if (node === null) return null;
    const props = properties(node);
    node = Object.hasOwn(props, seg) ? (props[seg] ?? null) : null;
  }
  return node;
}

function checkInboundModes(
  modes: unknown,
  level: "deployment" | "connection",
  depth: number,
  report: ReportFn,
): void {
  if (level !== "connection") {
    report(`inboundModes is only allowed at the connection level, not ${level}`);
    return;
  }
  if (depth !== 1) {
    report("inboundModes is only allowed on a top-level field of the config");
    return;
  }
  if (!Array.isArray(modes) || modes.length === 0) {
    report("inboundModes must be a non-empty array");
    return;
  }
  modes.forEach((m, i) => {
    if (!(CHANNEL_INBOUND_MODES as readonly unknown[]).includes(m)) {
      report(`inboundModes[${i}] must be one of ${CHANNEL_INBOUND_MODES.join(", ")}`);
    } else if (modes.indexOf(m) !== i) {
      report(`inboundModes[${i}] "${String(m)}" is listed twice`);
    }
  });
}

function checkCapability(
  capability: unknown,
  level: "deployment" | "connection",
  depth: number,
  provides: readonly string[] | undefined,
  report: ReportFn,
): void {
  let ids: unknown[] | null = null;
  if (typeof capability === "string") ids = [capability];
  else if (Array.isArray(capability)) ids = capability;

  if (level !== "deployment") {
    report(`capability is only allowed at the deployment level, not ${level}`);
    return;
  }
  if (depth !== 1) {
    report("capability is only allowed on a top-level field of the config");
    return;
  }
  if (
    ids === null ||
    ids.length === 0 ||
    !ids.every((id): id is string => typeof id === "string" && POINT_ID_RE.test(id))
  ) {
    report("capability must be a point id or a non-empty array of point ids");
    return;
  }
  ids.forEach((id, i) => {
    if (ids.indexOf(id) !== i) report(`capability "${id}" is listed twice`);
    else if (provides !== undefined && !provides.includes(id)) {
      report(`capability "${id}" is not a point this extension provides`);
    }
  });
}

function checkRootSections(sections: unknown, report: ReportFn): void {
  const L = CONFIG_UI_LIMITS;
  if (!Array.isArray(sections)) {
    report("sections must be an array");
    return;
  }
  if (sections.length > L.sections) report(`at most ${L.sections} sections`);
  const ids = new Set<string>();
  sections.forEach((s, i) => {
    if (!isObj(s) || typeof s.id !== "string" || s.id === "") {
      report(`sections[${i}].id must be a non-empty string`);
      return;
    }
    if (ids.has(s.id)) report(`duplicate section id "${s.id}"`);
    ids.add(s.id);
    checkLocalizedText(report, s.label, `sections[${i}].label`, L.labelChars);
    if (s.label === undefined) report(`sections[${i}].label is required`);
    checkLocalizedText(report, s.help, `sections[${i}].help`, L.helpChars);
  });
}

function checkWidget(
  widget: unknown,
  shape: JsonSchema,
  types: Set<string>,
  isArray: boolean,
  items: JsonSchema | null,
  report: ReportFn,
): void {
  const enumValues = enumOf(shape);
  const ok =
    typeof widget === "string" &&
    WIDGETS.has(widget) &&
    (widget === "json" ||
      (["switch", "checkbox", "tristate"].includes(widget) && only(types, "boolean")) ||
      (["select", "radio"].includes(widget) && enumValues !== null) ||
      (widget === "tags" && isArray && items !== null && only(typesOf(items), "string")) ||
      (["url", "textarea", "text"].includes(widget) && only(types, "string")) ||
      (widget === "number" && isNumberType(types) && only(types, "number", "integer")));
  if (!ok) report(`widget "${String(widget)}" does not fit this field's type`);
}

function checkOptions(
  options: unknown,
  shape: JsonSchema,
  types: Set<string>,
  isArray: boolean,
  items: JsonSchema | null,
  report: ReportFn,
): void {
  const L = CONFIG_UI_LIMITS;
  if (!Array.isArray(options)) {
    report("options must be an array");
    return;
  }
  if (options.length > L.options) report(`at most ${L.options} options`);
  const allowed =
    enumOf(shape) ??
    (isArray && items !== null ? enumOf(items) : null) ??
    (only(types, "boolean") ? [true, false] : null);
  const seen: unknown[] = [];
  options.forEach((o, i) => {
    if (!isObj(o)) {
      report(`options[${i}] must be an object`);
      return;
    }
    if (allowed === null) report(`options[${i}]: this field has no enum to label`);
    else if (!allowed.some((v) => v === o.value)) {
      report(`options[${i}].value ${JSON.stringify(o.value)} is not a value of the field`);
    }
    if (seen.some((v) => v === o.value)) {
      report(`options[${i}].value ${JSON.stringify(o.value)} is listed twice`);
    }
    seen.push(o.value);
    checkLocalizedText(report, o.label, `options[${i}].label`, L.labelChars);
    if (o.label === undefined) report(`options[${i}].label is required`);
    checkLocalizedText(report, o.help, `options[${i}].help`, L.helpChars);
  });
}

function checkLayout(
  layout: unknown,
  node: JsonSchema,
  types: Set<string>,
  isArray: boolean,
  items: JsonSchema | null,
  report: ReportFn,
): void {
  if (layout !== "stack" && layout !== "row") {
    report('layout must be "stack" or "row"');
    return;
  }
  if (layout !== "row") return;
  let target: JsonSchema | null = null;
  if (isArray && items !== null && typesOf(items).has("object")) target = items;
  else if (types.has("object")) target = node;
  if (target === null) {
    report('layout "row" applies only to objects and arrays of objects');
    return;
  }
  const nonScalar = Object.entries(properties(target))
    .filter(([, p]) => !isScalar(p))
    .map(([k]) => k);
  if (nonScalar.length > 0) {
    report(`layout "row" needs scalar fields; not scalar: ${nonScalar.join(", ")}`);
  }
}

function checkItemHint(
  item: unknown,
  itemProps: Record<string, JsonSchema> | null,
  report: ReportFn,
): void {
  if (!isObj(item)) {
    report("item must be an object");
    return;
  }
  for (const k of Object.keys(item)) {
    if (!ITEM_KEYS.has(k)) report(`item has an unknown key "${k}"`);
  }
  for (const k of ["title", "subtitle"] as const) {
    const tpl = item[k];
    if (tpl === undefined) continue;
    if (typeof tpl !== "string") {
      report(`item.${k} must be a string`);
      continue;
    }
    for (const m of tpl.matchAll(/\{([^{}]*)\}/g)) {
      const field = m[1] ?? "";
      const p = itemProps !== null && Object.hasOwn(itemProps, field) ? itemProps[field] : null;
      if (p === null || p === undefined || !isScalar(p)) {
        report(`item.${k} names "${field}", which is not a scalar field of the item`);
      }
    }
  }
  checkLocalizedText(report, item.addLabel, "item.addLabel", CONFIG_UI_LIMITS.labelChars);
  if (item.reorder !== undefined && typeof item.reorder !== "boolean") {
    report("item.reorder must be a boolean");
  }
}

function checkPresetsHint(
  presets: unknown,
  itemProps: Record<string, JsonSchema>,
  report: ReportFn,
): void {
  const L = CONFIG_UI_LIMITS;
  if (!Array.isArray(presets)) {
    report("presets must be an array");
    return;
  }
  if (presets.length > L.presets) report(`at most ${L.presets} presets`);
  const ids = new Set<string>();
  presets.forEach((p, i) => {
    if (!isObj(p) || typeof p.id !== "string" || p.id === "") {
      report(`presets[${i}].id must be a non-empty string`);
      return;
    }
    if (ids.has(p.id)) report(`duplicate preset id "${p.id}"`);
    ids.add(p.id);
    checkLocalizedText(report, p.label, `presets[${i}].label`, L.labelChars);
    if (p.label === undefined) report(`presets[${i}].label is required`);
    checkLocalizedText(report, p.help, `presets[${i}].help`, L.helpChars);
    if (!isObj(p.values)) {
      report(`presets[${i}].values must be an object`);
      return;
    }
    for (const [k, v] of Object.entries(p.values)) {
      const prop = Object.hasOwn(itemProps, k) ? itemProps[k] : undefined;
      if (prop === undefined) report(`presets[${i}].values.${k} is not a field of the item`);
      else if (prop["x-secret"] === true) {
        report(`presets[${i}].values.${k} is a secret; presets never carry secrets`);
      } else if (!fits(prop, v)) {
        report(`presets[${i}].values.${k} does not match the field's type or values`);
      }
    }
  });
}

function checkSecretsHint(
  secrets: unknown,
  itemProps: Record<string, JsonSchema>,
  ctx: HintValidationContext,
  report: ReportFn,
): void {
  const L = CONFIG_UI_LIMITS;
  if (ctx.level !== "deployment") {
    report("secrets drawn per item are allowed only in the deployment config");
  }
  if (!Array.isArray(secrets)) {
    report("secrets must be an array");
    return;
  }
  secrets.forEach((s, i) => {
    if (!isObj(s)) {
      report(`secrets[${i}] must be an object`);
      return;
    }
    const target = typeof s.path === "string" ? resolveSchemaPath(ctx.schema, s.path) : null;
    const ap = target === null ? null : shapeOf(target).additionalProperties;
    if (
      target === null ||
      target["x-secret"] !== true ||
      !typesOf(target).has("object") ||
      !isObj(ap) ||
      ap.type !== "string"
    ) {
      report(
        `secrets[${i}].path "${String(s.path)}" is not a secret record of strings (secret(z.record(z.string(), z.string())))`,
      );
    }
    const keyProp =
      typeof s.keyBy === "string" && Object.hasOwn(itemProps, s.keyBy)
        ? itemProps[s.keyBy]
        : undefined;
    if (keyProp === undefined || !only(typesOf(keyProp), "string")) {
      report(`secrets[${i}].keyBy "${String(s.keyBy)}" is not a string field of the item`);
    }
    if (
      s.after !== undefined &&
      (typeof s.after !== "string" || !Object.hasOwn(itemProps, s.after))
    ) {
      report(`secrets[${i}].after "${String(s.after)}" is not a field of the item`);
    }
    checkLocalizedText(report, s.label, `secrets[${i}].label`, L.labelChars);
    if (s.label === undefined) report(`secrets[${i}].label is required`);
    checkLocalizedText(report, s.help, `secrets[${i}].help`, L.helpChars);
    checkLocalizedText(
      report,
      s.placeholder,
      `secrets[${i}].placeholder`,
      L.placeholderChars,
      true,
    );
  });
}

function checkHintKeys(h: Record<string, unknown>, node: JsonSchema, report: ReportFn): void {
  for (const k of Object.keys(h)) {
    if (!HINT_KEYS.has(k)) report(`x-ui has an unknown hint "${k}"`);
  }
  if (node["x-secret"] !== true) return;
  const bad = Object.keys(h).filter((k) => HINT_KEYS.has(k) && !SECRET_HINT_KEYS.has(k));
  if (bad.length > 0) {
    report(
      `a secret field allows only label, help, placeholder, order, section, advanced, inboundModes and capability hints, not ${bad.join(", ")}`,
    );
  }
}

function checkRootHints(h: Record<string, unknown>, isRoot: boolean, report: ReportFn): void {
  if (!isRoot) {
    if (h.sections !== undefined) report("sections are allowed only on the root");
    if (h.messages !== undefined) report("messages are allowed only on the root");
    return;
  }
  if (h.sections !== undefined) checkRootSections(h.sections, report);
  if (h.messages === undefined) return;
  if (!isObj(h.messages)) {
    report("messages must be an object");
    return;
  }
  for (const [k, v] of Object.entries(h.messages)) {
    checkLocalizedText(report, v, `messages.${k}`, CONFIG_UI_LIMITS.helpChars);
  }
}

function checkCommonHints(
  h: Record<string, unknown>,
  node: JsonSchema,
  isRoot: boolean,
  depth: number,
  ctx: HintValidationContext,
  report: ReportFn,
): void {
  const L = CONFIG_UI_LIMITS;
  checkHintKeys(h, node, report);
  checkLocalizedText(report, h.label, "label", L.labelChars);
  checkLocalizedText(report, h.help, "help", L.helpChars);
  checkLocalizedText(report, h.placeholder, "placeholder", L.placeholderChars, true);
  checkLocalizedText(report, h.unit, "unit", L.labelChars);
  if (h.order !== undefined && (typeof h.order !== "number" || !Number.isFinite(h.order))) {
    report("order must be a number");
  }
  if (h.advanced !== undefined && typeof h.advanced !== "boolean") {
    report("advanced must be a boolean");
  }
  if (h.inboundModes !== undefined) checkInboundModes(h.inboundModes, ctx.level, depth, report);
  if (h.capability !== undefined) {
    checkCapability(h.capability, ctx.level, depth, ctx.opts.provides, report);
  }
  if (
    h.section !== undefined &&
    (typeof h.section !== "string" || !ctx.sectionIds.has(h.section))
  ) {
    report(`section "${String(h.section)}" is not an id of the root's sections`);
  }
  checkRootHints(h, isRoot, report);
}

function checkNodeHints(
  h: Record<string, unknown>,
  node: JsonSchema,
  isRoot: boolean,
  depth: number,
  ctx: HintValidationContext,
  report: ReportFn,
): void {
  const shape = shapeOf(node);
  const types = typesOf(node);
  const isArray = types.has("array");
  const items = itemsOf(node);
  const itemProps = items !== null && typesOf(items).has("object") ? properties(items) : null;

  checkCommonHints(h, node, isRoot, depth, ctx, report);
  if (h.widget !== undefined) checkWidget(h.widget, shape, types, isArray, items, report);
  if (h.options !== undefined) checkOptions(h.options, shape, types, isArray, items, report);
  if (h.layout !== undefined) checkLayout(h.layout, node, types, isArray, items, report);

  // item / presets / secrets: arrays only; presets and secrets: arrays of objects
  for (const k of ["item", "presets", "secrets"] as const) {
    if (h[k] === undefined) continue;
    if (!isArray) report(`${k} applies only to arrays`);
    else if (k !== "item" && itemProps === null) {
      report(`${k} applies only to arrays of objects`);
    }
  }

  if (h.item !== undefined && isArray) checkItemHint(h.item, itemProps, report);
  if (h.presets !== undefined && itemProps !== null) checkPresetsHint(h.presets, itemProps, report);
  if (h.secrets !== undefined && itemProps !== null) {
    checkSecretsHint(h.secrets, itemProps, ctx, report);
  }
}

/**
 * Validates the `x-ui` hints of a JSON Schema produced by {@link configJsonSchema} (spec §3.3) at
 * a config level. Pure; used by the packer, `capybara-plugin check` and the kernel. Returns every
 * problem (empty = valid); never throws. Problem paths are dot paths of the node holding the hint.
 */
export function validateConfigUi(
  schema: JsonSchema,
  level: "deployment" | "connection",
  opts: ValidateConfigUiOptions = {},
): ConfigUiProblem[] {
  const { problems } = configFieldOwnership(schema, level);
  const L = CONFIG_UI_LIMITS;
  const rootHints = isObj(schema["x-ui"]) ? schema["x-ui"] : {};
  const sectionIds = new Set(
    Array.isArray(rootHints.sections)
      ? rootHints.sections.flatMap((s) => (isObj(s) && typeof s.id === "string" ? [s.id] : []))
      : [],
  );
  const ctx: HintValidationContext = { schema, level, opts, sectionIds };
  let hintsBytes = 0;

  const visit = (node: JsonSchema, path: string, isRoot: boolean, depth: number): void => {
    const report: ReportFn = (message) => problems.push({ path, message });
    const raw = node["x-ui"];
    if (raw !== undefined) {
      hintsBytes += utf8Bytes(JSON.stringify(raw));
      if (!isObj(raw)) report("x-ui must be an object");
      else checkNodeHints(raw, node, isRoot, depth, ctx, report);
    }

    const shape = shapeOf(node);
    const props = shape.properties;
    if (isObj(props)) {
      for (const [k, child] of Object.entries(props)) {
        if (isObj(child)) visit(child, path === "" ? k : `${path}.${k}`, false, depth + 1);
      }
    }
    if (isObj(shape.items)) {
      visit(shape.items, path === "" ? "items" : `${path}.items`, false, depth + 1);
    }
    if (isObj(shape.additionalProperties)) {
      visit(
        shape.additionalProperties,
        path === "" ? "additionalProperties" : `${path}.additionalProperties`,
        false,
        depth + 1,
      );
    }
  };

  visit(schema, "", true, 0);
  if (hintsBytes > L.hintsBytes) {
    problems.push({
      path: "",
      message: `x-ui hints total ${hintsBytes} bytes; at most ${L.hintsBytes} (64 KiB) per schema`,
    });
  }
  return problems;
}
