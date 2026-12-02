import type { CacheWriteByTtl, ModelUsage } from "@capybara-hq/plugin-sdk";
import { validateCacheWriteByTtl } from "@capybara-hq/plugin-sdk";
import { jsonArrayFrom } from "kysely/helpers/postgres";
import { z } from "zod";
import type { KernelSchemaDb } from "../db/kernel-schema.js";
import { costOfUsageTotals, priceKey } from "./prices.js";

export const PriceCurrency = z
  .string()
  .regex(/^[A-Z]{3}$/, "must be a 3-letter ISO 4217 currency code");
export const DEFAULT_PRICE_CURRENCY = "USD";

const base = z.object({
  version: z.literal(1),
  currency: PriceCurrency,
});
const rate = z.number().nonnegative();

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
            "input_per_mtok",
            "output_per_mtok",
            "cache_read_per_mtok",
            "cache_write_per_mtok",
            "cache_write_per_mtok_by_ttl",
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
      inputPerMTok: Number(row.input_per_mtok),
      outputPerMTok: Number(row.output_per_mtok),
      cacheReadPerMTok: row.cache_read_per_mtok === null ? null : Number(row.cache_read_per_mtok),
      cacheWritePerMTok:
        row.cache_write_per_mtok === null ? null : Number(row.cache_write_per_mtok),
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
  amounts: Record<string, number>;
  /** At least one usage record had no known price. */
  partial: boolean;
}

export const emptyUsageCost = (): UsageCost => ({ amounts: {}, partial: false });

export function addUsageCost(target: UsageCost, source: UsageCost): void {
  for (const [currency, amount] of Object.entries(source.amounts)) {
    target.amounts[currency] = (target.amounts[currency] ?? 0) + amount;
  }
  target.partial ||= source.partial;
}

export function snapshotCost(
  snapshot: unknown,
  usage: ModelUsage,
  classifiedWrites: readonly CacheWriteByTtl[] = validateCacheWriteByTtl(usage) === null
    ? (usage.cacheWriteByTtl ?? [])
    : [],
): UsageCost {
  const parsed = PriceSnapshotSchema.safeParse(snapshot).data;
  if (parsed?.status !== "priced") return { amounts: {}, partial: true };
  const amount = costOfUsageTotals(usage, parsed, classifiedWrites);
  return { amounts: { [parsed.currency]: amount ?? 0 }, partial: false };
}
