import { Inject, Injectable } from "@nestjs/common";
import { type Expression, type ExpressionBuilder, type SqlBool, sql } from "kysely";
import type { KernelDatabase, OrphanReason } from "../db/kernel-schema.js";
import { avatarColumns, personAvatarUrl } from "../identity/account-avatar.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { asPlatform } from "../infra/database/org-scope.js";
import {
  assertReadablePage,
  cappedCount,
  PAGED_NEWER_CAP,
  PAGED_TOTAL_CAP,
  type Paged,
  pageOffset,
} from "../infra/paging/paged-read.js";
import { E2bMarkers } from "../sandbox/e2b-markers.js";
import { type AuditTargetKind, auditKindActions, auditTargetKind } from "./audit-targets.js";

/** A cloud resource the kernel could not clean up: an allocation (search by its marker) or an
 * engine resource id (delete it in the vendor console). Exactly one of the two is set. */
export type OrphanCandidate = {
  orphanId: string;
  allocationId: string | null;
  resourceId: string | null;
  reason: OrphanReason;
  provider: string;
  deploymentId: string;
  engineId: string;
  generation: string | null;
  role: string | null;
  createdAt: Date | null;
  abandonedAt: Date;
};

/** An orphan candidate as listed: `marker` is what to search the vendor console for, from the
 * kernel (an E2B sandbox marker is keyed by the marker secret), or null when it cannot be told. */
export type ListedOrphanCandidate = Omit<OrphanCandidate, "createdAt" | "abandonedAt"> & {
  marker: string | null;
  createdAt: string | null;
  abandonedAt: string;
};

/**
 * One audit event (admin overview spec §5.2, §9): who, what, on what and when, and two flags.
 * Never the event's `detail` (it may carry config field names, ids or values); a deleted actor
 * account reads as its id with a null name and email; `actor` is null for the kernel itself.
 */
export interface AuditEvent {
  /** The event id (a bigserial, as a decimal string); also the snapshot key (`asOf`). */
  id: string;
  at: string;
  actor: {
    id: string;
    name: string | null;
    email: string | null;
    avatarUrl: string | null;
  } | null;
  /** Done with an access token (a personal one, or an org's service token when `actor` is null). */
  viaToken: boolean;
  /** Done through the Platform tool by the actor's own agent (`detail.via === "agent"`). */
  viaAgent: boolean;
  /** The action. */
  action: string;
  target: string | null;
  /**
   * The target's name when the kernel knows the kind of object and finds it in this log's scope
   * (table pagination spec §3.1); null otherwise. A soft-deleted object keeps its name.
   */
  targetLabel: string | null;
  /** The target is an object of a known kind that no longer exists (or is soft-deleted). */
  targetDeleted: boolean;
}

/** A page of {@link AuditEvent}s (spec §2.3). */
export type AuditPage = Paged<AuditEvent>;

/** Whose events: the platform's (`org_id IS NULL`, decision D3) or one org's. */
export type AuditScope = { platform: true } | { orgId: string };

export interface AuditListQuery {
  page: number;
  size: number;
  /** The snapshot: the newest event id the first page saw. */
  asOf?: string | undefined;
  /** Events at or after this time (ISO). */
  from?: string | undefined;
  /** Events before this time (ISO). */
  to?: string | undefined;
  /** An account id, `system` or `token:<token id>`. */
  actor?: string | undefined;
  /** Only actions starting with this prefix. */
  action?: string | undefined;
  /** The target id, or a part of the target's name. */
  q?: string | undefined;
}

/** An account that acted in a log (the actor filter's options). */
export interface AuditActorAccount {
  id: string;
  /** Null when the account no longer exists. */
  name: string | null;
  email: string | null;
  avatarUrl: string | null;
}

/** An access token that acted in a log, by name (`actor=token:<id>`). */
export interface AuditActorToken {
  id: string;
  name: string;
  /** The owner of a personal token; null for an org's service token. */
  accountId: string | null;
}

/** Who acted in a log: at most {@link ACTORS_CAP} accounts and tokens each. */
export interface AuditActors {
  accounts: AuditActorAccount[];
  tokens: AuditActorToken[];
  /** More accounts or tokens acted than listed. */
  truncated: boolean;
}

/** The most accounts (and tokens) the actor options list. */
export const ACTORS_CAP = 200;

/** `prefix` as a LIKE pattern matching the strings that start with it. */
const likePrefix = (prefix: string): string => `${prefix.replace(/[\\%_]/g, "\\$&")}%`;
/** `part` as a LIKE pattern matching the strings that contain it. */
const likePart = (part: string): string => `%${part.replace(/[\\%_]/g, "\\$&")}%`;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type EventsEb = ExpressionBuilder<KernelDatabase, "audit_events">;

interface Named {
  id: string;
  name: string | null;
  deleted: boolean;
}

/** The kinds a scope's log may name: an org's log names its own objects, the platform's its own. */
const PLATFORM_KINDS: readonly AuditTargetKind[] = [
  "account",
  "catalog_item",
  "extension",
  "marketplace",
];
const ORG_KINDS: readonly AuditTargetKind[] = [
  "account",
  "org",
  "catalog_item",
  "plugin_install",
  "extension",
  "connector",
  "agent",
  "agent_template",
  "automation",
  "device",
  "skill",
  "channel",
  "eval_set",
  "service_token",
];
const kindsOf = (scope: AuditScope) => ("orgId" in scope ? ORG_KINDS : PLATFORM_KINDS);

/** Kinds whose ids are uuid columns (a key that is no uuid cannot be one of them). */
const UUID_KINDS: ReadonlySet<AuditTargetKind> = new Set(["catalog_item", "eval_set"]);

/**
 * The kind whose table names an event's key. A plugin install is named by its catalog item: the
 * install row is gone after an uninstall, so the key is the event's `detail.itemId`.
 */
const lookupKind = (kind: AuditTargetKind): AuditTargetKind =>
  kind === "plugin_install" ? "catalog_item" : kind;

/**
 * Reads the audit log of one scope: the platform's (the admin console's Audit log) or one org's (the
 * org settings' Audit log, and the super admin's view of an org), newest first by id, by page
 * number on a snapshot of ids (table pagination spec §2.3), with the filters of §3 and the
 * targets' names (§3.1). Read-only and not audited (D5). Every query names the scope's `org_id`:
 * an org's log never reads, counts or names another org's rows. The queries of one read run one
 * after another (a read holds one pool connection at a time).
 */
@Injectable()
export class AuditLogService {
  constructor(
    @Inject(KernelDb) private readonly kdb: KernelDb,
    @Inject(E2bMarkers) private readonly e2b: Pick<E2bMarkers, "maybeMarkers">,
  ) {}

  orphanCandidates(page: number) {
    return asPlatform(
      "super admin manual investigation of unconfirmed cloud resources",
      async () => {
        const { rows } = await sql<OrphanCandidate>`
        select orphan_id as "orphanId", allocation_id as "allocationId",
          cleanup_resource_id as "resourceId", reason, provider, deployment_id as "deploymentId",
          engine_id as "engineId", instance_generation as generation, resource_role as role,
          created_at as "createdAt", abandoned_at as "abandonedAt"
        from capybara.device_orphan_candidates
        order by abandoned_at desc, orphan_id limit 21 offset ${(page - 1) * 20}
      `.execute(this.kdb.db);
        const markers = rows.some((row) => row.provider === "device-e2b")
          ? await this.e2b.maybeMarkers()
          : undefined;
        const marker = (row: OrphanCandidate) => {
          if (row.allocationId === null) return null;
          if (row.provider !== "device-e2b") return row.allocationId;
          return markers?.sandbox(row.allocationId) ?? null;
        };
        return {
          items: rows.slice(0, 20).map(
            (row): ListedOrphanCandidate => ({
              ...row,
              marker: marker(row),
              createdAt: row.createdAt?.toISOString() ?? null,
              abandonedAt: row.abandonedAt.toISOString(),
            }),
          ),
          more: rows.length > 20,
        };
      },
    );
  }

  /** The scope's events (`audit_events_platform_idx` / `audit_events_org_id_idx`). */
  private events(scope: AuditScope) {
    return this.kdb.db
      .selectFrom("audit_events")
      .where((eb) =>
        "orgId" in scope
          ? eb("audit_events.org_id", "=", scope.orgId)
          : eb("audit_events.org_id", "is", null),
      );
  }

  /**
   * One page. Without `asOf` the snapshot is the newest event id of the scope (whatever the
   * filters; "0" for an empty log), so a later read with it sees the same rows and counts the
   * newer ones.
   *
   * Known caveat (accepted): ids are taken when an event's transaction inserts it, not when it
   * commits, so an event whose transaction commits after the snapshot was taken may carry an id
   * at or below `asOf` and appear inside an older snapshot, shifting later rows of that snapshot
   * by one page position.
   */
  async list(scope: AuditScope, q: AuditListQuery): Promise<AuditPage> {
    assertReadablePage(q.page, q.size);
    const asOf = q.asOf ?? (await this.newestId(scope));
    const matches = this.matcher(scope, q);
    const snapshot = this.events(scope).where(matches).where("audit_events.id", "<=", asOf);
    const counted = await cappedCount(this.kdb.db, snapshot, PAGED_TOTAL_CAP);
    const rows = await snapshot
      .leftJoin("accounts as ac", "ac.id", "audit_events.actor_account_id")
      .select((eb) => [
        "audit_events.id",
        "audit_events.at",
        "audit_events.actor_account_id",
        "audit_events.actor_token_id",
        "audit_events.action",
        "audit_events.target",
        "ac.display_name",
        "ac.email",
        ...avatarColumns(eb, "ac", "actor"),
        // only the one flag the log shows and the plugin of an install, never the whole detail
        sql<string | null>`audit_events.detail->>'via'`.as("via"),
        sql<string | null>`audit_events.detail->>'itemId'`.as("item_id"),
      ])
      .orderBy("audit_events.id", "desc")
      .offset(pageOffset(q.page, q.size))
      .limit(q.size)
      .execute();
    const newer =
      q.asOf === undefined
        ? { count: 0 }
        : await cappedCount(
            this.kdb.db,
            this.events(scope).where(matches).where("audit_events.id", ">", asOf),
            PAGED_NEWER_CAP,
          );
    const labels = await this.labels(scope, rows);
    const items = rows.map((r, i): AuditEvent => {
      const label = labels[i] ?? { name: null, deleted: false };
      return {
        id: String(r.id),
        at: r.at.toISOString(),
        actor:
          r.actor_account_id === null
            ? null
            : {
                id: r.actor_account_id,
                name: r.display_name ?? null,
                email: r.email ?? null,
                avatarUrl: personAvatarUrl(r, "actor", r.actor_account_id),
              },
        viaToken: r.actor_token_id !== null,
        viaAgent: r.via === "agent",
        action: r.action,
        target: r.target,
        targetLabel: label.name,
        targetDeleted: label.deleted,
      };
    });
    return {
      items,
      page: q.page,
      size: q.size,
      total: counted.count,
      totalCapped: counted.capped,
      asOf,
      newer: newer.count,
    };
  }

  /** The newest event id of the scope, "0" when it has none. */
  private async newestId(scope: AuditScope): Promise<string> {
    const row = await this.events(scope)
      .select(sql<string | null>`max(audit_events.id)::text`.as("max"))
      .executeTakeFirst();
    return row?.max ?? "0";
  }

  /**
   * The filters of `q` as one condition (the scope and the snapshot are added by the caller). `q`
   * matches the target exactly, or by name through one semi-join per kind the scope can name
   * (`audit_events_target_idx` serves the exact match and the `IN (…)` probes).
   */
  private matcher(scope: AuditScope, q: AuditListQuery): (eb: EventsEb) => Expression<SqlBool> {
    return (eb) => {
      const c: Expression<SqlBool>[] = [];
      if (q.from !== undefined) c.push(eb("audit_events.at", ">=", new Date(q.from)));
      if (q.to !== undefined) c.push(eb("audit_events.at", "<", new Date(q.to)));
      if (q.actor === "system") {
        c.push(eb("audit_events.actor_account_id", "is", null));
        c.push(eb("audit_events.actor_token_id", "is", null));
      } else if (q.actor?.startsWith("token:")) {
        c.push(eb("audit_events.actor_token_id", "=", q.actor.slice("token:".length)));
      } else if (q.actor !== undefined) {
        c.push(eb("audit_events.actor_account_id", "=", q.actor));
      }
      if (q.action !== undefined) {
        c.push(sql<SqlBool>`audit_events.action LIKE ${likePrefix(q.action)} ESCAPE '\\'`);
      }
      if (q.q !== undefined) {
        const like = likePart(q.q);
        const any: Expression<SqlBool>[] = [eb("audit_events.target", "=", q.q)];
        for (const kind of kindsOf(scope)) {
          const acts = auditKindActions(kind);
          const action = eb.or([
            ...(acts.exact.length > 0 ? [eb("audit_events.action", "in", acts.exact)] : []),
            ...acts.prefixes.map(
              (p) => sql<SqlBool>`audit_events.action LIKE ${likePrefix(p)} ESCAPE '\\'`,
            ),
          ]);
          any.push(eb.and([action, this.nameMatch(eb, kind, scope, like)]));
        }
        c.push(eb.or(any));
      }
      return c.length === 0 ? sql<SqlBool>`true` : eb.and(c);
    };
  }

  /** The event's key names an object of `kind` in the scope whose name is LIKE `like`. */
  private nameMatch(
    eb: EventsEb,
    kind: AuditTargetKind,
    scope: AuditScope,
    like: string,
  ): Expression<SqlBool> {
    const orgId = "orgId" in scope ? scope.orgId : null;
    const ilike = (col: string) => sql<SqlBool>`${sql.ref(col)} ILIKE ${like} ESCAPE '\\'`;
    const target = "audit_events.target" as const;
    switch (kind) {
      case "extension":
        // the target is the extension's name itself
        return sql<SqlBool>`audit_events.target ILIKE ${like} ESCAPE '\\'`;
      case "account":
        // any account: the outer query returns only the scope's own events
        return eb(
          target,
          "in",
          eb.selectFrom("accounts").select("accounts.id").where(ilike("accounts.display_name")),
        );
      case "marketplace":
        return eb(
          target,
          "in",
          eb.selectFrom("marketplaces").select("marketplaces.id").where(ilike("marketplaces.name")),
        );
      case "catalog_item":
      case "plugin_install": {
        const items = eb
          .selectFrom("catalog_items")
          .select(sql<string>`catalog_items.id::text`.as("id"))
          .where(ilike("catalog_items.name"))
          .$if(orgId !== null, (qb) => qb.where((e) => this.catalogShareGate(e, orgId ?? "")));
        return kind === "plugin_install"
          ? eb(sql<string>`audit_events.detail->>'itemId'`, "in", items)
          : eb(target, "in", items);
      }
    }
    if (orgId === null) return sql<SqlBool>`false`;
    switch (kind) {
      case "org":
        return eb(
          target,
          "in",
          eb
            .selectFrom("orgs")
            .select("orgs.id")
            .where("orgs.id", "=", orgId)
            .where(ilike("orgs.name")),
        );
      case "connector":
        return eb(
          target,
          "in",
          eb
            .selectFrom("connectors")
            .select("connectors.id")
            .where("connectors.org_id", "=", orgId)
            .where(ilike("connectors.name")),
        );
      case "agent":
        return eb(
          target,
          "in",
          eb
            .selectFrom("agents as ag")
            .where("ag.is_direct", "=", false)
            .innerJoin("agent_versions as v", (j) =>
              j.onRef("v.agent_id", "=", "ag.id").onRef("v.version", "=", "ag.current_version"),
            )
            .select("ag.id")
            .where("ag.org_id", "=", orgId)
            .where(sql<SqlBool>`v.definition->>'name' ILIKE ${like} ESCAPE '\\'`),
        );
      case "agent_template":
        return eb(
          target,
          "in",
          eb
            .selectFrom("agent_templates")
            .select("agent_templates.id")
            .where("agent_templates.org_id", "=", orgId)
            .where(ilike("agent_templates.name")),
        );
      case "automation":
        return eb(
          target,
          "in",
          eb
            .selectFrom("automations")
            .select("automations.id")
            .where("automations.org_id", "=", orgId)
            .where(ilike("automations.name")),
        );
      case "device":
        return eb(
          target,
          "in",
          eb
            .selectFrom("devices")
            .select("devices.id")
            .where("devices.org_id", "=", orgId)
            .where(ilike("devices.name")),
        );
      case "skill":
        return eb(
          target,
          "in",
          eb
            .selectFrom("skills")
            .select("skills.id")
            .where("skills.org_id", "=", orgId)
            .where(ilike("skills.name")),
        );
      case "channel":
        return eb(
          target,
          "in",
          eb
            .selectFrom("channel_connections")
            .select("channel_connections.id")
            .where("channel_connections.org_id", "=", orgId)
            .where(ilike("channel_connections.name")),
        );
      case "eval_set":
        return eb(
          target,
          "in",
          eb
            .selectFrom("eval_sets")
            .select(sql<string>`eval_sets.id::text`.as("id"))
            .where("eval_sets.org_id", "=", orgId)
            .where(ilike("eval_sets.name")),
        );
      case "service_token":
        return eb(
          target,
          "in",
          eb
            .selectFrom("api_tokens")
            .select("api_tokens.id")
            .where("api_tokens.org_id", "=", orgId)
            .where(ilike("api_tokens.name")),
        );
      default:
        return sql<SqlBool>`false`;
    }
  }

  /** The catalog items an org may see: the platform's, its own, and shared ones (the share gate). */
  private catalogShareGate(
    eb: ExpressionBuilder<KernelDatabase, "catalog_items">,
    orgId: string,
  ): Expression<SqlBool> {
    return eb.or([
      eb("catalog_items.owner_org_id", "is", null),
      eb("catalog_items.owner_org_id", "=", orgId),
      eb("catalog_items.shareable", "=", true),
    ]);
  }

  /**
   * The label of each event's target: one query per kind the page holds, one after another (spec
   * §3.1). A known kind whose object is gone is deleted with a null label; an unknown kind has
   * neither.
   */
  private async labels(
    scope: AuditScope,
    events: { action: string; target: string | null; item_id: string | null }[],
  ): Promise<{ name: string | null; deleted: boolean }[]> {
    const allowed = new Set(kindsOf(scope));
    const keys = events.map((e) => {
      const kind = e.target === null ? null : auditTargetKind(e.action);
      if (kind === null || !allowed.has(kind)) return null;
      const key = kind === "plugin_install" ? e.item_id : e.target;
      return key === null ? null : { kind: lookupKind(kind), key };
    });
    const byKind = new Map<AuditTargetKind, Set<string>>();
    for (const k of keys) {
      if (k === null) continue;
      if (!byKind.has(k.kind)) byKind.set(k.kind, new Set());
      byKind.get(k.kind)?.add(k.key);
    }
    const found = new Map<AuditTargetKind, Map<string, Named>>();
    for (const [kind, ids] of byKind) {
      const rows = await this.readKind(kind, scope, [...ids]);
      found.set(kind, new Map(rows.map((r) => [r.id, r])));
    }
    return keys.map((k) => {
      if (k === null) return { name: null, deleted: false };
      const row = found.get(k.kind)?.get(k.key);
      return row === undefined ? { name: null, deleted: true } : row;
    });
  }

  /**
   * Objects of one kind by id, within the scope: an org's objects only (its own org, the catalog
   * items it may see); the platform's log names accounts, catalog items and marketplaces.
   */
  private async readKind(
    kind: AuditTargetKind,
    scope: AuditScope,
    keys: string[],
  ): Promise<Named[]> {
    const orgId = "orgId" in scope ? scope.orgId : null;
    const ids = UUID_KINDS.has(kind) ? keys.filter((id) => UUID.test(id)) : keys;
    if (ids.length === 0) return [];
    const match = (idCol: string): Expression<SqlBool> =>
      UUID_KINDS.has(kind)
        ? sql<SqlBool>`${sql.ref(idCol)} = ANY(${ids}::uuid[])`
        : sql<SqlBool>`${sql.ref(idCol)} = ANY(${ids}::text[])`;
    const deleted = (col: string) => sql<boolean>`${sql.ref(col)} IS NOT NULL`.as("deleted");
    const db = this.kdb.db;
    switch (kind) {
      case "extension":
        // the target is the extension's name itself
        return ids.map((id) => ({ id, name: id, deleted: false }));
      case "account":
        return db
          .selectFrom("accounts")
          .select(["id", "display_name as name", sql<boolean>`false`.as("deleted")])
          .where(match("accounts.id"))
          .execute();
      case "catalog_item":
        return db
          .selectFrom("catalog_items")
          .select([sql<string>`catalog_items.id::text`.as("id"), "name", deleted("deleted_at")])
          .where(match("catalog_items.id"))
          .$if(orgId !== null, (qb) => qb.where((eb) => this.catalogShareGate(eb, orgId ?? "")))
          .execute();
      case "marketplace":
        if (orgId !== null) return [];
        return db
          .selectFrom("marketplaces")
          .select(["id", "name", sql<boolean>`false`.as("deleted")])
          .where(match("marketplaces.id"))
          .execute();
    }
    if (orgId === null) return [];
    switch (kind) {
      case "org":
        // an org's log names only its own org
        return db
          .selectFrom("orgs")
          .select(["id", "name", deleted("orgs.deleted_at")])
          .where("id", "=", orgId)
          .where(match("orgs.id"))
          .execute();
      case "connector":
        return db
          .selectFrom("connectors")
          .select(["id", "name", deleted("deleted_at")])
          .where("org_id", "=", orgId)
          .where(match("connectors.id"))
          .execute();
      case "agent":
        return db
          .selectFrom("agents as ag")
          .where("ag.is_direct", "=", false)
          .leftJoin("agent_versions as v", (j) =>
            j.onRef("v.agent_id", "=", "ag.id").onRef("v.version", "=", "ag.current_version"),
          )
          .select([
            "ag.id",
            sql<string | null>`v.definition->>'name'`.as("name"),
            deleted("ag.deleted_at"),
          ])
          .where("ag.org_id", "=", orgId)
          .where(match("ag.id"))
          .execute();
      case "agent_template":
        return db
          .selectFrom("agent_templates")
          .select(["id", "name", deleted("deleted_at")])
          .where("org_id", "=", orgId)
          .where(match("agent_templates.id"))
          .execute();
      case "automation":
        return db
          .selectFrom("automations")
          .select(["id", "name", deleted("deleted_at")])
          .where("org_id", "=", orgId)
          .where(match("automations.id"))
          .execute();
      case "device":
        return db
          .selectFrom("devices")
          .select(["id", "name", deleted("deleted_at")])
          .where("org_id", "=", orgId)
          .where(match("devices.id"))
          .execute();
      case "skill":
        return db
          .selectFrom("skills")
          .select(["id", "name", deleted("deleted_at")])
          .where("org_id", "=", orgId)
          .where(match("skills.id"))
          .execute();
      case "channel":
        return db
          .selectFrom("channel_connections")
          .select(["id", "name", deleted("deleted_at")])
          .where("org_id", "=", orgId)
          .where(match("channel_connections.id"))
          .execute();
      case "eval_set":
        return db
          .selectFrom("eval_sets")
          .select([sql<string>`eval_sets.id::text`.as("id"), "name", deleted("deleted_at")])
          .where("org_id", "=", orgId)
          .where(match("eval_sets.id"))
          .execute();
      case "service_token":
        return db
          .selectFrom("api_tokens")
          .select(["id", "name", sql<boolean>`false`.as("deleted")])
          .where("org_id", "=", orgId)
          .where(match("api_tokens.id"))
          .execute();
      default:
        return [];
    }
  }

  /**
   * The accounts and access tokens that acted in the scope's log (the actor filter's options), by
   * name; at most {@link ACTORS_CAP} of each. Distinct actors are read by a skip scan over
   * `audit_events_actor_idx` / `audit_events_token_idx` (one index probe per actor, not one row
   * per event). Token names come from the scope's own tokens: an org's service tokens, the
   * platform's personal tokens.
   */
  async actors(scope: AuditScope): Promise<AuditActors> {
    const orgId = "orgId" in scope ? scope.orgId : null;
    const inScope = orgId === null ? sql`e.org_id IS NULL` : sql`e.org_id = ${orgId}`;
    // org-filter: the skip scan filters on the scope's org condition through the inScope fragment
    const accountIds = await sql<{ id: string }>`
        WITH RECURSIVE actors(id, n) AS (
          (SELECT e.actor_account_id, 1 FROM capybara.audit_events e
            WHERE ${inScope} AND e.actor_account_id IS NOT NULL
            ORDER BY e.actor_account_id LIMIT 1)
          UNION ALL
          SELECT (SELECT e.actor_account_id FROM capybara.audit_events e
                    WHERE ${inScope} AND e.actor_account_id > a.id
                    ORDER BY e.actor_account_id LIMIT 1), a.n + 1
            FROM actors a WHERE a.id IS NOT NULL AND a.n <= ${ACTORS_CAP}
        )
        SELECT id FROM actors WHERE id IS NOT NULL`
      .execute(this.kdb.db)
      .then((r) => r.rows.map((x) => x.id));
    // org-filter: the skip scan filters on the scope's org condition through the inScope fragment
    const tokenIds = await sql<{ id: string }>`
        WITH RECURSIVE tokens(id, n) AS (
          (SELECT e.actor_token_id, 1 FROM capybara.audit_events e
            WHERE ${inScope} AND e.actor_token_id IS NOT NULL
            ORDER BY e.actor_token_id LIMIT 1)
          UNION ALL
          SELECT (SELECT e.actor_token_id FROM capybara.audit_events e
                    WHERE ${inScope} AND e.actor_token_id > t.id
                    ORDER BY e.actor_token_id LIMIT 1), t.n + 1
            FROM tokens t WHERE t.id IS NOT NULL AND t.n <= ${ACTORS_CAP}
        )
        SELECT id FROM tokens WHERE id IS NOT NULL`
      .execute(this.kdb.db)
      .then((r) => r.rows.map((x) => x.id));
    const truncated = accountIds.length > ACTORS_CAP || tokenIds.length > ACTORS_CAP;
    const aIds = accountIds.slice(0, ACTORS_CAP);
    const tIds = tokenIds.slice(0, ACTORS_CAP);
    const accounts =
      aIds.length === 0
        ? []
        : await this.kdb.db
            .selectFrom("accounts as ac")
            .select((eb) => [
              "ac.id",
              "ac.display_name",
              "ac.email",
              ...avatarColumns(eb, "ac", "actor"),
            ])
            .where("ac.id", "in", aIds)
            .execute();
    const tokens =
      tIds.length === 0
        ? []
        : await this.kdb.db
            .selectFrom("api_tokens")
            .select(["id", "name", "account_id"])
            .where("id", "in", tIds)
            .where((eb) =>
              orgId === null
                ? eb("api_tokens.org_id", "is", null)
                : eb("api_tokens.org_id", "=", orgId),
            )
            .execute();
    const known = new Map(accounts.map((a) => [a.id, a]));
    const byName = (a: string | null, b: string | null): number => {
      if (a === b) return 0;
      if (a === null) return 1;
      if (b === null) return -1;
      return a.localeCompare(b);
    };
    return {
      accounts: aIds
        .map((id): AuditActorAccount => {
          const a = known.get(id);
          return a === undefined
            ? { id, name: null, email: null, avatarUrl: null }
            : {
                id,
                name: a.display_name,
                email: a.email,
                avatarUrl: personAvatarUrl(a, "actor", id),
              };
        })
        .sort((x, y) => byName(x.name, y.name) || x.id.localeCompare(y.id)),
      tokens: tokens
        .map((t): AuditActorToken => ({ id: t.id, name: t.name, accountId: t.account_id }))
        .sort((x, y) => byName(x.name, y.name) || x.id.localeCompare(y.id)),
      truncated,
    };
  }
}
