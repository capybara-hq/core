/**
 * Shared types for the config form model (extension config forms spec §5).
 * Pure: no React, no i18n.
 */

export type Locale = "zh" | "en";
export type Segment = string | number;
export type ConfigWidget =
  | "text"
  | "textarea"
  | "url"
  | "number"
  | "select"
  | "radio"
  | "switch"
  | "checkbox"
  | "tristate"
  | "tags"
  | "json";

export type Obj = Record<string, unknown>;

export interface NodeBase {
  /** The property key (`""` for the root and array items). */
  key: string;
  label: string;
  help?: string;
  placeholder?: string;
  /** Listed in the parent's `required` (array items always are). */
  required: boolean;
  advanced: boolean;
  /** Root-level section id. */
  section?: string;
  hot: boolean;
  /**
   * The dot path of the config field this node belongs to: object keys from the root down to the
   * first array / record / leaf (nodes inside an array share the array's). Keys the `meta` prop.
   */
  fieldPath: string;
  default?: unknown;
}

export interface ScalarOption {
  /** The `<select>` / radio value: the JSON text of `value`. */
  token: string;
  value: unknown;
  label: string;
  help?: string;
}

export interface ScalarNode extends NodeBase {
  kind: "scalar";
  type: "string" | "number" | "integer" | "boolean";
  widget: ConfigWidget;
  options?: ScalarOption[];
  unit?: string;
  minimum?: number;
  exclusiveMinimum?: number;
  maximum?: number;
  exclusiveMaximum?: number;
  minLength?: number;
  maxLength?: number;
}

/** A secret stored as a whole at a fixed path: set / replace / clear, never shown. */
export interface SecretNode extends NodeBase {
  kind: "secret";
  shape: "string" | "number" | "record" | "json";
}

export interface ConfigSection {
  id: string;
  label: string;
  help?: string;
}

export interface ObjectNode extends NodeBase {
  kind: "object";
  children: ConfigNode[];
  layout: "stack" | "row";
  /** Root only: `x-ui.sections`, localized. */
  sections: ConfigSection[];
  /** Root only: `x-ui.messages`, localized. */
  messages: Record<string, string>;
}

export interface ConfigPreset {
  id: string;
  label: string;
  help?: string;
  values: Record<string, unknown>;
}

export interface ArrayNode extends NodeBase {
  kind: "array";
  /** An object (a repeater) or a scalar (one item per line). */
  item: ConfigNode;
  title?: string;
  subtitle?: string;
  addLabel?: string;
  reorder: boolean;
  presets: ConfigPreset[];
  minItems?: number;
  maxItems?: number;
}

/** A record of scalars: key / value rows. */
export interface RecordNode extends NodeBase {
  kind: "record";
  value: ScalarNode;
}

/** A secret record entry drawn inside each array item (`x-ui.secrets[]`), keyed by `keyBy`. */
export interface ItemSecretNode extends NodeBase {
  kind: "itemSecret";
  /** The record's dot path from the root (`apiKeys`). */
  path: string;
  keyBy: string;
}

/** Unions, tuples, `x-unsupported` and anything else: a JSON textarea. */
export interface JsonNode extends NodeBase {
  kind: "json";
}

export type ConfigNode =
  | ObjectNode
  | ArrayNode
  | RecordNode
  | ScalarNode
  | SecretNode
  | ItemSecretNode
  | JsonNode;

export type SecretOp = "keep" | "clear" | "set";

export type Draft =
  | { t: "text"; text: string }
  | { t: "bool"; value: boolean | undefined }
  | { t: "object"; fields: Record<string, Draft> }
  | { t: "array"; items: ItemDraft[] }
  | { t: "record"; rows: [string, string][] }
  | { t: "secret"; op: SecretOp; text: string; rows: [string, string][] }
  | {
      t: "itemSecret";
      op: SecretOp;
      text: string;
      /** The item's key when the form opened (renames send `renameFrom`); undefined for new items. */
      origKey: string | undefined;
    };

export interface ItemDraft {
  /** Stable identity across edits and moves. */
  key: string;
  draft: Draft;
}

export type ProblemKind =
  | "required"
  | "number"
  | "integer"
  | "json"
  | "min"
  | "gt"
  | "max"
  | "lt"
  | "minLength"
  | "maxLength"
  | "minItems"
  | "maxItems";

export interface NodeProblem {
  id: string;
  segments: Segment[];
  kind: ProblemKind;
  /** The node's label (the pending-config callout lists missing fields by it). */
  label: string;
  limit?: number;
}

/** One operation on a secret record drawn per item (kernel `SecretEntry`). */
export interface ConfigSecretEntry {
  path: string;
  key: string;
  value?: string | null;
  renameFrom?: string;
}

/** Per-field facts the adapter knows (keyed by {@link NodeBase.fieldPath}). */
export interface FieldMeta {
  /** Given by the startup config: the source (`file` / `nacos` / `env`); the field is read-only. */
  readonly?: string;
  /** A secret already has a value. */
  secretSet?: boolean;
  /** A secret record drawn per item: the keys that are set. */
  secretKeys?: string[];
  /** Saving applies at once (no reload). */
  hot?: boolean;
  /**
   * What orgs may do with the field (the platform form's level tag): `platform` (platform only,
   * orgs never see it) or `override` (orgs may override it).
   */
  level?: "platform" | "override";
  /**
   * The field shows the platform's value (an org form: a read-only field, or an overridable one
   * while the org follows the platform), labelled as set by the platform.
   */
  platform?: { value?: unknown; set?: boolean };
  /** An org form's secret: the platform's, this org's own, or not configured. Never a value. */
  secretState?: "platform" | "own" | "unset";
}

export interface FromDraftOptions {
  /** A secret field already has a value (a required secret left as "keep" is then fine). */
  secretSet?(fieldPath: string): boolean;
}

/**
 * What a server issue means to the person, as a `configForm.errors` key (the kernel's issue texts
 * are generated English, `expected array`, `too small (minimum 1)`, never shown as they are): a
 * missing list asks for one item (`addOne`), any other missing value is `required`, a limit names
 * the limit for the node's kind, anything else is `invalid`.
 */
export type IssueKey = ProblemKind | "addOne" | "invalid";

export interface IssueText {
  key: IssueKey;
  limit?: number;
}
