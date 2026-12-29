import { PLUGIN_ICON_KEY_RE, type PluginManifest } from "@capybara-hq/plugin-sdk";
import { Inject, Injectable, Module } from "@nestjs/common";
import { sql } from "kysely";
import {
  type CatalogIcon,
  readCatalogDisplayFiles,
  readCatalogIcon,
} from "../catalog/catalog-content.js";
import { visibleCatalogRows } from "../catalog/org-intent.js";
import { iconProblem } from "../catalog/plugin-package.js";
import { type TemplateDescription, templateDescription } from "../catalog/template-description.js";
import { ApiError } from "../errors.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { can, type OrgRole, roleAtLeast } from "../orgs/roles.js";
import { packagePath } from "../packages/tgz.js";
import { UUID_RE } from "../ui/registry.js";

/** Who reads the icons: the super admin (admin routes) or one org (its routes, its visibility). */
export type PluginIconScope = { kind: "admin" } | { kind: "org"; orgId: string; isAdmin: boolean };

/** The icon scope of an org route's caller (its org and role). */
export const orgIconScope = (org: {
  orgId: string;
  role: OrgRole;
}): Extract<PluginIconScope, { kind: "org" }> => ({
  kind: "org",
  orgId: org.orgId,
  isAdmin: roleAtLeast(org.role, "admin"),
});

export type NamedIcon = { light: string; dark?: string };

const enc = encodeURIComponent;

// P3-52. Migration 0206 also marks previously rejected versions as unapplied.
// The item visibility gate still applies independently of this version check.
function visibleIconVersion(scope: PluginIconScope) {
  return scope.kind === "admin"
    ? sql<boolean>`true`
    : sql<boolean>`(i.owner_org_id = ${scope.orgId} or v.applied_at is not null)`;
}

/** What a connector or connector template shows an icon for: its platform template and plugin. */
export interface IconRef {
  templateId: string | null;
  itemId: string | null;
}

/** Where a shown icon comes from: a template's own icon or a catalog item's (plugin) icon. */
type IconSource = { kind: "template" | "item"; id: string; version: string };

/**
 * Plugin icons for the things a plugin brings (channels, extensions, model providers; maintainer
 * decision 2026-11-08): extension name -> the URL of its plugin's icon, the catalog item of the
 * same name (one live item per name). A name is present only when the item's latest version has
 * an icon and the reader may load it: the admin scope gets `GET /api/v1/admin/catalog/items/:id/icon`
 * for every live item; an org gets `GET /api/v1/orgs/:orgId/catalog/:itemId/icon` only for items
 * its catalog shows (members never see disabled items, a `named` item only for its listed orgs or
 * as requestable, an org-owned item only for its owner or through the share gate, an upload
 * waiting for confirmation only for its owner). The URL carries the version, so a new icon is not
 * hidden by the browser cache. Stateless; one query for platform reads and a batched visibility projection for org reads.
 */
@Injectable()
export class PluginIcons {
  constructor(@Inject(KernelDb) private readonly db: KernelDb) {}

  /** Extension (plugin) name -> its icon's URL; names without one are absent. */
  async many(names: string[], scope: PluginIconScope): Promise<Map<string, string>> {
    const icons = await this.resolve("name", names, scope);
    return new Map(icons.map((i) => [i.name, i.url]));
  }

  /**
   * Extension (plugin) name -> the id of its catalog item, only for names whose item has an icon the
   * org's catalog shows (the icon is `GET /api/v1/orgs/:orgId/catalog/:itemId/icon`).
   */
  async itemIdsWithIcon(
    names: string[],
    scope: Extract<PluginIconScope, { kind: "org" }>,
  ): Promise<Map<string, string>> {
    const icons = await this.resolve("name", names, scope);
    return new Map(icons.map((i) => [i.name, i.id]));
  }

  /** Catalog item id -> its icon's URL (a list of items); items without one are absent. */
  async ofItems(ids: string[], scope: PluginIconScope): Promise<Map<string, string>> {
    const icons = await this.resolve("id", ids, scope);
    return new Map(icons.map((i) => [i.id, i.url]));
  }

  /**
   * Platform connector template id -> the URL of the template's own icon (`ConnectorTemplateFile.
   * icon`, stored as a catalog display file of the template's current version); templates without
   * one, or that the reader may not see, are absent. The admin scope gets
   * `GET /api/v1/admin/catalog/connector-templates/:templateId/icon` for every live template; an org
   * gets `GET /api/v1/orgs/:orgId/connector-templates/:templateId/icon` only when its catalog shows
   * the template's plugin (the gate of the plugin icon) and the template passes the share gate.
   * The URL carries the template's version (the platform's one version of it).
   */
  async ofTemplates(ids: string[], scope: PluginIconScope): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    for (const [id, version] of await this.templateIconVersions(ids, scope)) {
      out.set(id, this.sourceUrl({ kind: "template", id, version }, scope));
    }
    return out;
  }

  /**
   * The icon of each connector template shown (in the order given): its own icon
   * ({@link ofTemplates}), else its plugin's ({@link ofItems}), else null. One lookup each for all
   * rows.
   */
  async ofTemplatesOrItems(refs: IconRef[], scope: PluginIconScope): Promise<(string | null)[]> {
    return (await this.sources(refs, scope)).map((s) => (s ? this.sourceUrl(s, scope) : null));
  }

  /**
   * The icon of each connector template of a catalog item, by template file id (`connectors/<id>.
   * json`, as the item detail lists them): the platform template's own icon, else the plugin's,
   * else null ({@link ofTemplatesOrItems}). A file id without a live platform template gets the
   * plugin's icon.
   */
  async ofItemTemplates(
    itemId: string,
    templateIds: string[],
    scope: PluginIconScope,
  ): Promise<Map<string, string | null>> {
    if (templateIds.length === 0) return new Map();
    const platform = new Map(
      (
        await this.db
          .selectFrom("platform_connector_templates")
          .select(["id", "template_id"])
          .where("catalog_item_id", "=", itemId)
          .where("template_id", "in", [...new Set(templateIds)])
          .where("deleted_at", "is", null)
          .execute()
      ).map((r) => [r.template_id, r.id]),
    );
    const urls = await this.ofTemplatesOrItems(
      templateIds.map((t) => ({ templateId: platform.get(t) ?? null, itemId })),
      scope,
    );
    return new Map(templateIds.map((t, i) => [t, urls[i] ?? null]));
  }

  /**
   * The icon of each of an org's connectors (in the order given), resolved as
   * {@link ofTemplatesOrItems} (its platform template's own icon, else its plugin's, else null)
   * but always served by the connector's own route, `GET /api/v1/orgs/:orgId/connectors/:id/icon`
   * (`connectors.use`, see {@link readConnectorIcon}): everyone who sees the connector pages,
   * guests included, can load it, while the catalog's icon route stays `catalog.read`. The URL
   * carries where the icon comes from and its version, so a new icon is not stale-cached.
   */
  async ofConnectors(
    rows: (IconRef & { id: string })[],
    scope: Extract<PluginIconScope, { kind: "org" }>,
  ): Promise<(string | null)[]> {
    const sources = await this.sources(rows, scope);
    return rows.map((r, i) => {
      const s = sources[i];
      if (!s) return null;
      const v = `${s.kind === "template" ? "t" : "p"}-${s.version}`;
      return `/api/v1/orgs/${enc(scope.orgId)}/connectors/${enc(r.id)}/icon?v=${enc(v)}`;
    });
  }

  /**
   * Platform connector template id -> its description (the template file's current version,
   * {@link templateDescription}), for the templates the reader may see under the same gate as
   * their own icons ({@link ofTemplates}); templates without one, or hidden, are absent. The
   * connector pages show it for connectors made from a template.
   */
  async templateDescriptions(
    ids: string[],
    scope: PluginIconScope,
  ): Promise<Map<string, TemplateDescription>> {
    const out = new Map<string, TemplateDescription>();
    for (const r of await this.visibleTemplates(await this.templateRows(ids), scope)) {
      const d = templateDescription(r.description);
      if (d.description !== null) out.set(r.templateId, d);
    }
    return out;
  }

  /**
   * Reads the icon a connector shows ({@link ofConnectors}); the caller has checked that the
   * connector is the org's. No icon the reader may see -> `catalog.icon_not_found`.
   */
  async readConnectorIcon(ref: IconRef, scope: PluginIconScope): Promise<CatalogIcon> {
    const [s] = await this.sources([ref], scope);
    if (!s) throw new ApiError("catalog.icon_not_found", "This connector has no icon");
    if (s.kind === "template") return this.readTemplateIcon(s.id, scope);
    return scope.kind === "org"
      ? readCatalogIcon(this.db.db, s.id, scope.isAdmin, scope.orgId)
      : readCatalogIcon(this.db.db, s.id, true);
  }

  /** Resolve the builds actually selected by the shell or serving on this replica. */
  async named(
    builds: ReadonlyMap<string, string>,
    scope: PluginIconScope | { kind: "viewer"; orgId: string; accountId: string },
  ): Promise<Map<string, Record<string, NamedIcon>>> {
    const result = new Map<string, Record<string, NamedIcon>>();
    if (!builds.size) return result;
    if (scope.kind === "viewer") {
      const member = await this.db
        .selectFrom("memberships")
        .select("role")
        .where("account_id", "=", scope.accountId)
        .where("org_id", "=", scope.orgId)
        .executeTakeFirst();
      if (!member || !can(member.role, "catalog.read")) return result;
      scope = orgIconScope({ orgId: scope.orgId, role: member.role });
    }
    const rows = await this.db
      .selectFrom("extension_installs as x")
      .innerJoin("catalog_items as i", "i.id", "x.catalog_item_id")
      .innerJoin("catalog_item_versions as v", (join) =>
        join.onRef("v.item_id", "=", "i.id").onRef("v.version", "=", "x.version"),
      )
      .where(visibleIconVersion(scope))
      .select(["i.id", "x.name as plugin", "v.extension_sha256 as build", "v.version", "v.icons"])
      .where("x.name", "in", [...builds.keys()])
      .where("v.extension_sha256", "in", [...builds.values()])
      .where("i.deleted_at", "is", null)
      .execute();
    const visible =
      scope.kind === "admin"
        ? rows
        : await visibleCatalogRows(this.db.db, rows, scope.orgId, scope.isAdmin);
    const base =
      scope.kind === "admin"
        ? "/api/v1/admin/catalog/items"
        : `/api/v1/orgs/${enc(scope.orgId)}/catalog`;
    for (const row of visible) {
      if (builds.get(row.plugin) !== row.build) continue;
      result.set(
        row.plugin,
        Object.fromEntries(
          Object.entries(row.icons).map(([key, hashes]) => {
            const url = `${base}/${enc(row.id)}/icons/${enc(key)}?v=${enc(row.version)}&scheme=`;
            return [key, { light: `${url}light`, ...(hashes.dark && { dark: `${url}dark` }) }];
          }),
        ),
      );
    }
    return result;
  }

  /** Resolve only this version's declared file. The digest alone cannot select a MIME type. */
  async readNamedIcon(
    itemId: string,
    key: string,
    query: { v?: string | undefined; scheme?: "light" | "dark" | undefined },
    scope: PluginIconScope,
  ): Promise<CatalogIcon> {
    const missing = () => new ApiError("component.not_found", "This named icon does not exist");
    if (!UUID_RE.test(itemId) || !PLUGIN_ICON_KEY_RE.test(key)) throw missing();
    const row = await this.db
      .selectFrom("catalog_items as i")
      .innerJoin("catalog_item_versions as v", "v.item_id", "i.id")
      .where(visibleIconVersion(scope))
      .select([
        "i.id",
        "v.icons",
        "v.files",
        sql<PluginManifest["icons"]>`v.manifest->'icons'`.as("paths"),
      ])
      .where("i.id", "=", itemId)
      .where("i.deleted_at", "is", null)
      .where((eb) =>
        query.v === undefined
          ? eb("v.version", "=", eb.ref("i.latest_version"))
          : eb("v.version", "=", query.v),
      )
      .executeTakeFirst();
    if (
      !row ||
      (scope.kind === "org" &&
        !(await visibleCatalogRows(this.db.db, [row], scope.orgId, scope.isAdmin)).length)
    )
      throw missing();
    if (!Object.hasOwn(row.icons, key)) throw missing();
    const hashes = row.icons[key];
    const paths = row.paths?.[key];
    if (!hashes || !paths) throw missing();
    const dark = query.scheme === "dark" && hashes.dark !== undefined;
    let path: string | undefined;
    if (typeof paths === "string") {
      path = paths;
    } else {
      path = dark ? paths.dark : paths.light;
    }
    const digest = dark ? hashes.dark : hashes.light;
    const meta = path && row.files.find((f) => f.path === packagePath(path) && f.sha256 === digest);
    if (!meta) throw missing();
    const [file] = await readCatalogDisplayFiles(this.db, [meta]);
    if (!file) throw missing();
    const problem = iconProblem(meta.path, file.data);
    if (problem) throw new ApiError("internal", `Stored icon is invalid: ${problem}`);
    return {
      data: file.data,
      contentType: /\.svg$/i.test(meta.path) ? "image/svg+xml" : "image/png",
    };
  }

  /**
   * Reads a connector template's own icon (served only through kernel routes with nosniff and a
   * CSP sandbox, like the plugin icon). A template that is unknown, removed or not visible to the
   * reader -> `component.not_found` (decided before any file is read, so "no icon" never reveals
   * that it exists); no icon of its own -> `catalog.icon_not_found`; stored content that is not a
   * valid svg / png (checked at import; this guards against tampered storage) -> `internal`.
   */
  async readTemplateIcon(templateId: string, scope: PluginIconScope): Promise<CatalogIcon> {
    const [row] = await this.visibleTemplates(await this.templateRows([templateId]), scope);
    if (row === undefined) {
      throw new ApiError("component.not_found", "This connector template does not exist");
    }
    if (row.iconFile === undefined) {
      throw new ApiError("catalog.icon_not_found", "This connector template has no icon");
    }
    const [file] = await readCatalogDisplayFiles(this.db, [row.iconFile]);
    if (!file) throw new ApiError("catalog.icon_not_found", "This connector template has no icon");
    const problem = iconProblem(row.iconFile.path, file.data);
    if (problem !== undefined) throw new ApiError("internal", `Stored icon is invalid: ${problem}`);
    return {
      data: file.data,
      contentType: /\.svg$/i.test(row.iconFile.path) ? "image/svg+xml" : "image/png",
    };
  }

  /** Where each ref's icon comes from: its template's own icon, else its plugin's, else none. */
  private async sources(refs: IconRef[], scope: PluginIconScope): Promise<(IconSource | null)[]> {
    const nonNull = (xs: (string | null)[]) => xs.filter((x): x is string => x !== null);
    const [own, plugin] = await Promise.all([
      this.templateIconVersions(nonNull(refs.map((r) => r.templateId)), scope),
      this.resolve("id", nonNull(refs.map((r) => r.itemId)), scope),
    ]);
    const items = new Map(plugin.map((i) => [i.id, i.version]));
    return refs.map((r): IconSource | null => {
      const tv = r.templateId !== null ? own.get(r.templateId) : undefined;
      if (r.templateId !== null && tv !== undefined) {
        return { kind: "template", id: r.templateId, version: tv };
      }
      const iv = r.itemId !== null ? items.get(r.itemId) : undefined;
      return r.itemId !== null && iv !== undefined
        ? { kind: "item", id: r.itemId, version: iv }
        : null;
    });
  }

  /** The URL of an icon source on the reader's routes (template or catalog item route). */
  private sourceUrl(s: IconSource, scope: PluginIconScope): string {
    let path: string;
    if (s.kind === "template") {
      path =
        scope.kind === "admin"
          ? `/api/v1/admin/catalog/connector-templates/${enc(s.id)}/icon`
          : `/api/v1/orgs/${enc(scope.orgId)}/connector-templates/${enc(s.id)}/icon`;
    } else {
      path =
        scope.kind === "admin"
          ? `/api/v1/admin/catalog/items/${enc(s.id)}/icon`
          : `/api/v1/orgs/${enc(scope.orgId)}/catalog/${enc(s.id)}/icon`;
    }
    return `${path}?v=${enc(s.version)}`;
  }

  /** Template id -> its version, for the templates with an own icon the reader may see. */
  private async templateIconVersions(
    ids: string[],
    scope: PluginIconScope,
  ): Promise<Map<string, string>> {
    const rows = (await this.templateRows(ids)).filter((r) => r.iconFile !== undefined);
    return new Map(
      (await this.visibleTemplates(rows, scope)).map((r) => [r.templateId, r.version]),
    );
  }

  /** Live platform connector templates and their parent item IDs. */
  private async templateRows(ids: string[]) {
    const unique = [...new Set(ids)].filter((id) => UUID_RE.test(id));
    if (unique.length === 0) return [];
    const rows = await this.db
      .selectFrom("platform_connector_templates as t")
      .innerJoin("catalog_items as i", "i.id", "t.catalog_item_id")
      .innerJoin("catalog_item_versions as v", (j) =>
        j.onRef("v.item_id", "=", "t.catalog_item_id").onRef("v.version", "=", "t.current_version"),
      )
      .select([
        "t.id as template_id",
        "t.owner_org_id as template_owner_org_id",
        "t.shareable as template_shareable",
        "t.current_version",
        sql<string | null>`t.file->>'icon'`.as("icon"),
        sql<unknown>`t.file->'description'`.as("description"),
        "v.files",
        "i.id",
      ])
      .where("t.id", "in", unique)
      .where("t.deleted_at", "is", null)
      .where("i.deleted_at", "is", null)
      .execute();
    return rows.map((r) => {
      const path = r.icon === null ? undefined : packagePath(r.icon);
      const files = r.files as { path: string; size: number; sha256: string }[];
      return {
        ...r,
        templateId: r.template_id,
        version: r.current_version,
        iconFile: path === undefined ? undefined : files.find((f) => f.path === path),
      };
    });
  }

  /**
   * The templates the reader may see: every one for the admin scope; for an org, those whose
   * plugin its catalog shows ({@link visibleCatalogRows}) and that pass the template's own share gate
   * (the platform's, the org's own, or shared by its owner).
   */
  private async visibleTemplates<
    T extends {
      id: string;
      template_owner_org_id: string | null;
      template_shareable: boolean;
    },
  >(rows: T[], scope: PluginIconScope): Promise<T[]> {
    if (scope.kind === "admin") return rows;
    const shared = rows.filter(
      (r) =>
        r.template_owner_org_id === null ||
        r.template_owner_org_id === scope.orgId ||
        r.template_shareable,
    );
    return visibleCatalogRows(this.db.db, shared, scope.orgId, scope.isAdmin);
  }

  private async resolve(
    by: "name" | "id",
    keys: string[],
    scope: PluginIconScope,
  ): Promise<{ id: string; name: string; url: string; version: string }[]> {
    const out: { id: string; name: string; url: string; version: string }[] = [];
    const unique = [...new Set(keys)];
    if (unique.length === 0) return out;
    const rows = await this.db
      .selectFrom("catalog_items as i")
      .innerJoin("catalog_item_versions as v", (j) =>
        j.onRef("v.item_id", "=", "i.id").onRef("v.version", "=", "i.latest_version"),
      )
      .select([
        "i.id",
        "i.name",

        "i.latest_version",
        sql<string | null>`v.manifest->>'icon'`.as("icon"),
        "v.files",
      ])
      .where(by === "name" ? "i.name" : "i.id", "in", unique)
      .where("i.deleted_at", "is", null)
      .execute();
    const withIcon = rows.filter((r) => {
      if (r.icon === null) return false;
      const path = packagePath(r.icon);
      return (r.files as { path: string }[]).some((f) => f.path === path);
    });
    if (withIcon.length === 0) return out;
    if (scope.kind === "admin") {
      for (const r of withIcon) {
        const url = `/api/v1/admin/catalog/items/${enc(r.id)}/icon?v=${enc(r.latest_version)}`;
        out.push({ id: r.id, name: r.name, url, version: r.latest_version });
      }
      return out;
    }
    for (const r of await visibleCatalogRows(this.db.db, withIcon, scope.orgId, scope.isAdmin)) {
      const url = `/api/v1/orgs/${enc(scope.orgId)}/catalog/${enc(r.id)}/icon?v=${enc(r.latest_version)}`;
      out.push({ id: r.id, name: r.name, url, version: r.latest_version });
    }
    return out;
  }
}

@Module({ providers: [PluginIcons], exports: [PluginIcons] })
export class PluginIconsModule {}
