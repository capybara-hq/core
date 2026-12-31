import { Children, isValidElement, type ReactNode, useContext, useState } from "react";
import { Select } from "../controls/index";
import {
  Callout,
  type CalloutProps,
  CardGrid,
  EmptyState,
  type EmptyStateProps,
  type ListMoreProps,
  ObjectList,
  type ScopeChipOption,
  ScopeChips,
  Segmented,
  Skeleton,
  SkeletonGroup,
  SkeletonText,
  Tabs,
} from "../display/index";
import { useDesignT } from "../provider";
import { WideFilters } from "../shell/field-filters";
import { FilterRow, useFilterTargets } from "../shell/filter-focus";
import {
  ActionRow,
  type ActionRowProps,
  Body,
  ClassForms,
  type HeaderAction,
  type PageHeaderProps,
  useClassForm,
  useRegisterShellPage,
} from "../shell/index";
import { HeadSearch } from "../shell/page-header";
import { useShellKind } from "../shell/shell-environment";
import { type Column, DataTable } from "../table/index";
import {
  LoadingStats,
  loadingActionRow,
  loadingHeader,
  TemplateFrame,
  TemplateHead,
  WithStats,
} from "./frame";
import { useScrollRestore } from "./list-scroll";
import { SectionNav } from "./section-nav";
import type { SettingsNavGroup } from "./settings-page";

/**
 * What `ListPage.loading` takes besides `true`: `rows` (objects: the row count, default 3; cards:
 * the card count, default 6), `stats`
 * (stat card placeholders when the header carries no `metrics` yet), and, for a `records` list,
 * `table`: the caller's table shape (label, header columns, row height and frame), drawn as the
 * DataTable's own loading state instead of plain bars.
 */
export type ListLoading =
  | boolean
  | {
      rows?: number;
      stats?: number;
      /**
       * The children are the page's own sections, each saying for itself whether it is loading:
       * they render as they are, inside the page's one busy region (no section announces itself).
       */
      keep?: boolean;
      table?: {
        label: string;
        columns: Column<never>[];
        rowHeight?: "dense" | "default" | "roomy";
        framed?: boolean;
      };
    };

/**
 * The list's view choice (responsive system spec §2.2 level 2, §4): a subset of the set the head's
 * tabs choose. Compact draws it as scope chips in the quick-return bar, medium and expanded as a
 * Segmented above the list; both draw one Select for more than {@link SEGMENTED_MAX} options, and
 * chips whenever an option carries an avatar.
 */
export type ListScope = {
  label: string;
  value: string;
  options: ScopeChipOption[];
  onChange(value: string): void;
};

/** The most options a wide `scope` draws as a Segmented (responsive system spec §2.2). */
const SEGMENTED_MAX = 5;

/**
 * Whether a node holds a view choice (a `Segmented` or `Tabs`) in its element tree, read through
 * `props.children` only: one drawn inside another component's own render is not seen.
 */
function holdsViewChoice(node: ReactNode): boolean {
  return Children.toArray(node).some(
    (n) =>
      isValidElement<{ children?: ReactNode }>(n) &&
      (n.type === Segmented || n.type === Tabs || holdsViewChoice(n.props.children)),
  );
}

/** A view choice is `scope`, never also a Segmented / Tabs in `filters` (design spec §5.1). */
function assertScope(scope: ListScope | undefined, filters: ReactNode): void {
  if (process.env.NODE_ENV === "production" || scope === undefined) return;
  if (!holdsViewChoice(filters)) return;
  throw new Error(
    "ListPage: `scope` and a Segmented or Tabs passed through `filters` are not both given; " +
      "the view choice is `scope`, `filters` holds field filters",
  );
}

/**
 * T2 List: Rail + Content (Single without a rail), list width; StatCards from `metrics`.
 * `variant="objects"` wraps the children (ObjectRows) in one ObjectList panel; `cards` lays the
 * children (ObjectCards) out in one CardGrid on the page ground (spec §6.34); `records` (default)
 * leaves them to the caller (a DataTable). `callout` is the list's notice, drawn at the top of the
 * content under the head's tab row (a notice about the whole page is the header's `notice`, above
 * the tabs); `empty` is drawn instead of the children. `loading` draws the page's frame while the first answer
 * is on the way (spec §5.1): the header keeps its rows (an unknown title is a bar), its tabs show a
 * dash for their counts, stat slots stand in for unknown metrics, and the list is skeleton rows in the
 * loaded list's own container (objects: the ObjectList panel; cards: skeleton cards in the
 * CardGrid; records: the DataTable's loading
 * state in the caller's `table` shape, else plain bars), instead of the children or `empty`. One
 * busy announcement.
 *
 * One primary per screen (spec §5.2): while `empty` is drawn with a primary action, the head's
 * primary is left out and the empty state carries it.
 *
 * Compact (below 600; responsive system spec §3.1, §2.6, §5.4; design spec §5.1, §6.65): the
 * template root is the page's one scroller (`TemplateFrame`). The head is the compact head with
 * its primary in the title row on Web and its count from the header or first tab (D10).
 * Compact Web places the search after the tabs. Sectioned lists put these controls under
 * the section navigation. Otherwise the bar is a direct child of the scroller and slides
 * away while the frame reports `barHidden`. The two placements go through `ClassForms`
 * (one search field after hydration); before hydration the compact stylesheet hides the head's
 * tab row. The field `filters` join the rail in the Body's Filter bottom sheet. Medium and
 * expanded keep the tabs alone in the head's tab row (none without tabs), and the search leads the
 * filter row above the list, left-aligned, then the scope as a Segmented and the field filters
 * (the row of the search alone without either; design spec §5.1 "Filters", maintainer decision
 * 2026-12-05). A list that mounts on a back traversal gets its scroll position
 * back (see `useScrollRestore`, list-scroll.ts).
 */
export function ListPage({
  header,
  rail,
  actionRow,
  variant = "records",
  listLabel,
  callout,
  empty,
  loading: loadingProp = false,
  filters,
  filterCount,
  scope,
  more,
  sectionNav,
  children,
}: {
  header: PageHeaderProps;
  rail?: ReactNode;
  actionRow?: ActionRowProps;
  variant?: "objects" | "records" | "cards";
  /** The accessible name of the object list (default: the page title). */
  listLabel?: string;
  callout?: CalloutProps;
  empty?: EmptyStateProps;
  /** The list's first answer is still loading (see {@link ListLoading}). */
  loading?: ListLoading;
  /**
   * Field filters (`Field`, `Select`; spec §2.2 level 3): a row above the list from 600 (after the
   * head's search when the head has no tabs and no `scope`), in the Filter bottom sheet below. Never a view choice: that is `scope`. Kept while loading.
   */
  filters?: ReactNode;
  /** How many `filters` are active: shown on the compact Filter button. */
  filterCount?: number;
  /** The view choice (level 2): chips on compact, a Segmented above the list from 600. Kept while loading. */
  scope?: ListScope;
  /**
   * Reads the next page (`objects` and `cards`): passed to the list, which reads it as its end
   * comes into view below 600 and shows Load more from 600 (see `ListMoreProps`).
   */
  more?: ListMoreProps;
  /**
   * The page is one of several sibling pages under a section sub-nav (workspace nav spec §3, the
   * Customize pages): the {@link SectionNav} beside the content from 841 up, a sideways row above
   * it from 600 (both sticky while the content scrolls), a scrolling row below 600. The head keeps the path, the title and the actions; the head's
   * description, callout, tabs (alone on their row) and the filter row (the search, the scope and
   * the filters) open the content column beside the nav.
   */
  sectionNav?: { nav: SettingsNavGroup[]; active: string };
  children?: ReactNode;
}) {
  assertScope(scope, filters);
  const t = useDesignT();
  const form = useClassForm();
  const [bar, setBar] = useState<HTMLElement | null>(null);
  const loading = loadingProp !== false;
  const spec = typeof loadingProp === "object" ? loadingProp : {};
  const hasFilters = filters != null && filters !== false;
  const filterRow = useListFilterTargets(hasFilters, rail);
  const rootRef = useScrollRestore(!loading, form === "wide");
  const { head, fab, primaryAction } = resolveListHeader(header, empty, loading);
  useRegisterShellPage(buildListShellPage(primaryAction));
  const sectioned = sectionNav !== undefined;
  const web = useShellKind() === null;
  const tabItems = head.tabs ?? [];
  const tabSlots = tabItems.length === 0 ? (head.loading?.tabs ?? 0) : 0;
  const hasBar = hasListCompactBar(tabItems, head.search, scope, tabSlots);
  const search = head.search;
  const scopeControl = scope ? <ListScopeControl scope={scope} /> : null;
  const compactBar = hasBar ? (
    <ListCompactBar
      setBar={setBar}
      search={search}
      tabItems={tabItems}
      activeTab={head.activeTab}
      tabSlots={tabSlots}
      scopeControl={scopeControl}
    />
  ) : null;
  const compactControls = hasBar ? <ClassForms compact={compactBar} wide={null} /> : null;
  const placement = placeListControls(web && sectioned, compactControls, bar);
  const shownHead = selectListHead(head, form, hasBar, sectioned, tabItems);
  const content = (
    <ListPageContent
      loading={loading}
      spec={spec}
      empty={empty}
      variant={variant}
      listLabel={listLabel ?? header.title}
      more={more}
    >
      {children}
    </ListPageContent>
  );
  const slots = resolveLoadingStatsCount(loading, header.metrics, spec.stats);
  const results = (
    <ListResults
      variant={variant}
      scopeControl={scopeControl}
      hasFilters={hasFilters}
      search={search}
      filters={filters}
      content={content}
    />
  );
  const page = (
    <>
      <TemplateHead header={loading ? loadingHeader(shownHead) : shownHead} primaryForm="fab" />
      {placement.top}
      <Body
        layout={rail != null ? "rail" : "single"}
        rail={rail}
        width="content"
        {...(hasFilters ? { filters } : {})}
        {...(hasFilters && filterCount !== undefined ? { filterCount } : {})}
      >
        <SectionColumn
          controls={placement.column}
          {...(sectionNav ? { sectionNav } : {})}
          tabs={sectioned ? head.tabs : undefined}
          activeTab={head.activeTab}
          description={sectioned ? header.description : undefined}
          callout={callout}
        >
          <WithStats header={header}>
            <LoadingStats count={slots} />
            {results}
          </WithStats>
        </SectionColumn>
      </Body>
      {actionRow ? <ActionRow {...(loading ? loadingActionRow(actionRow) : actionRow)} /> : null}
    </>
  );
  return (
    <TemplateFrame
      template="ListPage"
      bar={placement.sticky}
      rootRef={rootRef}
      data-fab={fab ? "true" : undefined}
      data-compact-bar={hasBar ? "true" : undefined}
    >
      <SkeletonGroup label={header.title || t("table.loading")} active={loading}>
        <FilterRow.Provider value={filterRow}>{page}</FilterRow.Provider>
      </SkeletonGroup>
    </TemplateFrame>
  );
}

function useListFilterTargets(hasFilters: boolean, rail: ReactNode) {
  const targets = useFilterTargets();
  return hasFilters && rail == null ? targets : null;
}

function resolveLoadingStatsCount(
  loading: boolean,
  metrics: PageHeaderProps["metrics"],
  stats: number | undefined,
): number {
  if (!loading || (metrics ?? []).length > 0) return 0;
  return stats ?? 0;
}

// A sectioned Web list places the controls after navigation, outside the quick-return bar.
function placeListControls(inColumn: boolean, controls: ReactNode, bar: HTMLElement | null) {
  return inColumn
    ? { top: null, column: controls, sticky: null }
    : { top: controls, column: null, sticky: bar };
}

function hasListCompactBar(
  tabItems: NonNullable<PageHeaderProps["tabs"]>,
  search: PageHeaderProps["search"],
  scope: ListScope | undefined,
  tabSlots: number,
): boolean {
  return tabItems.length > 0 || search !== undefined || scope !== undefined || tabSlots > 0;
}

function ListResults({
  variant,
  scopeControl,
  hasFilters,
  search,
  filters,
  content,
}: {
  variant: "objects" | "records" | "cards";
  scopeControl: ReactNode;
  hasFilters: boolean;
  search: PageHeaderProps["search"];
  filters: ReactNode;
  content: ReactNode;
}) {
  const inner = (
    <>
      <ListFilterRow
        scopeControl={scopeControl}
        hasFilters={hasFilters}
        search={search}
        filters={filters}
      />
      {content}
    </>
  );
  if (variant === "records" && (scopeControl || hasFilters || search)) {
    return <div className="cb-list-records">{inner}</div>;
  }
  return inner;
}

type ListPrimaryAction = Extract<HeaderAction, { variant: string }>;

function resolveListHeader(
  header: PageHeaderProps,
  empty: EmptyStateProps | undefined,
  loading: boolean,
): { head: PageHeaderProps; fab: boolean; primaryAction: ListPrimaryAction | undefined } {
  // While loading the head keeps its real layout: the tabs stay (a tab that counts shows a muted
  // dash) and so does the search; only the data region shows skeleton rows.
  const withTabs =
    loading && header.tabs
      ? {
          ...header,
          tabs: header.tabs.map((tab) =>
            tab.count !== undefined ? { ...tab, pending: true } : tab,
          ),
        }
      : header;
  const emptyPrimary =
    !loading &&
    empty?.action !== undefined &&
    !isValidElement(empty.action) &&
    "variant" in empty.action &&
    empty.action.variant === "primary";
  const head =
    emptyPrimary && withTabs.actions
      ? {
          ...withTabs,
          actions: withTabs.actions.filter((a) => !("variant" in a && a.variant === "primary")),
        }
      : withTabs;
  const primaryAction = (head.actions ?? []).find(
    (a): a is ListPrimaryAction => "variant" in a && a.variant === "primary",
  );
  return { head, fab: primaryAction !== undefined, primaryAction };
}

function buildListShellPage(primaryAction: ListPrimaryAction | undefined) {
  if (!primaryAction || primaryAction.disabled || primaryAction.loading) return {};
  return {
    primary: {
      id: "list-primary",
      label: primaryAction.label,
      icon: (primaryAction.icon === "square-pen" ? "square-pen" : "plus") as "square-pen" | "plus",
      ...(primaryAction.href !== undefined
        ? { href: primaryAction.href }
        : { run: () => primaryAction.onSelect?.() }),
    },
  };
}

function selectListHead(
  head: PageHeaderProps,
  form: ReturnType<typeof useClassForm>,
  hasBar: boolean,
  sectioned: boolean,
  tabItems: NonNullable<PageHeaderProps["tabs"]>,
): PageHeaderProps {
  if (form === "compact" && hasBar) {
    const firstTab = tabItems[0];
    const tabCount = firstTab && !firstTab.pending ? firstTab.count : undefined;
    const { tabs: _t, search: _s, activeTab: _a, loading: headLoading, ...withDescription } = head;
    const { description: _d, ...withoutDescription } = withDescription;
    const rest = sectioned ? withoutDescription : withDescription;
    const count = head.count ?? tabCount;
    const keep = headLoading ? (({ tabs: _x, ...l }) => l)(headLoading) : undefined;
    return {
      ...rest,
      ...(count !== undefined ? { count } : {}),
      ...(keep ? { loading: keep } : {}),
    };
  }
  if (sectioned) {
    const { search: _s, tabs: _t, activeTab: _a, description: _d, ...rest } = head;
    return rest;
  }
  const { search: _s, ...rest } = head;
  return rest;
}

function ListScopeControl({ scope }: { scope: ListScope }) {
  const scopeAvatars = scope.options.some((o) => o.avatar !== undefined);
  if (scopeAvatars) {
    return (
      <ScopeChips
        label={scope.label}
        value={scope.value}
        options={scope.options}
        onChange={scope.onChange}
      />
    );
  }
  const options = scope.options.map((o) => ({
    value: o.value,
    label: o.count !== undefined ? `${o.label} ${o.count}` : o.label,
  }));
  if (scope.options.length <= SEGMENTED_MAX) {
    return (
      <Segmented
        label={scope.label}
        value={scope.value}
        onChange={scope.onChange}
        options={options}
      />
    );
  }
  return (
    <Select
      aria-label={scope.label}
      value={scope.value}
      onChange={(e) => scope.onChange(e.target.value)}
      options={options}
    />
  );
}

function ListCompactBar({
  setBar,
  search,
  tabItems,
  activeTab,
  tabSlots,
  scopeControl,
}: {
  setBar: (el: HTMLElement | null) => void;
  search: PageHeaderProps["search"];
  tabItems: NonNullable<PageHeaderProps["tabs"]>;
  activeTab: string | undefined;
  tabSlots: number;
  scopeControl: ReactNode;
}) {
  const t = useDesignT();
  const web = useShellKind() === null;
  const targets = useContext(FilterRow);
  const compactSearch = search ? (
    <div
      ref={targets?.compactSearch}
      className="cb-list-compact-search"
      data-part="list-compact-search"
    >
      <HeadSearch search={search} />
    </div>
  ) : null;
  let tabsNode: ReactNode = null;
  if (tabItems.length > 0) {
    tabsNode = (
      <Tabs
        look="segmented-compact"
        label={t("shell.pageViews")}
        items={tabItems.map(({ onSelect: _o, ...it }) => it)}
        value={activeTab ?? tabItems[0]?.id ?? ""}
        onChange={(id) => tabItems.find((x) => x.id === id)?.onSelect?.()}
      />
    );
  } else if (tabSlots > 0) {
    tabsNode = (
      <div className="cb-list-compact-tab-slots" data-part="list-compact-tab-slots">
        {Array.from({ length: tabSlots }, (_, i) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: the placeholders are positional
          <SkeletonText key={i} width={56} />
        ))}
      </div>
    );
  }
  return (
    <div ref={setBar} className="cb-list-compact-bar" data-part="list-compact-bar">
      {web ? null : compactSearch}
      {tabsNode}
      {web ? compactSearch : null}
      {scopeControl}
    </div>
  );
}

function ListPageContent({
  loading,
  spec,
  empty,
  variant,
  listLabel,
  more,
  children,
}: {
  loading: boolean;
  spec: Exclude<ListLoading, boolean>;
  empty: EmptyStateProps | undefined;
  variant: "objects" | "records" | "cards";
  listLabel: string;
  more: ListMoreProps | undefined;
  children: ReactNode;
}) {
  if (loading) {
    if (spec.keep) return <>{children}</>;
    if (variant === "objects") return <ObjectList label={listLabel} loading={spec.rows ?? true} />;
    if (variant === "cards") return <CardGrid label={listLabel} loading={spec.rows ?? true} />;
    if (spec.table) {
      return (
        <DataTable<never>
          label={spec.table.label}
          state="loading"
          columns={spec.table.columns}
          rows={[]}
          rowKey={() => ""}
          {...(spec.table.rowHeight ? { rowHeight: spec.table.rowHeight } : {})}
          {...(spec.table.framed !== undefined ? { framed: spec.table.framed } : {})}
        />
      );
    }
    return <Skeleton rows={4} />;
  }
  if (empty) return <EmptyState {...empty} />;
  if (variant === "objects") {
    return (
      <ObjectList label={listLabel} {...more}>
        {children}
      </ObjectList>
    );
  }
  if (variant === "cards") {
    return (
      <CardGrid label={listLabel} {...more}>
        {children}
      </CardGrid>
    );
  }
  return <>{children}</>;
}

function ListFilterRow({
  scopeControl,
  hasFilters,
  search,
  filters,
}: {
  scopeControl: ReactNode;
  hasFilters: boolean;
  search: PageHeaderProps["search"];
  filters: ReactNode;
}) {
  const row = useContext(FilterRow)?.wide;
  if (scopeControl) {
    // The scope and the field filters share one row (they wrap when it is too narrow)
    return (
      <ClassForms
        compact={null}
        wide={
          <div
            ref={row}
            className="cb-list-filters cb-list-scope"
            data-part="list-scope"
            data-filters={hasFilters ? "true" : undefined}
            data-search={search ? "true" : undefined}
          >
            {search ? (
              <div className="cb-list-search" data-part="list-search">
                <HeadSearch search={search} />
              </div>
            ) : null}
            {scopeControl}
            {hasFilters ? filters : null}
          </div>
        }
      />
    );
  }
  if (hasFilters || search) {
    return <WideFilters {...(hasFilters ? { filters } : {})} {...(search ? { search } : {})} />;
  }
  return null;
}

/**
 * A sectioned list's content column (`ListPage.sectionNav`): the section nav, then the head's tabs
 * alone on their row (from 600; below 600 the compact bar holds them), the description, the
 * callout and the list (whose filter row leads with the search). Without `sectionNav` the callout
 * (under the head's tab row) and the children.
 */
function SectionColumn({
  controls,
  sectionNav,
  tabs,
  activeTab,
  description,
  callout,
  children,
}: {
  controls: ReactNode;
  sectionNav?: { nav: SettingsNavGroup[]; active: string };
  tabs: PageHeaderProps["tabs"] | undefined;
  activeTab: string | undefined;
  description: string | undefined;
  callout: CalloutProps | undefined;
  children: ReactNode;
}) {
  const t = useDesignT();
  if (sectionNav === undefined) {
    return (
      <>
        {callout ? <Callout {...callout} /> : null}
        {children}
      </>
    );
  }
  const items = tabs ?? [];
  return (
    <div className="cb-settings-grid">
      <SectionNav nav={sectionNav.nav} activeNav={sectionNav.active} />
      <div className="cb-settings-content">
        {items.length > 0 ? (
          <ClassForms
            compact={null}
            wide={
              <div className="cb-settings-tabs" data-part="settings-tabs">
                <Tabs
                  look="segmented-compact"
                  label={t("shell.pageViews")}
                  items={items.map(({ onSelect: _o, ...it }) => it)}
                  value={activeTab ?? items[0]?.id ?? ""}
                  onChange={(id) => items.find((x) => x.id === id)?.onSelect?.()}
                />
              </div>
            }
          />
        ) : null}
        {description ? (
          <p className="cb-settings-description" data-part="settings-description">
            {description}
          </p>
        ) : null}
        {controls}
        {callout ? <Callout {...callout} /> : null}
        {children}
      </div>
    </div>
  );
}
