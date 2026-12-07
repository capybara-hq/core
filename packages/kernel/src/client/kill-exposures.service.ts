import { Inject, Injectable } from "@nestjs/common";
import { type Selectable, sql } from "kysely";
import { auditBrowserKillExposure, scopedBrowserKillIds } from "../audit/full-access.js";
import type { ExtensionKillExposuresTable } from "../db/kernel-schema.js";
import { ApiError } from "../errors.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { asPlatform, withOrgScope } from "../infra/database/org-scope.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import type { ClientKillJobData } from "./browser-kill.js";
import { componentsOf } from "./client-manifest.js";
import { type BrowserKillExposure, ExposureReport } from "./kill-exposure.js";

export interface KilledBuild {
  id: string;
  createdAt: Date;
  entry: string | null;
  section: unknown;
}

type ExposureInput = Omit<ClientKillJobData, "auditId"> & { affectedOrgIds: string[] };
type ExposureRow = Selectable<ExtensionKillExposuresTable>;
type ExposureReader = { orgId: string } | undefined;

const reviewedActions = [
  "org.invitation.created",
  "catalog.imported",
  "extension.package_uploaded",
  "component.version_uploaded",
  "org.settings_updated",
  "deployment.settings.updated",
];

function summary(row: ExposureRow) {
  return {
    id: row.id,
    plugin: row.plugin,
    version: row.version,
    sha512: row.sha512,
    generation: row.generation,
    builds: row.builds,
    suspectedCompromise: row.suspected_compromise,
    windowStart: row.window_start.toISOString(),
    windowEnd: row.window_end.toISOString(),
    computedAt: row.computed_at.toISOString(),
  };
}

function reportMissing(): ApiError {
  return new ApiError("extension.not_found", "Browser kill exposure report not found");
}

@Injectable()
export class BrowserKillExposures {
  constructor(
    @Inject(KernelDb) private readonly kdb: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
  ) {}

  async record(data: ExposureInput, builds: KilledBuild[]): Promise<void> {
    // org-filter: deployment-wide browser kill evidence is gathered after the kill commits.
    await asPlatform("Record the exposure of a browser kill", () => this.recordIn(data, builds));
  }

  @Transactional()
  private async recordIn(data: ExposureInput, builds: KilledBuild[]): Promise<void> {
    const db = this.kdb.db;
    const revision = {
      plugin: data.plugin,
      version: data.version,
      sha512: data.sha512,
      generation: data.generation,
    };
    const existing = await db
      .selectFrom("extension_kill_exposures")
      .select("id")
      .where((eb) => eb.and(revision))
      .executeTakeFirst();
    if (existing) return;

    const windowEnd = new Date(data.killedAt);
    const entries = builds.filter(({ entry }) => entry !== null);
    const entryIds = entries.map(({ id }) => id);
    const loads = entryIds.length
      ? await db
          .selectFrom("client_build_loads as l")
          .innerJoin("extension_client_builds as b", "b.package_sha256", "l.build")
          .select("l.account_id")
          .select((eb) => eb.fn.min("l.first_loaded_at").as("firstLoadedAt"))
          .where("b.plugin", "=", data.plugin)
          .where("b.package_sha256", "in", entryIds)
          .where("l.first_loaded_at", "<=", windowEnd)
          .groupBy("l.account_id")
          .execute()
      : [];
    const firstBuild = builds.reduce(
      (start, { createdAt }) => Math.min(start, createdAt.getTime()),
      windowEnd.getTime(),
    );
    const windowStart = new Date(
      loads.reduce(
        (start, { firstLoadedAt }) => Math.min(start, firstLoadedAt.getTime()),
        firstBuild,
      ),
    );
    const cutover =
      entries.length > 0
        ? await db
            .selectFrom("_migrations")
            .select("applied_at")
            .where("name", "=", "0248_client_build_loads.sql")
            .executeTakeFirstOrThrow()
        : null;
    const needsActivity =
      cutover !== null &&
      (loads.length === 0 || entries.some(({ createdAt }) => createdAt < cutover.applied_at));
    const platformPage = entries.some(({ section }) =>
      componentsOf(section).some(({ slot }) => slot.id === "platform.page"),
    );
    const people = new Map<string, "loaded" | "active">();
    if (needsActivity && (data.affectedOrgIds.length > 0 || platformPage)) {
      const activity = await db
        .selectFrom("sessions as s")
        .innerJoin("accounts as a", "a.id", "s.account_id")
        .select("s.account_id")
        .distinct()
        .where("s.last_used_at", ">=", windowStart)
        .where("s.last_used_at", "<=", windowEnd)
        .where((eb) =>
          eb.or([
            ...(data.affectedOrgIds.length > 0
              ? [sql<boolean>`s.current_org_id = ANY(${data.affectedOrgIds}::text[])`]
              : []),
            ...(platformPage
              ? [eb.and([eb("a.is_super_admin", "=", true), eb("a.status", "=", "active")])]
              : []),
          ]),
        )
        .execute();
      for (const { account_id } of activity) people.set(account_id, "active");
    }
    for (const { account_id } of loads) people.set(account_id, "loaded");

    // Hold the erasure fences through insert. A cleanup can only pass its fence after we commit.
    const accounts =
      people.size > 0
        ? await db
            .selectFrom("accounts")
            .select("id")
            .where(sql<boolean>`id = ANY(${[...people.keys()]}::text[])`)
            .where("erasure_requested", "=", false)
            .orderBy("id")
            .forShare()
            .execute()
        : [];
    const accountIds = accounts.map(({ id }) => id);
    const report: BrowserKillExposure = {
      affectedOrgIds: [],
      people: accounts.map(({ id }) => ({ accountId: id, evidence: people.get(id) ?? "active" })),
      tokens: [],
      appSessions: [],
      shares: [],
      auditEvents: [],
    };

    if (accountIds.length > 0) {
      report.tokens = await db
        .selectFrom("api_tokens")
        .select(["id", "account_id as accountId"])
        .where("org_id", "is", null)
        .where("kind", "=", "personal")
        .where(sql<boolean>`account_id = ANY(${accountIds}::text[])`)
        .where("created_at", ">=", windowStart)
        .where("created_at", "<=", windowEnd)
        .$narrowType<{ accountId: string }>()
        .orderBy("id")
        .execute();
      const audit = db
        .selectFrom("audit_events as a")
        .where(sql<boolean>`a.actor_account_id = ANY(${accountIds}::text[])`)
        .where("a.at", ">=", windowStart)
        .where("a.at", "<=", windowEnd);
      report.appSessions = await audit
        .innerJoin("sessions as s", (join) =>
          join
            .on(sql<boolean>`s.id = a.detail->>'sessionId'`)
            .onRef("s.account_id", "=", "a.actor_account_id"),
        )
        .select(["s.id", "s.account_id as accountId"])
        .where("a.org_id", "is", null)
        .where("a.action", "=", "auth.app_signed_in")
        .orderBy("s.id")
        .distinct()
        .execute();
      report.shares = await audit
        .innerJoin("file_shares as s", (join) =>
          join
            .on(sql<boolean>`s.id::text = a.target`)
            .onRef("s.org_id", "=", "a.org_id")
            .onRef("s.created_by", "=", "a.actor_account_id"),
        )
        .select(["s.id", "s.created_by as accountId", "s.org_id as orgId"])
        .where("a.action", "=", "share.created")
        .$narrowType<{ accountId: string }>()
        .orderBy("s.id")
        .distinct()
        .execute();
      report.auditEvents = (
        await audit
          .select(["a.id", "a.actor_account_id as accountId", "a.org_id as orgId"])
          .where("a.action", "in", reviewedActions)
          .$narrowType<{ accountId: string }>()
          .orderBy("a.id")
          .execute()
      ).map(({ id, ...event }) => ({ ...event, id: String(id) }));
    }

    const candidateOrgs = new Set([
      ...data.affectedOrgIds,
      ...report.shares.map(({ orgId }) => orgId),
      ...report.auditEvents.flatMap(({ orgId }) => (orgId === null ? [] : [orgId])),
    ]);
    const orgs =
      candidateOrgs.size > 0
        ? await db
            .selectFrom("orgs")
            .select("id")
            .where(sql<boolean>`id = ANY(${[...candidateOrgs]}::text[])`)
            .where("deleted_at", "is", null)
            .orderBy("id")
            .forShare()
            .execute()
        : [];
    const liveOrgs = new Set(orgs.map(({ id }) => id));
    report.affectedOrgIds = data.affectedOrgIds.filter((id) => liveOrgs.has(id));
    report.shares = report.shares.filter(({ orgId }) => liveOrgs.has(orgId));
    report.auditEvents = report.auditEvents.filter(
      ({ orgId }) => orgId === null || liveOrgs.has(orgId),
    );

    const stored = await db
      .insertInto("extension_kill_exposures")
      .values({
        ...revision,
        builds: builds.map(({ id }) => id),
        suspected_compromise: data.suspectedCompromise ?? false,
        window_start: windowStart,
        window_end: windowEnd,
        report: JSON.stringify(report),
      })
      .onConflict((oc) => oc.columns(["plugin", "version", "sha512", "generation"]).doNothing())
      .returning("id")
      .executeTakeFirst();
    if (stored) await auditBrowserKillExposure(db, data.plugin, stored.id, report);
  }

  async list(plugin: string, reader?: ExposureReader) {
    const rows = await this.kdb.db
      .selectFrom("extension_kill_exposures")
      .selectAll()
      .where("plugin", "=", plugin)
      .orderBy("window_end", "desc")
      .orderBy("id")
      .execute();
    return {
      kills: rows
        .filter((row) => reader === undefined || this.orgVisible(row, reader.orgId))
        .map(summary),
    };
  }

  async detail(plugin: string, killId: string, reader?: ExposureReader) {
    const db = this.kdb.db;
    const row = await db
      .selectFrom("extension_kill_exposures")
      .selectAll()
      .where("plugin", "=", plugin)
      .where("id", "=", killId)
      .executeTakeFirst();
    if (!row || (reader !== undefined && !this.orgVisible(row, reader.orgId)))
      throw reportMissing();
    const report = ExposureReport.parse(row.report);

    if (reader !== undefined) {
      const { accountIds, shareIds } = await scopedBrowserKillIds(
        db,
        reader.orgId,
        report.people.map(({ accountId }) => accountId),
        report.shares,
      );
      const accounts = new Set(accountIds);
      const shares = new Set(shareIds);
      return {
        ...summary(row),
        people: report.people.filter(({ accountId }) => accounts.has(accountId)),
        shares: report.shares.filter(({ id }) => shares.has(id)),
      };
    }

    return {
      ...summary(row),
      ...report,
      people: await this.peopleWithNames(report.people),
      shares: await this.sharesWithNames(report.shares),
    };
  }

  private orgVisible(row: ExposureRow, orgId: string): boolean {
    const { affectedOrgIds, shares } = ExposureReport.parse(row.report);
    return affectedOrgIds.includes(orgId) || shares.some((share) => share.orgId === orgId);
  }

  private async peopleWithNames(people: BrowserKillExposure["people"]) {
    if (people.length === 0) return [];
    const rows = await this.kdb.db
      .selectFrom("accounts")
      .select(["id", "display_name"])
      .where(sql<boolean>`id = ANY(${people.map(({ accountId }) => accountId)}::text[])`)
      .execute();
    const byId = new Map(rows.map(({ id, display_name }) => [id, display_name]));
    return people.map((person) => ({ ...person, name: byId.get(person.accountId) ?? null }));
  }

  private async sharesWithNames(shares: BrowserKillExposure["shares"]) {
    const entries = new Map<string, string[]>();
    for (const { id, orgId } of shares) {
      const list = entries.get(orgId) ?? [];
      list.push(id);
      entries.set(orgId, list);
    }
    const byId = new Map<string, string>();
    for (const [orgId, ids] of entries) {
      const rows = await withOrgScope(orgId, () =>
        this.kdb.db
          .selectFrom("file_shares")
          .select(["id", "name"])
          .where("org_id", "=", orgId)
          .where("id", "in", ids)
          .execute(),
      );
      for (const { id, name } of rows) byId.set(id, name);
    }
    return shares.map((share) => ({ ...share, name: byId.get(share.id) ?? null }));
  }
}
