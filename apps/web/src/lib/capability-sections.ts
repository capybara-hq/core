import type { JsonSchema } from "./json-schema";

/**
 * The capability sections of an extension's page (plugin package and extension spec §3, built on
 * the multi-capability extension pages spec §1, §6): the deployment config's top-level fields
 * grouped by the `capability` UI hint, in the order of the extension points the manifest provides,
 * then one `config` section (titled 配置 on both levels) for every other field.
 *
 * - A point the extension provides is a section when it has a kernel-owned panel
 *   ({@link PANEL_POINTS}), fields hinted to it alone, or a setup guide naming it (`guidePoints`).
 * - A field whose hint names exactly one provided point goes to that point's section.
 * - A field whose hint names several points, none, or a point the extension does not provide goes
 *   to `config`.
 * - A package whose fields carry no hint at all and that provides exactly one point draws every
 *   field in that point's section (a model provider reads 模型服务); with several points or none
 *   they go to `config`.
 *
 * Nothing here keys on a plugin or extension name: a made-up extension of a made-up point gets
 * the same sections.
 * english-comments-ok: quotes the zh UI labels the spec names.
 */

/** One section: a point id (`directory@1`) or `config`. */
export type CapabilityGroup = { id: string; fields: string[] };

/** The points the web draws a kernel-owned status block for (`CAPABILITY_PANELS`). */
export const PANEL_POINTS: readonly string[] = ["channel", "identity-source", "directory"];

/** The shape of an extension point id (`<name>@<major>`), as the SDK's hint check reads it. */
const POINT_ID_RE = /^[a-z][a-z0-9-]*@\d+$/;

/** A point id without its major version (`identity-source@1` → `identity-source`). */
export const pointName = (id: string): string => id.split("@")[0] ?? id;

/** The section id of a group on the page (`capability-identity-source`, `capability-config`). */
export const sectionIdOf = (groupId: string): string =>
  `capability-${groupId === "config" ? groupId : pointName(groupId)}`;

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * Every top-level field of a deployment config schema with the points its `capability` hint
 * names (the web's copy of the SDK's `fieldExtensionPoints`: apps/web imports no SDK).
 */
export function fieldPoints(schema: JsonSchema | null | undefined): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  const props = isObj(schema) && isObj(schema.properties) ? schema.properties : {};
  for (const [key, node] of Object.entries(props)) {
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

/** The point has a kernel-owned panel. */
export const hasPanel = (point: string): boolean => PANEL_POINTS.includes(pointName(point));

/**
 * The sections of an extension's page: `schema` is the deployment (or org copy) form schema, its
 * top-level keys the fields; `provides` the manifest's points in declared order; `guidePoints`
 * the points the extension's setup guides name (their `capability`).
 */
export function capabilitySections(
  schema: JsonSchema | null | undefined,
  provides: readonly string[],
  guidePoints: readonly string[] = [],
): CapabilityGroup[] {
  const points = fieldPoints(schema);
  const keys = Object.keys(points);
  const hinted = keys.some((k) => (points[k] ?? []).length > 0);
  const byPoint = new Map<string, string[]>(provides.map((p) => [p, []]));
  const config: string[] = [];
  const only = provides.length === 1 ? (provides[0] as string) : undefined;
  for (const k of keys) {
    const ids = points[k] ?? [];
    let own: string[] | undefined;
    if (!hinted) {
      own = only === undefined ? undefined : byPoint.get(only);
    } else if (ids.length === 1) {
      own = byPoint.get(ids[0] as string);
    }
    if (own !== undefined) own.push(k);
    else config.push(k);
  }
  return [
    ...provides
      .map((id) => ({ id, fields: byPoint.get(id) ?? [] }))
      .filter((g) => g.fields.length > 0 || hasPanel(g.id) || guidePoints.includes(g.id)),
    ...(config.length > 0 ? [{ id: "config", fields: config }] : []),
  ];
}

/**
 * The points the 配置 section's fields are read by (their hints), for its description.
 * english-comments-ok: quotes the zh UI label.
 */
export function configPoints(
  schema: JsonSchema | null | undefined,
  fields: readonly string[],
): string[] {
  const points = fieldPoints(schema);
  return [...new Set(fields.flatMap((f) => points[f] ?? []))];
}

/** The top-level key of a field path (`directory.teamId` → `directory`). */
export const topKey = (path: string): string => path.split(".")[0] ?? path;

/** The path lies in one of the groups' top-level fields. */
export const inFields = (path: string, fields: readonly string[]): boolean =>
  fields.includes(topKey(path));
