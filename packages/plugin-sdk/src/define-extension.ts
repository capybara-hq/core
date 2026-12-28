import semver from "semver";
import type { z } from "zod";
import type { ExtensionContext } from "./ctx.js";
import {
  EXTENSION_POINTS,
  type ExtensionPointRef,
  parseExtensionPoint,
} from "./extension-point.js";
import {
  type ExtensionPermissionDeclarations,
  type ExtensionPointDeclarations,
  expandPermissionList,
  normalizePermissionDeclarations,
  type PermissionDeclaration,
} from "./permission-declarations.js";
import {
  checkPermissions,
  type ExtensionPermissions,
  embedSurfaceProblems,
  validateUiContributions,
} from "./permissions.js";
import type { UiContribution } from "./ui.js";

/** The plugin manifest. */
export interface ExtensionManifest {
  name: string;
  version: string;
  sdk: string;
  provides: ExtensionPointRef[];
  /** Required provider points for lifecycle ordering. This grants no access to a provider. */
  requires?: ExtensionPointRef[];
  /** Optional provider points for lifecycle ordering. Missing providers do not block loading. */
  optional?: ExtensionPointRef[];
  /** Permission manifest (governance, not a sandbox). */
  permissions?: ExtensionPermissions;
  /**
   * UI contributions, each in a slot of `UI_SLOTS`; every id is also listed in `permissions.ui`.
   * Kept exactly as written: structural problems fail the extension, while a contribution to an
   * unknown slot or version is only dropped when the host resolves the slots (`resolveUiSlots`).
   */
  ui?: UiContribution[];
  config?: { deployment?: z.ZodTypeAny };
  /** The channel's connectionSchema for packing without running setup. */
  channelConnectionSchema?: z.ZodTypeAny;
  migrations?: string;
  setup(ctx: ExtensionContext): void | Promise<void>;
  /**
   * Optional: called when the plugin instance is revoked (disabled, uninstalled, replaced by a new
   * instance on upgrade, a dependent reloaded together with its provider).
   * By then the kernel has already: stopped accepting new calls, waited for in-flight calls to
   * finish (at most `extensionHost.drainSeconds`), aborted `ctx.signal`,
   * and revoked every registration this instance made through ctx (tools, routes, queue workers,
   * bus subscriptions, lock leases, UI, provide).
   * Clean up here only what the plugin opened outside ctx (e.g. its own connections); do not
   * register anything through ctx again.
   * Not called when setup throws (the kernel revokes what was already registered).
   */
  dispose?(ctx: ExtensionContext): void | Promise<void>;
}

/** Author-facing manifest. Plain declarations remain valid while purposes are optional. */
export interface ExtensionDefinition
  extends Omit<
    ExtensionManifest,
    "provides" | "requires" | "optional" | "permissions" | "migrations"
  > {
  provides: ExtensionPointDeclarations;
  requires?: ExtensionPointDeclarations;
  optional?: ExtensionPointDeclarations;
  permissions?: ExtensionPermissionDeclarations;
  migrations?: string | { path: string; tables: PermissionDeclaration<string>[] };
}

const declarationsKey = Symbol.for("@capybara-hq/plugin-sdk/extension-definition");

/** Read the authoring form of a normalized extension manifest for packaging. */
export function extensionDefinitionOf(manifest: ExtensionManifest): ExtensionDefinition {
  return (
    (manifest as ExtensionManifest & { [declarationsKey]?: ExtensionDefinition })[
      declarationsKey
    ] ?? manifest
  );
}

/** The plugin manifest is invalid. */
export class ExtensionManifestError extends Error {
  constructor(plugin: string, message: string) {
    super(`extension ${plugin}: ${message}`);
    this.name = "ExtensionManifestError";
  }
}

/** Plugin name rule (manifest `name`; a connector template's `plugin` is validated by it too). */
export const EXTENSION_NAME_RE = /^[a-z][a-z0-9-]{1,40}$/;
const NAME_RE = EXTENSION_NAME_RE;

/**
 * Reserved plugin name: the kernel uses `kernel` as its own secrets namespace, so a plugin cannot
 * take it.
 */
const RESERVED_NAMES: ReadonlySet<string> = new Set(["kernel"]);

function checkRefs(label: string, refs: readonly string[], fail: (m: string) => never): void {
  for (const ref of refs) {
    let name: string;
    try {
      name = parseExtensionPoint(ref).name;
    } catch {
      fail(`${label} entry "${ref}" is not a valid extension point ref`);
    }
    if (!Object.hasOwn(EXTENSION_POINTS, name)) {
      fail(`${label} entry "${ref}" references unregistered extension point "${name}"`);
    }
  }
}

/** Validate the authoring manifest and supply the runtime with normalized declarations. */
export function defineExtension(input: ExtensionDefinition): ExtensionManifest {
  return checkDefinition(input, "runtime");
}

function checkManifestBasics(m: ExtensionDefinition, fail: (msg: string) => never): void {
  if (typeof m.name !== "string" || !NAME_RE.test(m.name)) {
    fail(`field "name" must match ${NAME_RE}`);
  }
  if (RESERVED_NAMES.has(m.name)) fail(`field "name" "${m.name}" is reserved`);
  if (typeof m.version !== "string" || semver.valid(m.version) === null) {
    fail(`field "version" must be a valid semver version`);
  }
  if (typeof m.sdk !== "string" || semver.validRange(m.sdk) === null) {
    fail(`field "sdk" must be a valid semver range`);
  }
  if (typeof m.setup !== "function") fail(`field "setup" must be a function`);
  if (m.dispose !== undefined && typeof m.dispose !== "function") {
    fail(`field "dispose" must be a function when present`);
  }
}

function resolveExtensionPointRefs(
  m: ExtensionDefinition,
  fail: (msg: string) => never,
): {
  provides: ExtensionPointRef[];
  requires: ExtensionPointRef[];
  optional: ExtensionPointRef[];
} {
  const listErrors: string[] = [];
  const refs = (label: string, value: unknown): ExtensionPointRef[] => {
    const expanded = expandPermissionList(value, label, listErrors);
    if (!Array.isArray(expanded) || expanded.some((ref) => typeof ref !== "string"))
      return fail(`field "${label}" must be an array of extension point declarations`);
    if (listErrors.length > 0) return fail(listErrors.join("; "));
    if (new Set(expanded).size !== expanded.length)
      return fail(`field "${label}" has duplicate entries`);
    return expanded as ExtensionPointRef[];
  };
  const provides = refs("provides", m.provides);
  const requires = refs("requires", m.requires ?? []);
  const optional = refs("optional", m.optional ?? []);
  checkRefs("provides", provides, fail);
  checkRefs("requires", requires, fail);
  checkRefs("optional", optional, fail);
  for (const r of requires) {
    if (provides.includes(r))
      fail(`field "requires" entry "${r}" is also provided by the same plugin`);
  }
  for (const r of optional) {
    if (provides.includes(r) || requires.includes(r))
      fail(`field "optional" entry "${r}" overlaps with "provides" or "requires"`);
  }
  return { provides, requires, optional };
}

function checkManifestConfig(config: unknown, fail: (msg: string) => never): void {
  if (config === undefined) return;
  if (typeof config !== "object" || config === null || Array.isArray(config)) {
    fail(`field "config" must be an object`);
  }
  for (const key of Object.keys(config)) {
    if (key === "deployment") continue;
    fail(`config.${key} is not a config level: the only one is config.deployment`);
  }
}

function resolveMigrationsPath(
  raw: ExtensionDefinition["migrations"],
  fail: (msg: string) => never,
): string | undefined {
  const migrations = typeof raw === "string" ? raw : raw?.path;
  if (raw === undefined || typeof raw === "string") return migrations;
  const errors: string[] = [];
  const tables = expandPermissionList(raw?.tables, "migrations.tables", errors);
  if (
    typeof migrations !== "string" ||
    !Array.isArray(tables) ||
    tables.some((table) => typeof table !== "string" || !table) ||
    new Set(tables).size !== tables.length ||
    errors.length > 0
  ) {
    fail(
      `invalid migration declarations: ${errors.join("; ") || "expected path and unique table names"}`,
    );
  }
  return migrations;
}

/** @internal The catalog must be able to describe an incompatible revision before activation. */
export function checkDefinition(
  input: ExtensionDefinition,
  mode: "catalog" | "runtime",
): ExtensionManifest {
  const authored = extensionDefinitionOf(input as ExtensionManifest);
  const m = authored;
  const plugin = typeof m?.name === "string" && m.name !== "" ? m.name : "<unnamed>";
  const fail = (msg: string): never => {
    throw new ExtensionManifestError(plugin, msg);
  };
  checkManifestBasics(m, fail);
  const { provides, requires, optional } = resolveExtensionPointRefs(m, fail);
  if (m.channelConnectionSchema !== undefined && !provides.includes("channel@1")) {
    fail("channelConnectionSchema requires channel@1");
  }
  checkManifestConfig(m.config, fail);
  if (m.permissions !== undefined) {
    const errs = checkPermissions(plugin, m.permissions, provides, mode);
    if (errs.length > 0) fail(`invalid permissions: ${errs.join("; ")}`);
  }
  // structural ui problems only; slot resolution never fails the extension (UI slots spec §3.2)
  const normalized = normalizePermissionDeclarations(m.permissions);
  const permissions = normalized.permissions as ExtensionPermissions | undefined;
  const uiErrs = [
    ...validateUiContributions(m.ui, permissions),
    ...embedSurfaceProblems(m.ui, permissions),
  ];
  if (uiErrs.length > 0) fail(`invalid ui: ${uiErrs.join("; ")}`);
  const migrations = resolveMigrationsPath(m.migrations, fail);
  if (
    !normalized.annotated &&
    typeof m.migrations !== "object" &&
    [m.provides, m.requires, m.optional].every(
      (list) => list?.every((ref) => typeof ref === "string") ?? true,
    )
  )
    return m as ExtensionManifest;
  const {
    requires: _requires,
    optional: _optional,
    permissions: _permissions,
    migrations: _migrations,
    ...rest
  } = m;
  const runtime: ExtensionManifest = {
    ...rest,
    provides,
    ...(m.requires !== undefined && { requires }),
    ...(m.optional !== undefined && { optional }),
    ...(permissions !== undefined && { permissions }),
    ...(migrations !== undefined && { migrations }),
  };
  Object.defineProperty(runtime, declarationsKey, { value: authored });
  return runtime;
}
