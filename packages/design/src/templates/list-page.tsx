import { Children, isValidElement, type ReactNode, useState } from "react";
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
  const web = useShellKind() === null;
  const [bar, setBar] = useState<HTMLElement | null>(null);
  const loading = loadingProp !== false;
  const spec = typeof loadingProp === "object" ? loadingProp : {};
  const rootRef = useScrollRestore(!loading, form === "wide");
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
  const onePrimary =
    emptyPrimary && withTabs.actions
      ? {
          ...withTabs,
          actions: withTabs.actions.filter((a) => !("variant" in a && a.variant === "primary")),
        }
      : withTabs;
  // Below 600 the head's primary is restyled as the floating action button (responsive system
  // spec §2.5, §5.4): CSS only, keyed on `data-fab`, so nothing differs between renders.
  const fab = (onePrimary.actions ?? []).some((a) => "variant" in a && a.variant === "primary");
  // The Duo (interaction model §10.3, D10, D14): the head's primary is also the strip pill's, which
  // the shell sends on compact only. It is registered whatever the class (server and first paint
  // agree); with `nav@1` the compact stylesheet hides the FAB form. An empty state carrying the
  // primary leaves it out above, so the pill keeps the new conversation (one primary per screen).
  const primaryAction = (onePrimary.actions ?? []).find(
    (a): a is Extract<HeaderAction, { variant: string }> =>
      "variant" in a && a.variant === "primary",
  );
  useRegisterShellPage({
    ...(primaryAction && !primaryAction.disabled && !primaryAction.loading
      ? {
          primary: {
            id: "list-primary",
            label: primaryAction.label,
            icon: primaryAction.icon === "square-pen" ? "square-pen" : "plus",
            // a link is followed by the shell's own navigation (the app's router)
            ...(primaryAction.href !== undefined
              ? { href: primaryAction.href }
              : { run: () => primaryAction.onSelect?.() }),
          },
        }
      : {}),
  });
  const sectioned = sectionNav !== undefined;
  // `callout` is the list's notice: it opens the content column under the tab row, never between
  // the title and the tabs, so the tab row stands still from tab to tab (design spec §5.1 "Notices
  // on a page with tabs"). A notice about the whole page is the header's `notice`, above the tabs.
  const head = onePrimary;
  // From 600 the search is never in the head's tab row: it leads the filter row above the list,
  // left-aligned, before the scope and the field filters; the tabs stay alone on their row
  // (design spec §4.2, §5.1 "Filters"; maintainer decisions 2026-12-05, #47 and #54 option A).
  // Below 600 the search follows the tabs. Section navigation precedes both controls on Web.
  // With a section nav the head keeps the path, title and actions; the rest opens the column
  const wideHead = sectioned
    ? (({ search: _s, tabs: _t, activeTab: _a, description: _d, ...rest }) => rest)(head)
    : (({ search: _s, ...rest }) => rest)(head);

  // One Select for a scope of more than SEGMENTED_MAX options, wide and compact alike (its filter
  // input from ten options); a scope whose options carry avatars stays chips (§6.63).
  const scopeAvatars = scope?.options.some((o) => o.avatar !== undefined) === true;
  const scopeSelect = scope ? (
    <Select
      aria-label={scope.label}
      value={scope.value}
      onChange={(e) => scope.onChange(e.target.value)}
      options={scope.options.map((o) => ({
        value: o.value,
        label: o.count !== undefined ? `${o.label} ${o.count}` : o.label,
      }))}
    />
  ) : null;

  // Wide (spec §2.2 level 2): a Segmented for five options or fewer, one Select for more
  // (its filter input from ten options); a scope whose chips carry avatars (the conversations'
  // agents) stays chips, since neither draws an avatar (§6.63).
  const scopeControl = !scope ? null : scopeAvatars ? (
    <ScopeChips
      label={scope.label}
      value={scope.value}
      options={scope.options}
      onChange={scope.onChange}
    />
  ) : scope.options.length <= SEGMENTED_MAX ? (
    <Segmented
      label={scope.label}
      value={scope.value}
      onChange={scope.onChange}
      options={scope.options.map((o) => ({
        value: o.value,
        label: o.count !== undefined ? `${o.label} ${o.count}` : o.label,
      }))}
    />
  ) : (
    scopeSelect
  );

  // The compact bar: the search, the head's tabs and the shared scope control (spec §2.6).
  const tabItems = head.tabs ?? [];
  const tabSlots = tabItems.length === 0 ? (head.loading?.tabs ?? 0) : 0;
  const hasBar =
    tabItems.length > 0 || head.search !== undefined || scope !== undefined || tabSlots > 0;
  const search = head.search;
  const inColumn = sectioned && web;
  const compactSearch = search ? (
    <div className="cb-list-compact-search" data-part="list-compact-search">
      <HeadSearch search={search} />
    </div>
  ) : null;
  const compactBar = hasBar ? (
    <div ref={setBar} className="cb-list-compact-bar" data-part="list-compact-bar">
      {web ? null : compactSearch}
      {tabItems.length > 0 ? (
        <Tabs
          look="segmented-compact"
          label={t("shell.pageViews")}
          items={tabItems.map(({ onSelect: _o, ...it }) => it)}
          value={head.activeTab ?? tabItems[0]?.id ?? ""}
          onChange={(id) => tabItems.find((x) => x.id === id)?.onSelect?.()}
        />
      ) : tabSlots > 0 ? (
        <div className="cb-list-compact-tab-slots" data-part="list-compact-tab-slots">
          {Array.from({ length: tabSlots }, (_, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: the placeholders are positional
            <SkeletonText key={i} width={56} />
          ))}
        </div>
      ) : null}
      {web ? compactSearch : null}
      {scopeControl}
    </div>
  ) : null;
  const compactControls = hasBar ? <ClassForms compact={compactBar} wide={null} /> : null;
  // On compact after hydration the head gives its tab row up to the bar and keeps the first
  // tab's count beside the title (D10); before hydration it keeps the row, which CSS hides.
  const firstTab = tabItems[0];
  const tabCount = firstTab && !firstTab.pending ? firstTab.count : undefined;
  const compactHead = (): PageHeaderProps => {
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
  };
  const shownHead = form === "compact" && hasBar ? compactHead() : wideHead;

  const loadingList =
    variant === "objects" ? (
      <ObjectList label={listLabel ?? header.title} loading={spec.rows ?? true} />
    ) : variant === "cards" ? (
      <CardGrid label={listLabel ?? header.title} loading={spec.rows ?? true} />
    ) : spec.table ? (
      <DataTable<never>
        label={spec.table.label}
        state="loading"
        columns={spec.table.columns}
        rows={[]}
        rowKey={() => ""}
        {...(spec.table.rowHeight ? { rowHeight: spec.table.rowHeight } : {})}
        {...(spec.table.framed !== undefined ? { framed: spec.table.framed } : {})}
      />
    ) : (
      <Skeleton rows={4} />
    );
  const content = loading ? (
    spec.keep ? (
      children
    ) : (
      loadingList
    )
  ) : empty ? (
    <EmptyState {...empty} />
  ) : variant === "objects" ? (
    <ObjectList label={listLabel ?? header.title} {...more}>
      {children}
    </ObjectList>
  ) : variant === "cards" ? (
    <CardGrid label={listLabel ?? header.title} {...more}>
      {children}
    </CardGrid>
  ) : (
    children
  );
  const slots = loading && (header.metrics ?? []).length === 0 ? (spec.stats ?? 0) : 0;
  const hasFilters = filters != null && filters !== false;
  const results = (
    <>
      {scopeControl ? (
        // The scope and the field filters share one row (they wrap when it is too narrow)
        <ClassForms
          compact={null}
          wide={
            <div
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
      ) : hasFilters || search ? (
        <WideFilters {...(hasFilters ? { filters } : {})} {...(search ? { search } : {})} />
      ) : null}
      {content}
    </>
  );
  const page = (
    <>
      <TemplateHead header={loading ? loadingHeader(shownHead) : shownHead} primaryForm="fab" />
      {inColumn ? null : compactControls}
      <Body
        layout={rail != null ? "rail" : "single"}
        rail={rail}
        width="content"
        {...(hasFilters ? { filters } : {})}
        {...(hasFilters && filterCount !== undefined ? { filterCount } : {})}
      >
        <SectionColumn
          {...(sectionNav ? { sectionNav } : {})}
          tabs={sectioned ? head.tabs : undefined}
          activeTab={head.activeTab}
          description={sectioned ? header.description : undefined}
          controls={inColumn ? compactControls : null}
          callout={callout}
        >
          <WithStats header={header}>
            <LoadingStats count={slots} />
            {variant === "records" && (scopeControl || hasFilters || search) ? (
              <div className="cb-list-records">{results}</div>
            ) : (
              results
            )}
          </WithStats>
        </SectionColumn>
      </Body>
      {actionRow ? <ActionRow {...(loading ? loadingActionRow(actionRow) : actionRow)} /> : null}
    </>
  );
  return (
    <TemplateFrame
      template="ListPage"
      bar={inColumn ? null : bar}
      rootRef={rootRef}
      data-fab={fab ? "true" : undefined}
      data-compact-bar={hasBar ? "true" : undefined}
    >
      <SkeletonGroup label={header.title || t("table.loading")} active={loading}>
        {page}
      </SkeletonGroup>
    </TemplateFrame>
  );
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
