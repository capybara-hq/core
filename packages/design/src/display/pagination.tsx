import { IconButton } from "../controls/button";
import { Select } from "../controls/select";
import { Icon } from "../icons/icon";
import { useDesignT } from "../provider";

const fmt = (n: number) => n.toLocaleString("en-US");

export type PaginationProps = {
  /** The current page, 1-based (clamped to [1, last] for the summary and the buttons). */
  page: number;
  pageSize: number;
  /** The number of rows; with `totalCapped`, the cap the count stopped at (10,000). */
  total: number;
  /**
   * The count stopped at its cap (table pagination spec §2.3): the summary reads "over N · page x"
   * with no last page, and next follows `hasNext`.
   */
  totalCapped?: boolean | undefined;
  /** Whether a page follows this one (the server's word); default: `page` before the last page. */
  hasNext?: boolean | undefined;
  pageSizes?: number[];
  onPage: (p: number) => void;
  onPageSize?: (s: number) => void;
};

/**
 * Pagination (spec §6.4, the signed reference): "N total · page x / y" on the left ("Over N ·
 * page x" past the count's cap), the optional per-page select, then icon-only previous / next
 * buttons (`default`) at the right edge; next is enabled by `hasNext` when given. All three
 * controls are `dense`, so they share one height (the mobile sizes included).
 */
export function Pagination({
  page: requested,
  pageSize,
  total,
  totalCapped = false,
  hasNext,
  pageSizes,
  onPage,
  onPageSize,
}: PaginationProps) {
  const t = useDesignT();
  const last = Math.max(1, Math.ceil(total / pageSize));
  // clamp the shown page to [1, last] (the total can shrink, a filter can leave the page past it)
  const page = Math.min(last, Math.max(1, Math.floor(requested) || 1));
  const summary = t(totalCapped ? "pagination.capped" : "pagination.summary")
    .replace("{total}", fmt(total))
    .replace("{page}", fmt(page))
    .replace("{last}", fmt(last));
  const next = hasNext ?? page < last;
  return (
    <nav className="cb-pagination" data-part="pagination" aria-label={t("pagination.label")}>
      <span className="cb-pagination-info" data-part="pagination-info">
        {summary}
      </span>
      {pageSizes && onPageSize ? (
        <Select
          density="dense"
          aria-label={t("pagination.perPage")}
          value={String(pageSize)}
          onChange={(e) => onPageSize(Number(e.target.value))}
          options={pageSizes.map((s) => ({
            value: String(s),
            label: `${t("pagination.perPage")} ${s}`,
          }))}
        />
      ) : null}
      <div className="cb-pagination-buttons">
        <IconButton
          density="dense"
          variant="default"
          label={t("pagination.prev")}
          icon={<Icon name="chevron-left" size={14} />}
          disabled={page <= 1}
          onClick={() => onPage(page - 1)}
        />
        <IconButton
          density="dense"
          variant="default"
          label={t("pagination.next")}
          icon={<Icon name="chevron-right" size={14} />}
          disabled={!next}
          onClick={() => onPage(page + 1)}
        />
      </div>
    </nav>
  );
}
