import { isObj, properties } from "./schema.js";
import type { ConfigUiProblem, JsonSchema } from "./types.js";

/** Finds a declared property in the published config shape, through nullable wrappers. */
export function configSchemaProperty(
  schema: JsonSchema | undefined,
  path: string,
): JsonSchema | undefined {
  let current = schema;
  for (const segment of path.split(".")) {
    if (!current) return;
    const fields = properties(current);
    current = Object.hasOwn(fields, segment) ? fields[segment] : undefined;
  }
  return current;
}

/** Resolve a nested deployment path through its top-level owner. Unknown keys have no level. */
export function configPathLevel(
  levels: ReadonlyMap<string, "platform" | "override">,
  path: string,
): "platform" | "override" | undefined {
  return levels.get(path.split(".")[0] ?? "");
}

function checkPlatformOnlyMark(
  node: JsonSchema,
  path: string,
  nested: boolean,
  level: "deployment" | "connection",
  problems: ConfigUiProblem[],
): boolean {
  if (!Object.hasOwn(node, "x-platform-only")) return false;
  if (level !== "deployment") {
    problems.push({
      path,
      message: `x-platform-only is only allowed at the deployment level, not ${level}`,
    });
  } else if (nested) {
    problems.push({
      path,
      message: "x-platform-only is only allowed on the config root or a top-level field",
    });
  } else if (node["x-platform-only"] !== true) {
    problems.push({ path, message: "x-platform-only must be true" });
  }
  return true;
}

function resolveLocalRef(schema: JsonSchema, ref: string): unknown {
  let target: unknown = schema;
  for (const part of ref.slice(2).split("/")) {
    const name = part.replace(/~1/g, "/").replace(/~0/g, "~");
    target =
      target && typeof target === "object" && Object.hasOwn(target, name)
        ? (target as JsonSchema)[name]
        : undefined;
  }
  return target;
}

const OWNERSHIP_MAP_KEYS = new Set(["properties", "patternProperties", "dependentSchemas"]);
const OWNERSHIP_ARRAY_KEYS = new Set(["items", "prefixItems", "allOf", "anyOf", "oneOf"]);
const OWNERSHIP_DATA_KEYS = new Set(["default", "const", "examples", "x-ui", "purpose"]);

function enqueueOwnershipChildren(
  node: JsonSchema,
  path: string,
  root: boolean,
  fields: Record<string, JsonSchema>,
  pending: { node: unknown; path: string }[],
): void {
  for (const [name, child] of Object.entries(node)) {
    // A nullable root exposes its properties through its non-null branch. Visit these
    // separately below. Definitions only contribute through the field referencing them.
    if ((root && child === fields) || name === "$defs" || name === "definitions") continue;
    if (OWNERSHIP_MAP_KEYS.has(name) && isObj(child)) {
      for (const [k, v] of Object.entries(child)) {
        pending.push({ node: v, path: path ? `${path}.${k}` : k });
      }
    } else if (OWNERSHIP_ARRAY_KEYS.has(name) && Array.isArray(child)) {
      for (const branch of child) pending.push({ node: branch, path });
    } else if (isObj(child) && !OWNERSHIP_DATA_KEYS.has(name)) {
      pending.push({ node: child, path: path ? `${path}.${name}` : name });
    }
  }
}

function scanOwnership(
  schema: JsonSchema,
  fields: Record<string, JsonSchema>,
  start: JsonSchema,
  key: string,
  root: boolean,
  level: "deployment" | "connection",
  problems: ConfigUiProblem[],
): boolean {
  const seen = new Set<unknown>();
  const pending: { node: unknown; path: string }[] = [{ node: start, path: key }];
  let platform = false;
  while (pending.length) {
    const next = pending.pop();
    if (!next) break;
    const { node, path } = next;
    if (!isObj(node) || seen.has(node)) continue;
    seen.add(node);
    if (checkPlatformOnlyMark(node, path, node !== start, level, problems)) platform = true;
    const ref = node.$ref;
    if (typeof ref === "string" && ref.startsWith("#/")) {
      pending.push({ node: resolveLocalRef(schema, ref), path });
    }
    enqueueOwnershipChildren(node, path, root, fields, pending);
  }
  return platform;
}

/**
 * Classify deployment fields and validate ownership metadata. Only the deployment root and
 * its immediate properties may carry a literal true mark. Readers of stored schemas keep
 * ambiguous fields platform-only. Manifest and UI validation must reject all problems.
 */
export function configFieldOwnership(
  schema: JsonSchema | undefined,
  level: "deployment" | "connection" = "deployment",
): { levels: Map<string, "platform" | "override">; problems: ConfigUiProblem[] } {
  const levels = new Map<string, "platform" | "override">();
  const problems: ConfigUiProblem[] = [];
  if (!schema) return { levels, problems };
  // Inspect each owner independently. Traverse iteratively so recursive local references
  // terminate and a shared definition counts for every property that uses it.
  const fields = properties(schema);
  const root = scanOwnership(schema, fields, schema, "", true, level, problems);
  for (const [key, field] of Object.entries(fields)) {
    const marked = scanOwnership(schema, fields, field, key, false, level, problems);
    levels.set(key, root || marked ? "platform" : "override");
  }
  return { levels, problems };
}
