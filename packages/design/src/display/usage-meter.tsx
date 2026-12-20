/** A labeled percentage. Unknown readings are absent, while a measured zero is meaningful. */
export function UsageMeter({ label, pct }: { label: string; pct: number }) {
  if (!Number.isFinite(pct)) return null;
  const value = Math.max(0, Math.min(100, Math.round(pct)));
  return (
    // biome-ignore lint/a11y/useSemanticElements: a native meter cannot use the shared track and fill.
    <div
      className="cb-meter"
      data-part="meter"
      role="meter"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={value}
    >
      <span style={{ width: `${value}%` }} />
    </div>
  );
}
