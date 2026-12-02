/** Historical usage cost expressed in the currencies recorded with that usage. */
export interface UsageCost {
  amounts: Record<string, number>;
  partial: boolean;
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
      new Intl.NumberFormat(locale, {
        style: "currency",
        currency,
        currencyDisplay: entries.length > 1 ? "code" : "symbol",
        maximumFractionDigits: fractionDigits,
        minimumFractionDigits: fractionDigits === 2 ? 2 : 0,
      }).format(amount),
    )
    .join(" · ");
}
