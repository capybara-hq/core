import { createHash } from "node:crypto";
import type { ModelUsage } from "@capybara-hq/plugin-sdk";
import { sql } from "kysely";
import { jsonArrayFrom } from "kysely/helpers/postgres";
import type { KernelSchemaDb } from "../db/kernel-schema.js";
import {
  DEFAULT_PRICE_CURRENCY,
  PriceCurrency,
  type PriceSnapshot,
  snapshotCost,
} from "./price-snapshot.js";

export interface SettledUsageTotals {
  tokens: string;
  amounts: Record<string, string>;
  unpricedTokens: string;
  historicalUnknownTokens: string;
}

export interface SettledModelUsage {
  priceCurrency: string;
  periodStart: string;
  resetAt: string;
  coverageStart: string;
  org: SettledUsageTotals;
  member: SettledUsageTotals | null;
}

function monthStart(at: Date): Date {
  const start = new Date(at);
  start.setUTCDate(1);
  start.setUTCHours(0, 0, 0, 0);
  return start;
}

export function settledUsageBucket(snapshot: PriceSnapshot | null): string {
  return snapshot?.status === "priced" ? snapshot.currency : (snapshot?.status ?? "unknown");
}

/** Caller owns the usage transaction and has established that this usage record is new. */
export async function recordSettledModelUsage(
  db: KernelSchemaDb,
  input: {
    orgId: string;
    usageSourceId: string;
    accountId: string | null;
    at: Date;
    usage: ModelUsage;
    snapshot: PriceSnapshot | null;
  },
): Promise<void> {
  const { orgId, usageSourceId, accountId, at, usage, snapshot } = input;
  const shard = createHash("sha256").update(usageSourceId).digest().readUInt8(0) % 16;
  const cost = snapshotCost(snapshot, usage);
  const tokens =
    BigInt(usage.inputTokens) +
    BigInt(usage.outputTokens) +
    BigInt(usage.cacheReadTokens) +
    BigInt(usage.cacheWriteTokens);
  const bucket = settledUsageBucket(snapshot);
  const row = {
    org_id: orgId,
    period_start: monthStart(at).toISOString().slice(0, 10),
    bucket,
    tokens: tokens.toString(),
    amount: cost.amounts[bucket] ?? "0",
  };
  await db
    .insertInto("model_budget_org_usage")
    .values({ ...row, shard })
    .onConflict((oc) =>
      oc.columns(["org_id", "period_start", "bucket", "shard"]).doUpdateSet({
        tokens: sql`model_budget_org_usage.tokens + excluded.tokens`,
        amount: sql`model_budget_org_usage.amount + excluded.amount`,
      }),
    )
    .execute();
  if (accountId !== null) {
    await db
      .insertInto("model_budget_member_usage")
      .values({ ...row, account_id: accountId })
      .onConflict((oc) =>
        oc.columns(["org_id", "account_id", "period_start", "bucket"]).doUpdateSet({
          tokens: sql`model_budget_member_usage.tokens + excluded.tokens`,
          amount: sql`model_budget_member_usage.amount + excluded.amount`,
        }),
      )
      .execute();
  }
}

function totals(rows: { bucket: string; tokens: string; amount: string }[]): SettledUsageTotals {
  const result: SettledUsageTotals = {
    tokens: "0",
    unpricedTokens: "0",
    historicalUnknownTokens: "0",
    amounts: {},
  };
  let tokens = 0n;
  for (const row of rows) {
    tokens += BigInt(row.tokens);
    if (row.bucket === "unpriced") result.unpricedTokens = row.tokens;
    else if (row.bucket === "unknown") result.historicalUnknownTokens = row.tokens;
    else result.amounts[row.bucket] = row.amount;
  }
  result.tokens = tokens.toString();
  return result;
}

export async function readSettledModelUsage(
  db: KernelSchemaDb,
  orgId: string,
  accountId: string | null,
  at: Date,
): Promise<SettledModelUsage> {
  const start = monthStart(at);
  const period = start.toISOString().slice(0, 10);
  const reset = new Date(start);
  reset.setUTCMonth(reset.getUTCMonth() + 1);
  // Cast before JSON aggregation so the driver never parses large integer or decimal values as floats.
  const columns = [
    "bucket",
    sql<string>`tokens::text`.as("tokens"),
    sql<string>`amount::text`.as("amount"),
  ] as const;
  const result = await db
    .selectFrom("_migrations")
    .where("name", "=", "0216_model_budget_counters.sql")
    .select("applied_at")
    .select((eb) => [
      eb
        .selectFrom("deployment_settings")
        .select("value")
        .where("key", "=", "priceCurrency")
        .as("price_currency"),
      jsonArrayFrom(
        eb
          .selectFrom("model_budget_org_usage")
          .select([
            "bucket",
            sql<string>`sum(tokens)::text`.as("tokens"),
            sql<string>`sum(amount)::text`.as("amount"),
          ])
          .groupBy("bucket")
          .where("org_id", "=", orgId)
          .where("period_start", "=", period),
      ).as("org"),
      jsonArrayFrom(
        eb
          .selectFrom("model_budget_member_usage")
          .select(columns)
          .where("org_id", "=", orgId)
          .where("period_start", "=", period)
          .where("account_id", "=", sql<string>`${accountId}`),
      ).as("member"),
    ])
    .executeTakeFirstOrThrow();
  return {
    priceCurrency: PriceCurrency.safeParse(result.price_currency).data ?? DEFAULT_PRICE_CURRENCY,
    periodStart: start.toISOString(),
    resetAt: reset.toISOString(),
    coverageStart: new Date(Math.max(result.applied_at.getTime(), start.getTime())).toISOString(),
    org: totals(result.org),
    member: accountId === null ? null : totals(result.member),
  };
}
