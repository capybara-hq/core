import { Inject, Injectable } from "@nestjs/common";
import { sql } from "kysely";
import { ApiError } from "../errors.js";
import { type AccountAvatar, avatarColumns, personAvatarUrl } from "../identity/account-avatar.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import {
  assertReadablePage,
  cappedCount,
  PAGED_TOTAL_CAP,
  type Page,
  pageOf,
  pageOffset,
} from "../infra/paging/paged-read.js";
import type { ConnectorAuth } from "./credentials.js";
import { endpointView } from "./endpoint.js";
import type { ToolPolicy } from "./registry.js";

/** One connector in the super admin's cross-org list (no endpoint, auth or credential). */
export interface AdminConnectorRow {
  id: string;
  orgId: string;
  orgName: string;
  name: string;
  slug: string;
  /** The connector extension (e.g. `mcp`, `openapi`). */
  connector: string;
  status: "active" | "disabled";
  platformTemplateId: string | null;
  /** The platform connector template's name (its template id in the plugin), when it exists. */
  templateName: string | null;
  catalogItemId: string | null;
  /** Counts every tool row of the connector, pending and missing ones included. */
  toolCount: number;
  toolsSyncedAt: Date | null;
  /** Null: the kernel created it as no person (a plugin scope sync). */
  createdBy: string | null;
  createdByName: string | null;
  createdByAvatarUrl: string | null;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * The super admin's read-only connector detail. Never a credential, token or secret value, and
 * not whether any member has a credential: `auth` is the type and ownership only.
 */
export interface AdminConnectorDetail extends AdminConnectorRow {
  /** Through {@link endpointView}: large text fields as their size and sha256 only. */
  endpoint: unknown;
  auth: { type: string; ownership: "org" | "personal" | null };
  tools: {
    name: string;
    title: string | null;
    status: "enabled" | "disabled" | "pending_review";
    defaultPolicy: ToolPolicy;
  }[];
}

export interface AdminConnectorQuery {
  orgId?: string | undefined;
  status?: "active" | "disabled" | undefined;
  /** A case-insensitive substring of the connector name. */
  q?: string | undefined;
  /** The page, 1-based. */
  page: number;
  /** Rows per page: 20, 50 or 100. */
  size: number;
}

const notFound = () => new ApiError("connector.not_found", "Connector not found");

/**
 * Cross-org reads of connectors for the super admin (spec
 * 2026-11-10-admin-agents-connectors-design.md §3.4, §3.5). Only live connectors of live orgs;
 * the caller checks the super admin.
 */
@Injectable()
export class AdminConnectors {
  constructor(@Inject(KernelDb) private readonly kdb: KernelDb) {}

  private get db() {
    return this.kdb.db;
  }

  private base() {
    return (
      this.db
        .selectFrom("connectors as c")
        .innerJoin("orgs as o", "o.id", "c.org_id")
        // a connector the kernel created as no person has no creator (ruling R17)
        .leftJoin("accounts as a", "a.id", "c.created_by")
        .leftJoin("platform_connector_templates as pt", "pt.id", "c.platform_template_id")
        .select((eb) => [
          "c.id",
          "c.org_id",
          "o.name as org_name",
          "c.name",
          "c.slug",
          "c.connector",
          "c.status",
          "c.platform_template_id",
          "pt.template_id as template_name",
          "c.catalog_item_id",
          "c.tools_synced_at",
          "c.created_by",
          "a.display_name as created_by_name",
          ...avatarColumns(eb, "a", "creator"),
          "c.created_at",
          "c.updated_at",
          sql<number>`(SELECT count(*)::int FROM capybara.connector_tools t
          WHERE t.connector_id = c.id)`.as("tool_count"),
        ])
        .where("c.deleted_at", "is", null)
        .where("o.deleted_at", "is", null)
    );
  }

  /**
   * One page of every live org's live connectors, filtered, newest first (`created_at`, then id),
   * by page number without a snapshot (table pagination spec §2.3: connectors are edited in place).
   */
  async list(q: AdminConnectorQuery): Promise<Page<AdminConnectorRow>> {
    assertReadablePage(q.page, q.size);
    let query = this.base();
    if (q.orgId !== undefined) query = query.where("c.org_id", "=", q.orgId);
    if (q.status !== undefined) query = query.where("c.status", "=", q.status);
    if (q.q !== undefined && q.q !== "") {
      const like = `%${q.q.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;
      query = query.where(sql<boolean>`c.name ILIKE ${like} ESCAPE '\\'`);
    }
    const counted = await cappedCount(this.db, query, PAGED_TOTAL_CAP);
    const rows = await query
      .orderBy("c.created_at", "desc")
      .orderBy("c.id", "desc")
      .offset(pageOffset(q.page, q.size))
      .limit(q.size)
      .execute();
    return pageOf(rows.map(toRow), q, counted);
  }

  /** One live connector of a live org; else `connector.not_found`. */
  async get(connectorId: string): Promise<AdminConnectorDetail> {
    const r = await this.base()
      .select(["c.endpoint", "c.auth"])
      .where("c.id", "=", connectorId)
      .executeTakeFirst();
    if (!r) throw notFound();
    const tools = await this.db
      .selectFrom("connector_tools")
      .select(["name", "spec", "status", "default_policy"])
      .where("connector_id", "=", connectorId)
      .orderBy("name")
      .execute();
    const auth = r.auth as unknown as ConnectorAuth;
    return {
      ...toRow(r),
      endpoint: endpointView(r.endpoint),
      auth: { type: auth.type, ownership: auth.type === "none" ? null : auth.ownership },
      tools: tools.map((t) => {
        const title = (t.spec as { title?: unknown }).title;
        return {
          name: t.name,
          title: typeof title === "string" ? title : null,
          status: t.status,
          defaultPolicy: t.default_policy,
        };
      }),
    };
  }
}

function toRow(r: {
  id: string;
  org_id: string;
  org_name: string;
  name: string;
  slug: string;
  connector: string;
  status: "active" | "disabled";
  platform_template_id: string | null;
  template_name: string | null;
  catalog_item_id: string | null;
  tools_synced_at: Date | null;
  created_by: string | null;
  created_by_name: string | null;
  creator_avatar: AccountAvatar | null;
  creator_sso_avatar_url: string | null;
  created_at: Date;
  updated_at: Date;
  tool_count: number;
}): AdminConnectorRow {
  return {
    id: r.id,
    orgId: r.org_id,
    orgName: r.org_name,
    name: r.name,
    slug: r.slug,
    connector: r.connector,
    status: r.status,
    platformTemplateId: r.platform_template_id ?? null,
    templateName: r.template_name ?? null,
    catalogItemId: r.catalog_item_id ?? null,
    toolCount: r.tool_count,
    toolsSyncedAt: r.tools_synced_at,
    createdBy: r.created_by,
    createdByName: r.created_by_name,
    createdByAvatarUrl: r.created_by === null ? null : personAvatarUrl(r, "creator", r.created_by),
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}
