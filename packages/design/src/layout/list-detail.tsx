import { type CSSProperties, type ReactNode, useCallback, useEffect, useRef } from "react";
import { guardActivation } from "../controls/activation";
import { IconButton } from "../controls/index";
import { KeyValue } from "../display/key-value";
import { ListEnd, ListMoreButton, type ListMoreProps } from "../display/list-end";
import { SkeletonText } from "../display/skeleton";
import { Icon } from "../icons/icon";
import type { IconName } from "../icons/paths";
import { useDesignT } from "../provider";
import { useViewportSegments } from "../shell/segments";
import { useRegisterShellPage } from "../shell/shell-page";

export type ListDetailProps = {
  /** The list: the page itself in the stack form. */
  list: ReactNode;
  /** The open item; `null` = nothing open (the stack shows the list). */
  detail: ReactNode | null;
  /**
   * Closes the open item: the stack's own back bar calls it, and inside an `AppShell` the shell's
   * floating row does (the item is a pushed page there, spec §4.6).
   */
  onBack(): void;
  /** The list column's width and the detail's least width: both panes need `listMin + detailMin`. */
  listMin: number;
  detailMin: number;
  /** The region's name (an accessible name for the group). */
  label: string;
  /** What two panes show while `detail` is `null` (the template's default item, or a hint). */
  preview?: ReactNode;
  /** A row under both panes in two panes, under the open item in the stack (the decision row). */
  footer?: ReactNode;
  /** A `line-soft` divider `space.4` from each pane (the form card's list + editor, spec §5.8). */
  divided?: boolean;
  /** Set by `Grid columns="list-detail"`: the region keeps the grid's `data-columns` marker. */
  columns?: "list-detail";
};

/**
 * The fits the stylesheet knows (`listMin + detailMin`): a container query cannot take a value
 * from a prop, so each consumer's threshold has its own rules in `templates.css`.
 */
export const LIST_DETAIL_FITS = [580, 680] as const;

// CSS can move the open detail into a single pane without a React state change.
function watchDetailLayout(
  list: HTMLElement,
  detail: Element,
  opener: React.RefObject<HTMLButtonElement | null>,
) {
  let stacked = false;
  const update = () => {
    const hidden = getComputedStyle(list).display === "none";
    if (hidden === stacked) return;
    stacked = hidden;
    const row = opener.current;
    if (!hidden || !row || !list.contains(row)) return;
    const active = document.activeElement;
    if (active === row || active === document.body || active?.matches('main[tabindex="-1"]')) {
      detail.querySelector<HTMLElement>('[data-part="list-detail-head"] h2')?.focus();
    }
  };
  update();
  if (typeof ResizeObserver === "undefined") return;
  const observer = new ResizeObserver(update);
  observer.observe(list);
  // An explicit jump to main while both panes are visible supersedes the selection.
  const main = list.closest("main");
  const release = () => {
    if (getComputedStyle(list).display !== "none") opener.current = null;
  };
  main?.addEventListener("focus", release);
  return () => {
    observer.disconnect();
    main?.removeEventListener("focus", release);
  };
}

// A stacked detail hides its triggering row. Keep the two-pane layout's native focus.
function useDetailFocus(open: boolean, pane: React.RefObject<HTMLDivElement | null>) {
  const opener = useRef<HTMLButtonElement | null>(null);
  const scrolled = useRef(0);
  useEffect(() => {
    const list = pane.current;
    if (!open && list) list.scrollTop = scrolled.current;
    const row = opener.current;
    if (!list) return;
    const detail = list.nextElementSibling;
    if (!detail) return;
    if (open) return watchDetailLayout(list, detail, opener);
    if (!row) return;
    const active = document.activeElement;
    const page = active === document.body || active?.matches('main[tabindex="-1"]');
    opener.current = null;
    if (
      list.contains(row) &&
      getComputedStyle(detail).display === "none" &&
      (page || detail.contains(active))
    ) {
      row.focus({ preventScroll: true });
      const bounds = list.getBoundingClientRect();
      const rect = row.getBoundingClientRect();
      if (rect.top < bounds.top || rect.bottom > bounds.bottom)
        row.scrollIntoView({ block: "nearest" });
    }
  }, [open, pane]);
  const rememberRow = (event: React.MouseEvent<HTMLDivElement>) => {
    scrolled.current = event.currentTarget.scrollTop;
    if (event.target instanceof Element) {
      opener.current = event.target.closest<HTMLButtonElement>('button[data-part="list-row"]');
    }
  };
  return { rememberRow, scrolled };
}

/**
 * The one behavior of a list-detail region (spec §6.47): two panes while the region's own width
 * (a container query on the region, so the sidebar, a rail and a second viewport segment count)
 * fits `listMin + detailMin`, else the two-level stack: the list is the page, an item is pushed in
 * its place with a back button, and back returns to the list at its scroll position. Both forms
 * are always drawn and CSS picks one, so the server render is right at every width.
 */
export function ListDetail({
  list,
  detail,
  onBack,
  listMin,
  detailMin,
  label,
  preview,
  footer,
  divided,
  columns,
}: ListDetailProps) {
  const t = useDesignT();
  const fit = listMin + detailMin;
  if (!(LIST_DETAIL_FITS as readonly number[]).includes(fit)) {
    throw new Error(`ListDetail: no stylesheet rules for the fit ${fit} (LIST_DETAIL_FITS)`);
  }
  const segments = useViewportSegments();
  const open = detail !== null;
  const listPane = useRef<HTMLDivElement>(null);
  const { rememberRow, scrolled } = useDetailFocus(open, listPane);

  // Inside an AppShell an open item is a pushed page: the floating row's back closes it.
  const back = useRef(onBack);
  back.current = onBack;
  const shellBack = useCallback(() => back.current(), []);
  // Side by side on two segments the item is no pushed page: no shell back.
  useRegisterShellPage(open && !segments ? { onBack: shellBack } : {});

  // Stacked segments: the footer is part of the second segment, so its height comes off the
  // detail's row (CSS cannot ask a sibling for it).
  const hasFooter = Boolean(footer);
  const section = useRef<HTMLElement>(null);
  const footerEl = useRef<HTMLDivElement>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: hasFooter re-runs it when the footer comes or goes (the ref itself does not)
  useEffect(() => {
    const host = section.current;
    const f = footerEl.current;
    if (!host || !f || !segments || typeof ResizeObserver === "undefined") return;
    const set = () => host.style.setProperty("--cb-ld-footer-h", `${f.offsetHeight}px`);
    set();
    const ro = new ResizeObserver(set);
    ro.observe(f);
    return () => {
      ro.disconnect();
      host.style.removeProperty("--cb-ld-footer-h");
    };
  }, [segments, hasFooter]);

  return (
    <div className="cb-ld" data-part="list-detail-frame">
      <section
        ref={section}
        className="cb-listdetail"
        data-part="list-detail"
        data-fit={fit}
        data-open={open ? "true" : "false"}
        data-segments={segments ? "2" : undefined}
        data-divided={divided ? "true" : undefined}
        data-columns={columns}
        aria-label={label}
        style={
          { "--cb-ld-list": `${listMin}px`, "--cb-ld-detail": `${detailMin}px` } as CSSProperties
        }
      >
        <div
          ref={listPane}
          className="cb-listdetail-list"
          data-part="list-pane"
          onClickCapture={rememberRow}
          onScroll={(e) => {
            if (!open || e.currentTarget.getClientRects().length)
              scrolled.current = e.currentTarget.scrollTop;
          }}
        >
          {list}
        </div>
        <div className="cb-listdetail-detail" data-part="detail-pane">
          <div className="cb-listdetail-bar" data-part="back-bar">
            <IconButton
              label={t("shell.back")}
              icon={<Icon name="chevron-left" />}
              density="default"
              onClick={onBack}
            />
          </div>
          <div className="cb-listdetail-body">{detail ?? preview ?? null}</div>
        </div>
        {footer ? (
          <div ref={footerEl} className="cb-listdetail-footer" data-part="list-detail-footer">
            {footer}
          </div>
        ) : null}
      </section>
    </div>
  );
}

/** One row of a list-detail region's list (spec §6.47). */
export type ListDetailListItem = {
  id: string;
  title: string;
  /** Beside the title and never cut (a version): the title takes the ellipsis. */
  trailing?: string;
  meta?: string;
  /** The time at the row's end (`micro`, `faint`). */
  at?: string;
  /** Waits for the person: the 6 px `warn` dot at the row's start. */
  waiting?: boolean;
  /**
   * What kind of thing the row is (a file's type): a 16 px `muted` icon in the row's lead slot
   * instead of the dot slot. A waiting row keeps its dot.
   */
  icon?: IconName;
};

/** A titled run of rows (today / this week / earlier): its label heads its rows in the list. */
export type ListDetailListGroup = { id: string; label: string; items: ListDetailListItem[] };

/**
 * The list of a list-detail region (spec §6.47): 64 px rows split by `line-soft`, each a 6 px state
 * dot slot (filled only for what waits for the person; a row with an `icon` draws the icon there
 * instead), the title (`body`, `ink`) over the meta (`small`, `muted`), both one line with an
 * ellipsis, and the time at the end. The current row (two panes) is the selected row of §2.3. A
 * row is a button that opens its item. `groups` instead of `items` heads each run of rows with its
 * label (a `micro` `muted` line, the rows of each group a list named by it); an empty group is
 * left out.
 */
export function ListDetailList({
  label,
  items,
  groups,
  current,
  onOpen,
  onLoadMore,
  hasMore,
  loadingMore,
  loadMoreError,
}: {
  label: string;
  current?: string | undefined;
  onOpen(id: string): void;
} & ListMoreProps &
  (
    | { items: ListDetailListItem[]; groups?: undefined }
    | { groups: ListDetailListGroup[]; items?: undefined }
  )) {
  const t = useDesignT();
  // More pages (a cursor): below 600 the last rows' end reads the next page as it comes into
  // view, from 600 a Load more button under the list (ListMoreProps).
  const more: ListMoreProps = { onLoadMore, hasMore, loadingMore, loadMoreError };
  const end = <ListEnd more={more} skeleton={<LoadingRow />} />;
  const rows = (list: ListDetailListItem[], name: string, part: string, last: boolean) => (
    <ul className="cb-ld-list" data-part={part} aria-label={name}>
      {list.map((it) => (
        <li key={it.id}>
          <button
            type="button"
            onKeyDownCapture={guardActivation}
            className="cb-ld-row"
            data-part="list-row"
            aria-current={it.id === current ? "true" : undefined}
            onClick={() => onOpen(it.id)}
          >
            <ListRowMarker item={it} waitingLabel={t("listDetail.waiting")} />
            <span className="cb-ld-text">
              <span className="cb-ld-head">
                <span className="cb-ld-title" data-part="list-title" title={it.title}>
                  {it.title}
                </span>
                {it.trailing ? (
                  <span className="cb-ld-trailing" data-part="list-trailing">
                    {it.trailing}
                  </span>
                ) : null}
              </span>
              {it.meta ? (
                <span className="cb-ld-meta" data-part="list-meta">
                  {it.meta}
                </span>
              ) : null}
            </span>
            {it.at ? (
              <span className="cb-ld-time" data-part="list-time">
                {it.at}
              </span>
            ) : null}
          </button>
        </li>
      ))}
      {last ? end : null}
    </ul>
  );
  if (groups === undefined) {
    return (
      <>
        {rows(items, label, "list", true)}
        <ListMoreButton more={more} />
      </>
    );
  }
  const shown = groups.filter((g) => g.items.length > 0);
  return (
    <>
      {/* biome-ignore lint/a11y/useSemanticElements: a named group of lists, not a form's fieldset */}
      <div className="cb-ld-groups" data-part="list" role="group" aria-label={label}>
        {shown.map((g, i) => (
          <section key={g.id} className="cb-ld-group" data-part="list-group">
            <h3 className="cb-ld-group-label" data-part="list-group-label">
              {g.label}
            </h3>
            {rows(g.items, g.label, "list-group-rows", i === shown.length - 1)}
          </section>
        ))}
      </div>
      <ListMoreButton more={more} />
    </>
  );
}

/** The row a list with more pages shows at its end while the next page loads. */
function LoadingRow() {
  return (
    <li data-end="skeleton" aria-hidden>
      <span className="cb-ld-row" data-part="loading-row">
        <span className="cb-ld-icon" aria-hidden="true" />
        <span className="cb-ld-text">
          <SkeletonText width="55%" />
          <SkeletonText width="30%" size="small" />
        </span>
      </span>
    </li>
  );
}

/** One fact of an open item: a translated label, never a raw payload key (spec §6.47). */
export type ListDetailFact = { label: string; value: ReactNode; mono?: boolean };

/**
 * The open item of a list-detail region (spec §6.47, §5.7), a page body padded `space.4` that
 * scrolls: its title (`h2`, with an optional `status` mark beside it), its facts (a KeyValue
 * `facts` variant of translated labels; a tool key's value stays mono; `aside` adds what belongs
 * with them, such as a link) and the page's content (`children`), with `actions` (the decision
 * ActionRow) pinned at the bottom of the pane. The facts come before the content; from a 1100
 * region (expanded) they are a 400 column beside it.
 */
export function ListDetailItem({
  title,
  status,
  facts = [],
  factsLabel,
  aside,
  actions,
  children,
}: {
  title?: string | undefined;
  status?: ReactNode;
  facts?: ListDetailFact[];
  /** The facts block's accessible name. */
  factsLabel?: string | undefined;
  aside?: ReactNode;
  actions?: ReactNode;
  children?: ReactNode;
}) {
  const hasFacts = facts.length > 0 || (aside !== undefined && aside !== null);
  const hasContent = children !== undefined && children !== null && children !== false;
  return (
    <div className="cb-ld-item" data-part="list-detail-item">
      <div
        className="cb-ld-item-body"
        data-part="list-detail-body"
        data-facts={hasFacts && hasContent ? "true" : undefined}
      >
        {title !== undefined || status ? (
          <div className="cb-ld-item-head" data-part="list-detail-head">
            {title !== undefined ? (
              <h2 className="cb-ld-item-title" tabIndex={-1}>
                {title}
              </h2>
            ) : null}
            {status}
          </div>
        ) : null}
        {hasFacts ? (
          <aside
            className="cb-ld-item-facts"
            data-part="list-detail-facts"
            {...(factsLabel !== undefined ? { "aria-label": factsLabel } : {})}
          >
            {facts.length > 0 ? (
              <KeyValue
                variant="facts"
                wrap
                rows={facts.map((f) => ({
                  k: f.label,
                  v: f.value,
                  ...(f.mono ? { mono: true } : {}),
                }))}
              />
            ) : null}
            {aside}
          </aside>
        ) : null}
        {hasContent ? (
          <div className="cb-ld-item-content" data-part="list-detail-content">
            {children}
          </div>
        ) : null}
      </div>
      {actions}
    </div>
  );
}

function ListRowMarker({ item, waitingLabel }: { item: ListDetailListItem; waitingLabel: string }) {
  if (item.waiting) {
    return (
      <span
        className="cb-ld-dot"
        data-part="list-dot"
        data-state="warn"
        role="img"
        aria-label={waitingLabel}
      />
    );
  }
  if (item.icon) {
    return (
      <span className="cb-ld-icon" data-part="list-icon" aria-hidden="true">
        <Icon name={item.icon} size={16} />
      </span>
    );
  }
  return <span className="cb-ld-dot" data-part="list-dot" aria-hidden="true" />;
}
