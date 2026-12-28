import { z } from "zod";
import { ownMetaInto, withMeta } from "../field-meta.js";
import { isPlatformOnly } from "../platform-only.js";
import { isSecret } from "../secret.js";
import type { ConfigUiHints, JsonSchema } from "./types.js";

/**
 * Attaches config UI hints to a schema (zod meta `ui`), merging with existing meta (`secret`,
 * `hot`, `platformOnly`, `description`), also the meta of the nodes under its wrappers. Returns the same schema type. Convention: put `ui()` outermost, after
 * `.default()` / `.optional()`.
 */
export function ui<T extends z.ZodTypeAny>(schema: T, hints: ConfigUiHints): T {
  return withMeta(schema, "ui", hints);
}

/** zod types JSON Schema cannot express: emitted as `{}` with `x-unsupported`. */
const UNSUPPORTED = new Set([
  "bigint",
  "date",
  "symbol",
  "undefined",
  "void",
  "nan",
  "map",
  "set",
  "function",
  "promise",
  "custom",
  "file",
]);

export const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** The shape of an extension point id (`<name>@<major>`), as `parseExtensionPoint` reads it. */
export const POINT_ID_RE = /^[a-z][a-z0-9-]*@\d+$/;

/**
 * An extension config schema as a JSON Schema for forms (the input side, defaults included, no
 * `$schema`):
 * - meta `secret: true` becomes `"x-secret": true`, `hot: true` becomes `"x-hot": true`,
 *   `platformOnly: true` (`platformOnly`) becomes `"x-platform-only": true`, `ui` becomes
 *   `"x-ui"` (a JSON copy of the hints); `title` / `description` are filled from `x-ui.label.en` /
 *   `x-ui.help.en` when the node has none;
 * - unrepresentable types become `{ "x-unsupported": true }` instead of throwing;
 * - under a secret node no value is published: `default` / `examples` / `const` / `enum` and
 *   `x-ui.options` / `x-ui.presets` are removed from it and all its descendants.
 */
export function configJsonSchema(schema: z.ZodTypeAny): JsonSchema {
  const out = z.toJSONSchema(schema, {
    io: "input",
    unrepresentable: "any",
    override: (ctx) => {
      const js = ctx.jsonSchema as JsonSchema;
      const node = ctx.zodSchema as unknown as z.ZodTypeAny;
      // `hot`, `ui` and `description` as the schema's own zod recorded them (another instance
      // than this one, possibly); `secret` and `platformOnly` are read through the instance below
      ownMetaInto(js, node);
      const def = node._zod.def as { type: string };
      // A mark on a node under a wrapper (`secret(x).nullable()`) counts for the wrapper too:
      // otherwise the wrapper's `default` would be published beside an `anyOf` branch.
      if (js.secret === true || isSecret(node)) js["x-secret"] = true;
      delete js.secret;
      if (js.hot === true) js["x-hot"] = true;
      delete js.hot;
      if (js.platformOnly === true || isPlatformOnly(node)) {
        js["x-platform-only"] = true;
      }
      delete js.platformOnly;
      if ("ui" in js) {
        // A JSON copy: hints are data, and the scrub must never mutate the schema's meta.
        const hints = JSON.parse(JSON.stringify(js.ui ?? null)) as unknown;
        delete js.ui;
        if (isObj(hints)) {
          js["x-ui"] = hints;
          const label = isObj(hints.label) ? hints.label.en : undefined;
          const help = isObj(hints.help) ? hints.help.en : undefined;
          if (js.title === undefined && typeof label === "string") js.title = label;
          if (js.description === undefined && typeof help === "string") js.description = help;
        }
      }
      if (UNSUPPORTED.has(def.type)) js["x-unsupported"] = true;
    },
  }) as JsonSchema;
  delete out.$schema;
  scrubSecrets(out);
  return out;
}

/** Keywords that would reveal values: never emitted for a secret. */
const VALUE_KEYWORDS = ["default", "examples", "const", "enum"];
/** Hints that would reveal values: never emitted for a secret. */
const VALUE_HINTS = ["options", "presets"];

/** Keywords whose value maps names to sub-schemas: their keys are field names, not keywords. */
const SCHEMA_MAPS = new Set(["properties", "patternProperties", "$defs", "definitions"]);

/**
 * Removes value-revealing keywords from secret nodes and all their descendants (`inSecret` passed
 * down). Only the keywords default / examples / const / enum are skipped as data; keys inside
 * `properties` and other maps are field names, so fields named default / enum are traversed.
 */
function scrubSecrets(node: unknown, inSecret = false): void {
  if (Array.isArray(node)) {
    for (const n of node) scrubSecrets(n, inSecret);
    return;
  }
  if (!isObj(node)) return;
  const secret = inSecret || node["x-secret"] === true;
  if (secret) {
    for (const k of VALUE_KEYWORDS) delete node[k];
    const hints = node["x-ui"];
    if (isObj(hints)) for (const k of VALUE_HINTS) delete hints[k];
  }
  for (const [k, v] of Object.entries(node)) {
    if (k === "x-ui") continue;
    if (SCHEMA_MAPS.has(k) && isObj(v)) {
      for (const child of Object.values(v)) scrubSecrets(child, secret);
    } else if (!VALUE_KEYWORDS.includes(k)) {
      scrubSecrets(v, secret);
    }
  }
}

/** The JSON types a node accepts (`type`, a type list, or the branches of a nullable `anyOf`). */
export function typesOf(node: JsonSchema): Set<string> {
  const t = node.type;
  if (typeof t === "string") return new Set([t]);
  if (Array.isArray(t)) return new Set(t.filter((x): x is string => typeof x === "string"));
  const branches = (node.anyOf ?? node.oneOf) as unknown;
  if (Array.isArray(branches)) {
    const out = new Set<string>();
    for (const b of branches) if (isObj(b)) for (const x of typesOf(b)) out.add(x);
    return out;
  }
  if ("const" in node) return new Set([jsonType(node.const)]);
  if (Array.isArray(node.enum)) return new Set(node.enum.map(jsonType));
  return new Set();
}

/** The non-null shape of a node: itself, or the one non-null branch of a nullable `anyOf`. */
export function shapeOf(node: JsonSchema): JsonSchema {
  const branches = (node.anyOf ?? node.oneOf) as unknown;
  if (node.type === undefined && Array.isArray(branches)) {
    const rest = branches.filter((b) => isObj(b) && b.type !== "null") as JsonSchema[];
    if (rest.length === 1 && rest[0] !== undefined) return rest[0];
  }
  return node;
}

export function jsonType(v: unknown): string {
  if (v === null) return "null";
  if (Array.isArray(v)) return "array";
  if (typeof v === "number") return Number.isInteger(v) ? "integer" : "number";
  return typeof v;
}

/** The enum values of a node (`enum`, `const`, or `anyOf` / `oneOf` branches of those), or null. */
export function enumOf(node: JsonSchema): unknown[] | null {
  if (Array.isArray(node.enum)) return node.enum;
  if ("const" in node) return [node.const];
  const branches = (node.anyOf ?? node.oneOf) as unknown;
  if (Array.isArray(branches)) {
    const out: unknown[] = [];
    for (const b of branches) {
      if (!isObj(b)) return null;
      if (b.type === "null") continue;
      const e = enumOf(b);
      if (e === null) return null;
      out.push(...e);
    }
    return out.length > 0 ? out : null;
  }
  return null;
}

export const isNumberType = (types: Set<string>) => types.has("number") || types.has("integer");

export const only = (types: Set<string>, ...allowed: string[]) =>
  types.size > 0 && [...types].every((t) => t === "null" || allowed.includes(t));

export const isScalar = (node: JsonSchema) => {
  const types = typesOf(node);
  return !types.has("object") && !types.has("array");
};

/** Does `value` fit the JSON type (and enum) of `node`? */
export function fits(node: JsonSchema, value: unknown): boolean {
  const types = typesOf(node);
  const t = jsonType(value);
  const typeOk = types.size === 0 || types.has(t) || (t === "integer" && types.has("number"));
  if (!typeOk) return false;
  const e = enumOf(node);
  return e === null || e.some((x) => x === value);
}

export function properties(node: JsonSchema): Record<string, JsonSchema> {
  const p = shapeOf(node).properties;
  return isObj(p) ? (p as Record<string, JsonSchema>) : {};
}

export function itemsOf(node: JsonSchema): JsonSchema | null {
  const i = shapeOf(node).items;
  return isObj(i) ? i : null;
}
