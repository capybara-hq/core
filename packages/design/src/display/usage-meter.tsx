import { type ReactNode, useRef, useState } from "react";
import { IconButton } from "../controls/button";
import { Tooltip } from "./tooltip";

/** A labeled percentage. Unknown readings are absent, while a measured zero is meaningful. */
export function UsageMeter({
  label,
  pct,
  remaining,
  valueText,
  ringDetails,
}: {
  label: string;
  ringDetails?: ReactNode;
  /** Accessible reading when the bounded bar cannot express the exact value. */
  valueText?: string;
  pct: number;
  /** Opt in for remaining quota. Inclusive cutoffs default to 20 and 5 percent. */
  remaining?: boolean | { warning?: number; danger?: number };
}) {
  if (!Number.isFinite(pct)) return null;
  const value = Math.max(0, Math.min(100, pct > 0 && pct < 1 ? pct : Math.round(pct)));
  const { warning = 20, danger = 5 } = typeof remaining === "object" ? remaining : {};
  let tone: "fail" | "warn" | "ok" | undefined;
  if (remaining) {
    if (pct <= danger) tone = "fail";
    else if (pct <= warning) tone = "warn";
    else tone = "ok";
  }
  if (ringDetails != null)
    return <QuotaRing value={value} label={label} tone={tone} details={ringDetails} />;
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

function QuotaRing({
  value,
  label,
  tone,
  details,
}: {
  value: number;
  label: string;
  tone: "warn" | "ok" | "fail" | undefined;
  details: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const panel = useRef<HTMLDivElement>(null);
  return (
    <Tooltip
      content={
        <div className="cb-quota-details" ref={panel}>
          {details}
        </div>
      }
      open={open}
      onOpenChange={setOpen}
    >
      <IconButton
        title=""
        onKeyDown={(event) => {
          if (!open || !panel.current) return;
          if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
          event.preventDefault();
          panel.current.scrollTop += event.key === "ArrowDown" ? 40 : -40;
        }}
        label={label}
        onClick={(event) => {
          event.preventDefault();
          setOpen(true);
        }}
        icon={
          <svg
            className="cb-quota-ring"
            aria-hidden="true"
            data-tone={tone}
            viewBox="0 0 24 24"
            width="24"
            height="24"
            fill="none"
            strokeWidth="2.5"
          >
            <circle cx="12" cy="12" r="9" />
            <circle
              cx="12"
              cy="12"
              r="9"
              pathLength={100}
              strokeDasharray={`${value} ${100 - value}`}
              transform="rotate(-90 12 12)"
            />
          </svg>
        }
      />
    </Tooltip>
  );
}
