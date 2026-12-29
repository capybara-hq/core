import { z } from "zod";
import type { KernelSchemaDb } from "../db/kernel-schema.js";
import { PriceCurrency } from "./price-snapshot.js";

const SpendSchema = z.strictObject({
  amount: z.string().regex(/^\d{1,30}(?:\.\d{1,18})?$/),
  currency: PriceCurrency,
});
export const ModelBudgetSchema = z.strictObject({
  tokens: z.number().int().nonnegative().optional(),
  spend: SpendSchema.optional(),
});
export type ModelBudget = z.infer<typeof ModelBudgetSchema> & { currencyConflict?: boolean };
export const PlatformModelBudgetsSchema = z.strictObject({
  orgDefault: ModelBudgetSchema.optional(),
  orgCeiling: ModelBudgetSchema.optional(),
  memberDefault: ModelBudgetSchema.optional(),
  memberCeiling: ModelBudgetSchema.optional(),
});
export type PlatformModelBudgets = z.infer<typeof PlatformModelBudgetsSchema>;
export const OrgModelBudgetsSchema = z.strictObject({
  org: ModelBudgetSchema.optional(),
  memberDefault: ModelBudgetSchema.optional(),
});
export const MemberBudgetBody = z.strictObject({ budget: ModelBudgetSchema.nullable() });

export const PLATFORM_MODEL_BUDGET_CACHE_KEY = "model-budget:platform";
export const orgModelBudgetCacheKey = (orgId: string) => `model-budget:org:${orgId}`;

export async function readPlatformModelBudgets(
  db: KernelSchemaDb,
  opts?: { strict: boolean },
): Promise<PlatformModelBudgets> {
  const row = await db
    .selectFrom("deployment_settings")
    .select("value")
    .where("key", "=", "modelBudgets")
    .executeTakeFirst();
  if (!row) return {};
  if (opts?.strict) return PlatformModelBudgetsSchema.parse(row.value);
  return PlatformModelBudgetsSchema.safeParse(row.value).data ?? {};
}

/** Compare unsigned decimal strings from settings or PostgreSQL without rounding. */
export function compareBudgetAmounts(a: string, b: string): number {
  const [aWhole, aFraction = ""] = a.split(".");
  const [bWhole, bFraction = ""] = b.split(".");
  const scale = Math.max(aFraction.length, bFraction.length);
  const left = BigInt(aWhole + aFraction.padEnd(scale, "0"));
  const right = BigInt(bWhole + bFraction.padEnd(scale, "0"));
  if (left < right) return -1;
  return left > right ? 1 : 0;
}

function constrain(budget: ModelBudget, ceiling: ModelBudget = {}): ModelBudget {
  const result = { ...budget };
  if (ceiling.tokens !== undefined)
    result.tokens = Math.min(budget.tokens ?? ceiling.tokens, ceiling.tokens);
  if (ceiling.spend) {
    if (budget.spend && budget.spend.currency !== ceiling.spend.currency)
      result.currencyConflict = true;
    else if (!budget.spend || compareBudgetAmounts(ceiling.spend.amount, budget.spend.amount) < 0)
      result.spend = ceiling.spend;
  }
  return result;
}

export const StoredMemberBudgetsSchema = z
  .custom<Record<string, unknown>>((v) => v !== null && typeof v === "object" && !Array.isArray(v))
  .optional();

const StoredFields = z.object({
  modelBudgets: OrgModelBudgetsSchema.optional(),
  memberModelBudgets: StoredMemberBudgetsSchema,
});

export function readMemberBudget(raw: unknown, accountId: string) {
  return budgetForAccount(StoredFields.parse(raw ?? {}).memberModelBudgets, accountId);
}

function budgetForAccount(map: Record<string, unknown> | undefined, accountId: string) {
  return map && Object.hasOwn(map, accountId) ? ModelBudgetSchema.parse(map[accountId]) : null;
}

/** Resolves the member default when the caller supplies no account. Org-only admission ignores it. */
export function resolveModelBudgets(
  platform: PlatformModelBudgets,
  raw: unknown,
  accountId?: string | null,
) {
  const { modelBudgets, memberModelBudgets } = StoredFields.parse(raw ?? {});
  const individual = accountId ? budgetForAccount(memberModelBudgets, accountId) : null;
  return {
    org: constrain({ ...platform.orgDefault, ...modelBudgets?.org }, platform.orgCeiling),
    member: constrain(
      { ...platform.memberDefault, ...modelBudgets?.memberDefault, ...individual },
      platform.memberCeiling,
    ),
  };
}
