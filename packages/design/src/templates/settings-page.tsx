import { type ReactNode, useLayoutEffect, useRef } from "react";
import { SkeletonGroup } from "../display/skeleton";
import { Tabs } from "../display/tabs";
import { Stack } from "../layout/index";
import { useDesignT } from "../provider";
import { CompactFilters } from "../shell/field-filters";
import { FilterRow, useFilterTargets } from "../shell/filter-focus";
import {
  ActionRow,
  type ActionRowProps,
  Body,
  ClassForms,
  type PageHeaderProps,
} from "../shell/index";
import { HeadSearch } from "../shell/page-header";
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
import { SectionNav } from "./section-nav";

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
 * beside the section content. Tabs and section help lead the content column. An object summary
 * stays with its avatar in the header across sections. From 600 the sub-nav stays in view
 * while the content scrolls (sticky in the body's scroller): the column beside the content, a sideways row of its items where it stacks above
 * the content (medium, or a frame too narrow). Below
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
 * per line. Kept while loading. The head's search belongs to the section, not the settings frame:
 * from 600 it leads that filter row as its first item, left-aligned under the description (a row
 * of the search alone without filters), and the section `tabs` stay alone on their row; the head
 * never draws it there. Below 600 the head keeps it as its search line.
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
  const frame = useSettingsActionFocus(
    actionRow !== undefined,
    actionRow?.primary.loading === true,
  );
  const { tabs, activeTab, ...base } = header;
  // Object summaries use PageHeader's measured disclosure. Section help follows the tabs.
  const entity = header.avatar != null && header.avatar !== false;
  const { description, ...withoutHelp } = base;
  const fullHead = entity ? base : withoutHelp;
  // Keep one search field in the content when the other filters move into a sheet.
  const search = fullHead.search;
  const hasTabs = tabs !== undefined && tabs.length > 0;
  const head = search ? (({ search: _s, ...rest }) => rest)(fullHead) : fullHead;
  const hasFilters = filters != null && filters !== false;
  const t = useDesignT();
  const rail = <SectionNav nav={nav} activeNav={activeNav} />;
  const page = (
    <>
      <TemplateHead header={loading ? loadingHeader(head) : head} primaryForm="block" />
      <Body layout="single" width="content">
        <div className="cb-settings-grid">
          {rail}
          <div className="cb-settings-content">
            {hasTabs ? (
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
            {!entity && description ? (
              <p className="cb-settings-description" data-part="settings-description">
                {description}
              </p>
            ) : null}
            {hasFilters || search ? (
              <SettingsFilterBar search={search} filters={filters} filterCount={filterCount} />
            ) : null}
            <SettingsBody loading={loading}>{children}</SettingsBody>
          </div>
        </div>
      </Body>
      {actionRow ? <ActionRow {...(loading ? loadingActionRow(actionRow) : actionRow)} /> : null}
    </>
  );
  return (
    <TemplateFrame template="SettingsPage" rootRef={frame}>
      <SkeletonGroup label={header.title || t("table.loading")} active={loading !== undefined}>
        {page}
      </SkeletonGroup>
    </TemplateFrame>
  );
}

/** A draft can disappear on Cancel or Save. Restore only focus lost with its action row. */
function useSettingsActionFocus(shown: boolean, saving: boolean) {
  const frame = useRef<HTMLDivElement>(null);
  const origin = useRef<HTMLElement | null>(null);
  const retry = useRef<HTMLButtonElement | null>(null);
  useLayoutEffect(() => {
    if (saving) return;
    const button = retry.current;
    retry.current = null;
    if (
      shown &&
      button?.isConnected &&
      button.ownerDocument.activeElement === button.ownerDocument.body
    ) {
      button.focus();
    }
  }, [saving, shown]);
  useLayoutEffect(() => {
    const root = frame.current;
    if (!root) return;
    const doc = root.ownerDocument;
    if (!shown) {
      const target = origin.current;
      origin.current = null;
      if (doc.activeElement === doc.body && target && root.contains(target)) target.focus();
      return;
    }
    const row = root.querySelector<HTMLElement>('[data-part="action-row"]');
    if (!row) return;
    const clear = () => {
      origin.current = null;
      retry.current = null;
    };
    const leave = (event: PointerEvent) => {
      if (event.target instanceof Node && !row.contains(event.target)) clear();
    };
    const track = (event: FocusEvent) => {
      if (!(event.target instanceof Node) || !row.contains(event.target)) {
        clear();
        return;
      }
      retry.current =
        event.target instanceof HTMLButtonElement &&
        event.target.closest('[data-part="action-primary"]')
          ? event.target
          : null;
      const from = event.relatedTarget;
      if (from instanceof HTMLElement && !row.contains(from)) {
        origin.current = root.contains(from) && from.closest(".cb-settings-content") ? from : null;
      }
    };
    const release = (event: FocusEvent) => {
      if (event.relatedTarget || !(event.target instanceof HTMLElement)) return;
      if (event.target.matches(":disabled")) return;
      // Chromium can also blur the button during removal. Wait for that commit to finish.
      queueMicrotask(() => {
        if (row.isConnected && doc.activeElement === doc.body) clear();
      });
    };
    doc.addEventListener("pointerdown", leave, true);
    doc.addEventListener("focusin", track);
    row.addEventListener("focusout", release);
    return () => {
      doc.removeEventListener("pointerdown", leave, true);
      doc.removeEventListener("focusin", track);
      row.removeEventListener("focusout", release);
    };
  }, [shown]);
  return frame;
}

function SettingsFilterBar({
  search,
  filters,
  filterCount,
}: {
  search: PageHeaderProps["search"];
  filters: ReactNode;
  filterCount: number | undefined;
}) {
  const hasFilters = filters != null && filters !== false;
  const row = useFilterTargets();
  return (
    <div ref={row.wide} className="cb-list-filters" data-part="list-filters">
      {search ? (
        <div className="cb-list-search" data-part="list-search">
          <HeadSearch search={search} />
        </div>
      ) : null}
      {hasFilters ? (
        <>
          <ClassForms compact={null} wide={filters} />
          <FilterRow.Provider value={row}>
            <CompactFilters
              filters={filters}
              {...(filterCount !== undefined ? { count: filterCount } : {})}
            />
          </FilterRow.Provider>
        </>
      ) : null}
    </div>
  );
}

type SettingsLoading = {
  sections?: {
    fields?: number | FieldShape[];
    items?: ItemShape[];
    title?: string;
    description?: string;
  }[];
  cards?: ItemShape[] | { shape?: ItemShape; count?: number };
};

function SettingsBody({
  loading,
  children,
}: {
  loading: SettingsLoading | undefined;
  children: ReactNode;
}) {
  if (loading?.sections) {
    return (
      <>
        {loading.sections.map((s, i) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: the placeholders are positional
          <LoadingFormSection key={i} {...s} />
        ))}
      </>
    );
  }
  if (loading?.cards !== undefined) {
    const cards = Array.isArray(loading.cards)
      ? loading.cards
      : Array.from(
          { length: loading.cards.count ?? LOADING_CARDS },
          () => (loading.cards as { shape?: ItemShape }).shape ?? {},
        );
    return (
      <Stack gap={16}>
        <LoadingShapedCards cards={cards} />
      </Stack>
    );
  }
  return <>{children}</>;
}
