import { type ReactNode, useCallback, useLayoutEffect, useRef } from "react";
import { activationKeys } from "../controls/activation";
import { IconButton } from "../controls/index";
import { SkeletonGroup, SkeletonText } from "../display/index";
import { Icon } from "../icons/icon";
import { useDesignT } from "../provider";
import { Body, type PageHeaderProps } from "../shell/index";
import { useRegisterShellPage } from "../shell/shell-page";
import { useSizeClass } from "../shell/size-class";
import { LoadingCards, LoadingStats, loadingHeader, TemplateFrame, TemplateHead } from "./frame";

/** Waterfall rows and stat slots a loading trace page draws when it is not told how many (§5.11). */
const LOADING_SPANS = 6;
const LOADING_STATS = 4;

/** The loaded waterfall's own container and rows, with a name line and a duration in each. */
function LoadingWaterfall({ rows }: { rows: number }) {
  return (
    <div className="cb-waterfall" data-part="loading-waterfall">
      {Array.from({ length: Math.max(0, rows) }, (_, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: the placeholders are positional
        <div key={i} className="cb-waterfall-row" data-part="loading-span-row" data-loading="true">
          <div className="cb-waterfall-name">
            <SkeletonText width={i % 2 === 0 ? "70%" : "55%"} />
          </div>
          <div className="cb-waterfall-track" />
          <div className="cb-waterfall-status" />
          <div className="cb-waterfall-ms">
            <SkeletonText width="100%" />
          </div>
        </div>
      ))}
    </div>
  );
}

/**
 * T8 trace viewer (spec §5.11): Single in the content width; the span waterfall and the selected
 * span's detail right after it, or, from 1280, the detail as a 400 px right panel inside the width,
 * each column scrolling on its own. `loading` draws the frame while the trace is on the way: the
 * header keeps its rows, the stats are `stats` slots (default 4) unless the header carries real
 * `metrics`, the waterfall is `spans` rows (default 6) in the waterfall's own container and row
 * box, and the detail is a card-shaped block.
 */
export function TracePage({
  header,
  waterfall,
  detail,
  open,
  onBack,
  loading,
}: {
  header: PageHeaderProps;
  waterfall: ReactNode;
  detail: ReactNode;
  /**
   * Whether a span is open (spec §5.11, compact): the waterfall is the page until it is, then the
   * span is pushed as its own screen (`onBack` closes it; inside an `AppShell` the floating row's back
   * does). Medium and expanded draw both whatever it is. Default false.
   */
  open?: boolean;
  onBack?: () => void;
  loading?: { spans?: number; stats?: number };
}) {
  const t = useDesignT();
  const isOpen = open === true;
  const compact = useSizeClass() === "compact";
  const list = useRef<HTMLDivElement>(null);
  const panel = useRef<HTMLElement>(null);
  const previous = useRef({ compact, isOpen });
  const hiddenFocus = useRef(false);
  useLayoutEffect(() => {
    const before = previous.current;
    previous.current = { compact, isOpen };
    const active = document.activeElement;
    const lostFocus = hiddenFocus.current && active === document.body;
    hiddenFocus.current = false;
    const resized = before.compact !== compact && isOpen;
    const listFocused = list.current?.contains(active) || lostFocus;
    const detailFocused =
      active === panel.current ||
      panel.current?.querySelector(".cb-trace-back")?.contains(active) ||
      lostFocus;
    const opened = compact && isOpen && !before.isOpen;
    const closed = compact && !isOpen && before.isOpen;
    if (opened || (resized && compact && listFocused)) {
      panel.current?.focus();
    } else if (closed || (resized && !compact && detailFocused)) {
      const tree = list.current?.querySelector<HTMLElement>('[role="tree"]');
      tree?.focus({ preventScroll: true });
      tree?.querySelector('[aria-selected="true"]')?.scrollIntoView?.({ block: "nearest" });
    }
  }, [compact, isOpen]);
  const back = useRef(onBack);
  back.current = onBack;
  const shellBack = useCallback(() => back.current?.(), []);
  useRegisterShellPage(isOpen && onBack ? { onBack: shellBack } : {});
  const known = (header.metrics ?? []).length > 0;
  const page = (
    <>
      <TemplateHead header={loading ? loadingHeader(header) : header} statsInHead>
        {loading && !known ? <LoadingStats count={loading.stats ?? LOADING_STATS} /> : null}
      </TemplateHead>
      <Body layout="single" width="content">
        <div
          className="cb-trace"
          data-open={isOpen ? "true" : "false"}
          onBlurCapture={(event) => {
            // CSS may hide the focused pane before the media query subscription runs.
            const pane = event.target.closest(".cb-trace-waterfall, .cb-trace-back");
            hiddenFocus.current =
              !event.relatedTarget && !!pane && getComputedStyle(pane).display === "none";
          }}
        >
          <div ref={list} className="cb-trace-waterfall">
            {loading ? <LoadingWaterfall rows={loading.spans ?? LOADING_SPANS} /> : waterfall}
          </div>
          <section
            ref={panel}
            {...activationKeys}
            className="cb-trace-detail"
            aria-label={compact && isOpen && onBack ? t("waterfall.detail") : undefined}
            tabIndex={isOpen ? -1 : undefined}
            onKeyDown={(e) => {
              if (compact && isOpen && onBack && e.key === "Escape" && !e.defaultPrevented) {
                e.preventDefault();
                e.stopPropagation();
                onBack();
              }
            }}
          >
            {onBack ? (
              <div className="cb-trace-back" data-part="back-bar">
                <IconButton
                  label={t("shell.back")}
                  icon={<Icon name="chevron-left" />}
                  density="default"
                  onClick={onBack}
                />
              </div>
            ) : null}
            {loading ? <LoadingCards count={1} /> : detail}
          </section>
        </div>
      </Body>
    </>
  );
  return (
    <TemplateFrame template="TracePage">
      <SkeletonGroup label={header.title || t("table.loading")} active={loading !== undefined}>
        {page}
      </SkeletonGroup>
    </TemplateFrame>
  );
}
