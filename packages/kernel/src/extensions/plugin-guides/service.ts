import type { PluginSetupGuide, SetupGuidePlace } from "@capybara-hq/plugin-sdk";
import { Inject, Injectable } from "@nestjs/common";
import { sql } from "kysely";
import { ApiError } from "../../errors.js";
import { KernelConfigService } from "../../infra/config/kernel-config.service.js";
import { KernelDb } from "../../infra/database/kernel-db.js";
import { KERNEL_LOGGER } from "../../infra/tokens.js";
import type { KernelLogger } from "../../log.js";
import { can, type OrgRole } from "../../orgs/roles.js";
import { type GuideTargetQuery, PLACE_ACTIONS, resolvePlace } from "../guide-places.js";
import {
  checkGuideQuery,
  defaultAudience,
  guideFor,
  guideHashOf,
  guideNotFound,
  guidesOf,
  itemNotFound,
  latestItems,
  readEnglishSources,
  readGuideDocuments,
  readStoredHash,
  renderGuideDoc,
  UUID_RE,
} from "./helpers.js";
import type {
  ConnectionGuideState,
  GuideAck,
  GuideQuery,
  ItemRow,
  RenderedSetupGuide,
  SetupGuideRef,
  TemplateGuideChange,
  TemplateGuideRef,
  VersionFile,
} from "./types.js";

/**
 * Plugin setup guides v2 (spec `2026-11-09-setup-guides-v2-design.md`): resolves an extension's
 * catalog item (the item of the same name, its latest version), renders a guide document for a
 * place, audience, mode and target with the place's safe variables (`guide-places.ts`; never a
 * secret), and computes the drift hashes targets record to tell when an upgrade changed their
 * setup. Org reads follow the catalog icon's visibility (`orgSees`), the platform
 * preview any live item. Stateless: everything comes from PG (version rows, target rows, the
 * documents in `catalog_files`).
 */
@Injectable()
export class PluginGuides {
  constructor(
    @Inject(KernelDb) private readonly db: KernelDb,
    @Inject(KernelConfigService) private readonly config: Pick<KernelConfigService, "get">,
    @Inject(KERNEL_LOGGER) private readonly log: Pick<KernelLogger, "warn">,
  ) {}

  private latest(by: "name" | "id", keys: string[], org?: { orgId: string; role: OrgRole }) {
    return latestItems(this.db, by, keys, org);
  }

  /**
   * The ack of a plugin's current guide for a place (and template) and mode, admin audience:
   * recorded on a target when it is created or switches mode. Null when the plugin has no catalog
   * item, no such guide or no stored document. Without `org` kernel-internal (no org visibility:
   * the target belongs to the plugin either way); with `org` (a person acking the guide) null
   * also when the org's catalog does not show the item, the guide read's rule.
   */
  async currentAck(
    plugin: string,
    place: SetupGuidePlace,
    o: { mode: string | null; templateId?: string; org?: { orgId: string; role: OrgRole } },
  ): Promise<GuideAck | null> {
    const [row] = await this.latest("name", [plugin], o.org);
    const guide = row && guideFor(row.manifest, place, o.templateId);
    if (!row || !guide) return null;
    const en = (await readEnglishSources(this.db, [{ row, guide }])).get(`${row.id}/${guide.id}`);
    if (en === undefined) return null;
    return {
      guideId: guide.id,
      version: row.latest_version,
      hash: guideHashOf(en, guide, o.mode),
      mode: o.mode,
    };
  }

  /**
   * Whether an ack is behind the plugin's current guide (spec §11): the same guide whose hash for
   * the ack's mode changed. False without an ack, a catalog item or the guide. Kernel-internal: no
   * org visibility.
   */
  async ackDrifted(
    plugin: string,
    place: SetupGuidePlace,
    ack: GuideAck | null,
    o: { templateId?: string } = {},
  ): Promise<boolean> {
    if (ack === null) return false;
    const current = await this.currentAck(plugin, place, {
      mode: ack.mode,
      ...(o.templateId !== undefined && { templateId: o.templateId }),
    });
    return current !== null && current.guideId === ack.guideId && current.hash !== ack.hash;
  }

  /**
   * The ack of a connector template's current guide (admin audience, no mode): recorded on a
   * connector when it is created from the template. Null when the item has no guide for the
   * template or no stored document. Without `org` kernel-internal (no org visibility: the caller is
   * creating or reading the org's own connector of that template); with `org` (a person acking the
   * guide) null also when the org's catalog does not show the item.
   */
  async templateAck(
    itemId: string,
    templateId: string,
    org?: { orgId: string; role: OrgRole },
  ): Promise<GuideAck | null> {
    if (!UUID_RE.test(itemId)) return null;
    const [row] = await this.latest("id", [itemId], org);
    const guide = row && guideFor(row.manifest, "connector-template", templateId);
    if (!row || !guide) return null;
    const en = (await readEnglishSources(this.db, [{ row, guide }])).get(`${row.id}/${guide.id}`);
    if (en === undefined) return null;
    return {
      guideId: guide.id,
      version: row.latest_version,
      hash: guideHashOf(en, guide, null),
      mode: null,
    };
  }

  /**
   * `<itemId>/<templateId>` -> the template's guide in the item's latest version, for the template
   * entries of the catalog detail and the components list; templates without one are absent.
   * Kernel-internal: callers list only items and templates the org already sees.
   */
  async templateGuides(
    pairs: { itemId: string; templateId: string }[],
  ): Promise<Map<string, TemplateGuideRef>> {
    const out = new Map<string, TemplateGuideRef>();
    const ids = [...new Set(pairs.map((p) => p.itemId))].filter((id) => UUID_RE.test(id));
    if (ids.length === 0) return out;
    const rows = new Map((await this.latest("id", ids)).map((r) => [r.id, r]));
    for (const p of pairs) {
      const row = rows.get(p.itemId);
      const guide = row && guideFor(row.manifest, "connector-template", p.templateId);
      if (guide) out.set(`${p.itemId}/${p.templateId}`, { itemId: p.itemId, guideId: guide.id });
    }
    return out;
  }

  /**
   * The guide fields of connectors (spec §9.3, §11): a connector made from a template
   * (`itemId` / `templateId` of its platform template) whose item the org's catalog shows gets the
   * template's guide; drift = an ack of the same guide whose admin hash changed. Custom connectors
   * (no template) get nulls. One query each for items and documents.
   */
  async connectorStates(
    connectors: {
      id: string;
      itemId: string | null;
      templateId: string | null;
      guideAck: GuideAck | null;
    }[],
    org: { orgId: string; role: OrgRole },
  ): Promise<Map<string, ConnectionGuideState>> {
    const out = new Map<string, ConnectionGuideState>();
    const none: ConnectionGuideState = { setupGuide: null, guideDrift: null };
    const ids = [
      ...new Set(
        connectors.flatMap((c) => (c.itemId !== null && c.templateId !== null ? [c.itemId] : [])),
      ),
    ].filter((id) => UUID_RE.test(id));
    const rows = ids.length === 0 ? [] : await this.latest("id", ids, org);
    const byId = new Map(rows.map((r) => [r.id, r]));
    const guideOf = (c: (typeof connectors)[number]) => {
      const row = c.itemId === null ? undefined : byId.get(c.itemId);
      const guide =
        row && c.templateId !== null
          ? guideFor(row.manifest, "connector-template", c.templateId)
          : undefined;
      return row && guide ? { row, guide } : undefined;
    };
    // documents only for the guides an ack is compared with
    const compared = new Map<string, { row: ItemRow; guide: PluginSetupGuide }>();
    for (const c of connectors) {
      const g = guideOf(c);
      if (g && c.guideAck !== null && c.guideAck.guideId === g.guide.id) {
        compared.set(`${g.row.id}/${g.guide.id}`, g);
      }
    }
    const sources = await readEnglishSources(this.db, [...compared.values()]);
    for (const c of connectors) {
      const g = guideOf(c);
      if (!g) {
        out.set(c.id, none);
        continue;
      }
      const ack = c.guideAck;
      const en = sources.get(`${g.row.id}/${g.guide.id}`);
      const drifted =
        en !== undefined &&
        ack !== null &&
        ack.guideId === g.guide.id &&
        guideHashOf(en, g.guide, null) !== ack.hash;
      out.set(c.id, {
        setupGuide: { itemId: g.row.id, guideId: g.guide.id, version: g.row.latest_version },
        guideDrift:
          drifted && ack !== null ? { from: ack.version, to: g.row.latest_version } : null,
      });
    }
    return out;
  }

  /**
   * The connector template guides an update of an item changes (the platform update preview,
   * {@link TemplateGuideChange}): per template guide of the target whose admin hash differs from
   * the platform's current version's (a guide new in the target counts only when connectors hold
   * an ack of it). Documents a version does not store are skipped. Kernel-internal (the super
   * admin's or the owner's preview).
   */
  async templateGuideChanges(
    itemId: string,
    from: string | null,
    to: { version: string; manifest: unknown; files: VersionFile[] },
  ): Promise<TemplateGuideChange[]> {
    const targets = guidesOf(to.manifest).guides.flatMap((g) =>
      g.place === "connector-template"
        ? (g.templates ?? []).map((templateId) => ({ guide: g, templateId }))
        : [],
    );
    if (targets.length === 0) return [];
    const fromRow =
      from === null
        ? undefined
        : await this.db
            .selectFrom("catalog_item_versions")
            .select(["manifest", "files"])
            .where("item_id", "=", itemId)
            .where("version", "=", from)
            .executeTakeFirst();
    const out: TemplateGuideChange[] = [];
    for (const { guide, templateId } of targets) {
      const toHash = await readStoredHash(this.db, to, guide);
      if (toHash === undefined) continue;
      const before = fromRow && guideFor(fromRow.manifest, "connector-template", templateId);
      const fromHash =
        fromRow && before?.id === guide.id
          ? await readStoredHash(this.db, fromRow, before)
          : undefined;
      if (fromHash === toHash) continue;
      const counted = await this.db
        .selectFrom("connectors as c")
        .innerJoin("platform_connector_templates as t", "t.id", "c.platform_template_id")
        .innerJoin("orgs as o", "o.id", "c.org_id")
        .select((eb) => eb.fn.count<string>("c.org_id").distinct().as("orgs"))
        .where("t.catalog_item_id", "=", itemId)
        .where("t.template_id", "=", templateId)
        .where("c.deleted_at", "is", null)
        .where("o.deleted_at", "is", null)
        .where(sql<boolean>`c.guide_ack->>'guideId' = ${guide.id}`)
        .where(sql<boolean>`c.guide_ack->>'hash' <> ${toHash}`)
        .executeTakeFirst();
      const orgs = Number(counted?.orgs ?? 0);
      if (fromHash === undefined && orgs === 0) continue;
      out.push({ templateId, guideId: guide.id, from, to: to.version, orgs });
    }
    return out;
  }

  /**
   * Plugin name -> its channel-connection guide, for plugins whose item the org's catalog shows
   * (`GET channels/schema/:plugin` and the connection pages); others are absent.
   */
  async channelGuides(
    names: string[],
    org: { orgId: string; role: OrgRole },
  ): Promise<Map<string, SetupGuideRef & { guide: PluginSetupGuide; row: ItemRow }>> {
    return this.guidesByPlace("channel-connection", names, org);
  }

  /**
   * Plugin name -> its device-connection guide ref, for device provider plugins whose item the
   * org's catalog shows (`GET /devices`); others are absent.
   */
  async deviceGuides(
    names: string[],
    org: { orgId: string; role: OrgRole },
  ): Promise<Map<string, SetupGuideRef>> {
    const out = new Map<string, SetupGuideRef>();
    for (const [name, { itemId, guideId, version }] of await this.guidesByPlace(
      "device-connection",
      names,
      org,
    )) {
      out.set(name, { itemId, guideId, version });
    }
    return out;
  }

  /** Plugin name -> its guide of a place, for plugins whose item the org's catalog shows. */
  private async guidesByPlace(
    place: SetupGuidePlace,
    names: string[],
    org: { orgId: string; role: OrgRole },
  ): Promise<Map<string, SetupGuideRef & { guide: PluginSetupGuide; row: ItemRow }>> {
    const out = new Map<string, SetupGuideRef & { guide: PluginSetupGuide; row: ItemRow }>();
    if (names.length === 0) return out;
    for (const r of await this.latest("name", names, org)) {
      const guide = guideFor(r.manifest, place);
      if (guide === undefined) continue;
      out.set(r.name, {
        itemId: r.id,
        guideId: guide.id,
        version: r.latest_version,
        guide,
        row: r,
      });
    }
    return out;
  }

  /** The guide fields of channel connections (one query each for guides and documents; spec §11). */
  async connectionStates(
    connections: { id: string; plugin: string; guideAck: GuideAck | null }[],
    org: { orgId: string; role: OrgRole },
  ): Promise<Map<string, ConnectionGuideState>> {
    const guides = await this.channelGuides(
      connections.map((c) => c.plugin),
      org,
    );
    // documents only for the guides an ack is compared with
    const compared = [
      ...new Set(
        connections
          .filter(
            (c) => c.guideAck !== null && guides.get(c.plugin)?.guideId === c.guideAck.guideId,
          )
          .map((c) => c.plugin),
      ),
    ].map((p) => guides.get(p) as SetupGuideRef & { guide: PluginSetupGuide; row: ItemRow });
    const sources = await readEnglishSources(this.db, compared);
    const out = new Map<string, ConnectionGuideState>();
    for (const c of connections) {
      const g = guides.get(c.plugin);
      const ack = c.guideAck;
      const en = g && sources.get(`${g.itemId}/${g.guideId}`);
      const drifted =
        g !== undefined &&
        en !== undefined &&
        ack !== null &&
        ack.guideId === g.guideId &&
        guideHashOf(en, g.guide, ack.mode) !== ack.hash;
      out.set(c.id, {
        setupGuide: g ? { itemId: g.itemId, guideId: g.guideId, version: g.version } : null,
        guideDrift: drifted ? { from: ack.version, to: g.version } : null,
      });
    }
    return out;
  }

  /**
   * The documents of a guide of an item's latest version (no visibility check: callers check it):
   * the source in `locale` (falling back to English), the English source (hashes, check lookup) and
   * the locale actually read. 404 `catalog.item_not_found` / `catalog.guide_not_found`.
   */
  async loadDocument(
    itemId: string,
    guideId: string,
    locale: "en" | "zh",
  ): Promise<{
    row: ItemRow;
    guide: PluginSetupGuide;
    source: string;
    enSource: string;
    locale: "en" | "zh";
  }> {
    if (!UUID_RE.test(itemId)) throw itemNotFound();
    const [row] = await this.latest("id", [itemId]);
    if (!row) throw itemNotFound();
    const guide = guidesOf(row.manifest).guides.find((g) => g.id === guideId);
    if (!guide) throw guideNotFound();
    return { row, guide, ...(await readGuideDocuments(this.db, row, guide, locale)) };
  }

  /** Logs the stored guide entries a version skips (once per render). */
  private warnSkipped(row: ItemRow): void {
    const { skipped } = guidesOf(row.manifest);
    if (skipped > 0) {
      this.log.warn("setup guide entries skipped: not in the v2 format (update the plugin)", {
        plugin: row.name,
        version: row.latest_version,
        skipped,
      });
    }
  }

  /**
   * Renders a guide for an org (`GET /orgs/:orgId/catalog/:itemId/guides/:guideId`): the item must
   * be one the org's catalog shows (else `catalog.item_not_found`), the guide one its latest
   * version has (else `catalog.guide_not_found`), `mode` and `audience` the place's (else
   * `validation_failed`), and the caller must hold the place and audience's action
   * ({@link PLACE_ACTIONS}, else `forbidden`). The target parameters are the place's
   * (`guide-places.ts`): a target must be a live object of the org on the plugin, else 404.
   */
  async render(
    org: { orgId: string; role: OrgRole },
    itemId: string,
    guideId: string,
    q: GuideQuery,
  ): Promise<RenderedSetupGuide> {
    if (!UUID_RE.test(itemId)) throw itemNotFound();
    const [row] = await this.latest("id", [itemId], org);
    if (!row) throw itemNotFound();
    this.warnSkipped(row);
    const guide = guidesOf(row.manifest).guides.find((g) => g.id === guideId);
    if (!guide) throw guideNotFound();
    const audience = checkGuideQuery(guide, q);
    const action = PLACE_ACTIONS[guide.place][audience];
    if (action === undefined || !can(org.role, action)) {
      throw new ApiError("forbidden", "Insufficient organization role");
    }
    const docs = await readGuideDocuments(this.db, row, guide, q.locale ?? "en");
    const orgRow = await this.db
      .selectFrom("orgs")
      .select("name")
      .where("id", "=", org.orgId)
      .executeTakeFirst();
    const resolution = await resolvePlace({
      db: this.db,
      config: this.config.get(),
      item: { id: row.id, name: row.name, version: row.latest_version },
      guide,
      locale: docs.locale,
      org: { orgId: org.orgId, name: orgRow?.name ?? "" },
      query: {
        connectionId: q.connectionId,
        name: q.name,
        connectorId: q.connectorId,
        templateId: q.templateId,
      },
    });
    return renderGuideDoc(row, guide, docs, resolution, { mode: q.mode, audience });
  }

  /**
   * Renders a guide for the platform (the super admin's preview, `GET /admin/catalog/:itemId/guides/
   * :guideId`): any live item, the admin audience, no org (`orgName` unresolved) and no target;
   * `templateId` picks the template a guide covering several is shown for.
   */
  async renderForPlatform(
    itemId: string,
    guideId: string,
    q: { locale?: "en" | "zh" | undefined; templateId?: string | undefined },
  ): Promise<RenderedSetupGuide> {
    if (!UUID_RE.test(itemId)) throw itemNotFound();
    const [row] = await this.latest("id", [itemId]);
    if (!row) throw itemNotFound();
    this.warnSkipped(row);
    const guide = guidesOf(row.manifest).guides.find((g) => g.id === guideId);
    if (!guide) throw guideNotFound();
    return this.renderPlatformDoc(row, guide, q.locale ?? "en", { templateId: q.templateId });
  }

  /**
   * The `extension-deployment` guides of an extension, rendered for the platform (the super
   * admin's extension page, `GET /admin/extensions/:name/guides`): the guides of that place in the
   * latest version of the catalog item of the same name, admin audience, no org and no target.
   * None when the extension has no catalog item; a guide that cannot be rendered is left out and
   * logged.
   */
  async deploymentGuides(
    plugin: string,
    q: { locale?: "en" | "zh" | undefined },
  ): Promise<RenderedSetupGuide[]> {
    const [row] = await this.latest("name", [plugin]);
    if (!row) return [];
    this.warnSkipped(row);
    const out: RenderedSetupGuide[] = [];
    for (const guide of guidesOf(row.manifest).guides) {
      if (guide.place !== "extension-deployment") continue;
      try {
        out.push(await this.renderPlatformDoc(row, guide, q.locale ?? "en"));
      } catch (err) {
        if (!(err instanceof ApiError)) throw err;
        this.log.warn("setup guide left out of the list", {
          plugin,
          guideId: guide.id,
          code: err.code,
        });
      }
    }
    return out;
  }

  /**
   * One `extension-deployment` guide of an extension rendered for the platform (the deployment
   * checks' guide). 404 `catalog.guide_not_found` when the extension's catalog item has no guide
   * of that place with that id.
   */
  async renderForDeployment(
    plugin: string,
    guideId: string,
    q: { locale?: "en" | "zh" | undefined },
  ): Promise<RenderedSetupGuide> {
    const [row] = await this.latest("name", [plugin]);
    const guide =
      row &&
      guidesOf(row.manifest).guides.find(
        (g) => g.id === guideId && g.place === "extension-deployment",
      );
    if (!row || !guide) throw guideNotFound();
    return this.renderPlatformDoc(row, guide, q.locale ?? "en");
  }

  /** A guide rendered without an org: the place's default audience, no target, `orgName` unresolved. */
  private async renderPlatformDoc(
    row: ItemRow,
    guide: PluginSetupGuide,
    locale: "en" | "zh",
    query: GuideTargetQuery = {},
  ): Promise<RenderedSetupGuide> {
    const docs = await readGuideDocuments(this.db, row, guide, locale);
    const resolution = await resolvePlace({
      db: this.db,
      config: this.config.get(),
      item: { id: row.id, name: row.name, version: row.latest_version },
      guide,
      locale: docs.locale,
      org: null,
      query,
    });
    return renderGuideDoc(row, guide, docs, resolution, {
      mode: undefined,
      audience: defaultAudience(guide.place),
    });
  }
}
