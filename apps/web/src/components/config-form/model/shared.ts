import type { JsonSchema } from "../../../lib/json-schema";
import type { ArrayNode, ConfigNode, Draft, ItemDraft, Obj, ScalarNode, Segment } from "./types";

export const isObj = (v: unknown): v is Obj =>
  typeof v === "object" && v !== null && !Array.isArray(v);

export const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

/** The id of the node at a value path. */
export function nodeId(segments: readonly Segment[]): string {
  return segments.map((s) => (typeof s === "number" ? `#${s}` : encodeURIComponent(s))).join("/");
}

/** `id` is `ancestor` or inside it. */
export const within = (id: string, ancestor: string): boolean =>
  ancestor === "" || id === ancestor || id.startsWith(`${ancestor}/`);

/** The record paths drawn per item (`x-ui.secrets[].path`) somewhere in the tree. */
export function allItemSecretPaths(node: ConfigNode, out = new Set<string>()): Set<string> {
  if (node.kind === "object") {
    for (const c of node.children) {
      if (c.kind === "itemSecret") out.add(c.path);
      else allItemSecretPaths(c, out);
    }
  } else if (node.kind === "array") {
    allItemSecretPaths(node.item, out);
  }
  return out;
}

/**
 * The array item a node sits in (the nearest one): its key and the node's path inside it
 * (`models.0.id` of endpoint `k`); null outside any array item.
 */
export function enclosingItem(
  root: Draft,
  segments: readonly Segment[],
): { key: string; rel: string } | null {
  let cur: Draft | undefined = root;
  let found: { key: string; rel: string } | null = null;
  for (let j = 0; j < segments.length && cur !== undefined; j++) {
    const seg = segments[j] as Segment;
    if (cur.t === "object") cur = cur.fields[String(seg)];
    else if (cur.t === "array" && typeof seg === "number") {
      const it: ItemDraft | undefined = cur.items[seg];
      if (it === undefined) break;
      found = { key: it.key, rel: segments.slice(j + 1).join(".") };
      cur = it.draft;
    } else break;
  }
  return found;
}

/** `{field}` template from the item's own fields; blank when every field is empty. */
export function itemText(template: string | undefined, item: unknown): string {
  if (template === undefined) return "";
  const obj = isObj(item) ? item : {};
  return template
    .replace(/\{([^{}]+)\}/g, (_, f: string) => {
      const v = obj[f];
      return typeof v === "string" || typeof v === "number" ? String(v) : "";
    })
    .trim();
}

/**
 * An object item's title: the `x-ui` title template when it says something, else the value of its
 * identifying field (`name`, else `id`, else the first required string field); blank when that
 * field is empty (the caller falls back to "Item N").
 */
export function itemTitle(node: ArrayNode, item: unknown): string {
  const fromTemplate = itemText(node.title, item);
  if (fromTemplate !== "") return fromTemplate;
  if (node.item.kind !== "object" || !isObj(item)) return "";
  const strings = node.item.children.filter(
    (c): c is ScalarNode => c.kind === "scalar" && c.type === "string" && c.options === undefined,
  );
  const field =
    strings.find((c) => c.key === "name") ??
    strings.find((c) => c.key === "id") ??
    strings.find((c) => c.required);
  const v = field === undefined ? undefined : item[field.key];
  return typeof v === "string" ? v.trim() : "";
}

/** Reads a dot path of a value. */
export function getPath(value: unknown, path: string): unknown {
  let at = value;
  for (const seg of path === "" ? [] : path.split(".")) {
    if (!isObj(at)) return undefined;
    at = at[seg];
  }
  return at;
}

/** Sets a dot path, creating objects on the way (returns a copy). */
export function setPath(value: Obj, path: string, v: unknown): Obj {
  const [head, ...rest] = path.split(".");
  if (head === undefined) return value;
  if (rest.length === 0) return { ...value, [head]: v };
  const inner = isObj(value[head]) ? (value[head] as Obj) : {};
  return { ...value, [head]: setPath(inner, rest.join("."), v) };
}

/** Structural equality of JSON values. */
export function sameJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((x, i) => sameJson(x, b[i]));
  }
  if (isObj(a) && isObj(b)) {
    const ka = Object.keys(a).filter((k) => a[k] !== undefined);
    const kb = Object.keys(b).filter((k) => b[k] !== undefined);
    return ka.length === kb.length && ka.every((k) => sameJson(a[k], b[k]));
  }
  return false;
}

/** The schema draws at least one field (an object with properties). */
export function hasConfigFields(schema: JsonSchema | null | undefined): boolean {
  return isObj(schema) && isObj(schema.properties) && Object.keys(schema.properties).length > 0;
}
