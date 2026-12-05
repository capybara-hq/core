import type { JsonSchema } from "./json-schema";

/**
 * The capability sections of an extension's page (multi-capability extension pages spec §1, §6):
 * the deployment config's top-level fields grouped by the `capability` UI hint, in the order of
 * the extension points the manifest provides, then the shared settings.
 *
 * - A field whose hint names exactly one provided point goes to that point's section.
 * - A field whose hint names several points, none, or a point the extension does not provide goes
 *   to `shared` (共用设置).
 * - A point is a section when it has fields or a kernel-owned panel ({@link PANEL_POINTS}).
 * - A package whose fields carry no hint at all draws its fields in one section: the point's own
 *   when it provides exactly one (a model provider reads 模型服务), else `config` (配置), after the
 *   panel-only point sections. An extension that provides no point keeps `config`.
 * english-comments-ok: quotes the zh UI labels the spec names.
 */

/** One section: a point id (`directory@1`), `shared`, or `config`. */
export type CapabilityGroup = { id: string; fields: string[] };

/** The points the web draws a kernel-owned status block for (`CAPABILITY_PANELS`). */
export const PANEL_POINTS: readonly string[] = ["channel", "identity-source", "directory"];

/** The shape of an extension point id (`<name>@<major>`), as the SDK's hint check reads it. */
const POINT_ID_RE = /^[a-z][a-z0-9-]*@\d+$/;

/** A point id without its major version (`identity-source@1` → `identity-source`). */
export const pointName = (id: string): string => id.split("@")[0] ?? id;

/** The section id of a group on the page (`capability-identity-source`, `capability-shared`). */
export const sectionIdOf = (groupId: string): string =>
  `capability-${groupId === "shared" || groupId === "config" ? groupId : pointName(groupId)}`;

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
    const ids = typeof c === "string" ? [c] : Array.isArray(c) ? c : [];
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
 * top-level keys the fields; `provides` the manifest's points in declared order.
 */
export function capabilitySections(
  schema: JsonSchema | null | undefined,
  provides: readonly string[],
): CapabilityGroup[] {
  const points = fieldPoints(schema);
  const keys = Object.keys(points);
  const hinted = keys.some((k) => (points[k] ?? []).length > 0);
  if (!hinted) {
    if (provides.length === 1) {
      const only = provides[0] as string;
      return keys.length > 0 || hasPanel(only) ? [{ id: only, fields: keys }] : [];
    }
    return [
      ...provides.filter(hasPanel).map((id) => ({ id, fields: [] })),
      ...(keys.length > 0 ? [{ id: "config", fields: keys }] : []),
    ];
  }
  const byPoint = new Map<string, string[]>(provides.map((p) => [p, []]));
  const shared: string[] = [];
  for (const k of keys) {
    const ids = points[k] ?? [];
    const own = ids.length === 1 ? byPoint.get(ids[0] as string) : undefined;
    if (own !== undefined) own.push(k);
    else shared.push(k);
  }
  return [
    ...provides
      .map((id) => ({ id, fields: byPoint.get(id) ?? [] }))
      .filter((g) => g.fields.length > 0 || hasPanel(g.id)),
    ...(shared.length > 0 ? [{ id: "shared", fields: shared }] : []),
  ];
}

/** The points a shared field is read by (its hint), for the 共用设置 description. (english-comments-ok: zh UI label) */
export function sharedPoints(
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
