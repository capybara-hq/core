import { Inject, Injectable, Optional } from "@nestjs/common";
import { sql } from "kysely";
import { ApiError } from "../errors.js";
import { CacheService } from "../infra/cache/cache.service.js";
import { Cacheable } from "../infra/cache/cacheable.decorator.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { asPlatform } from "../infra/database/org-scope.js";
import { runOutsideTransaction, TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { cacheWriteTierRows } from "../models/cache-write-usage.js";
import {
  addUsageCost,
  emptyUsageCost,
  type GroupedCacheWrite,
  groupedSnapshotCost,
  type UsageCost,
} from "../models/price-snapshot.js";

/** Seam token of the kernel's own tests: a shorter statement timeout and a fixed clock. */
export const ADMIN_USAGE_TIMINGS = Symbol("ADMIN_USAGE_TIMINGS");

export interface AdminUsageTimings {
  /** The aggregate's `statement_timeout` in milliseconds (default 10 000). */
  statementTimeoutMs: number;
  /** The clock "today" is read from (default `Date.now`). */
  now: () => number;
}

/** Days in the window: today and the 6 days before. */
export const USAGE_WINDOW_DAYS = 7;
/** Orgs listed by name; the rest are summed in `otherOrgs`. */
export const USAGE_TOP_ORGS = 10;
/** Seconds one computed week stays cached (shared by every replica, Redis). */
export const USAGE_CACHE_TTL = 300;

const DEFAULT_STATEMENT_TIMEOUT_MS = 10_000;
/** SQLSTATE `query_canceled`: what `statement_timeout` raises. */
const QUERY_CANCELED = "57014";
/** SQLSTATE `invalid_parameter_value`: a zone `Intl` knows but PG's tzdata does not. */
const INVALID_PARAMETER_VALUE = "22023";

const sqlState = (err: unknown): unknown => (err as { code?: unknown } | null)?.code;

/** Tokens of one day; the four chat kinds do not overlap (plugin-sdk `ModelUsage`). */
export interface UsageTokens {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  /** Input tokens of `ctx.models.embed` calls (`model_usage`). */
  embedding: number;
}

/** One calendar day in the requested time zone. */
export interface UsageDay {
  /** `YYYY-MM-DD` in the answer's `tz`. */
  date: string;
  /** Runs created that day (every run: sub-agent and eval replay runs included, D6). */
  runs: number;
  tokens: UsageTokens;
  images: number;
  /** Exact subtotals by recorded currency and token counts for missing prices. */
  cost: UsageCost;
}

/** One org's week: totals only (never per account, agent or conversation; spec §9). */
export interface UsageOrg {
  orgId: string;
  /** The org's name (its id when the org row is gone). */
  name: string;
  runs: number;
  /** Every token kind summed, embeddings included. */
  tokens: number;
  images: number /** As {@link UsageDay.cost}, over the org's week. */;
  cost: UsageCost;
}

/**
 * `AdminUsageService.week(tz)` (admin overview spec §4.3, §5.2): the platform's runs, tokens and
 * estimated cost per calendar day in `tz` over today and the 6 days before, and the 10 orgs that
 * used the most tokens (the rest summed in `otherOrgs`).
 */
export interface AdminUsageWeek {
  /** When the cached aggregate was computed, in UTC. */
  computedAt: string;
  /** Start of the first day in `tz` (ISO 8601, UTC). */
  from: string;
  /** End of today in `tz`, exclusive (ISO 8601, UTC). */
  to: string;
  tz: string;
  /** Retention has removed some detail for these report ranges. */
  retentionCoverage: { usageIncompleteSince: string | null; runsIncompleteSince: string | null };
  /** Exactly 7 days, oldest first, today last; days without usage are zeros. */
  days: UsageDay[];
  /** Nominal currency subtotals over the whole week. */
  cost: UsageCost;
  /** At most 10, by total tokens descending (then runs, then id). */
  orgs: UsageOrg[];
  /** The orgs with usage outside the top 10, summed; `count` 0 when there are none. */
  otherOrgs: { count: number; runs: number; tokens: number; images: number; cost: UsageCost };
}

/** `YYYY-MM-DD` of `at` in `tz`. */
export function dateIn(tz: string, at: number): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date(at));
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  return `${get("year")}-${get("month")}-${get("day")}`;
}

/** The calendar date `days` after `date` (`YYYY-MM-DD`; date arithmetic, no time zone involved). */
export function addDays(date: string, days: number): string {
  const [y, m, d] = date.split("-").map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

interface TokenRow {
  day: string;
  org_id: string;
  price_snapshot: unknown;
  kind: "conversation" | "embedding" | "image_generation";
  images: string;
  input: string;
  output: string;
  cache_read: string;
  cache_write: string;
  cache_write_by_ttl: GroupedCacheWrite[] | null;
}

interface RunRow {
  day: string;
  org_id: string;
  runs: string;
}
/**
 * The admin overview's usage block (spec §4.3, §5.2, §5.4). Three grouped queries over a bounded
 * window (`conversation_events_usage_idx`, `runs_created_idx`, `model_usage_time_idx`) in one
 * read-only transaction with a statement timeout. Usage is priced from recorded snapshots. The
 * answer is cached in Redis for 300 s per time zone and first day. Only org totals are exposed.
 */
@Injectable()
export class AdminUsageService {
  private readonly statementTimeoutMs: number;
  private readonly now: () => number;

  constructor(
    @Inject(KernelDb) private readonly db: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(CacheService) readonly cacheService: CacheService,
    @Optional() @Inject(ADMIN_USAGE_TIMINGS) timings: Partial<AdminUsageTimings> = {},
  ) {
    this.statementTimeoutMs = timings.statementTimeoutMs ?? DEFAULT_STATEMENT_TIMEOUT_MS;
    this.now = timings.now ?? Date.now;
  }

  /**
   * The week ending today in `tz` (an IANA zone the caller validated, `IanaTimeZone`; normalized to
   * its canonical spelling, which the answer echoes and the cache key holds). Throws
   * `admin.usage_unavailable` (503) when the aggregate ran past its statement timeout, and
   * `validation_failed` (400) for a zone PG does not know.
   *
   * Never call it inside a transaction: it leaves the caller's context on purpose (inside one,
   * `@Cacheable` would be bypassed and the read-only transaction would hold a second connection).
   */
  async week(tz: string): Promise<AdminUsageWeek> {
    const zone = new Intl.DateTimeFormat("en-US", { timeZone: tz }).resolvedOptions().timeZone;
    const firstDay = addDays(dateIn(zone, this.now()), -(USAGE_WINDOW_DAYS - 1));
    // org-filter: deployment-wide usage and run totals for the super admin overview
    return runOutsideTransaction(() =>
      asPlatform("admin usage across organizations", () => this.cachedWeek(zone, firstDay)),
    );
  }

  /** The cache key holds the zone and the first day: a new day starts a new entry. */
  @Cacheable({ key: "admin-usage-snapshot:#{0}:#{1}", ttl: USAGE_CACHE_TTL })
  protected async cachedWeek(tz: string, firstDay: string): Promise<AdminUsageWeek> {
    try {
      return await this.aggregate(tz, firstDay);
    } catch (err) {
      if (sqlState(err) === QUERY_CANCELED) {
        throw new ApiError(
          "admin.usage_unavailable",
          "The usage aggregate took too long; try again later",
        );
      }
      if (sqlState(err) === INVALID_PARAMETER_VALUE) {
        throw new ApiError(
          "validation_failed",
          `Unknown time zone ${tz}; pass an IANA time zone name, such as Asia/Shanghai`,
        );
      }
      throw err;
    }
  }

  /** The window's queries, in their own read-only transaction (the timeout must not leak into a caller's). */
  @Transactional({
    propagation: "requires_new",
    accessMode: "read only",
    isolationLevel: "repeatable read",
  })
  protected async aggregate(tz: string, firstDay: string): Promise<AdminUsageWeek> {
    const db = this.db.db;
    // a SET takes no bind parameters; the value is an integer from config or the test seam
    await sql
      .raw(`SET LOCAL statement_timeout = ${Math.max(1, Math.trunc(this.statementTimeoutMs))}`)
      .execute(db);
    const endDay = addDays(firstDay, USAGE_WINDOW_DAYS);
    // the zone's midnights as instants: PG applies the zone's rules, DST days included
    const bounds = await sql<{ from: Date; to: Date }>`
      SELECT (${firstDay}::date)::timestamp AT TIME ZONE ${tz} AS "from",
             (${endDay}::date)::timestamp AT TIME ZONE ${tz} AS "to"
    `.execute(db);
    const { from, to } = bounds.rows[0] as { from: Date; to: Date };
    const q = usageQueries(tz, from, to);
    const tokens = await q.tokens.execute(db);
    const runs = await q.runs.execute(db);
    const modelUsage = await q.modelUsage.execute(db);
    // org-filter: deployment-wide retention coverage for the super admin report
    const {
      rows: [coverage],
    } = await asPlatform("read retention coverage across organizations", () =>
      sql<{ usage: Date | null; runs: Date | null }>`
      SELECT
        min(usage_incomplete_since) FILTER (WHERE usage_incomplete_since < ${to}
          AND usage_incomplete_through >= ${from}) AS usage,
        min(runs_incomplete_since) FILTER (WHERE runs_incomplete_since < ${to}
          AND runs_incomplete_through >= ${from}) AS runs
      FROM capybara.retention_coverage
      WHERE (usage_incomplete_since < ${to} AND usage_incomplete_through >= ${from})
        OR (runs_incomplete_since < ${to} AND runs_incomplete_through >= ${from})
    `.execute(db),
    );
    const result = summarize({
      firstDay,
      tokens: [...tokens.rows, ...modelUsage.rows],
      runs: runs.rows,
    });
    const orgIds = result.top.map((o) => o.orgId);
    const names =
      orgIds.length === 0
        ? []
        : await this.db
            .selectFrom("orgs")
            .select(["id", "name"])
            .where("id", "in", orgIds)
            .execute();
    const nameOf = new Map(names.map((n) => [n.id, n.name]));
    return {
      computedAt: new Date(this.now()).toISOString(),
      from: from.toISOString(),
      to: to.toISOString(),
      tz,
      retentionCoverage: {
        usageIncompleteSince: coverage?.usage?.toISOString() ?? null,
        runsIncompleteSince: coverage?.runs?.toISOString() ?? null,
      },
      days: result.days,
      cost: result.cost,
      orgs: result.top.map((o) => ({ ...o, name: nameOf.get(o.orgId) ?? o.orgId })),
      otherOrgs: result.otherOrgs,
    };
  }
}

/**
 * The three queries take bounded time ranges on the usage and run indexes. Grouping by the price
 * snapshot keeps differently priced calls separate until their subtotals have been calculated.
 */
export function usageQueries(tz: string, from: Date, to: Date) {
  const day = (col: string) =>
    sql<string>`to_char((${sql.ref(col)} AT TIME ZONE ${tz})::date, 'YYYY-MM-DD')`;
  const tokenSum = (field: string) =>
    sql<string>`coalesce(sum(CASE WHEN jsonb_typeof(e.payload->${sql.lit(field)}) = 'number'
      THEN round((e.payload->>${sql.lit(field)})::numeric) END), 0)`;

  const group = (source: ReturnType<typeof sql>) => sql<TokenRow>`
    WITH usage_rows AS NOT MATERIALIZED (${source}), write_tiers AS (
      SELECT e.day, e.org_id, e.kind, e.price_snapshot, t.ttl, sum(t.tokens) AS tokens
      FROM usage_rows e
      CROSS JOIN LATERAL (${cacheWriteTierRows(sql`e.payload`)}) t
      WHERE e.payload ? 'cacheWriteByTtl'
      GROUP BY 1, 2, 3, 4, 5
    ), breakdowns AS (
      SELECT day, org_id, kind, price_snapshot,
             jsonb_agg(jsonb_build_object('ttl', ttl, 'tokens', trunc(tokens)::text) ORDER BY ttl) AS tiers
      FROM write_tiers
      GROUP BY 1, 2, 3, 4
    ), totals AS (
      SELECT e.day, e.org_id, e.kind, e.price_snapshot,
             ${tokenSum("inputTokens")} AS input,
             ${tokenSum("outputTokens")} AS output,
             ${tokenSum("cacheReadTokens")} AS cache_read,
             ${tokenSum("cacheWriteTokens")} AS cache_write,
             ${tokenSum("outputImages")} AS images
      FROM usage_rows e
      GROUP BY 1, 2, 3, 4
    )
    SELECT totals.*, breakdowns.tiers AS cache_write_by_ttl
    FROM totals LEFT JOIN breakdowns USING (day, org_id, kind, price_snapshot)
  `;

  // Usage copied from a source case retains its original run ID. Only usage belonging to the
  // replay conversation's own run reflects a new provider call.
  return {
    tokens: group(sql`
      SELECT ${day("e.created_at")} AS day, c.org_id, 'conversation'::text AS kind,
             coalesce(e.payload->'priceSnapshot', 'null'::jsonb) AS price_snapshot, e.payload
      FROM capybara.conversation_events e
      JOIN capybara.conversations c ON c.id = e.conversation_id
      WHERE e.type = 'usage' AND e.created_at >= ${from} AND e.created_at < ${to}
        AND (c.kind <> 'eval' OR EXISTS (
          SELECT 1 FROM capybara.runs replay_run
          WHERE replay_run.id = e.run_id AND replay_run.conversation_id = c.id
        ))
    `),
    runs: sql<RunRow>`
      SELECT ${day("r.created_at")} AS day, c.org_id, count(*) AS runs
      FROM capybara.runs r
      JOIN capybara.conversations c ON c.id = r.conversation_id
      WHERE r.created_at >= ${from} AND r.created_at < ${to}
      GROUP BY 1, 2
    `,
    modelUsage: group(sql`
      SELECT ${day("u.occurred_at")} AS day, u.org_id, u.kind,
             coalesce(u.price_snapshot, 'null'::jsonb) AS price_snapshot,
             jsonb_build_object(
               'inputTokens', u.input_tokens, 'outputTokens', u.output_tokens,
               'cacheReadTokens', u.cache_read_tokens, 'cacheWriteTokens', u.cache_write_tokens,
               'cacheWriteByTtl', u.cache_write_by_ttl, 'outputImages', u.output_images
             ) AS payload
      FROM capybara.model_usage u
      WHERE u.occurred_at >= ${from} AND u.occurred_at < ${to}
    `),
  };
}

interface OrgAcc {
  orgId: string;
  runs: number;
  tokens: number;
  images: number;
  cost: UsageCost;
}

/** Fold grouped usage into day, week and org totals. */
function summarize(input: { firstDay: string; tokens: TokenRow[]; runs: RunRow[] }): Pick<
  AdminUsageWeek,
  "days" | "cost" | "otherOrgs"
> & {
  top: Omit<UsageOrg, "name">[];
} {
  const days = new Map<string, { day: Omit<UsageDay, "cost">; cost: UsageCost }>();
  for (let i = 0; i < USAGE_WINDOW_DAYS; i++) {
    const date = addDays(input.firstDay, i);
    days.set(date, {
      day: {
        date,
        runs: 0,
        images: 0,
        tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, embedding: 0 },
      },
      cost: emptyUsageCost(),
    });
  }
  const orgs = new Map<string, OrgAcc>();
  const org = (orgId: string): OrgAcc => {
    let o = orgs.get(orgId);
    if (!o) {
      o = { orgId, runs: 0, tokens: 0, images: 0, cost: emptyUsageCost() };
      orgs.set(orgId, o);
    }
    return o;
  };
  const weekCost = emptyUsageCost();
  for (const r of input.tokens) {
    const d = days.get(r.day);
    if (!d) continue;
    const usage = {
      inputTokens: Number(r.input),
      outputTokens: Number(r.output),
      cacheReadTokens: Number(r.cache_read),
      cacheWriteTokens: Number(r.cache_write),
    };
    const total =
      usage.inputTokens + usage.outputTokens + usage.cacheReadTokens + usage.cacheWriteTokens;
    const cost = groupedSnapshotCost(
      r.price_snapshot,
      {
        inputTokens: r.input,
        outputTokens: r.output,
        cacheReadTokens: r.cache_read,
        cacheWriteTokens: r.cache_write,
      },
      r.cache_write_by_ttl ?? [],
    );
    if (r.kind === "embedding") {
      d.day.tokens.embedding += usage.inputTokens;
    } else {
      d.day.tokens.input += usage.inputTokens;
      d.day.tokens.output += usage.outputTokens;
      d.day.tokens.cacheRead += usage.cacheReadTokens;
      d.day.tokens.cacheWrite += usage.cacheWriteTokens;
    }
    const images = Number(r.images);
    d.day.images += images;
    addUsageCost(d.cost, cost);
    addUsageCost(weekCost, cost);
    const o = org(r.org_id);
    o.tokens += total;
    o.images += images;
    addUsageCost(o.cost, cost);
  }
  for (const r of input.runs) {
    const d = days.get(r.day);
    if (!d) continue;
    const n = Number(r.runs);
    d.day.runs += n;
    org(r.org_id).runs += n;
  }

  const ranked = [...orgs.values()].sort(
    (a, b) => b.tokens - a.tokens || b.runs - a.runs || compareStrings(a.orgId, b.orgId),
  );
  const rest = ranked.slice(USAGE_TOP_ORGS);
  const restCost = emptyUsageCost();
  for (const o of rest) addUsageCost(restCost, o.cost);
  return {
    days: [...days.values()].map((d) => ({ ...d.day, cost: d.cost })),
    cost: weekCost,
    top: ranked.slice(0, USAGE_TOP_ORGS).map((o) => ({
      orgId: o.orgId,
      runs: o.runs,
      tokens: o.tokens,
      images: o.images,
      cost: o.cost,
    })),
    otherOrgs: {
      count: rest.length,
      runs: rest.reduce((s, o) => s + o.runs, 0),
      tokens: rest.reduce((s, o) => s + o.tokens, 0),
      images: rest.reduce((s, o) => s + o.images, 0),
      cost: restCost,
    },
  };
}

function compareStrings(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}
