/** Historical cost and the coverage of its recorded prices. */
export interface UsageCost {
  amounts: Record<string, string>;
  unpricedTokens: number;
  historicalUnknownTokens: number;
}

function sumAmounts(left: string, right: string): string {
  const scaleOf = (amount: string) => amount.split(".")[1]?.length ?? 0;
  const scale = Math.max(scaleOf(left), scaleOf(right));
  const unitsOf = (amount: string) =>
    BigInt(amount.replace(".", "")) * 10n ** BigInt(scale - scaleOf(amount));
  const units = unitsOf(left) + unitsOf(right);
  if (scale === 0) return String(units);
  const digits = String(units < 0n ? -units : units).padStart(scale + 1, "0");
  return `${units < 0n ? "-" : ""}${digits.slice(0, -scale)}.${digits.slice(-scale)}`;
}

export function sumUsageCosts(costs: readonly UsageCost[]): UsageCost {
  const total: UsageCost = { amounts: {}, unpricedTokens: 0, historicalUnknownTokens: 0 };
  for (const cost of costs) {
    for (const [currency, amount] of Object.entries(cost.amounts)) {
      total.amounts[currency] = sumAmounts(total.amounts[currency] ?? "0", amount);
    }
    total.unpricedTokens += cost.unpricedTokens;
    total.historicalUnknownTokens += cost.historicalUnknownTokens;
  }
  return total;
}

export function formatUsageCosts(
  amounts: UsageCost["amounts"],
  locale: string,
  fractionDigits = 6,
): string {
  const entries = Object.entries(amounts);
  return entries
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([currency, amount]) =>
      // Intl uses a decimal string as an exact mathematical value and rounds only for display.
      new Intl.NumberFormat(locale, {
        style: "currency",
        currency,
        currencyDisplay: entries.length > 1 ? "code" : "symbol",
        maximumFractionDigits: fractionDigits,
        minimumFractionDigits: fractionDigits === 2 ? 2 : 0,
      }).format(amount as `${number}`),
    )
    .join(" · ");
}

type CoverageKey = "unpricedTokens" | "historicalUnknownTokens";

export function formatUsageCoverage(
  cost: UsageCost,
  format: (key: CoverageKey, count: number) => string,
): string {
  return (["unpricedTokens", "historicalUnknownTokens"] as const)
    .filter((key) => cost[key] > 0)
    .map((key) => format(key, cost[key]))
    .join(" · ");
}
