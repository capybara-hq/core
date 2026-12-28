import { normalizePermissionDeclarations } from "../permission-declarations.js";
import { UI_ICONS, UI_PAGE_FRAMES, UI_PAGE_NAVS, type UiContribution } from "../ui.js";
import { isCompactForm, parseSlotRef, uiSlot } from "../ui-slots.js";
import { isObj, UI_EMBED_PREFIX } from "./types.js";

const UI_ID_RE = /^[a-z][a-z0-9-]{0,39}$/;
const UI_TITLE_MAX = 100;

/**
 * The `surfaces` of `access: "embed"` routes against the manifest's contributions (plan task
 * 3.2c): each id must be a `kind: "embed"` contribution of this manifest. Assumes the routes passed
 * {@link validatePermissions}.
 */
export function embedSurfaceProblems(ui: unknown, permissions: unknown): string[] {
  const http = isObj(permissions) && Array.isArray(permissions.http) ? permissions.http : [];
  const embeds = new Set(
    (Array.isArray(ui) ? ui : [])
      .filter((c): c is Record<string, unknown> => isObj(c) && c.kind === "embed")
      .map((c) => c.id),
  );
  const problems: string[] = [];
  for (const route of http) {
    if (!isObj(route) || route.access !== "embed" || !Array.isArray(route.surfaces)) continue;
    for (const surface of route.surfaces) {
      if (!embeds.has(surface)) {
        problems.push(
          `permissions.http route "${String(route.method)} ${String(route.path)}" surface "${String(surface)}" is not an embed contribution of this extension`,
        );
      }
    }
  }
  return problems;
}

interface UiValidationContext {
  views: string[];
  embeds: string[];
  components: string[];
  multiListed: Set<string>;
  gets: Set<unknown>;
  seen: Map<string, UiContribution["kind"]>;
  errs: string[];
}

function validateUiPageFields(
  id: string,
  c: Record<string, unknown>,
  slotId: string | undefined,
  errs: string[],
): void {
  if (c.frame === undefined && c.nav === undefined) return;
  const onPage = slotId === "org.page" && c.kind === "component";
  for (const [k, allowed] of [
    ["frame", UI_PAGE_FRAMES],
    ["nav", UI_PAGE_NAVS],
  ] as const) {
    if (c[k] === undefined) continue;
    if (!onPage) {
      errs.push(`ui "${id}" ${k} is only allowed on a component of the org.page slot`);
    } else if (!(allowed as readonly unknown[]).includes(c[k])) {
      errs.push(`ui "${id}" ${k} must be one of ${allowed.join(", ")}`);
    }
  }
}

function validateUiKindSpecific(
  id: string,
  c: Record<string, unknown>,
  ctx: UiValidationContext,
): void {
  if (c.kind === "view") {
    if (c.path !== undefined) ctx.errs.push(`ui "${id}" path is only allowed for kind embed`);
    if (!ctx.views.includes(id) && !ctx.multiListed.has(id)) {
      ctx.errs.push(`ui "${id}" (view) must be listed in permissions.ui.views`);
    }
    return;
  }
  if (c.kind === "component") {
    if (c.path !== undefined) ctx.errs.push(`ui "${id}" is a component and cannot have a path`);
    if (!ctx.components.includes(id) && !ctx.multiListed.has(id)) {
      ctx.errs.push(`ui "${id}" is a component; list it in permissions.ui.components`);
    }
    return;
  }
  if (!ctx.embeds.includes(id) && !ctx.multiListed.has(id)) {
    ctx.errs.push(`ui "${id}" (embed) must be listed in permissions.ui.embeds`);
  }
  if (typeof c.path !== "string" || !c.path.startsWith(UI_EMBED_PREFIX)) {
    ctx.errs.push(`ui "${id}" (embed) path must start with "${UI_EMBED_PREFIX}"`);
  } else if (!ctx.gets.has(c.path)) {
    ctx.errs.push(
      `ui "${id}" embed path "${c.path}" must be declared in permissions.http as GET with access public`,
    );
  }
}

function validateUiSlotAndDisplay(
  id: string,
  c: Record<string, unknown>,
  slotRef: ReturnType<typeof parseSlotRef>,
  errs: string[],
): void {
  if (c.compact !== undefined && !isCompactForm(c.compact)) {
    errs.push(`ui "${id}" compact must be one of kept, drawer, hidden`);
  }
  if (c.icon !== undefined && !(UI_ICONS as readonly unknown[]).includes(c.icon)) {
    errs.push(`ui "${id}" icon must be one of ${UI_ICONS.join(", ")}`);
  }
  // the slot checks describe only the catalog's version: another version is left to
  // resolveUiSlots, which drops it (unsupported-version) without failing the extension
  const known = slotRef === null ? undefined : uiSlot(slotRef.id);
  const spec = known !== undefined && known.version === slotRef?.version ? known : undefined;
  if (spec === undefined) return;
  if (!spec.accepts.includes(c.kind as UiContribution["kind"])) {
    errs.push(`ui "${id}" slot ${spec.id} does not accept kind ${String(c.kind)}`);
  }
  if (spec.icon === "required" && c.icon === undefined) {
    errs.push(`ui "${id}" slot ${spec.id} needs an icon`);
  }
}

function validateUiContributionItem(c: unknown, i: number, ctx: UiValidationContext): void {
  const at = `ui[${i}]`;
  if (!isObj(c)) {
    ctx.errs.push(`${at} must be an object`);
    return;
  }
  if (typeof c.id !== "string" || !UI_ID_RE.test(c.id)) {
    ctx.errs.push(`${at}.id must match ${UI_ID_RE}`);
    return;
  }
  const id = c.id;
  const title = isObj(c.title) ? c.title : undefined;
  if (
    !title ||
    [title.zh, title.en].some((t) => typeof t !== "string" || t === "" || t.length > UI_TITLE_MAX)
  ) {
    ctx.errs.push(
      `ui "${id}" title needs non-empty zh and en of at most ${UI_TITLE_MAX} characters`,
    );
  }
  // the slot it names, when it is well formed (known to the catalog or not)
  const slotRef = typeof c.slot === "string" ? parseSlotRef(c.slot) : null;
  if (slotRef === null) {
    ctx.errs.push(`ui "${id}" slot must be a slot reference like "org.page" or "org.page@1"`);
  }
  if (c.after !== undefined && typeof c.after !== "string") {
    ctx.errs.push(`ui "${id}" after must be a string`);
  }
  if (c.kind !== "view" && c.kind !== "embed" && c.kind !== "component") {
    ctx.errs.push(`ui "${id}" kind must be view, embed or component`);
    return;
  }
  validateUiSlotAndDisplay(id, c, slotRef, ctx.errs);
  if (ctx.seen.has(id)) ctx.errs.push(`ui has duplicate id "${id}"`);
  ctx.seen.set(id, c.kind);
  validateUiPageFields(id, c, slotRef?.id, ctx.errs);
  validateUiKindSpecific(id, c, ctx);
}

/**
 * Checks the structure of the manifest's `ui` and cross-checks it with the permission manifest;
 * returns the problems (empty = valid). Only structural problems (UI slots spec §3.2, client
 * extensions spec §5.1): each contribution's id is listed in the list of its kind,
 * `permissions.ui.views` (view), `permissions.ui.embeds` (embed) or `permissions.ui.components`
 * (component), an id is in at most one of the three, and `permissions.ui` lists no id the `ui`
 * lacks; `permissions.ui.components` needs `permissions.client: true`; an embed's path starts with
 * `/ui/` and is declared in `permissions.http` as GET, a view or component has no path; exactly one
 * of `slot` (a well-formed slot reference) and `place` (a known place); for a slot the catalog
 * knows at the version named, a kind it accepts and, unless an alias, the icon it requires. An
 * unknown slot id or version is not a problem here: `resolveUiSlots` drops that contribution and
 * the rest of the extension loads.
 * Assumes `permissions` passed {@link validatePermissions}.
 */
export function validateUiContributions(ui: unknown, permissions: unknown): string[] {
  const normalized = normalizePermissionDeclarations(permissions).permissions;
  const perms = isObj(normalized) ? normalized : {};
  const pui = isObj(perms.ui) ? perms.ui : {};
  const listed = (k: "views" | "embeds" | "components"): string[] =>
    Array.isArray(pui[k])
      ? (pui[k] as unknown[]).filter((x): x is string => typeof x === "string")
      : [];
  const views = listed("views");
  const embeds = listed("embeds");
  const components = listed("components");
  // an id in more than one list is reported once, not again as a mismatch of each list
  const multiListed = new Set<string>();
  for (const id of new Set([...views, ...embeds, ...components])) {
    if ([views, embeds, components].filter((l) => l.includes(id)).length > 1) multiListed.add(id);
  }
  const gets = new Set(
    (Array.isArray(perms.http) ? perms.http : [])
      .filter(
        (r): r is Record<string, unknown> =>
          isObj(r) && r.method === "GET" && r.access === "public",
      )
      .map((r) => r.path),
  );
  const errs: string[] = [];
  for (const id of multiListed) {
    errs.push(
      `ui "${id}" is listed in more than one of permissions.ui.views / embeds / components`,
    );
  }
  if (components.length > 0 && perms.client !== true) {
    errs.push("permissions.ui.components needs permissions.client: true");
  }
  const contributions: unknown[] = [];
  if (ui !== undefined) {
    if (!Array.isArray(ui)) errs.push("ui must be an array");
    else contributions.push(...ui);
  }
  const seen = new Map<string, UiContribution["kind"]>();
  const ctx: UiValidationContext = { views, embeds, components, multiListed, gets, seen, errs };
  contributions.forEach((c, i) => {
    validateUiContributionItem(c, i, ctx);
  });
  for (const [k, kind, ids] of [
    ["views", "view", views],
    ["embeds", "embed", embeds],
  ] as const) {
    for (const id of ids) {
      if (seen.get(id) !== kind && !multiListed.has(id)) {
        errs.push(`permissions.ui.${k} entry "${id}" has no matching ${kind} contribution in ui`);
      }
    }
  }
  for (const id of components) {
    if (seen.get(id) !== "component" && !multiListed.has(id)) {
      errs.push(`permissions.ui.components lists "${id}", which is not a component contribution`);
    }
  }
  return errs;
}
