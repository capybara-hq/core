import type { LocalizedName } from "../plugin-package.js";

/**
 * Config UI hints (extension config forms spec §3): declarative presentation hints attached to an
 * extension's config schema with {@link ui}, serialized as `x-ui` into the JSON Schema
 * ({@link configJsonSchema}) and drawn by one generic renderer in the web app. Hints never change
 * what validates: the zod schema stays the single source of truth for shape and validation.
 */

/** A JSON Schema object (as produced by {@link configJsonSchema}). */
export type JsonSchema = Record<string, unknown>;

/** The input widget of a field. */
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

/** How a channel connection receives events: a long connection (default) or webhooks. */
export type ChannelInboundMode = "long_connection" | "webhook";

/** Every channel inbound mode, in the order forms list them. */
export const CHANNEL_INBOUND_MODES: readonly ChannelInboundMode[] = ["long_connection", "webhook"];

/** A labelled value of an enum (or boolean) field. */
export interface ConfigUiOption {
  value: string | number | boolean;
  label: LocalizedName;
  help?: LocalizedName;
}

/** A root-level section that fields join with `section`. */
export interface ConfigUiSection {
  id: string;
  label: LocalizedName;
  help?: LocalizedName;
}

/** A prefilled item offered when adding an item to an array of objects. */
export interface ConfigUiPreset {
  id: string;
  label: LocalizedName;
  help?: LocalizedName;
  /** Prefilled item fields; never a secret. */
  values: Record<string, unknown>;
}

/** A secret drawn inside each item of an array, stored at a fixed record path keyed by an item field. */
export interface ConfigUiItemSecret {
  /** Dot path, from the schema root, of a `secret(z.record(z.string(), z.string()))` field. */
  path: string;
  /** The item's string field whose value is the record key (e.g. `name`). */
  keyBy: string;
  label: LocalizedName;
  help?: LocalizedName;
  placeholder?: string | LocalizedName;
  /** The item field the input is drawn after (default: last). */
  after?: string;
}

/** Presentation hints of one config schema node (zod meta `ui`, JSON Schema `x-ui`). */
export interface ConfigUiHints {
  label?: LocalizedName;
  help?: LocalizedName;
  placeholder?: string | LocalizedName;
  /** Shown after a number input ("tokens", "ms"). */
  unit?: LocalizedName;
  /** Sort key among siblings (default: declaration order). */
  order?: number;
  /** Root-level section id (`sections` on the root). */
  section?: string;
  /** Collapsed under "Advanced" in its object or item. */
  advanced?: boolean;
  widget?: ConfigWidget;
  options?: ConfigUiOption[];
  /** Objects (and array items): fields stacked (default) or one compact row. */
  layout?: "stack" | "row";
  /** Arrays: how each item is drawn and added. */
  item?: {
    /** `{field}` template from the item's own scalar fields, e.g. "{name}". */
    title?: string;
    subtitle?: string;
    addLabel?: LocalizedName;
    reorder?: boolean;
  };
  presets?: ConfigUiPreset[];
  secrets?: ConfigUiItemSecret[];
  /** Root only. */
  sections?: ConfigUiSection[];
  /** Root only: localized messages for custom issues (`params: { ui: key }`). */
  messages?: Record<string, LocalizedName>;
  /**
   * Channel connection config only, top-level fields only: the inbound modes the field belongs to.
   * Forms draw it only in those modes and require it there; the kernel refuses a connection whose
   * mode requires it without a value (channel inbound mode fields spec §2, §3). The zod schema keeps
   * the field optional, since the other modes do not use it.
   */
  inboundModes?: ChannelInboundMode[];
  /**
   * Deployment config only, top-level fields only: the extension points (`"directory@1"`) whose
   * capability reads the field. One point puts the field in that capability's section of the
   * extension page; several or none put it under the shared settings (multi-capability extension
   * pages spec §6). Presentation only: it changes no validation and no level. Every point must be
   * one the extension provides (checked by the packer and at kernel load).
   */
  capability?: string | string[];
}

/** Limits of config UI hints and of the JSON Schemas a plugin package carries. */
export const CONFIG_UI_LIMITS = {
  /** Characters per language of a `label` (also `unit`, `item.addLabel`). */
  labelChars: 100,
  /** Characters per language of a `help` (also `messages` values). */
  helpChars: 500,
  /** Characters (per language) of a `placeholder`. */
  placeholderChars: 200,
  /** UTF-8 bytes of all `x-ui` JSON of one schema. */
  hintsBytes: 64 * 1024,
  /** Options per node. */
  options: 200,
  /** Presets per node. */
  presets: 20,
  /** Root sections. */
  sections: 20,
  /**
   * UTF-8 bytes of each JSON Schema in `plugin.json` `extension.configSchemas` (96 KiB: two of
   * them must fit in the 256 KiB `plugin.json` text with the rest of the manifest).
   */
  configSchemaBytes: 96 * 1024,
} as const;

/** One problem of the hints of a config schema. */
export interface ConfigUiProblem {
  /**
   * Dot path of the node holding the hint: property names, with `items` / `additionalProperties`
   * for array items and record values (`endpoints.items.models`); `""` is the root.
   */
  path: string;
  message: string;
}

/** Options of {@link validateConfigUi}. */
export interface ValidateConfigUiOptions {
  /**
   * The extension points the extension provides: when given, a `capability` hint naming any other
   * point is a problem.
   */
  provides?: readonly string[];
}
