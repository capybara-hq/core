import {
  extensionPointRefs,
  type LocalizedName,
  type PluginExtensionSection,
} from "@capybara-hq/plugin-sdk";
import type { core, z } from "zod";
import { configFields, describeSchema, getPath } from "../../config/fields.js";
import { type ConfigSourceKind, fieldSource } from "../../config/sources.js";
import type { KernelSchemaDb } from "../../db/kernel-schema.js";
import { ApiError } from "../../errors.js";
import { extensionFileIssues, toIssues } from "../config-issues.js";
import { checkConfigUi, hintedSecretPaths, type JsonSchema } from "../config-json-schema.js";
import {
  type DeploymentSchemaInfo,
  deleteDeep,
  isObj,
  mergeDeploymentConfig,
  secretPathsOf,
  setDeep,
} from "../deployment-config-store.js";
import {
  type FieldLevel,
  fieldLevels,
  jsonSchemaFieldLevels,
  missingOverridable,
  parseLoadGate,
} from "../org-levels.js";
import type { DeploymentConfigField, DeploymentConfigView, Obj, SecretEntry } from "./types.js";

/** Leaf default value of a zod field (shown in the view when validation fails before applying defaults). */
export function defaultOf(schema: core.$ZodType, path: string): { has: boolean; value?: unknown } {
  const f = configFields(schema).find((x) => x.path === path);
  if (!f) return { has: false };
  const d = describeSchema(f.schema);
  return d.hasDefault ? { has: true, value: d.defaultValue } : { has: false };
}

/** The org level of each top-level key: from the zod schema, else the package's form schema. */
export function levelsOf(info: DeploymentSchemaInfo): Map<string, FieldLevel> {
  return info.schema
    ? fieldLevels(info.schema as z.ZodTypeAny)
    : jsonSchemaFieldLevels(info.jsonSchema);
}

/**
 * The required `override` keys `raw` leaves empty: by the zod schema, else (a static form schema)
 * the `required` keys that are not platform-only and have no value.
 */
export function orgMustConfigureOf(
  info: DeploymentSchemaInfo,
  raw: unknown,
  levels: Map<string, FieldLevel>,
): string[] {
  if (info.schema) return missingOverridable(info.schema as z.ZodTypeAny, raw);
  const required = (info.jsonSchema as { required?: unknown } | undefined)?.required;
  if (!Array.isArray(required)) return [];
  return [...levels]
    .filter(([k, l]) => l === "override" && required.includes(k) && getPath(raw, k) === undefined)
    .map(([k]) => k);
}

/**
 * Applies secret entries in order to the decrypted config `next` (in place): each record is read
 * from `next` at its path, renamed, set or removed, and put back; an empty record is removed (the
 * field falls back to its default).
 */
export function applySecretEntries(next: Obj, entries: readonly SecretEntry[]): void {
  for (const e of entries) {
    const cur = getPath(next, e.path);
    const rec: Record<string, unknown> = isObj(cur) ? { ...cur } : {};
    if (e.renameFrom !== undefined && e.renameFrom !== e.key && Object.hasOwn(rec, e.renameFrom)) {
      rec[e.key] = rec[e.renameFrom];
      delete rec[e.renameFrom];
    }
    if (e.value === null) delete rec[e.key];
    else if (e.value !== undefined) rec[e.key] = e.value;
    if (Object.keys(rec).length === 0) deleteDeep(next, e.path);
    else setDeep(next, e.path, rec);
  }
}

/**
 * Secret entries must name a secret record field referenced by a UI hint (otherwise 400
 * `validation_failed`, also for a path given in `values` too, an entry with neither `value` nor
 * `renameFrom`, or a key `__proto__`). Messages carry paths and keys only, never values.
 */
export function assertValidSecretEntries(
  plugin: string,
  info: DeploymentSchemaInfo,
  hinted: ReadonlySet<string>,
  values: Record<string, unknown>,
  entries: readonly SecretEntry[],
): void {
  if (entries.length === 0) return;
  const secret = new Set(secretPathsOf(info.fields));
  const problems: { path: string; message: string }[] = [];
  for (const e of entries) {
    if (!hinted.has(e.path) || !secret.has(e.path)) {
      problems.push({ path: e.path, message: "no config UI hint draws this secret per item" });
    } else if (Object.hasOwn(values, e.path)) {
      problems.push({ path: e.path, message: "given both in values and in secretEntries" });
    } else if (e.value === undefined && e.renameFrom === undefined) {
      problems.push({ path: e.path, message: `entry ${e.key} has neither value nor renameFrom` });
    } else if (e.key === "__proto__" || e.renameFrom === "__proto__") {
      problems.push({ path: e.path, message: "__proto__ is not a valid key" });
    }
  }
  if (problems.length > 0) {
    throw new ApiError(
      "validation_failed",
      `Invalid secret entries for the deployment config of extension ${plugin}`,
      problems,
    );
  }
}

export interface RenderDeploymentConfigInput {
  plugin: string;
  info: DeploymentSchemaInfo;
  stored: Obj;
  displayName: LocalizedName | null;
  fileValue: unknown;
  sources: Record<string, ConfigSourceKind> | undefined;
  extensionFiles: readonly string[];
  formSchema: JsonSchema | undefined;
  messages: Record<string, unknown> | undefined;
}

/** Builds the admin deployment config view from merged stored + startup values and schema info. */
export function renderDeploymentConfigView(
  input: RenderDeploymentConfigInput,
): DeploymentConfigView {
  const {
    plugin,
    info,
    stored,
    displayName,
    fileValue,
    sources,
    extensionFiles,
    formSchema,
    messages,
  } = input;
  const raw = mergeDeploymentConfig(
    stored,
    fileValue,
    info.fields.map((f) => f.path),
  );
  let effective: unknown = raw;
  let issues = extensionFileIssues(extensionFiles, plugin, info.fields);
  let valid = issues.length === 0;
  if (valid && info.schema) {
    // the load gate: overridable fields may stay empty (spec A §5.4a)
    const r = parseLoadGate(info.schema as z.ZodTypeAny, raw);
    if (r.success) effective = r.data;
    else {
      valid = false;
      issues = toIssues(r.error, messages);
    }
  }
  const hinted = formSchema ? hintedSecretPaths(formSchema) : new Set<string>();
  const levels = levelsOf(info);
  const fields = info.fields.map((f): DeploymentConfigField => {
    const from = fieldSource(sources, f.path);
    let value = getPath(effective, f.path);
    let source: DeploymentConfigField["source"];
    if (from !== undefined) source = from;
    else if (getPath(stored, f.path) !== undefined) source = "db";
    else {
      const d = info.schema ? defaultOf(info.schema, f.path) : { has: false };
      if (value === undefined && d.has) value = d.value;
      source = value === undefined ? "unset" : "default";
    }
    // A file can supply a field the schema marks public. Hide it and any containing
    // record in the admin view without changing the extension's schema or grant.
    const path = `${plugin}.${f.path}`;
    const fileBacked = extensionFiles.some(
      (p) => p === path || p.startsWith(`${path}.`) || path.startsWith(`${p}.`),
    );
    const base = {
      path: f.path,
      secret: f.secret || fileBacked,
      hot: f.hot,
      source,
      readonly: from !== undefined || fileBacked,
      // a schema with no top-level keys (not an object) has nothing an org could override
      level: levels.get(f.path.split(".")[0] as string) ?? ("platform" as const),
    };
    // a schema default (e.g. `secret(record).default({})`) is no secret anybody set
    const set = value !== undefined && source !== "default";
    if (f.secret && hinted.has(f.path)) {
      // record keys are item names, never values
      return { ...base, set, keys: set && isObj(value) ? Object.keys(value).sort() : [] };
    }
    if (base.secret) return { ...base, set };
    return value === undefined ? base : { ...base, value: structuredClone(value) };
  });
  return {
    plugin,
    displayName,
    version: info.version,
    configurable: info.fields.length > 0,
    fields,
    schema: structuredClone(formSchema ?? null),
    valid,
    validated: info.schema !== undefined,
    issues,
    orgMustConfigure: orgMustConfigureOf(info, raw, levels),
  };
}

/**
 * When this replica does not have the module loaded (an unloaded install record), returns fields
 * from the package's reviewed static manifest (no zod schema: unvalidated until loaded).
 * The package's `extension.configSchemas.deployment` (written by the packer) is the form schema;
 * its hints are checked like a loaded schema's (stripped when invalid, silently: a hand-made
 * package). It is not compared with the module (not part of `manifest_mismatch`, spec §4.5).
 */
export async function staticDeploymentSchema(
  db: KernelSchemaDb,
  plugin: string,
): Promise<DeploymentSchemaInfo | undefined> {
  const row = await db
    .selectFrom("extension_installs")
    .innerJoin("extension_packages", "extension_packages.sha256", "extension_installs.sha256")
    .select(["extension_installs.version", "extension_packages.section"])
    .where("extension_installs.name", "=", plugin)
    .executeTakeFirst();
  if (!row) return undefined;
  // new rows hold the plugin's extension section, pre-0.1.0 rows the old capybara section; both
  // carry the static manifest
  const section = row.section as Pick<PluginExtensionSection, "manifest" | "configSchemas">;
  const stored = section.configSchemas?.deployment;
  let jsonSchema: JsonSchema | undefined;
  if (typeof stored === "object" && stored !== null && !Array.isArray(stored)) {
    jsonSchema = structuredClone(stored);
    checkConfigUi(jsonSchema, "deployment", {
      provides: extensionPointRefs(section.manifest.provides ?? []),
    });
  }
  return {
    version: row.version,
    ...(jsonSchema !== undefined && { jsonSchema }),
    fields: (section.manifest.config?.deployment ?? []).map((f) => ({
      path: f.path,
      secret: f.secret,
      hot: f.hot,
    })),
  };
}
