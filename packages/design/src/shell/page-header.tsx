import {
  createContext,
  type ReactNode,
  useContext,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { activationKeys } from "../controls/activation";
import { Input } from "../controls/index";
import type { MetricProps } from "../display/index";
import { SkeletonAnnouncement, SkeletonText, useSkeletonAnnounces } from "../display/skeleton";
import { Icon } from "../icons/icon";
import type { IconName } from "../icons/paths";
import type { MenuItem } from "../overlays/index";
import { ClassForms, useClassForm } from "./class-forms";
import { DragFill } from "./drag-fill";
import {
  isFirstLevelPath,
  normalizeHeaderActions,
  PageHeaderActions,
  PageHeaderAvatar,
  PageHeaderPath,
  PageHeaderTabs,
} from "./page-header-helpers";
import { useHasShell, useRegisterShellPage } from "./shell-page";
import { useManagementHandoff } from "./touch";

type HeaderButton = {
  label: string;
  /** A leading icon (such as `plus` on a create action). */
  icon?: IconName;
  variant: "primary" | "secondary" | "default";
  shortcut?: string;
  /** Its call is running: the Button's loading state (spinner, `aria-busy`, disabled). */
  loading?: boolean;
  /** Another action's call is running (spec §6.17: never a click that seems to do nothing). */
  disabled?: boolean;
  /** An admin's configuration action: absent in the native touch shell (§6.72, `DesktopOnly`). */
  desktopOnly?: boolean;
};

/** A button (onSelect) or a link (href), never both; a `more-horizontal` menu is its own kind. */
export type HeaderAction =
  | (Omit<HeaderButton, "variant"> & {
      variant: HeaderButton["variant"] | "danger";
      onSelect?(): void;
      href?: undefined;
    })
  | (HeaderButton & { href: string; onSelect?: undefined })
  | { menu: MenuItem[]; label: string; desktopOnly?: boolean };

export type PageHeaderProps = {
  /**
   * Row 1: the path line `scope / page / object` (spec §4.2), mono; a segment with `href` is a
   * link, the last one is the current page (`aria-current="page"`).
   */
  path: { label: string; href?: string }[];
  /** Row 2: an h1, one line with an ellipsis, the full text in `title`. */
  title: string;
  /**
   * A page whose first block is its own name band (the device page's `DeviceNameplate`) leaves
   * the title row out (spec §4.2 "A title-less head"): the path and the actions share one row and
   * `title` stays as a visually hidden h1 for assistive tech. The description, count, status and
   * avatar have no row of their own in this variant.
   */
  titleHidden?: boolean;
  /** Row 2, before the title and description: the object's avatar (an `Avatar` at 40). */
  avatar?: ReactNode;
  /** One line under the title, two on compact. A clipped summary opens in place. */
  description?: string;
  count?: React.ReactNode;
  status?: React.ReactNode;
  /** Key metrics, at most 5: the template draws them below the header as StatCards. */
  metrics?: MetricProps[];
  /** Row 2 right; at most one primary, rightmost. */
  actions?: HeaderAction[];
  /** An inline control that stays in the actions row on compact screens. */
  controls?: ReactNode;
  /**
   * Between the title row and the tabs: a Callout about the whole page, the same on every tab. A
   * notice of one tab stands under the tab row instead (ListPage `callout`, or the top of the
   * tab's panel), so the tab row does not move between tabs.
   */
  notice?: ReactNode;
  /** Row 4 (optional): the page's views with counts; the search sits at the row's right end. */
  tabs?: {
    id: string;
    label: string;
    count?: number;
    /** The count is not known yet (ListPage `loading` sets it): a muted dash. */
    pending?: boolean;
    href?: string;
    onSelect?(): void;
  }[];
  /** The selected tab's id. */
  activeTab?: string;
  /**
   * The page's search. A bare PageHeader draws it at the right end of the tabs row; the page
   * templates take it out from 600 and lead their filter row with it (spec §4.2 row 4, §5.1).
   */
  search?: { label: string; value: string; onChange(v: string): void };
  /**
   * The page's data is on its way (spec §4.2, §6.29). `title`: the title is not known yet, a
   * `title`-size bar of 30% stands in for the h1. `actions` / `tabs`: how many placeholders to
   * draw when the page does not know its actions or tabs yet; the ones given in `actions` /
   * `tabs` always render for real, and then no placeholder is drawn.
   */
  /**
   * The header's loading state (spec §4.2): `title` draws a title bar, `avatar` a 40 px block where
   * the object's avatar will be (so the row keeps the loaded height), `actions` / `tabs` slot counts.
   */
  loading?: { title?: boolean; avatar?: boolean; actions?: number; tabs?: number };
  /**
   * Where the primary goes on compact (responsive system spec §2.1, D2; set by the template, never
   * by a page): `"head"` (default) the head's own button; `"fab"` the same button, which the
   * ListPage's `data-fab` CSS restyles as its floating action button (design spec §6.62);
   * `"block"` a full-width button under the title (DetailPage, SettingsPage, OverviewPage).
   * Medium and expanded draw the head button whatever it says (D9).
   */
  primaryForm?: "head" | "fab" | "block";
};

/** Spec §4.2: metrics ≤ 5, at most one solid primary. Throws in development and tests. */
export function assertHeader(p: PageHeaderProps): void {
  const problems: string[] = [];
  if ((p.metrics?.length ?? 0) > 5) problems.push("PageHeader: metrics must be <= 5");
  const primaries = (p.actions ?? []).filter((a) => "variant" in a && a.variant === "primary");
  if (primaries.length > 1) problems.push("PageHeader: at most one primary action");
  if (problems.length === 0) return;
  const msg = problems.join("; ");
  if (process.env.NODE_ENV === "production") console.error(msg);
  else throw new Error(msg);
}

const shown = (v: React.ReactNode) => v != null && v !== false;

/**
 * Whether the header draws its tab row (row 4, spec §4.2): tabs, the search, or tab placeholders
 * while loading. The one place this is decided: the PageHeader draws the row by it, and the
 * template head picks its head-to-content gap by it (spec §4.2 "Head rhythm").
 */
export function hasTabRow(p: PageHeaderProps): boolean {
  return (p.tabs?.length ?? 0) > 0 || p.search !== undefined || (p.loading?.tabs ?? 0) > 0;
}

/** What menu items show: every field but the handlers, submenus included. */
function shownKey(items: readonly MenuItem[]): unknown[] {
  return items.map((it) =>
    it === "separator"
      ? it
      : Object.keys(it)
          .sort()
          .flatMap((k) => {
            const v = (it as Record<string, unknown>)[k];
            if (typeof v === "function") return [];
            return [[k, k === "submenu" ? shownKey(v as MenuItem[]) : v]];
          }),
  );
}

/** The item at `path` (indices through submenus) in `items`. */
function itemAt(items: readonly MenuItem[], path: readonly number[]): MenuItem | undefined {
  let level: readonly MenuItem[] | undefined = items;
  let found: MenuItem | undefined;
  for (const i of path) {
    found = level?.[i];
    level = found === undefined || found === "separator" ? undefined : found.submenu;
  }
  return found;
}

/**
 * The secondary actions as menu items whose handlers (in submenus too) always call the page's
 * latest ones, with an identity that changes only when what the menu shows changes (any field but
 * a handler), so registering them with the shell does not re-register on every render.
 */
function useStableItems(items: MenuItem[]): MenuItem[] {
  const latest = useRef(items);
  latest.current = items;
  const key = JSON.stringify(shownKey(items));
  // biome-ignore lint/correctness/useExhaustiveDependencies: `key` stands for what the items show
  return useMemo(() => {
    const wrap = (level: readonly MenuItem[], path: readonly number[]): MenuItem[] =>
      level.map((it, i): MenuItem => {
        if (it === "separator") return it;
        const here = [...path, i];
        if (it.submenu !== undefined) return { ...it, submenu: wrap(it.submenu, here) };
        if (it.onSelect === undefined) return it;
        const { onSelect: _drop, ...rest } = it;
        return {
          ...rest,
          onSelect: () => {
            const now = itemAt(latest.current, here);
            if (now !== undefined && now !== "separator") now.onSelect?.();
          },
        } as MenuItem;
      });
    return wrap(latest.current, []);
  }, [key]);
}

/**
 * The head's search field (spec §4.2 row 4): its label is its accessible name and placeholder.
 * The one field the PageHeader's tab row and a compact ListPage's quick-return bar both draw.
 */
export function HeadSearch({ search }: { search: NonNullable<PageHeaderProps["search"]> }) {
  return (
    <Input
      type="search"
      aria-label={search.label}
      placeholder={search.label}
      value={search.value}
      onChange={(e) => search.onChange(e.target.value)}
      prefix={<Icon name="search" size={14} />}
    />
  );
}

/**
 * The navigation level of the page being drawn (spec §4.2 path rule, maintainer decision
 * 2026-11-29): `first` for a page the sidebar reaches directly (a sidebar or More item, the
 * account menu's personal settings, the admin console's nav, their header tabs and their settings
 * sub-nav items), `deeper` for a page reached from inside a page (an item, a create or import flow).
 * The app sets it from its navigation; a first-level page draws no path row, a deeper one draws it.
 * Unset (a reference block, a catalog page), the head falls back to the segment count.
 */
export const PageLevelContext = createContext<"first" | "deeper" | undefined>(undefined);

/** The number of path segments of a route (`/admin/marketplace/sources` is 3; a query does not count). */
const routeDepth = (href: string) =>
  (href.split(/[?#]/)[0] ?? "").split("/").filter((s) => s !== "").length;

/**
 * The path a head stands at (spec §4.2 path rule, maintainer decision 2026-11-28): a head whose
 * tabs are routes (each tab its own page, `href`) is one place, so every tab's route has the level
 * of the head's first tab. On a tab whose route is deeper than the first tab's, the segments it adds
 * (the tab's own) go: `Admin console / Connectors / Templates` stands at `Admin console /
 * Connectors`, which, two segments, draws no path row, as on the first tab. The compact back walks
 * this path too.
 */
export function headPath(
  path: PageHeaderProps["path"],
  tabs: PageHeaderProps["tabs"],
  activeTab: string | undefined,
): PageHeaderProps["path"] {
  const first = tabs?.[0]?.href;
  const open = tabs?.find((t) => t.id === (activeTab ?? tabs[0]?.id))?.href;
  if (first === undefined || open === undefined) return path;
  const extra = routeDepth(open) - routeDepth(first);
  return extra > 0 && path.length > extra ? path.slice(0, path.length - extra) : path;
}

/** Measure the actual text column, which can change without a window resize (rail or actions).
 * Measure across both columns so the chevron cannot keep an otherwise fitting summary clipped. */
function HeaderDescription({ text }: { text: string }) {
  const ref = useRef<HTMLSpanElement>(null);
  const [open, setOpen] = useState(false);
  const [clipped, setClipped] = useState(false);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || open) return;
    // The collapsed preview flattens paragraph breaks even when it fits.
    if (/[\r\n]/.test(text.trim())) {
      setClipped(true);
      return;
    }
    const measure = () => {
      if (clipped) el.setAttribute("data-measuring", "");
      const overflow = el.scrollWidth > el.clientWidth || el.scrollHeight > el.clientHeight;
      if (clipped) el.removeAttribute("data-measuring");
      setClipped(overflow);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [open, clipped, text]);
  const summary = (
    <span
      ref={ref}
      className="cb-pageheader-description"
      data-part="page-header-description"
      title={text}
    >
      {text}
    </span>
  );
  return clipped ? (
    <button
      type="button"
      className="cb-pageheader-disclosure"
      {...activationKeys}
      aria-expanded={open}
      onClick={(event) => {
        event.currentTarget.scrollTop = 0;
        setOpen(!open);
      }}
      onKeyDown={(event) => {
        if (!open || event.altKey || event.ctrlKey || event.metaKey) return;
        const view = event.currentTarget;
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          view.scrollTop = 0;
          setOpen(false);
          return;
        }
        // Keep the toggle focused so a reader at the last line can still collapse it.
        const end = view.scrollHeight - view.clientHeight;
        if (end <= 0) return;
        const page = view.clientHeight * 0.9;
        const positions: Record<string, number> = {
          Home: 0,
          End: end,
          PageUp: view.scrollTop - page,
          PageDown: view.scrollTop + page,
          ArrowUp: view.scrollTop - 40,
          ArrowDown: view.scrollTop + 40,
        };
        const top = positions[event.key];
        if (top === undefined) return;
        event.preventDefault();
        event.stopPropagation();
        view.scrollTop = top;
      }}
    >
      {summary}
      <Icon name={open ? "chevron-up" : "chevron-down"} size={14} />
    </button>
  ) : (
    summary
  );
}

/**
 * The page header (spec §4.2): row 1 the path, row 2 the title (+ count / status) and the
 * description, actions on the right. No line, no ground. Compact (below 600; responsive system
 * spec §2.1, design spec §4.2 "Compact head") draws no path row, puts the count beside the large
 * title (`count`, else the first tab's count), sends every secondary action to the shell's "…"
 * (`ShellPage.actions`; without a shell a `more-horizontal` menu in the head), places the primary
 * by `primaryForm` and draws 2-3 tabs as a segmented control; the per-class structure goes through
 * `ClassForms`, and the primary stays one element in both forms. The vertical rhythm is the head
 * tokens (spec §4.2 "Head rhythm"): `layout.head-path` between the path and the title row,
 * `layout.head-description` between the title and the description, `layout.head-tabs` above the
 * notice and the tab row.
 */
export function PageHeader(p: PageHeaderProps) {
  assertHeader(p);
  // The compact floating row goes up the page's path (design spec §4.6, §6.56).
  const hasShell = useHasShell();
  const form = useClassForm();
  const handoff = useManagementHandoff();
  const announces = useSkeletonAnnounces();
  // A tab's route stands at its head's first tab's level (headPath).
  const segments = headPath(p.path, p.tabs, p.activeTab);
  const level = useContext(PageLevelContext);
  const tabItems = p.tabs ?? [];
  const { actions, folded } = normalizeHeaderActions(p.actions, handoff);
  // The shell's floating row draws them in its "…" (shown on compact only, by CSS), so they are
  // registered whatever the class: the server render and the first paint agree (D1).
  const shellActions = useStableItems(folded);
  useRegisterShellPage({
    ...(p.title ? { title: p.title } : {}),
    path: segments,
    ...(hasShell && folded.length > 0 ? { actions: shellActions } : {}),
  });
  const primaryForm = p.primaryForm ?? "head";
  const loading = p.loading;
  const actionSlots = actions.length === 0 ? (loading?.actions ?? 0) : 0;
  const tabSlots = tabItems.length === 0 ? (loading?.tabs ?? 0) : 0;
  // Web keeps the primary in the header. Only desktop floats it outside the row.
  const compactSlots = Math.min(actionSlots, hasShell ? 1 : 2);
  const firstLevel = isFirstLevelPath(level, segments.length, loading?.title);
  const pathNode = form === "compact" || firstLevel ? null : <PageHeaderPath segments={segments} />;
  const actionsNode = (
    <PageHeaderActions
      actions={actions}
      folded={folded}
      controls={p.controls}
      hasControls={shown(p.controls)}
      actionSlots={actionSlots}
      compactSlots={compactSlots}
      primaryForm={primaryForm}
      hasShell={hasShell}
      form={form}
      handoff={handoff}
    />
  );
  // The count beside the title: `count`; on compact, without one, the first tab's (D10).
  const countNode = resolvePageHeaderCount(p.count, tabItems);
  return (
    <header
      className="cb-pageheader"
      data-part="page-header"
      data-cap-part="page-header"
      aria-busy={loading && announces ? "true" : undefined}
    >
      {loading && announces ? <SkeletonAnnouncement /> : null}
      {p.titleHidden === true ? (
        // The page draws its own name band as the first block (spec §4.2 "A title-less head"):
        // the path and the actions share one row and the name stays an h1 for assistive tech.
        <div className="cb-pageheader-titleless" data-part="page-header-titleless">
          <h1 className="cb-sr-only">{p.title}</h1>
          {/* Without a path row the filler stands before the actions (the head's drag area). */}
          {pathNode ?? (form === "compact" ? null : <DragFill />)}
          {actionsNode}
        </div>
      ) : (
        <PageHeaderTitleBlock
          p={p}
          pathNode={pathNode}
          countNode={countNode}
          actionsNode={actionsNode}
        />
      )}
      {shown(p.notice) ? <div className="cb-pageheader-notice">{p.notice}</div> : null}
      {hasTabRow(p) ? (
        <PageHeaderTabs
          tabItems={tabItems}
          activeTab={p.activeTab}
          tabSlots={tabSlots}
          searchSlot={
            p.search ? (
              <div className="cb-pageheader-search" data-part="page-header-search">
                <HeadSearch search={p.search} />
              </div>
            ) : null
          }
        />
      ) : null}
    </header>
  );
}

function resolvePageHeaderCount(
  count: ReactNode,
  tabItems: NonNullable<PageHeaderProps["tabs"]>,
): ReactNode {
  const countSpan = (v: ReactNode) => <span className="cb-pageheader-count">{v}</span>;
  if (shown(count)) return countSpan(count);
  const tabCount = tabItems[0]?.pending ? undefined : tabItems[0]?.count;
  if (tabCount !== undefined) return <ClassForms compact={countSpan(tabCount)} wide={null} />;
  return null;
}

function PageHeaderTitleBlock({
  p,
  pathNode,
  countNode,
  actionsNode,
}: {
  p: PageHeaderProps;
  pathNode: ReactNode;
  countNode: ReactNode;
  actionsNode: ReactNode;
}) {
  const loading = p.loading;
  return (
    <>
      {pathNode}
      <div
        className="cb-pageheader-row"
        data-part="page-header-row"
        data-avatar={shown(p.avatar) || loading?.avatar ? "true" : undefined}
      >
        <PageHeaderAvatar
          avatar={p.avatar}
          hasAvatar={shown(p.avatar)}
          loadingAvatar={loading?.avatar}
        />
        <div className="cb-pageheader-text">
          <div className="cb-pageheader-titleline">
            {loading?.title ? (
              <span className="cb-pageheader-title-bar" data-part="page-header-title-bar">
                <SkeletonText width="30%" size="title" />
              </span>
            ) : (
              <h1 className="cb-pageheader-title" data-part="page-header-title" title={p.title}>
                {p.title}
              </h1>
            )}
            {countNode}
            {shown(p.status) ? <span className="cb-pageheader-count">{p.status}</span> : null}
          </div>
          {p.description ? <HeaderDescription key={p.description} text={p.description} /> : null}
        </div>
        {/* The title row's drag area in a desktop shell (spec §5): the room before the
            actions, so a page without a path row still drags the window. */}
        <DragFill />
        {actionsNode}
      </div>
    </>
  );
}
