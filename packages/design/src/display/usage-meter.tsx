/** A labeled percentage. Unknown readings are absent, while a measured zero is meaningful. */
export function UsageMeter({
  label,
  pct,
  remaining,
  valueText,
}: {
  label: string;
  /** Accessible reading when the bounded bar cannot express the exact value. */
  valueText?: string;
  pct: number;
  /** Opt in for remaining quota. Inclusive cutoffs default to 20 and 5 percent. */
  remaining?: boolean | { warning?: number; danger?: number };
}) {
  if (!Number.isFinite(pct)) return null;
  const value = Math.max(0, Math.min(100, pct > 0 && pct < 1 ? pct : Math.round(pct)));
  const { warning = 20, danger = 5 } = typeof remaining === "object" ? remaining : {};
  const tone = !remaining ? undefined : pct <= danger ? "fail" : pct <= warning ? "warn" : "ok";
  return (
    // biome-ignore lint/a11y/useSemanticElements: a native meter cannot use the shared track and fill.
    <div
      className="cb-meter"
      data-part="meter"
      data-tone={tone}
      role="meter"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={value}
      aria-valuetext={valueText}
    >
      <span style={{ width: `${value}%` }} />
    </div>
  );
}
