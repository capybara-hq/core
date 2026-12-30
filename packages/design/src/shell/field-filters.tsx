import { type ReactNode, type Ref, useContext, useEffect, useState } from "react";
import { Button } from "../controls/index";
import { BottomSheet } from "../overlays/index";
import { useDesignT } from "../provider";
import { ClassForms, useClassForm } from "./class-forms";
import { FilterRow, useFilterFocus, useFilterTargets } from "./filter-focus";
import { HeadSearch, type PageHeaderProps } from "./page-header";

/**
 * The Filter button of a template's field filters (responsive system spec §2.2 level 3): Filter
 * with the count of active filters (0 or absent: none). Shared by `Body` (filters beside a rail)
 * and {@link FieldFilters}.
 */
export function FilterButton({
  count,
  onClick,
  ref = null,
}: {
  count?: number;
  onClick(): void;
  ref?: Ref<HTMLButtonElement>;
}) {
  const t = useDesignT();
  return (
    <Button ref={ref} onClick={onClick}>
      {t("shell.filter")}
      {(count ?? 0) > 0 ? (
        <span className="cb-body-tool-count" data-part="filter-count">
          <span aria-hidden="true">{count}</span>
          <span className="cb-sr-only">
            {` ${t("shell.filterActive").replace("{n}", String(count))}`}
          </span>
        </span>
      ) : null}
    </Button>
  );
}

/** Scope focus to one WideFilters and CompactFilters pair in a standalone toolbar. */
export function InlineFilterGroup({ children }: { children: ReactNode }) {
  const targets = useFilterTargets();
  return <FilterRow.Provider value={targets}>{children}</FilterRow.Provider>;
}

/**
 * The field filters' inline row from 600 (ListPage, SettingsPage); nothing below 600. With
 * `search` (a head without tabs, design spec §4.2, §5.1 "Filters"; maintainer decision 2026-12-05)
 * the head's search is the row's first item, the toolbar search's 240 wide, then the filters; a
 * row of the search alone when there are no filters.
 */
export function WideFilters({
  filters,
  search,
}: {
  filters?: ReactNode;
  search?: NonNullable<PageHeaderProps["search"]>;
}) {
  const row = useContext(FilterRow)?.wide;
  return (
    <ClassForms
      compact={null}
      wide={
        <div ref={row} className="cb-list-filters" data-part="list-filters">
          {search ? (
            <div className="cb-list-search" data-part="list-search">
              <HeadSearch search={search} />
            </div>
          ) : null}
          {filters}
        </div>
      }
    />
  );
}

/**
 * Field filters without a rail, below 600 (design spec §5.1 "Filters"): the Filter button (with
 * the active count) opening one bottom sheet that holds the filters, one per line. Nothing from
 * 600 (the template draws {@link WideFilters} there). `Body` draws it for a ListPage's filters;
 * a SettingsPage draws it in its content column, under the section's head.
 */
export function CompactFilters({
  filters,
  count,
  inline = false,
}: {
  filters: ReactNode;
  count?: number;
  /** Place the button directly in an existing toolbar. */
  inline?: boolean;
}) {
  const t = useDesignT();
  const form = useClassForm();
  const [open, setOpen] = useState(false);
  const trigger = useFilterFocus(form, open);
  useEffect(() => {
    if (form === "wide") setOpen(false);
  }, [form]);
  const button = (
    <FilterButton
      ref={trigger}
      {...(count !== undefined ? { count } : {})}
      onClick={() => setOpen(true)}
    />
  );
  return (
    <>
      <ClassForms
        compact={
          inline ? (
            button
          ) : (
            <div className="cb-body-tools" data-part="body-filter-tools">
              <span className="cb-body-tool">{button}</span>
            </div>
          )
        }
        wide={null}
      />
      {form === "compact" ? (
        <BottomSheet
          open={open}
          onOpenChange={setOpen}
          title={t("shell.filter")}
          part="filter-sheet"
          returnFocus={() => trigger.current !== null}
        >
          <div className="cb-body-filter-fields">{filters}</div>
        </BottomSheet>
      ) : null}
    </>
  );
}
