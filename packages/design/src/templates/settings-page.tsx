import { type ReactNode, useEffect, useRef } from "react";
import { SkeletonGroup } from "../display/skeleton";
import { edgeAttrs, Tabs, useScrollEdges } from "../display/tabs";
import { Stack } from "../layout/index";
import { LinkPendingMark, useDesignLink, useDesignT } from "../provider";
import { CompactFilters, WideFilters } from "../shell/field-filters";
import { ActionRow, type ActionRowProps, Body, type PageHeaderProps } from "../shell/index";
import { LoadingFormSection } from "./form-page";
import {
  type FieldShape,
  type ItemShape,
  LOADING_CARDS,
  LoadingShapedCards,
  loadingActionRow,
  loadingHeader,
  TemplateFrame,
  TemplateHead,
} from "./frame";

export type SettingsNavGroup = {
  group: string;
  items: {
    id: string;
    label: string;
    href: string;
    count?: number;
    /**
     * The item cannot open yet; the reason, in the page's language, says what it waits for. The
     * item is drawn disabled with the reason under its label (beside it on compact), never hidden
     * or a link that bounces.
     */
    disabled?: string;
  }[];
};

/**
 * T5 Settings (spec §5, canvas "组织 · 设置"): the head (path, title, actions) across the full
 * content width, then a 200 px sub-nav (mono group labels, 30 px items, the current one on
 * `sidebar-active`, mono counts; an item that cannot open yet is drawn disabled with its reason)
 * beside the section content; ActionRow on changes. The header's
 * `description` and `tabs` open the content column instead of the head (tabs first), so the head
 * has one height and the sub-nav sits at the same y on every settings page, its top aligned with
 * the content's. Below
 * 600 the sub-nav is a compact control: one horizontally scrolling row of its items (no group
 * labels, 40 px tap targets) above the content, the current item scrolled into view. A sub-nav
 * switch replaces the history entry (sibling views of one page add no back step).
 *
 * `loading` draws the page's frame while its data is on the way (spec §5.4): the header keeps its
 * rows, the sub-nav and the header's description stay real (they are static per page), an
 * ActionRow stays with its buttons disabled, and `sections` (one entry per section, its field
 * count, and the `title` / `description` the page already knows) are placeholders in the
 * sections' own frame in place of `children`; a section that lists items takes `items` instead of
 * `fields` (item rows in a flush card, never cards in the card: spec §1). A page that is a stack
 * of titled cards on the page ground (no sections) passes `cards`: the cards' `ItemShape`s, or one
 * `shape` repeated `count` times (default {@link LOADING_CARDS}, 3); they
 * stand in a 16-gap stack, as the loaded cards do. Without either the children render as they are (each `FormSection` or list says for
 * itself whether it is loading). One busy announcement.
 *
 * `filters` / `filterCount` (a section that is a filtered table, e.g. the org's audit log; spec
 * §5.1 "Filters"): the field filters ListPage takes, drawn the same way with the same parts: from
 * 600 one wrapping row in the content column (after the description, above the children), below
 * 600 the Filter button with the active count there, opening one bottom sheet with the filters one
 * per line. Kept while loading. Without section `tabs` the head's search joins that row as its first
 * item from 600 (a row of the search alone without filters) and the head draws no tab row there;
 * below 600 the head keeps it as its search line.
 */
export function SettingsPage({
  header,
  nav,
  activeNav,
  actionRow,
  loading,
  filters,
  filterCount,
  children,
}: {
  header: PageHeaderProps;
  nav: SettingsNavGroup[];
  activeNav: string;
  actionRow?: ActionRowProps;
  /** Field filters of the section's table (see above); never a view choice. */
  filters?: ReactNode;
  /** How many `filters` are active: shown on the compact Filter button. */
  filterCount?: number;
  loading?: {
    sections?: {
      fields?: number | FieldShape[];
      /** A section that lists items (the model purposes): item rows in a flush card. */
      items?: ItemShape[];
      title?: string;
      description?: string;
    }[];
    cards?: ItemShape[] | { shape?: ItemShape; count?: number };
  };
  children?: ReactNode;
}) {
  // The tabs and the description belong to this section, not to the settings frame: both open
  // the content column, beside the sub-nav, so the head keeps one height on every settings page.
  const { description, tabs, activeTab, ...fullHead } = header;
  // Without section tabs the search is not the head's from 600: it leads the content column's
  // filter row (a row of the search alone without filters); below 600 the head keeps it as its
  // search line (spec §5.8 "Filters"; maintainer decision 2026-12-05).
  const search = (tabs?.length ?? 0) === 0 ? fullHead.search : undefined;
  const head = search ? (({ search: _s, ...rest }) => rest)(fullHead) : fullHead;
  const hasFilters = filters != null && filters !== false;
  const Link = useDesignLink();
  const t = useDesignT();
  // On phones the sub-nav is one scrolling row, sticky above the content: keep the current item
  // in view (on first paint and whenever the current item changes). The nav is sticky, so it is
  // its items' offset parent; measure with the client rects instead.
  const navRef = useRef<HTMLElement>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: rerun when the current item changes
  useEffect(() => {
    const nav = navRef.current;
    const current = nav?.querySelector<HTMLElement>('[aria-current="page"]');
    if (!nav || !current || nav.scrollWidth <= nav.clientWidth) return;
    const box = nav.getBoundingClientRect();
    const item = current.getBoundingClientRect();
    // the edges fade over space.6 (the scroll hint, spec §6.4): an item under a fade is out of view
    const fade = 24;
    if (item.left < box.left + fade || item.right > box.right - fade) {
      nav.scrollLeft += item.left + item.width / 2 - (box.left + box.width / 2);
    }
  }, [activeNav]);
  const edges = useScrollEdges(navRef, nav.length);
  const rail = (
    <nav
      ref={navRef}
      className="cb-settings-nav"
      data-part="settings-nav"
      data-sticky="true"
      {...edgeAttrs(edges)}
      aria-label={t("settings.nav")}
    >
      {nav.map((g) => (
        <div key={g.group} className="cb-settings-nav-section">
          <span className="cb-settings-nav-group">{g.group}</span>
          {g.items.map((n) =>
            n.disabled !== undefined ? (
              // Not a link: the page cannot open yet. A disabled link, so its name and reason are
              // still read; an <a> without href has no link role.
              // biome-ignore lint/a11y/useSemanticElements: a disabled link has no href, so no <a>
              <span
                key={n.id}
                role="link"
                aria-disabled="true"
                aria-label={t("settings.navDisabled")
                  .replace("{label}", n.label)
                  .replace("{reason}", n.disabled)}
                tabIndex={0}
                className="cb-settings-nav-item"
                data-disabled="true"
              >
                <span className="cb-settings-nav-text">
                  <span>{n.label}</span>
                  <span className="cb-settings-nav-reason" data-part="settings-nav-reason">
                    {n.disabled}
                  </span>
                </span>
              </span>
            ) : (
              <Link
                key={n.id}
                href={n.href}
                // the items are sibling views of one page (on phones a row of tabs): a switch
                // replaces the entry, so back leaves the page instead of retracing every switch
                replace
                className="cb-settings-nav-item"
                data-current={n.id === activeNav ? "true" : undefined}
                {...(n.id === activeNav ? { "aria-current": "page" as const } : {})}
              >
                <span>{n.label}</span>
                {n.count !== undefined ? (
                  <span className="cb-settings-nav-count">{n.count}</span>
                ) : null}
                <LinkPendingMark />
              </Link>
            ),
          )}
        </div>
      ))}
    </nav>
  );
  const page = (
    <>
      <TemplateHead
        header={loading ? loadingHeader(head) : head}
        primaryForm="block"
        {...(search ? { compactSearch: search } : {})}
      />
      <Body layout="single" width="content">
        <div className="cb-settings-grid">
          {rail}
          <div className="cb-settings-content">
            {tabs !== undefined && tabs.length > 0 ? (
              <div className="cb-settings-tabs" data-part="settings-tabs">
                <Tabs
                  look="segmented-compact"
                  label={t("shell.pageViews")}
                  items={tabs.map(({ onSelect: _o, ...it }) => it)}
                  value={activeTab ?? tabs[0]?.id ?? ""}
                  onChange={(id) => tabs.find((x) => x.id === id)?.onSelect?.()}
                />
              </div>
            ) : null}
            {description ? (
              <p className="cb-settings-description" data-part="settings-description">
                {description}
              </p>
            ) : null}
            {hasFilters || search ? (
              <WideFilters {...(hasFilters ? { filters } : {})} {...(search ? { search } : {})} />
            ) : null}
            {hasFilters ? (
              <CompactFilters
                filters={filters}
                {...(filterCount !== undefined ? { count: filterCount } : {})}
              />
            ) : null}
            {loading?.sections ? (
              loading.sections.map((s, i) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: the placeholders are positional
                <LoadingFormSection key={i} {...s} />
              ))
            ) : loading?.cards !== undefined ? (
              <Stack gap={16}>
                <LoadingShapedCards
                  cards={
                    Array.isArray(loading.cards)
                      ? loading.cards
                      : Array.from(
                          { length: loading.cards.count ?? LOADING_CARDS },
                          () => (loading.cards as { shape?: ItemShape }).shape ?? {},
                        )
                  }
                />
              </Stack>
            ) : (
              children
            )}
          </div>
        </div>
      </Body>
      {actionRow ? <ActionRow {...(loading ? loadingActionRow(actionRow) : actionRow)} /> : null}
    </>
  );
  return (
    <TemplateFrame template="SettingsPage">
      {loading ? (
        <SkeletonGroup label={header.title || t("table.loading")}>{page}</SkeletonGroup>
      ) : (
        page
      )}
    </TemplateFrame>
  );
}
