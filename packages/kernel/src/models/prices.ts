import {
  type CacheWriteByTtl,
  type ModelUsage,
  validateCacheWriteByTtl,
} from "@capybara-hq/plugin-sdk";
import { Inject, Injectable } from "@nestjs/common";
import { z } from "zod";
import { ApiError } from "../errors.js";
import { audit } from "../identity/audit.js";
import { SuperAdminLock } from "../identity/super-admin.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";

/** Administrator-set prices per million tokens in the deployment's currency. */
export interface ModelPrice {
  provider: string;
  model: string;
  inputPerMTok: number;
  outputPerMTok: number;
  cacheReadPerMTok: number | null;
  cacheWritePerMTok: number | null;
  /** Keys are TTLs in seconds. An absent rate inherits the generic cache-write price. */
  cacheWritePerMTokByTtl?: Record<string, number> | undefined;
}

/** 价格表：键为 {@link priceKey}（`${provider}\n${model}`）。 */
export type PriceTable = ReadonlyMap<string, ModelPrice>;

/** 价格表的键。供应商名与模型 id 不含换行，拼接不会撞键。 */
export const priceKey = (provider: string, model: string): string => `${provider}\n${model}`;

/** Estimates a call's cost from its validated write breakdown, or the generic rates. */
export function costOf(
  usage: ModelUsage,
  price: Omit<ModelPrice, "provider" | "model"> | undefined,
): number | null {
  const classifiedWrites =
    validateCacheWriteByTtl(usage) === null ? usage.cacheWriteByTtl : undefined;
  return costOfUsageTotals(usage, price, classifiedWrites);
}

/** Group totals can include both classified and unclassified writes. */
export function costOfUsageTotals(
  usage: ModelUsage,
  price: Omit<ModelPrice, "provider" | "model"> | undefined,
  classifiedWrites: readonly CacheWriteByTtl[] = [],
): number | null {
  if (price === undefined) return null;
  const cacheRead = price.cacheReadPerMTok ?? price.inputPerMTok;
  const cacheWrite = price.cacheWritePerMTok ?? price.inputPerMTok;
  let unclassified = usage.cacheWriteTokens;
  let writeCost = 0;
  for (const { ttl, tokens } of classifiedWrites) {
    writeCost += tokens * (price.cacheWritePerMTokByTtl?.[ttl] ?? cacheWrite);
    unclassified -= tokens;
  }
  return (
    (usage.inputTokens * price.inputPerMTok +
      usage.outputTokens * price.outputPerMTok +
      usage.cacheReadTokens * cacheRead +
      writeCost +
      unclassified * cacheWrite) /
    1_000_000
  );
}

/** Price per million tokens, between zero and one million inclusive. */
const PerMTok = z.number().min(0).max(1_000_000);
const TtlSeconds = z
  .string()
  .regex(/^[1-9][0-9]*$/)
  .refine((key) => Number.isSafeInteger(Number(key)));
const Name = z.string().min(1).max(200);

/** `PUT /api/v1/admin/model-prices` 的 body：设一个价格，或 `price: null` 删除。 */
export const MODEL_PRICE_PUT = z.union([
  z
    .object({
      provider: Name,
      model: Name,
      inputPerMTok: PerMTok,
      outputPerMTok: PerMTok,
      cacheReadPerMTok: PerMTok.nullable(),
      cacheWritePerMTok: PerMTok.nullable(),
      cacheWritePerMTokByTtl: z.record(TtlSeconds, PerMTok).exactOptional(),
    })
    .strict(),
  z.object({ provider: Name, model: Name, price: z.null() }).strict(),
]);
export type ModelPricePut = z.infer<typeof MODEL_PRICE_PUT>;

const num = (v: string): number => Number(v);
const numOrNull = (v: string | null): number | null => (v === null ? null : Number(v));

/** 模型价格（PG `model_prices`）：每次读都查库，不在进程内缓存（多副本下改价立刻生效）。 */
@Injectable()
export class PricesService {
  constructor(
    @Inject(KernelDb) private readonly db: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(SuperAdminLock) private readonly adminLock: SuperAdminLock,
  ) {}

  /** 全部价格，按 provider、model 排序。 */
  async list(): Promise<ModelPrice[]> {
    const rows = await this.db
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
      .orderBy("provider")
      .orderBy("model")
      .execute();
    return rows.map((r) => ({
      provider: r.provider,
      model: r.model,
      inputPerMTok: num(r.input_per_mtok),
      outputPerMTok: num(r.output_per_mtok),
      cacheReadPerMTok: numOrNull(r.cache_read_per_mtok),
      cacheWritePerMTok: numOrNull(r.cache_write_per_mtok),
      ...(Object.keys(r.cache_write_per_mtok_by_ttl).length > 0 && {
        cacheWritePerMTokByTtl: r.cache_write_per_mtok_by_ttl,
      }),
    }));
  }

  /** 价格表（按 {@link priceKey} 查）。 */
  async table(): Promise<PriceTable> {
    return new Map((await this.list()).map((p) => [priceKey(p.provider, p.model), p]));
  }

  /**
   * 设置或删除（`price: null`）一个模型的价格：事务内取超级管理员锁并复核发起人仍是活跃超级管理员
   * （否则 `forbidden`），写审计 `model_price.updated` / `model_price.deleted`。
   */
  async put(
    input: ModelPrice | { provider: string; model: string; price: null },
    actorAccountId: string,
    actorTokenId?: string,
    /** Merged into the audit detail (the Platform tool's `via: "agent"`). */
    auditDetail?: Record<string, unknown>,
  ): Promise<void> {
    const check = MODEL_PRICE_PUT.safeParse(input);
    if (!check.success) {
      throw new ApiError(
        "validation_failed",
        "Invalid model price",
        check.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })),
      );
    }
    await this.write(check.data, actorAccountId, actorTokenId, auditDetail);
  }

  /** The write of {@link put}, under the super admin lock. */
  @Transactional()
  private async write(
    v: ModelPricePut,
    actorAccountId: string,
    actorTokenId: string | undefined,
    auditDetail: Record<string, unknown> | undefined,
  ): Promise<void> {
    await this.adminLock.lockAndAuthorize(actorAccountId);
    const target = `${v.provider}/${v.model}`;
    if ("price" in v) {
      await this.db
        .deleteFrom("model_prices")
        .where("provider", "=", v.provider)
        .where("model", "=", v.model)
        .execute();
      await audit(this.db.db, {
        actorAccountId,
        ...(actorTokenId !== undefined && { actorTokenId }),
        action: "model_price.deleted",
        target,
        detail: { provider: v.provider, model: v.model, ...auditDetail },
      });
      return;
    }
    const values = {
      input_per_mtok: v.inputPerMTok,
      output_per_mtok: v.outputPerMTok,
      cache_read_per_mtok: v.cacheReadPerMTok,
      cache_write_per_mtok: v.cacheWritePerMTok,
      ...(v.cacheWritePerMTokByTtl !== undefined && {
        cache_write_per_mtok_by_ttl: JSON.stringify(v.cacheWritePerMTokByTtl),
      }),
      updated_by: actorAccountId,
    };
    await this.db
      .insertInto("model_prices")
      .values({ provider: v.provider, model: v.model, ...values })
      .onConflict((oc) =>
        oc.columns(["provider", "model"]).doUpdateSet({ ...values, updated_at: new Date() }),
      )
      .execute();
    await audit(this.db.db, {
      actorAccountId,
      ...(actorTokenId !== undefined && { actorTokenId }),
      action: "model_price.updated",
      target,
      detail: { ...v, ...auditDetail },
    });
  }
}
