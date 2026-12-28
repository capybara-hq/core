import { type JSX, type ReactNode, useId, useState } from "react";
import { Button, LinkButton } from "../controls/button";
import { ErrorDetail } from "../display/error-detail";
import { Icon } from "../icons/icon";
import type { IconName } from "../icons/paths";
import { Popover } from "../overlays/menus";
import { useDesignLink, useDesignLocale, useDesignT } from "../provider";
import { fillCopy } from "./tool-copy";

export type RunRowStatus = "ok" | "failed" | "stopped" | "warning";

export type RunRowProps = {
  status: RunRowStatus;
  /** The words before the parts; default "运行" / "Run" (a compact run names itself). */
  label?: string;
  /** What follows the label: the model, the duration, the tokens (unknown ones left out). */
  parts: string[];
  /**
   * The status words after the mark; default "Done" / "Failed" / "Stopped" by status. A node may
   * hold a person ("Stopped by <PersonName>", spec §6.16.23).
   */
  statusText?: ReactNode;
  /** Successful conversation runs keep usage separate from error disclosure. */
  completion?: {
    usage?: { input: number; cacheRead: number; cacheWrite: number; output: number; total: number };
    trajectory?: { label: string; href: string };
  };
  /** Optional controlled disclosure, shared with a related status entry. */
  open?: boolean;
  onOpenChange?(open: boolean): void;
  /** Accessible name when the row describes project context instead of a run. */
  detailsLabel?: string;
  /** Neutral detail content, using the same guide and spacing as run errors. */
  children?: ReactNode;
  /** Open at first; default open for a failed run only. */
  defaultOpen?: boolean;
  /** The failure: one sentence in the reader's language and the raw text (spec §6.24). */
  error?: { summary: string; detail?: string };
  /** Plain mono lines of the detail (the token split, the start time). */
  facts?: string[];
  /** Retry (a dense default button); absent, no button. */
  onRetry?: () => void;
  retryLabel?: string;
  /** Links drawn as dense buttons (the trajectory, the fix entry). */
  links?: { label: string; href: string }[];
};

const MARK: Record<RunRowStatus, IconName> = {
  ok: "check",
  failed: "circle-x",
  stopped: "ban",
  warning: "circle-alert",
};

function RunRowLine({
  status,
  label,
  parts,
  statusText,
  success,
  hasDetail,
  open,
}: {
  status: RunRowStatus;
  label?: string | undefined;
  parts: string[];
  statusText?: ReactNode;
  success: RunRowProps["completion"];
  hasDetail: boolean;
  open: boolean;
}): JSX.Element {
  const t = useDesignT();
  return (
    <>
      <span className="cb-tool-label">
        {success && !label && parts.length > 0 ? (
          <>
            <span className="cb-run-prefix">{t("run.label")} · </span>
            {parts.join(" · ")}
          </>
        ) : (
          [label ?? t("run.label"), ...parts].join(" · ")
        )}
      </span>
      {success && <CompletionUsage {...success} />}
      <span className="cb-run-status" data-part="run-status" data-status={status}>
        <span className="cb-run-mark" data-part="run-mark" aria-hidden="true">
          <Icon name={MARK[status]} size={12} />
        </span>
        <span className="cb-run-status-word">{statusText ?? t(`run.${status}`)}</span>
      </span>
      {hasDetail ? <Icon name={open ? "chevron-down" : "chevron-right"} size={12} /> : null}
    </>
  );
}

function RunDetailSection({
  id,
  detailsLabel,
  error,
  children,
  facts,
  hasActions,
  onRetry,
  retryLabel,
  links,
}: {
  id: string;
  detailsLabel?: string | undefined;
  error?: { summary: string; detail?: string } | undefined;
  children?: ReactNode;
  facts?: string[] | undefined;
  hasActions: boolean;
  onRetry?: (() => void) | undefined;
  retryLabel?: string | undefined;
  links?: { label: string; href: string }[] | undefined;
}): JSX.Element {
  const t = useDesignT();
  return (
    <section
      id={id}
      className="cb-run-detail"
      data-part="run-detail"
      aria-label={detailsLabel ?? t("run.details")}
    >
      {error !== undefined ? (
        <ErrorDetail
          summary={error.summary}
          {...(error.detail !== undefined ? { detail: error.detail } : {})}
        />
      ) : null}
      {children}
      {facts?.map((f) => (
        <div key={f} className="cb-run-fact">
          {f}
        </div>
      ))}
      {hasActions ? (
        <div className="cb-run-actions">
          {onRetry !== undefined ? (
            <Button density="dense" onClick={onRetry}>
              {retryLabel ?? t("conv.retry")}
            </Button>
          ) : null}
          {links?.map((l) => (
            <LinkButton key={l.href} href={l.href} density="dense">
              {l.label}
            </LinkButton>
          ))}
        </div>
      ) : null}
    </section>
  );
}

/**
 * A run row (spec §6.16.23): the quiet mono line that closes a run, "Run · <model> · <duration> ·
 * <tokens>" and its status mark, a disclosure whose detail holds the failure, facts and actions.
 */
export function RunRow({
  status,
  label,
  parts,
  statusText,
  completion,
  defaultOpen,
  open: controlledOpen,
  onOpenChange,
  detailsLabel,
  children,
  error,
  facts,
  onRetry,
  retryLabel,
  links,
}: RunRowProps): JSX.Element {
  const [localOpen, setLocalOpen] = useState(defaultOpen ?? status === "failed");
  const open = controlledOpen ?? localOpen;
  const id = useId();
  const success = status === "ok" ? completion : undefined;
  const hasActions = onRetry !== undefined || (links !== undefined && links.length > 0);
  const hasDetail =
    !success &&
    (error !== undefined ||
      (facts !== undefined && facts.length > 0) ||
      hasActions ||
      children !== undefined);
  const line = (
    <RunRowLine
      status={status}
      label={label}
      parts={parts}
      statusText={statusText}
      success={success}
      hasDetail={hasDetail}
      open={open}
    />
  );
  return (
    <div className="cb-run-row" data-status={status}>
      {hasDetail ? (
        <button
          type="button"
          className="cb-tool-line"
          data-part="run-row"
          aria-expanded={open}
          aria-controls={open ? id : undefined}
          onClick={() => {
            setLocalOpen(!open);
            onOpenChange?.(!open);
          }}
        >
          {line}
        </button>
      ) : (
        <div className="cb-tool-line" data-part="run-row">
          {line}
        </div>
      )}
      {open && hasDetail ? (
        <RunDetailSection
          id={id}
          detailsLabel={detailsLabel}
          error={error}
          facts={facts}
          hasActions={hasActions}
          onRetry={onRetry}
          retryLabel={retryLabel}
          links={links}
        >
          {children}
        </RunDetailSection>
      ) : null}
    </div>
  );
}

function CompletionUsage({
  usage,
  trajectory,
}: NonNullable<RunRowProps["completion"]>): JSX.Element {
  const locale = useDesignLocale();
  const t = useDesignT();
  const Link = useDesignLink();
  const id = useId();
  const [open, setOpen] = useState(false);
  const link = trajectory ? (
    <Link className="cb-run-trajectory" href={trajectory.href}>
      {trajectory.label}
      <Icon name="chevron-right" size={12} />
    </Link>
  ) : null;
  if (!usage) return <>{link}</>;
  const total = fillCopy(t("run.tokens"), { n: usage.total.toLocaleString(locale) });
  if (usage.total === 0)
    return (
      <>
        <span className="cb-run-total">{total}</span>
        {link}
      </>
    );
  const title = t("run.usage");
  return (
    <Popover
      part="run-usage"
      align="center"
      labelledBy={id}
      open={open}
      onOpenChange={setOpen}
      flush
      trigger={
        <button type="button" className="cb-run-total" aria-label={`${title} ${total}`}>
          {total}
        </button>
      }
    >
      <div className="cb-run-usage">
        <header>
          <strong id={id}>{title}</strong>
          <button type="button" aria-label={t("overlay.close")} onClick={() => setOpen(false)}>
            <Icon name="x" size={14} />
          </button>
        </header>
        <dl>
          {(["input", "cacheRead", "cacheWrite", "output"] as const).map((key) =>
            usage[key] > 0 ? (
              <div key={key}>
                <dt>{t(`run.${key}`)}</dt>
                <dd>{usage[key].toLocaleString(locale)}</dd>
              </div>
            ) : null,
          )}
          <div className="cb-run-sum">
            <dt>{t("run.total")}</dt>
            <dd>{total}</dd>
          </div>
        </dl>
        {link}
      </div>
    </Popover>
  );
}
