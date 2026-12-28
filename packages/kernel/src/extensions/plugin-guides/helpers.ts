import {
  type PluginSetupGuide,
  renderSetupGuide,
  SETUP_GUIDE_PLACE_INFO,
  SETUP_GUIDE_PLACES,
  type SetupGuideAudience,
  type SetupGuidePlace,
  setupGuideDocPath,
  setupGuideDocProblem,
  setupGuideHash,
} from "@capybara-hq/plugin-sdk";
import { readCatalogDisplayFiles } from "../../catalog/catalog-content.js";
import { readDisplayFiles } from "../../catalog/catalog-files.js";
import { orgSees } from "../../catalog/org-intent.js";
import { ApiError } from "../../errors.js";
import type { KernelDb } from "../../infra/database/kernel-db.js";
import { type OrgRole, roleAtLeast } from "../../orgs/roles.js";
import type { PlaceResolution } from "../guide-places.js";
import type { GuideQuery, ItemRow, RenderedSetupGuide, VersionFile } from "./types.js";

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const GUIDE_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const GUIDE_KEYS = new Set(["id", "place", "templates", "capability"]);
/** An extension point id, as the SDK's `setupGuides[].capability` takes it. */
const POINT_ID_RE = /^[a-z][a-z0-9-]*@\d+$/;

export const itemNotFound = () => new ApiError("catalog.item_not_found", "Catalog item not found");
export const guideNotFound = () =>
  new ApiError("catalog.guide_not_found", "The plugin has no such setup guide");
const invalidQuery = (path: string, message: string) =>
  new ApiError("validation_failed", "Request validation failed", [{ path, message }]);

/** The live items (with their latest version) by name or id. */
export function latestItems(
  db: KernelDb,
  by: "name" | "id",
  keys: string[],
  org?: { orgId: string; role: OrgRole },
) {
  const query = db
    .selectFrom("catalog_items as i")
    .innerJoin("catalog_item_versions as v", (j) =>
      j.onRef("v.item_id", "=", "i.id").onRef("v.version", "=", "i.latest_version"),
    )
    .select(["i.id", "i.name", "i.latest_version", "v.manifest", "v.files"])
    .where(by === "name" ? "i.name" : "i.id", "in", [...new Set(keys)])
    .where("i.deleted_at", "is", null);
  return (
    org === undefined
      ? query
      : query.where(
          "i.id",
          "in",
          orgSees(db.db, org.orgId, roleAtLeast(org.role, "admin")).select("item.id"),
        )
  ).execute();
}

/** Whether a stored `setupGuides` entry is a v2 one (the SDK's strict shape). */
function isV2Guide(g: unknown): g is PluginSetupGuide {
  if (typeof g !== "object" || g === null || Array.isArray(g)) return false;
  const o = g as Record<string, unknown>;
  return (
    Object.keys(o).every((k) => GUIDE_KEYS.has(k)) &&
    typeof o.id === "string" &&
    GUIDE_ID_RE.test(o.id) &&
    (SETUP_GUIDE_PLACES as readonly unknown[]).includes(o.place) &&
    (o.templates === undefined ||
      (Array.isArray(o.templates) &&
        o.templates.every((t) => typeof t === "string" && GUIDE_ID_RE.test(t)))) &&
    (o.capability === undefined ||
      (typeof o.capability === "string" && POINT_ID_RE.test(o.capability)))
  );
}

/**
 * A version's v2 guides and the entries skipped: a version imported before setup guides v2 keeps
 * v1-shaped entries, which render no guide (spec §15; not a compatibility layer).
 */
export function guidesOf(manifest: unknown): { guides: PluginSetupGuide[]; skipped: number } {
  const raw = (manifest as { setupGuides?: unknown }).setupGuides;
  if (!Array.isArray(raw)) return { guides: [], skipped: 0 };
  const guides = raw.filter(isV2Guide);
  return { guides, skipped: raw.length - guides.length };
}

/** The audience shown by default: admin, else the place's first (a device-connection guide is for members). */
export const defaultAudience = (place: SetupGuidePlace): SetupGuideAudience => {
  const { audiences } = SETUP_GUIDE_PLACE_INFO[place];
  return audiences.includes("admin") ? "admin" : (audiences[0] ?? "admin");
};

/** A plugin's guide for a place (and template): the manifest allows at most one. */
export const guideFor = (manifest: unknown, place: SetupGuidePlace, templateId?: string) =>
  guidesOf(manifest).guides.find(
    (g) =>
      g.place === place && (templateId === undefined || (g.templates ?? []).includes(templateId)),
  );

/**
 * A connector template's guide in a version's manifest (v2 entries only), for callers that already
 * hold the manifest (the org catalog detail).
 */
export const templateGuideOf = (manifest: unknown, templateId: string) =>
  guideFor(manifest, "connector-template", templateId);

/** The stored file of a guide document, or undefined when the version has none. */
export const docMeta = (row: { files: unknown }, id: string, locale: "en" | "zh") => {
  const path = setupGuideDocPath(id, locale);
  return (row.files as VersionFile[]).find((f) => f.path === path);
};

/** The admin drift hash of a guide for a mode. */
export function guideHashOf(
  enSource: string,
  guide: PluginSetupGuide,
  mode: string | null,
): string {
  return setupGuideHash(enSource, {
    place: guide.place,
    guideId: guide.id,
    mode,
    audience: "admin",
  });
}

/** The English documents of guides, by `<itemId>/<guideId>` (one PG read); absent when not stored. */
export async function readEnglishSources(
  db: KernelDb,
  pairs: { row: ItemRow; guide: PluginSetupGuide }[],
): Promise<Map<string, string>> {
  const metas = pairs.flatMap(({ row, guide }) => {
    const meta = docMeta(row, guide.id, "en");
    return meta === undefined ? [] : [{ key: `${row.id}/${guide.id}`, meta }];
  });
  const out = new Map<string, string>();
  if (metas.length === 0) return out;
  const files = await readCatalogDisplayFiles(
    db,
    metas.map((m) => m.meta),
  );
  metas.forEach((m, i) => {
    const data = files[i]?.data;
    if (data !== undefined && setupGuideDocProblem(m.meta.path, data) === undefined) {
      out.set(m.key, new TextDecoder().decode(data));
    }
  });
  return out;
}

/** The admin drift hash of a guide in a version (no mode), or undefined when not stored. */
export async function readStoredHash(
  db: KernelDb,
  row: { manifest: unknown; files: unknown },
  guide: PluginSetupGuide,
): Promise<string | undefined> {
  const meta = docMeta(row, guide.id, "en");
  if (meta === undefined) return undefined;
  const data = (await readDisplayFiles(db, [meta])).get(meta.path)?.data;
  if (data === undefined || setupGuideDocProblem(meta.path, data) !== undefined) return undefined;
  return guideHashOf(new TextDecoder().decode(data), guide, null);
}

/** Reads and checks a guide's stored documents (one PG read). */
export async function readGuideDocuments(
  db: KernelDb,
  row: ItemRow,
  guide: PluginSetupGuide,
  locale: "en" | "zh",
): Promise<{ source: string; enSource: string; locale: "en" | "zh" }> {
  const en = docMeta(row, guide.id, "en");
  // stored at import with the version; a missing one means tampered or lost storage
  if (en === undefined) {
    throw new ApiError(
      "internal",
      `Setup guide document ${setupGuideDocPath(guide.id, "en")} is not stored`,
    );
  }
  const zh = locale === "zh" ? docMeta(row, guide.id, "zh") : undefined;
  const files = await readCatalogDisplayFiles(db, zh === undefined ? [en] : [en, zh]);
  const text = (f: (typeof files)[number] | undefined, path: string) => {
    const problem = setupGuideDocProblem(path, f?.data);
    if (problem !== undefined) {
      throw new ApiError("internal", `Stored setup guide document is invalid: ${problem}`);
    }
    return new TextDecoder().decode(f?.data);
  };
  const enSource = text(files[0], en.path);
  if (zh === undefined) return { source: enSource, enSource, locale: "en" };
  return { source: text(files[1], zh.path), enSource, locale: "zh" };
}

/** The audience asked for, after checking `mode` and `audience` against the place. */
export function checkGuideQuery(guide: PluginSetupGuide, q: GuideQuery): SetupGuideAudience {
  const info = SETUP_GUIDE_PLACE_INFO[guide.place];
  const audience = q.audience ?? defaultAudience(guide.place);
  if (!info.audiences.includes(audience)) {
    throw invalidQuery(
      "audience",
      `audience must be one of ${info.audiences.join(", ")} for a ${guide.place} guide`,
    );
  }
  if (q.mode !== undefined && !info.modes.includes(q.mode)) {
    throw invalidQuery(
      "mode",
      info.modes.length === 0
        ? `a ${guide.place} guide has no modes`
        : `mode must be one of ${info.modes.join(", ")}`,
    );
  }
  return audience;
}

/** The rendered guide: the mode picked, the document rendered, the hash and the reasons. */
export function renderGuideDoc(
  row: ItemRow,
  guide: PluginSetupGuide,
  docs: { source: string; enSource: string; locale: "en" | "zh" },
  resolution: PlaceResolution,
  o: { mode: string | undefined; audience: SetupGuideAudience },
): RenderedSetupGuide {
  const info = SETUP_GUIDE_PLACE_INFO[guide.place];
  // the asked mode, else the target's stored one, else the place's first (spec §8)
  const mode =
    info.modes.length === 0 ? null : (o.mode ?? resolution.storedMode ?? info.modes[0] ?? null);
  const doc = renderSetupGuide(docs.source, {
    place: guide.place,
    mode,
    audience: o.audience,
    values: { ...resolution.values, mode },
  });
  return {
    itemId: row.id,
    plugin: row.name,
    version: row.latest_version,
    id: guide.id,
    place: guide.place,
    template: resolution.template,
    templates: guide.templates ?? [],
    capability: guide.place === "extension-deployment" ? (guide.capability ?? null) : null,
    locale: docs.locale,
    title: doc.title,
    modes: doc.modes,
    mode,
    audiences: doc.audiences,
    audience: o.audience,
    blocks: doc.blocks,
    checks: doc.checks,
    // `mode` without a value (a place without modes) has no reason anyone can act on
    unresolved: doc.unresolved.flatMap((name) => {
      const reason = resolution.reasons[name];
      return reason === undefined ? [] : [{ name, reason }];
    }),
    hash: setupGuideHash(docs.enSource, {
      place: guide.place,
      guideId: guide.id,
      mode,
      audience: o.audience,
    }),
    target: resolution.target,
  };
}
