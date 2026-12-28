import { isObj, POINT_ID_RE, properties } from "./schema.js";
import { CHANNEL_INBOUND_MODES, type ChannelInboundMode, type JsonSchema } from "./types.js";

/**
 * The top-level fields of a connection config's JSON Schema ({@link configJsonSchema}) that carry
 * an `inboundModes` hint, with their modes (unknown modes dropped). Pure; fields without the hint
 * belong to every mode and are not listed.
 */
export function inboundModeFields(schema: JsonSchema): Record<string, ChannelInboundMode[]> {
  const out: Record<string, ChannelInboundMode[]> = {};
  for (const [key, node] of Object.entries(properties(schema))) {
    const hints = isObj(node) ? node["x-ui"] : undefined;
    const modes = isObj(hints) ? hints.inboundModes : undefined;
    if (!Array.isArray(modes)) continue;
    const known = CHANNEL_INBOUND_MODES.filter((m) => modes.includes(m));
    if (known.length > 0) out[key] = known;
  }
  return out;
}

/**
 * Every top-level field of a deployment config's JSON Schema ({@link configJsonSchema}) with the
 * extension points its `capability` hint names, in schema order; `[]` for a field without the hint.
 * Entries that are not point ids (`name@N`) are dropped. Pure: the web groups an extension page's fields into capability
 * sections with it (multi-capability extension pages spec §6).
 */
export function fieldExtensionPoints(schema: JsonSchema): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const [key, node] of Object.entries(properties(schema))) {
    const hints = isObj(node) ? node["x-ui"] : undefined;
    const c = isObj(hints) ? hints.capability : undefined;
    let ids: unknown[] = [];
    if (typeof c === "string") ids = [c];
    else if (Array.isArray(c)) ids = c;
    out[key] = [
      ...new Set(ids.filter((id): id is string => typeof id === "string" && POINT_ID_RE.test(id))),
    ];
  }
  return out;
}

/**
 * The fields `mode` requires ({@link inboundModeFields}) for which `has(field)` is false, in schema
 * order: what the kernel refuses on a channel connection create or config / mode change.
 */
export function missingInboundModeFields(
  schema: JsonSchema,
  mode: ChannelInboundMode,
  has: (field: string) => boolean,
): string[] {
  return Object.entries(inboundModeFields(schema))
    .filter(([key, modes]) => modes.includes(mode) && !has(key))
    .map(([key]) => key);
}
