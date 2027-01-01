import { type ReactNode, useContext, useLayoutEffect, useState } from "react";
import { StatCards, Tabs, type TabsProps } from "../../display/index";
import type { ActionRowProps } from "../../shell/action-row";
import { DragFill } from "../../shell/drag-fill";
import { hasTabRow, PageHeader, type PageHeaderProps } from "../../shell/page-header";
import { LoadingStats } from "./loading-primitives";
import { TemplateScrollContext } from "./scroll";

/**
 * The element whose bottom is "the large title": the head's title line. A title-less head (the
 * band form) has none: its name is the page's band, which the template passes as `title`.
 */
const TITLE = ".cb-pageheader-titleline";

/**
 * The fixed header area of a template (spec §4.2): the PageHeader in a frame of the one content
 * width (`layout.content`, §4.3), so it lines up with the body below it on every page. Templates
 * without a list body (detail, trace, inbox, onboarding, status) draw the header's metrics here as
 * StatCards (`statsInHead`); list and overview pages draw them at the top of the body (WithStats).
 * `tabs` is a detail page's in-page tabs, drawn as the head's tab row (the PageHeader's own row
 * box, `layout.head-tabs` below what is above it). Every template draws its head here, so one rule
 * sets the head rhythm (spec §4.2): the body starts `layout.head-content` below the head, or
 * `layout.head-tabs-content` below a tab row (the header's `tabs` / `search`, or `tabs`).
 *
 * Inside a {@link TemplateFrame} the head reports its title line as the frame's title element, so
 * on compact it scrolls with the content and the frame knows when the title is away (D7). The
 * in-page `tabs` take the segmented look (2–3 tabs below 600, §6.4); `primaryForm` is where the
 * template puts the header's primary on compact (D2; never a page's choice).
 */
export function TemplateHead({
  header,
  statsInHead,
  tabs,
  band = false,
  loadingStats = 0,
  primaryForm,
  children,
}: {
  header: PageHeaderProps;
  /** The compact form of the header's primary (`PageHeader.primaryForm`), set by the template. */
  primaryForm?: PageHeaderProps["primaryForm"];
  statsInHead?: boolean;
  /** A detail page's in-page tabs (DetailPage `tabs`): the head's tab row. */
  tabs?: TabsProps;
  /**
   * The band form (spec §4.2, §5.2): the page's first block is its own name band, so the head ends
   * with the path row — no bottom padding, and the tab row is drawn by the template after the band.
   */
  band?: boolean;
  /**
   * With `statsInHead`: stat card placeholders for metrics the page does not know yet (DetailPage
   * `loading.stats`); the header's own `metrics` render for real instead.
   */
  loadingStats?: number;
  /** Drawn under the header inside the same frame (a loading trace's stat slots). */
  children?: ReactNode;
}) {
  const metrics = statsInHead ? (header.metrics ?? []) : [];
  const slots = statsInHead && metrics.length === 0 ? loadingStats : 0;
  const withTabs = tabs !== undefined || hasTabRow(header);
  const scroll = useContext(TemplateScrollContext);
  const [head, setHead] = useState<HTMLDivElement | null>(null);
  // Every render: a loading head that turns loaded may swap the title's row; the frame's state
  // ignores a report of the same element. A title-less head reports none (never its row).
  const setTitle = scroll?.setTitle;
  useLayoutEffect(() => {
    setTitle?.(head?.querySelector<HTMLElement>(TITLE) ?? null);
  });
  useLayoutEffect(() => () => setTitle?.(null), [setTitle]);
  return (
    <div
      ref={setHead}
      className="cb-template-head"
      data-part="template-head"
      data-tabs={withTabs ? "true" : undefined}
      data-band={band ? "true" : undefined}
    >
      {/* The head's top strip in a desktop shell (above the title row of a head without a path
          row): a window drag region, shown by shell-environment.css only there. */}
      <DragFill className="cb-template-head-drag" />
      <div
        className="cb-template-head-frame"
        data-width="content"
        data-stats={statsInHead ? "head" : undefined}
      >
        <PageHeader {...header} {...(primaryForm ? { primaryForm } : {})} />
        {metrics.length > 0 ? <StatCards metrics={metrics} /> : <LoadingStats count={slots} />}
        {children}
        {tabs !== undefined ? (
          <div className="cb-pageheader-tabs" data-part="page-tabs">
            <Tabs {...tabs} look="segmented-compact" />
          </div>
        ) : null}
      </div>
    </div>
  );
}

/** The header's metrics as StatCards above the page content (spec §5.1), when there are any. */
export function WithStats({ header, children }: { header: PageHeaderProps; children?: ReactNode }) {
  const metrics = header.metrics ?? [];
  return (
    <>
      {metrics.length > 0 ? <StatCards metrics={metrics} /> : null}
      {children}
    </>
  );
}

/**
 * The header of a loading template (spec §4.2): a title the page does not know yet (an empty
 * string) is a bar; what it knows renders for real. `header.loading` wins when the page sets it.
 */
export function loadingHeader(header: PageHeaderProps): PageHeaderProps {
  return { ...header, loading: header.loading ?? { title: header.title === "" } };
}

/**
 * The action row of a loading page: the row stays, nothing is known to save or cancel yet, so its
 * buttons are disabled and it says nothing about unsaved changes, consent or a note (spec §5.3).
 */
export function loadingActionRow(row: ActionRowProps): ActionRowProps {
  const { unsaved: _u, errors: _e, consent: _c, note: _n, ...rest } = row;
  return {
    ...rest,
    ...(row.cancel ? { cancel: { ...row.cancel, disabled: true } } : {}),
    ...(row.secondary ? { secondary: { ...row.secondary, disabled: true } } : {}),
    primary: { ...row.primary, disabled: true },
  };
}
