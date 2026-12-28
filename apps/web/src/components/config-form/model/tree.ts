import type { JsonSchema } from "../../../lib/json-schema";
import { isNum, isObj } from "./shared";
import type {
  ConfigNode,
  ConfigPreset,
  ConfigSection,
  ConfigWidget,
  ItemSecretNode,
  Locale,
  NodeBase,
  Obj,
  ObjectNode,
  ScalarNode,
  ScalarOption,
  SecretNode,
} from "./types";

const secretSeg = (path: string) => `$secret:${path}`;

function localized(v: unknown, locale: Locale): string | undefined {
  if (typeof v === "string") return v;
  if (isObj(v)) {
    const s = v[locale];
    return typeof s === "string" ? s : undefined;
  }
  return undefined;
}

const hintsOf = (js: Obj): Obj => (isObj(js["x-ui"]) ? js["x-ui"] : {});

/** Every `x-ui.secrets[].path` in the schema: those records are drawn per item, not on their own. */
function itemSecretPaths(js: unknown, out = new Set<string>()): Set<string> {
  if (Array.isArray(js)) {
    for (const x of js) itemSecretPaths(x, out);
  } else if (isObj(js)) {
    for (const [k, v] of Object.entries(js)) {
      if (k === "x-ui") {
        const secrets = isObj(v) && Array.isArray(v.secrets) ? v.secrets : [];
        for (const s of secrets) if (isObj(s) && typeof s.path === "string") out.add(s.path);
      } else itemSecretPaths(v, out);
    }
  }
  return out;
}

interface BuildCtx {
  locale: Locale;
  hidden: Set<string>;
}

interface Place {
  key: string;
  required: boolean;
  fieldPath: string;
  underArray: boolean;
  secret: boolean;
}

/** `anyOf` / `oneOf` with one non-null member is that member (nullable); other unions are JSON. */
function unwrapUnion(js: Obj): Obj | null {
  let union: unknown[] | null = null;
  if (Array.isArray(js.anyOf)) union = js.anyOf;
  else if (Array.isArray(js.oneOf)) union = js.oneOf;
  if (union === null) return js;
  const members = union.filter((m) => !(isObj(m) && m.type === "null"));
  const only = members[0];
  if (members.length !== 1 || !isObj(only)) return null;
  const { anyOf: _a, oneOf: _o, ...rest } = js;
  return { ...only, ...rest };
}

function base(js: Obj, place: Place, ctx: BuildCtx, labelFallback?: string): NodeBase {
  const h = hintsOf(js);
  const label =
    localized(h.label, ctx.locale) ??
    (typeof js.title === "string" ? js.title : undefined) ??
    (place.key || labelFallback || "");
  const help =
    localized(h.help, ctx.locale) ??
    (typeof js.description === "string" ? js.description : undefined);
  const placeholder = localized(h.placeholder, ctx.locale);
  return {
    key: place.key,
    label,
    ...(help !== undefined && { help }),
    ...(placeholder !== undefined && { placeholder }),
    required: place.required,
    advanced: h.advanced === true,
    ...(typeof h.section === "string" && { section: h.section }),
    hot: js["x-hot"] === true,
    fieldPath: place.fieldPath,
    ...(js.default !== undefined && { default: js.default }),
  };
}

function typeOf(js: Obj): string | undefined {
  if (typeof js.type === "string") return js.type;
  if (Array.isArray(js.type)) return js.type.find((t) => t !== "null") as string | undefined;
  return undefined;
}

function scalarType(js: Obj): ScalarNode["type"] | undefined {
  const t = typeOf(js);
  if (t === "string" || t === "number" || t === "integer" || t === "boolean") return t;
  if (Array.isArray(js.enum) && js.enum.length > 0) {
    const first = js.enum[0];
    if (typeof first === "string") return "string";
    if (typeof first === "number") return "number";
    if (typeof first === "boolean") return "boolean";
  }
  return undefined;
}

function resolveWidget(
  options: ScalarOption[] | undefined,
  type: ScalarNode["type"],
  wanted: ConfigWidget | undefined,
): ConfigWidget {
  if (options !== undefined) return wanted === "radio" ? "radio" : "select";
  if (type === "boolean") {
    return wanted === "checkbox" || wanted === "tristate" ? wanted : "switch";
  }
  if (type === "string") {
    return wanted === "url" || wanted === "textarea" ? wanted : "text";
  }
  return "number";
}

function buildScalar(js: Obj, place: Place, ctx: BuildCtx, labelFallback?: string): ScalarNode {
  const h = hintsOf(js);
  const type = scalarType(js) ?? "string";
  const hinted = Array.isArray(h.options) ? h.options.filter(isObj) : [];
  const enumValues = Array.isArray(js.enum) ? js.enum : undefined;
  const options = enumValues?.map((value): ScalarOption => {
    const o = hinted.find((x) => x.value === value);
    const label = (o && localized(o.label, ctx.locale)) ?? String(value);
    const help = o ? localized(o.help, ctx.locale) : undefined;
    return { token: JSON.stringify(value), value, label, ...(help !== undefined && { help }) };
  });
  const wanted = typeof h.widget === "string" ? (h.widget as ConfigWidget) : undefined;
  const widget = resolveWidget(options, type, wanted);
  const unit = localized(h.unit, ctx.locale);
  return {
    ...base(js, place, ctx, labelFallback),
    kind: "scalar",
    type,
    widget,
    ...(options !== undefined && { options }),
    ...(unit !== undefined && { unit }),
    ...(isNum(js.minimum) && { minimum: js.minimum }),
    ...(isNum(js.exclusiveMinimum) && { exclusiveMinimum: js.exclusiveMinimum }),
    ...(isNum(js.maximum) && { maximum: js.maximum }),
    ...(isNum(js.exclusiveMaximum) && { exclusiveMaximum: js.exclusiveMaximum }),
    ...(isNum(js.minLength) && { minLength: js.minLength }),
    ...(isNum(js.maxLength) && { maxLength: js.maxLength }),
  };
}

const isScalarSchema = (js: unknown): js is Obj => {
  if (!isObj(js)) return false;
  const u = unwrapUnion(js);
  return u !== null && u["x-unsupported"] !== true && scalarType(u) !== undefined;
};

/** Stable sort by `x-ui.order` (default 0): equal keys keep declaration order. */
function ordered(entries: { node: ConfigNode; order: number }[]): ConfigNode[] {
  return entries
    .map((e, i) => ({ ...e, i }))
    .sort((a, b) => a.order - b.order || a.i - b.i)
    .map((e) => e.node);
}

function resolveSecretShape(type: string | undefined, addl: unknown): SecretNode["shape"] {
  if (type === "string") return "string";
  if (type === "number" || type === "integer") return "number";
  if (type === "object" && isObj(addl) && scalarType(addl) === "string") return "record";
  return "json";
}

function buildRecordOrJson(
  js: Obj,
  addl: unknown,
  place: Place,
  ctx: BuildCtx,
  labelFallback?: string,
): ConfigNode {
  if (isObj(addl) && isScalarSchema(addl)) {
    const value = buildScalar(
      unwrapUnion(addl) ?? addl,
      { ...place, key: "", required: true },
      ctx,
    );
    return { ...base(js, place, ctx, labelFallback), kind: "record", value };
  }
  return { ...base(js, place, ctx, labelFallback), kind: "json" };
}

function buildNode(
  raw: unknown,
  place: Place,
  ctx: BuildCtx,
  labelFallback?: string,
): ConfigNode | null {
  if (!place.underArray && place.fieldPath !== "" && ctx.hidden.has(place.fieldPath)) return null;
  const outer = isObj(raw) ? raw : {};
  const js = unwrapUnion(outer);
  if (js === null) return { ...base(outer, place, ctx, labelFallback), kind: "json" };
  if (js["x-unsupported"] === true) {
    return { ...base(js, place, ctx, labelFallback), kind: "json" };
  }

  const secret = place.secret || js["x-secret"] === true;
  const type = typeOf(js);
  const props = isObj(js.properties) ? js.properties : undefined;
  const addl = js.additionalProperties;

  if (type === "object" && props !== undefined && Object.keys(props).length > 0) {
    return buildObject(js, { ...place, secret }, ctx, labelFallback);
  }
  if (secret) {
    return {
      ...base(js, place, ctx, labelFallback),
      kind: "secret",
      shape: resolveSecretShape(type, addl),
    };
  }
  if (type === "object") return buildRecordOrJson(js, addl, place, ctx, labelFallback);
  if (type === "array") {
    if (!isObj(js.items) || Array.isArray(js.prefixItems)) {
      return { ...base(js, place, ctx, labelFallback), kind: "json" };
    }
    return buildArray(js, place, ctx, labelFallback);
  }
  if (scalarType(js) !== undefined) return buildScalar(js, place, ctx, labelFallback);
  return { ...base(js, place, ctx, labelFallback), kind: "json" };
}

function childFieldPath(place: Place, key: string): string {
  if (place.underArray) return place.fieldPath;
  return place.fieldPath === "" ? key : `${place.fieldPath}.${key}`;
}

function buildSections(rawSections: unknown, locale: Locale): ConfigSection[] {
  const list = Array.isArray(rawSections) ? rawSections.filter(isObj) : [];
  return list.flatMap((s): ConfigSection[] => {
    if (typeof s.id !== "string") return [];
    const label = localized(s.label, locale) ?? s.id;
    const help = localized(s.help, locale);
    return [{ id: s.id, label, ...(help !== undefined && { help }) }];
  });
}

function buildMessages(rawMessages: unknown, locale: Locale): Record<string, string> {
  const messages: Record<string, string> = {};
  if (!isObj(rawMessages)) return messages;
  for (const [k, v] of Object.entries(rawMessages)) {
    const text = localized(v, locale);
    if (text !== undefined) messages[k] = text;
  }
  return messages;
}

function buildObject(js: Obj, place: Place, ctx: BuildCtx, labelFallback?: string): ObjectNode {
  const h = hintsOf(js);
  const props = js.properties as Obj;
  const required = new Set(Array.isArray(js.required) ? js.required.map(String) : []);
  const entries: { node: ConfigNode; order: number }[] = [];
  for (const [key, child] of Object.entries(props)) {
    const node = buildNode(
      child,
      {
        key,
        required: required.has(key),
        fieldPath: childFieldPath(place, key),
        underArray: place.underArray,
        secret: place.secret,
      },
      ctx,
    );
    if (node === null) continue;
    const ui = isObj(child) ? hintsOf(child) : {};
    entries.push({ node, order: isNum(ui.order) ? ui.order : 0 });
  }
  return {
    ...base(js, place, ctx, labelFallback),
    kind: "object",
    children: ordered(entries),
    layout: h.layout === "row" ? "row" : "stack",
    sections: buildSections(h.sections, ctx.locale),
    messages: buildMessages(h.messages, ctx.locale),
  };
}

function attachItemSecrets(item: ObjectNode, rawSecrets: unknown[], locale: Locale): ObjectNode {
  const children = [...item.children];
  for (const s of rawSecrets.filter(isObj)) {
    if (typeof s.path !== "string" || typeof s.keyBy !== "string") continue;
    const help = localized(s.help, locale);
    const placeholder = localized(s.placeholder, locale);
    const node: ItemSecretNode = {
      kind: "itemSecret",
      key: secretSeg(s.path),
      label: localized(s.label, locale) ?? s.path,
      ...(help !== undefined && { help }),
      ...(placeholder !== undefined && { placeholder }),
      required: false,
      advanced: false,
      hot: false,
      fieldPath: s.path,
      path: s.path,
      keyBy: s.keyBy,
    };
    const after = typeof s.after === "string" ? children.findIndex((c) => c.key === s.after) : -1;
    children.splice(after >= 0 ? after + 1 : children.length, 0, node);
  }
  return { ...item, children };
}

function buildPresets(rawPresets: unknown, locale: Locale): ConfigPreset[] {
  const list = Array.isArray(rawPresets) ? rawPresets.filter(isObj) : [];
  return list.flatMap((p): ConfigPreset[] => {
    if (typeof p.id !== "string" || !isObj(p.values)) return [];
    const help = localized(p.help, locale);
    return [
      {
        id: p.id,
        label: localized(p.label, locale) ?? p.id,
        ...(help !== undefined && { help }),
        values: p.values,
      },
    ];
  });
}

function buildArray(js: Obj, place: Place, ctx: BuildCtx, labelFallback?: string): ConfigNode {
  const h = hintsOf(js);
  const own = base(js, place, ctx, labelFallback);
  const itemPlace: Place = { ...place, key: "", required: true, underArray: true };
  const rawItem = buildNode(js.items, itemPlace, ctx, own.label) ?? {
    ...base({}, itemPlace, ctx, own.label),
    kind: "json" as const,
  };
  // Arrays of arrays, records or secrets have no list control: one JSON textarea for the array.
  if (rawItem.kind !== "object" && rawItem.kind !== "scalar") return { ...own, kind: "json" };
  const item =
    rawItem.kind === "object" && Array.isArray(h.secrets)
      ? attachItemSecrets(rawItem, h.secrets, ctx.locale)
      : rawItem;
  const itemHints = isObj(h.item) ? h.item : {};
  const addLabel = localized(itemHints.addLabel, ctx.locale);
  return {
    ...own,
    kind: "array",
    item,
    ...(typeof itemHints.title === "string" && { title: itemHints.title }),
    ...(typeof itemHints.subtitle === "string" && { subtitle: itemHints.subtitle }),
    ...(addLabel !== undefined && { addLabel }),
    reorder: itemHints.reorder === true,
    presets: buildPresets(h.presets, ctx.locale),
    ...(isNum(js.minItems) && { minItems: js.minItems }),
    ...(isNum(js.maxItems) && { maxItems: js.maxItems }),
  };
}

/** JSON Schema + `x-ui` → the node tree (always an object root; an empty schema has no children). */
export function buildTree(schema: JsonSchema | null | undefined, locale: Locale): ObjectNode {
  const js = isObj(schema) ? schema : {};
  const ctx: BuildCtx = { locale, hidden: itemSecretPaths(js) };
  const place: Place = { key: "", required: true, fieldPath: "", underArray: false, secret: false };
  const props = isObj(js.properties) ? js.properties : {};
  return buildObject({ ...js, properties: props }, place, ctx);
}
