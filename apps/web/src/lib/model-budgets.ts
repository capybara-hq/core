export interface ModelBudget {
  tokens?: number;
  spend?: { amount: string; currency: string };
}

export interface EffectiveBudget extends ModelBudget {
  currencyConflict?: boolean;
}

export const platformBudgetKeys = [
  "orgDefault",
  "orgCeiling",
  "memberDefault",
  "memberCeiling",
] as const;
export const orgBudgetKeys = ["org", "memberDefault"] as const;
export type PlatformBudgets = Partial<Record<(typeof platformBudgetKeys)[number], ModelBudget>>;
export type OrgBudgets = Partial<Record<(typeof orgBudgetKeys)[number], ModelBudget>>;

interface Totals {
  tokens: string;
  amounts: Record<string, string>;
  unpricedTokens: string;
  historicalUnknownTokens: string;
}

export interface BudgetUsage {
  org: Totals;
  member: Totals | null;
  periodStart: string;
  resetAt: string;
  coverageStart: string;
  priceCurrency: string;
}

export type BudgetDraft = { tokens: string; amount: string; currency: string };
export function draftOf(budget?: ModelBudget | null): BudgetDraft {
  return {
    tokens: budget?.tokens?.toString() ?? "",
    amount: budget?.spend?.amount ?? "",
    currency: budget?.spend?.currency ?? "",
  };
}

export const validCount = (s: string) =>
  s === "" || (/^\d+$/.test(s) && Number.isSafeInteger(Number(s)));
export function budgetErrors(d: BudgetDraft) {
  return {
    tokens: !validCount(d.tokens),
    amount:
      (d.amount !== "" && !/^\d{1,30}(?:\.\d{1,18})?$/.test(d.amount)) ||
      (d.currency !== "" && d.amount === ""),
    currency: d.currency !== "" && !/^[A-Z]{3}$/.test(d.currency),
  };
}
export function readBudgets<K extends string>(
  keys: readonly K[],
  saved: Partial<Record<K, ModelBudget>> | undefined,
  draft: Partial<Record<K, BudgetDraft>>,
  currency: string,
) {
  const budgets: Partial<Record<K, ModelBudget>> = {};
  let valid = true;
  let changed = false;
  for (const key of keys) {
    const original = draftOf(saved?.[key]);
    const d = draft[key] ?? original;
    if (
      d.tokens !== original.tokens ||
      d.amount !== original.amount ||
      d.currency !== original.currency
    )
      changed = true;
    if (Object.values(budgetErrors(d)).some(Boolean)) valid = false;
    if (d.tokens !== "" || d.amount !== "")
      budgets[key] = {
        ...(d.tokens !== "" && { tokens: Number(d.tokens) }),
        ...(d.amount !== "" && { spend: { amount: d.amount, currency: d.currency || currency } }),
      };
  }
  return { budgets, valid, changed };
}

const budgetCodes = new Set([
  "model.budget_exceeded",
  "model.budget_currency_mismatch",
  "model.budget_unavailable",
]);
export const isBudgetError = (code: string) => budgetCodes.has(code);

export interface BudgetFailure {
  scope?: "org" | "member";
  constraint?: "tokens" | "spend";
  resetAt?: string;
}
export function budgetFailure(raw: unknown): BudgetFailure {
  if (!raw || typeof raw !== "object") return {};
  const d = raw as Record<string, unknown>;
  return {
    ...((d.scope === "org" || d.scope === "member") && { scope: d.scope }),
    ...((d.constraint === "tokens" || d.constraint === "spend") && { constraint: d.constraint }),
    ...(typeof d.resetAt === "string" &&
      /^\d{4}-\d\d-\d\dT/.test(d.resetAt) &&
      Number.isFinite(Date.parse(d.resetAt)) && { resetAt: d.resetAt }),
  };
}
