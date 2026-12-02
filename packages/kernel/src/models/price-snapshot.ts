import type { ModelUsage } from "@capybara-hq/plugin-sdk";
import { validateCacheWriteByTtl } from "@capybara-hq/plugin-sdk";
import { sql } from "kysely";
import { jsonArrayFrom } from "kysely/helpers/postgres";
import { z } from "zod";
import type { KernelSchemaDb } from "../db/kernel-schema.js";
import { priceKey } from "./prices.js";

export const PriceCurrency = z
  .string()
  .regex(/^[A-Z]{3}$/, "must be a 3-letter ISO 4217 currency code");
export const DEFAULT_PRICE_CURRENCY = "USD";

const base = z.object({
  version: z.literal(1),
  currency: PriceCurrency,
});
const rate = z.string().regex(/^\d+(?:\.\d+)?$/);

export const PriceSnapshotSchema = z.discriminatedUnion("status", [
  base.extend({
    status: z.literal("priced"),
    inputPerMTok: rate,
    outputPerMTok: rate,
    cacheReadPerMTok: rate.nullable(),
    cacheWritePerMTok: rate.nullable(),
    cacheWritePerMTokByTtl: z.record(z.string(), rate).optional(),
  }),
  base.extend({ status: z.literal("unpriced") }),
]);
export type PriceSnapshot = z.infer<typeof PriceSnapshotSchema>;

interface ModelRef {
  provider: string;
  model: string;
}

/** Read the setting and the requested rates in one statement in the caller's usage transaction. */
export async function readPriceSnapshots(db: KernelSchemaDb, models: readonly ModelRef[]) {
  const { currency: stored, prices } = await db
    .selectNoFrom((eb) => [
      eb
        .selectFrom("deployment_settings")
        .select("value")
        .where("key", "=", "priceCurrency")
        .as("currency"),
      jsonArrayFrom(
        eb
          .selectFrom("model_prices")
          .select([
            "provider",
            "model",
            sql<string>`input_per_mtok::text`.as("input_per_mtok"),
            sql<string>`output_per_mtok::text`.as("output_per_mtok"),
            sql<string | null>`cache_read_per_mtok::text`.as("cache_read_per_mtok"),
            sql<string | null>`cache_write_per_mtok::text`.as("cache_write_per_mtok"),
            sql<Record<string, string>>`(
              SELECT coalesce(jsonb_object_agg(key, value), '{}'::jsonb)
              FROM jsonb_each_text(cache_write_per_mtok_by_ttl)
            )`.as("cache_write_per_mtok_by_ttl"),
          ])
          .where((p) =>
            p.or(
              models.map(({ provider, model }) =>
                p.and([p("provider", "=", provider), p("model", "=", model)]),
              ),
            ),
          ),
      ).as("prices"),
    ])
    .executeTakeFirstOrThrow();
  const currency = PriceCurrency.safeParse(stored).data ?? DEFAULT_PRICE_CURRENCY;
  const snapshots = new Map<string, PriceSnapshot>();
  for (const row of prices) {
    snapshots.set(priceKey(row.provider, row.model), {
      version: 1,
      status: "priced",
      currency,
      inputPerMTok: row.input_per_mtok,
      outputPerMTok: row.output_per_mtok,
      cacheReadPerMTok: row.cache_read_per_mtok,
      cacheWritePerMTok: row.cache_write_per_mtok,
      cacheWritePerMTokByTtl: row.cache_write_per_mtok_by_ttl,
    });
  }
  return (ref: ModelRef): PriceSnapshot =>
    snapshots.get(priceKey(ref.provider, ref.model)) ?? {
      version: 1,
      status: "unpriced",
      currency,
    };
}

export async function readPriceSnapshot(
  db: KernelSchemaDb,
  model: ModelRef,
): Promise<PriceSnapshot> {
  return (await readPriceSnapshots(db, [model]))(model);
}

export interface UsageCost {
  /** Exact decimal amounts in each recorded currency. */
  amounts: Record<string, string>;
  unpricedTokens: number;
  historicalUnknownTokens: number;
}

export const emptyUsageCost = (): UsageCost => ({
  amounts: {},
  unpricedTokens: 0,
  historicalUnknownTokens: 0,
});

interface Decimal {
  units: bigint;
  scale: number;
}

function decimal(text: string): Decimal {
  const point = text.indexOf(".");
  return {
    units: BigInt(text.replace(".", "")),
    scale: point < 0 ? 0 : text.length - point - 1,
  };
}

function addDecimal(a: Decimal, b: Decimal): Decimal {
  const scale = Math.max(a.scale, b.scale);
  return {
    units: a.units * 10n ** BigInt(scale - a.scale) + b.units * 10n ** BigInt(scale - b.scale),
    scale,
  };
}

function decimalText({ units, scale }: Decimal): string {
  if (scale === 0) return String(units);
  const digits = String(units < 0n ? -units : units).padStart(scale + 1, "0");
  const fraction = digits.slice(-scale).replace(/0+$/, "");
  return `${units < 0n ? "-" : ""}${digits.slice(0, -scale)}${fraction ? `.${fraction}` : ""}`;
}

export function addUsageCost(target: UsageCost, source: UsageCost): void {
  for (const [currency, amount] of Object.entries(source.amounts)) {
    target.amounts[currency] = decimalText(
      addDecimal(decimal(target.amounts[currency] ?? "0"), decimal(amount)),
    );
  }
  target.unpricedTokens += source.unpricedTokens;
  target.historicalUnknownTokens += source.historicalUnknownTokens;
}

type UsageTokens = Record<
  "inputTokens" | "outputTokens" | "cacheReadTokens" | "cacheWriteTokens",
  number | string
>;

export interface GroupedCacheWrite {
  ttl: number;
  tokens: number | string;
}

export function snapshotCost(snapshot: unknown, usage: ModelUsage): UsageCost {
  const classified = validateCacheWriteByTtl(usage) === null ? usage.cacheWriteByTtl : undefined;
  return groupedSnapshotCost(snapshot, usage, classified ?? []);
}

export function groupedSnapshotCost(
  snapshot: unknown,
  usage: UsageTokens,
  classifiedWrites: readonly GroupedCacheWrite[],
): UsageCost {
  const cost = emptyUsageCost();
  const price = PriceSnapshotSchema.safeParse(snapshot).data;
  const input = BigInt(usage.inputTokens);
  const output = BigInt(usage.outputTokens);
  const read = BigInt(usage.cacheReadTokens);
  let write = BigInt(usage.cacheWriteTokens);
  if (price?.status !== "priced") {
    const tokens = Number(input + output + read + write);
    if (price?.status === "unpriced") cost.unpricedTokens = tokens;
    else cost.historicalUnknownTokens = tokens;
    return cost;
  }

  // Rates are currency units per million tokens, so rate times tokens gives exact micro-units.
  let micros: Decimal = { units: 0n, scale: 0 };
  const add = (tokens: bigint, rate: string) => {
    const exact = decimal(rate);
    micros = addDecimal(micros, { units: tokens * exact.units, scale: exact.scale });
  };
  const writeRate = price.cacheWritePerMTok ?? price.inputPerMTok;
  add(input, price.inputPerMTok);
  add(output, price.outputPerMTok);
  add(read, price.cacheReadPerMTok ?? price.inputPerMTok);
  for (const { ttl, tokens } of classifiedWrites) {
    const count = BigInt(tokens);
    add(count, price.cacheWritePerMTokByTtl?.[ttl] ?? writeRate);
    write -= count;
  }
  add(write, writeRate);
  cost.amounts[price.currency] = decimalText({ units: micros.units, scale: micros.scale + 6 });
  return cost;
}
