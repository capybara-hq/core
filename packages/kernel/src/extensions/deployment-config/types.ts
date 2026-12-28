import type { LocalizedName } from "@capybara-hq/plugin-sdk";
import type { ConfigSourceKind } from "../../config/sources.js";
import type { ConfigIssue } from "../config-issues.js";
import type { JsonSchema } from "../config-json-schema.js";
import type { FieldLevel } from "../org-levels.js";

export type Obj = Record<string, unknown>;

/**
 * One deployment config field in the admin view: source and read-only state; non-secret fields
 * include the effective value while secret fields only report `set`.
 */
export interface DeploymentConfigField {
  path: string;
  secret: boolean;
  hot: boolean;
  /**
   * `env` / `file` / `nacos`: supplied by startup config (read-only); `db`: saved in admin;
   * `default`: schema default; `unset`: no value.
   */
  source: ConfigSourceKind | "db" | "default" | "unset";
  readonly: boolean;
  /** Effective value for non-secret fields (omitted when unset). */
  value?: unknown;
  /** Whether a secret field is set from any source; values are never echoed. */
  set?: boolean;
  /**
   * Only on a secret record some `x-ui.secrets[].path` names: the record's keys that are set, sorted
   * (item names, not secret values; spec §4.3). Other secret fields report only `set`.
   */
  keys?: string[];
  /**
   * The field's org level (unified config spec §5.1, the level of its top-level key): `override`
   * (orgs follow the platform's value or bring their own) or `platform` (platform-only, orgs never
   * see it).
   */
  level: FieldLevel;
}

/**
 * One operation on a secret record drawn per item (spec §4.3), only for a path some
 * `x-ui.secrets[].path` names: `renameFrom` moves an existing value to `key` (nothing when it has
 * none, replacing a value already at `key`), then `value` sets it (a string) or removes it (`null`).
 */
export interface SecretEntry {
  path: string;
  key: string;
  value?: string | null | undefined;
  renameFrom?: string | undefined;
}

/** The response of `GET / PUT / DELETE /api/v1/admin/extensions/:name/config`. */
export interface DeploymentConfigView {
  plugin: string;
  /** The plugin's display name (`ExtensionDisplayNames`); null when it has none. */
  displayName: LocalizedName | null;
  version: string;
  /** Whether the plugin declares deployment-level configuration. */
  configurable: boolean;
  fields: DeploymentConfigField[];
  /**
   * JSON Schema of the deployment config (secret fields carry `x-secret`, hints `x-ui` / `x-hot`).
   * When this replica has no loaded module (an unloaded install record), falls back to the
   * package's `extension.configSchemas.deployment` (`validated` is false); null for legacy packages
   * without it.
   */
  schema: JsonSchema | null;
  /**
   * Whether the effective config passes schema validation (when `validated` is false no validation
   * ran and this is always true; the UI must not display it as validated).
   */
  valid: boolean;
  /**
   * True when this replica has the plugin module's zod schema so `valid` / `issues` are real
   * validation results. False for an unloaded install record where fields come from the package's
   * static manifest without validation (validated on load).
   */
  validated: boolean;
  /** Validation failure details (paths and messages only, never values). */
  issues: ConfigIssue[];
  /**
   * The required `override` fields the platform left empty (spec A §5.4a): the extension still
   * loads, and every org that follows the platform must configure them itself.
   */
  orgMustConfigure: string[];
}
