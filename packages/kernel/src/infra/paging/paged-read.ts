import { type SelectQueryBuilder, sql } from "kysely";
import { z } from "zod";
import type { KernelSchemaDb } from "../../db/kernel-schema.js";
import { ApiError } from "../../errors.js";

/**
 * Page-number reads on a snapshot (table pagination spec §2.3): a paged route takes `page`,
 * `size`, its filters and an optional `asOf`, and answers {@link Paged}. Shared by every route a
 * DataTable pages on the server; the snapshot key (`asOf`) is the route's own (an append-only
 * table uses its id, a sortable table its `(sort column, id)`). A table whose rows are edited or
 * deleted in place reads without a snapshot and answers {@link Page} (no `asOf`, no `newer`).
 */

/** The page sizes a table offers (the Pagination select). */
export const PAGE_SIZES = [20, 50, 100] as const;

/** `total` stops counting here; above it `totalCapped` is true and pages past it are refused. */
export const PAGED_TOTAL_CAP = 10_000;

/** `newer` stops counting here. */
export const PAGED_NEWER_CAP = 1_000;

/**
 * One page of a paged route without a snapshot (spec §2.3): a table whose rows are edited or
 * deleted in place (accounts, agents, connectors, an eval run's results) reads by offset alone,
 * and a removed row shifts later pages by one. Such a route has no `asOf` query field and its
 * answer no `asOf` / `newer`: a client reads them as optional.
 */
export interface Page<T> {
  items: T[];
  /** The page read, 1-based. */
  page: number;
  /** Rows per page: 20, 50 or 100. */
  size: number;
  /** The matching rows (under the snapshot, when there is one), at most {@link PAGED_TOTAL_CAP}. */
  total: number;
  /** More rows match than `total` says. */
  totalCapped: boolean;
}

/** One page of a paged route on a snapshot (spec §2.3). */
export interface Paged<T> extends Page<T> {
  /** The snapshot key: pass it back to read the other pages of the same snapshot. */
  asOf: string;
  /** Rows above `asOf` matching the filters, at most {@link PAGED_NEWER_CAP}; 0 without `asOf`. */
  newer: number;
}

/** A {@link Page} from its rows, the query's `page` / `size` and a {@link cappedCount}. */
export function pageOf<T>(
  items: T[],
  q: { page: number; size: number },
  counted: { count: number; capped: boolean },
): Page<T> {
  return {
    items,
    page: q.page,
    size: q.size,
    total: counted.count,
    totalCapped: counted.capped,
  };
}

/**
 * The query fields every paged route takes (spec §2.3), to `extend` a route's filters with. `asOf`
 * is the route's own (its snapshot key format), e.g. {@link bigserialAsOf}.
 */
export const PageQueryFields = {
  page: z.coerce
    .number()
    .int()
    .min(1)
    // the upper bound depends on size: assertReadablePage refuses it with the one message
    .default(1)
    .describe("The page to read, 1-based (default 1)."),
  size: z.coerce
    .number()
    .int()
    .refine((v) => (PAGE_SIZES as readonly number[]).includes(v), "size must be 20, 50 or 100")
    .default(PAGE_SIZES[0])
    .describe("Rows per page: 20, 50 or 100 (default 20)."),
};

/** The largest `bigserial` id; a larger key would make PG refuse the comparison. */
const MAX_BIGINT = 9223372036854775807n;

/** An `asOf` that is a bigserial id (a decimal string), for append-only tables keyed by id. */
export function bigserialAsOf(what: string) {
  return (
    z
      .string()
      .regex(/^\d{1,19}$/, `asOf must be ${what} (digits)`)
      // checks do not abort: only digits reach BigInt
      .refine((v) => !/^\d{1,19}$/.test(v) || BigInt(v) <= MAX_BIGINT, `asOf must be ${what}`)
      .optional()
      .describe(
        `The snapshot: the asOf an earlier page returned (${what}); absent: a new snapshot of the newest rows.`,
      )
  );
}

/**
 * An `asOf` that is a point in time (ISO 8601), for tables whose snapshot is not a row: rows that
 * move up when used (conversations by last activity), or rows keyed by a time and a random id
 * (eval runs). The first read takes it from {@link snapshotNow}; a page then lists the rows whose
 * sort time is at or before it.
 */
export function timeAsOf() {
  return z.iso
    .datetime({ offset: true })
    .optional()
    .describe(
      "The snapshot: the asOf an earlier page returned (an ISO 8601 time); absent: a new snapshot.",
    );
}

/**
 * The database's time now as a {@link timeAsOf} snapshot key: ISO 8601 in UTC with microseconds,
 * as precise as a `timestamptz`, so a key compared back in SQL (`<= $1::timestamptz`) loses
 * nothing. The database's clock, as the `now()` the rows were written with.
 */
export async function snapshotNow(db: KernelSchemaDb): Promise<string> {
  const r = await sql<{ now: string }>`
    SELECT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS now
  `.execute(db);
  const now = r.rows[0]?.now;
  if (now === undefined) throw new Error("SELECT now() returned no row");
  return now;
}

/** The last page a size may read: pages past the counting cap are refused. */
export const lastReadablePage = (size: number): number => Math.ceil(PAGED_TOTAL_CAP / size);

/** Refuses a page past {@link lastReadablePage} (400 `validation_failed`, spec §2.3). */
export function assertReadablePage(page: number, size: number): void {
  const last = lastReadablePage(size);
  if (page > last) {
    throw new ApiError(
      "validation_failed",
      `Page ${page} is past the last readable page (${last} at size ${size}, the first ${PAGED_TOTAL_CAP} rows); narrow the filters to reach older rows`,
      [{ path: "page", message: `page must be at most ${last} for size ${size}` }],
    );
  }
}

/** `OFFSET` of a page. */
export const pageOffset = (page: number, size: number): number => (page - 1) * size;

/**
 * `count(*)` of the rows `query` matches, stopped after `cap` (`SELECT count(*) FROM (… LIMIT
 * cap + 1)`): above `cap` it answers `cap` and `capped` true. `query` is a filtered select whose
 * selection and order are replaced.
 */
export async function cappedCount(
  db: KernelSchemaDb,
  // biome-ignore lint/suspicious/noExplicitAny: any table, any filters
  query: SelectQueryBuilder<any, any, any>,
  cap: number,
): Promise<{ count: number; capped: boolean }> {
  const limited = query
    .clearSelect()
    .clearOrderBy()
    .select(sql<number>`1`.as("one"))
    .limit(cap + 1)
    .as("capped");
  const row = await db
    .selectFrom(limited)
    .select(sql<string>`count(*)`.as("n"))
    .executeTakeFirstOrThrow();
  const n = Number(row.n);
  return n > cap ? { count: cap, capped: true } : { count: n, capped: false };
}
