import { type ComponentPropsWithRef, type JSX, useEffect, useId, useRef, useState } from "react";
import { Button } from "../controls/button";
import { DateTime } from "../display/date-time";
import { Tooltip } from "../display/tooltip";
import { UsageMeter } from "../display/usage-meter";
import { Icon } from "../icons/icon";
import { Popover } from "../overlays/menus";
import { useDesignLocale, useDesignT } from "../provider";
import type { ComposerUsage } from "./composer-options";
import { fillCopy } from "./tool-copy";

// The composer's context meter (layered shell spec §6): a small ring before send / stop showing how
// much of the context window the conversation has used. It is a `control.dense` square, so it never
// changes the control row's height; geometry is in a 24-unit viewBox that scales to that square.

const BOX = 24;
const STROKE = 2;
const RADIUS = (BOX - STROKE) / 2 - 4;

/** The ring: track `line`, arc `muted`, `fail` once `over`. The tooltip is also its accessible name. */
export function ContextMeter({ pct, over }: { pct: number; over?: boolean }): JSX.Element {
  const t = useDesignT();
  const value = Math.max(0, Math.min(100, Math.round(Number.isFinite(pct) ? pct : 0)));
  const label = fillCopy(t("composer.contextUsed"), { n: value });
  return (
    <Tooltip content={label} side="top">
      <Ring value={value} label={label} over={!!over} />
    </Tooltip>
  );
}

function Ring({
  value,
  label,
  over,
  ...props
}: ComponentPropsWithRef<"svg"> & { value: number; label: string; over: boolean }) {
  return (
    // biome-ignore lint/a11y/useSemanticElements: a native meter cannot draw a ring
    <svg
      {...props}
      className="cb-context-meter"
      data-part="composer-context-meter"
      data-tone={over ? "fail" : undefined}
      role="meter"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={value}
      viewBox={`0 0 ${BOX} ${BOX}`}
    >
      <circle
        className="cb-context-meter-track"
        cx={BOX / 2}
        cy={BOX / 2}
        r={RADIUS}
        strokeWidth={STROKE}
        fill="none"
      />
      <circle
        className="cb-context-meter-arc"
        cx={BOX / 2}
        cy={BOX / 2}
        r={RADIUS}
        strokeWidth={STROKE}
        fill="none"
        pathLength={100}
        strokeDasharray={`${value} ${100 - value}`}
      />
    </svg>
  );
}

function reading(context: ComposerUsage["context"]) {
  if (!context) return;
  if ("pct" in context) {
    if (Number.isFinite(context.pct) && context.pct >= 0) return context;
    return;
  }
  const { used, total } = context;
  if (!Number.isFinite(used) || used < 0 || !Number.isFinite(total) || total <= 0) return;
  const pct = (used / total) * 100;
  if (Number.isFinite(pct))
    return {
      pct,
      over: !!context.over || used > total,
      used,
      total,
      lastResponse: context.lastResponse,
    };
}

// Date.parse alone accepts short strings and silently carries February 30 into March.
function validReset(value: string): boolean {
  const match =
    /^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/i.exec(
      value,
    );
  if (!match || !Number.isFinite(Date.parse(value))) return false;
  return new Date(`${match[1]}T00:00:00Z`).toISOString().slice(0, 10) === match[1];
}

function UsageTrigger({
  summary,
  expanded,
  ...button
}: ComponentPropsWithRef<"button"> & { summary: string; expanded: boolean }) {
  const [preview, setPreview] = useState(false);
  return (
    <Tooltip side="top" content={summary} open={preview && !expanded} onOpenChange={setPreview}>
      <button {...button} type="button" className="cb-composer-usage" aria-label={summary} />
    </Tooltip>
  );
}

/** Only activation opens details. Account limits never stand in for context usage. */
export function ComposerUsageButton({ usage }: { usage: ComposerUsage }) {
  const t = useDesignT();
  const locale = useDesignLocale();
  const heading = useId();
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  const busy = useRef(false);
  const retryFocus = useRef<{ action: HTMLButtonElement; panel: HTMLElement | null } | null>(null);
  useEffect(() => {
    if (pending) return;
    const source = retryFocus.current;
    retryFocus.current = null;
    // Disabling the focused button can drop keyboard focus to the document.
    if (failed && source && document.activeElement === document.body) {
      const target = source.action.isConnected ? source.action : source.panel;
      target?.focus({ preventScroll: true });
    }
  }, [pending, failed]);
  const context = reading(usage.context);
  const windows =
    usage.accountWindows?.filter(
      (w) =>
        w.id.trim() &&
        w.label.trim() &&
        Number.isFinite(w.remainingRatio) &&
        w.remainingRatio >= 0 &&
        w.remainingRatio <= 1,
    ) ?? [];
  if (!context && !windows.length) {
    // Do not resurrect a dismissed panel when a refresh restores the readings.
    if (open) setOpen(false);
    if (failed) setFailed(false);
    return null;
  }
  const historical = context && "lastResponse" in context && context.lastResponse;
  const label = historical ? "composer.lastResponseContextUsed" : "composer.contextUsed";
  const used = context ? fillCopy(t(label), { n: Math.round(context.pct) }) : "";
  const left = (ratio: number) =>
    fillCopy(t("composer.quotaLeft"), {
      n: ratio > 0 && ratio < 0.01 ? "<1" : Math.round(ratio * 100),
    });
  const summary = [used, ...windows.map((w) => `${w.label} ${left(w.remainingRatio)}`)]
    .filter(Boolean)
    .join(" · ");
  async function compact(action: HTMLButtonElement) {
    if (historical || !usage.onCompact || busy.current) return;
    retryFocus.current =
      document.activeElement === action
        ? { action, panel: action.closest<HTMLElement>('[role="dialog"]') }
        : null;
    busy.current = true;
    setPending(true);
    setFailed(false);
    try {
      await usage.onCompact();
      setOpen(false);
    } catch {
      setFailed(true);
    } finally {
      busy.current = false;
      setPending(false);
    }
  }
  return (
    <Popover
      open={open}
      onOpenChange={setOpen}
      labelledBy={heading}
      side="top"
      align="end"
      part="composer-usage-details"
      trigger={
        <UsageTrigger summary={summary} expanded={open}>
          {context ? (
            <Ring
              aria-hidden="true"
              value={Math.min(100, Math.round(context.pct))}
              label={used}
              over={context.over || context.pct > 100}
            />
          ) : (
            <Icon name="gauge" />
          )}
        </UsageTrigger>
      }
    >
      <div className="cb-usage-body">
        <span className="cb-usage-heading">
          <strong id={heading}>{t("composer.usageDetails")}</strong>
          {context && !historical && failed ? (
            <span role="alert">{t("composer.compactFailed")}</span>
          ) : null}
        </span>
        {context ? (
          <div data-tone={context.over || context.pct > 100 ? "fail" : undefined}>
            <div className="cb-usage-line">
              <span>
                {used}
                {"used" in context ? (
                  <small>
                    {context.used.toLocaleString(locale)} / {context.total.toLocaleString(locale)}
                  </small>
                ) : null}
              </span>
              {!historical && (usage.onCompact || pending) ? (
                <Button
                  density="dense"
                  variant="secondary"
                  disabled={pending}
                  loading={pending}
                  onClick={(event) => compact(event.currentTarget)}
                >
                  {t("composer.compactNow")}
                </Button>
              ) : null}
            </div>
            <UsageMeter label={used} valueText={used} pct={context.pct} />
          </div>
        ) : null}
        {windows.map(({ id, label, remainingRatio, resetsAt }) => (
          <div key={id}>
            <div className="cb-usage-line">
              <span>{label}</span>
              <span>{left(remainingRatio)}</span>
            </div>
            <UsageMeter
              label={label}
              valueText={left(remainingRatio)}
              pct={remainingRatio * 100}
              remaining
            />
            {resetsAt && validReset(resetsAt) ? (
              <small>
                {t("composer.quotaReset")} <DateTime value={resetsAt} />
              </small>
            ) : null}
          </div>
        ))}
      </div>
    </Popover>
  );
}
