import { Children, type ReactNode, type RefObject, useId, useRef } from "react";
import { type LinkComponent, LinkPendingMark, useDesignLink } from "../provider";
import { EmptyState, type EmptyStateProps } from "./empty-state";
import { useFocusFallback } from "./focus-fallback";
import { ListEnd, ListMoreButton, type ListMoreProps } from "./list-end";
import { ObjectMark } from "./object-mark";
import { SkeletonText } from "./skeleton";

export type ItemListRow = {
  id: string;
  /** A short kind label before the title ("Tool approval"); `accent` for what waits on the viewer. */
  tag?: { label: string; tone?: "default" | "accent" };
  /**
   * A 28 px mark tile before the text, for a thing a plugin brings (an agent's channels): the
   * plugin's declared icon (`image`), else the initial of `text` (spec §6.17, §6.33).
   */
  mark?: { text: string; image?: string | null };
  title: string;
  /** A mono id after the title on its line (`small`, `muted`): a slug, a key. */
  code?: string;
  /** One muted line under the title (who, where, when). */
  meta?: string;
  /**
   * A short state after the title ("Waiting for you"): `warn` for a state that needs attention
   * (disabled, needs configuration), `fail` for a danger.
   */
  status?: { label: string; tone?: "default" | "accent" | "warn" | "fail" };
  /** The title links here. */
  href?: string;
  /** Buttons at the end of the row. */
  actions?: ReactNode;
};

/**
 * Where an item list sits (spec §6.12, §5.3): `card` (default) inside a padded box (a Card body, a
 * form card that holds other fields, a Sheet), the rows reaching the box's padding; `flush` alone
 * in a flush box (a `flush` FormSection), each row padded `space.4` so the hairlines run to the
 * box's edges, as a SwitchList's rows do.
 */
export type ItemListInset = "card" | "flush";

export type ItemListProps = {
  /** The list's accessible name. */
  label: string;
  /** Plain rows (tag, title, meta, status, actions); or pass `ItemListItem` children instead. */
  rows?: ItemListRow[];
  /** `ItemListItem`s: rows that hold more than one line (meta lines, fields, a review). */
  children?: ReactNode;
  /**
   * Shown as the `panel` empty state (spec §6.18) when there are no rows (and no children): the
   * sentence alone, or the sentence with a hint and the next step.
   */
  empty?: string | Omit<EmptyStateProps, "size">;
  inset?: ItemListInset;
} & ListMoreProps;

/**
 * Rows of things to look at, act on or edit inside one box (spec §6.33, §1 "One box is enough"):
 * an agent's channels, the org chooser's orgs, the model purposes, a plugin's permissions. The
 * rows are split by `line-soft` hairlines, never drawn as cards. Plain rows come as `rows`; rows
 * with more in them (meta lines, fields, a warning and its code) are `ItemListItem` children.
 * Empty, it shows `empty` as the panel empty state: a list is always inside a box (§6.18). A list
 * with more pages (`onLoadMore`, `hasMore`, `loadingMore`, `loadMoreError`; {@link ListMoreProps})
 * reads the next one as its end comes into view below 600 and draws Load more under it from 600 up
 * (§6.17 "More pages").
 */
export function ItemList({ label, rows, children, empty, inset = "card", ...more }: ItemListProps) {
  const hasChildren = Children.toArray(children).length > 0;
  if ((rows ?? []).length === 0 && !hasChildren) {
    if (empty === undefined || empty === "") return null;
    return typeof empty === "string" ? (
      <EmptyState size="panel" text={empty} />
    ) : (
      <EmptyState {...empty} size="panel" />
    );
  }
  return (
    <>
      <ul
        className="cb-item-list"
        data-part="item-list"
        data-inset={inset === "flush" ? "flush" : undefined}
        aria-label={label}
        aria-busy={more.loadingMore === true ? true : undefined}
      >
        {(rows ?? []).map((r) => (
          <PlainRow key={r.id} row={r} />
        ))}
        {children}
        <ListEnd more={more} skeleton={<SkeletonRow />} />
      </ul>
      <ListMoreButton more={more} />
    </>
  );
}

/**
 * A plain row. When its actions change under the focus (a pressed "Ask to turn on" goes busy, then
 * away), focus returns to the next action or to the row's meta line (else its title), which take
 * focus programmatically only (`useFocusFallback`).
 */
function PlainRow({ row: r }: { row: ItemListRow }) {
  const Link = useDesignLink();
  const meta = useRef<HTMLSpanElement>(null);
  const title = useRef<HTMLSpanElement>(null);
  const { region } = useFocusFallback<HTMLLIElement>(() => meta.current ?? title.current);
  return (
    <li className="cb-item-list-row" data-part="item-list-row" {...region}>
      {r.tag ? (
        <span className="cb-item-list-tag" data-tone={r.tag.tone ?? "default"}>
          {r.tag.label}
        </span>
      ) : null}
      {r.mark ? <ObjectMark text={r.mark.text} image={r.mark.image ?? null} size={28} /> : null}
      <span className="cb-item-list-text">
        {r.code ? (
          <span className="cb-item-list-titles">
            {titleOf(r, Link, title)}
            <span className="cb-item-list-code" data-part="item-list-code">
              {r.code}
            </span>
          </span>
        ) : (
          titleOf(r, Link, title)
        )}
        {r.meta ? (
          <span ref={meta} className="cb-item-list-meta" tabIndex={-1}>
            {r.meta}
          </span>
        ) : null}
      </span>
      {r.status ? (
        <span className="cb-item-list-status" data-tone={r.status.tone ?? "default"}>
          {r.status.label}
        </span>
      ) : null}
      {r.actions ? <span className="cb-item-list-actions">{r.actions}</span> : null}
    </li>
  );
}

/** A plain row's title: a link with `href`, else text that takes focus programmatically. */
function titleOf(r: ItemListRow, Link: LinkComponent, ref: RefObject<HTMLSpanElement | null>) {
  return r.href ? (
    <Link href={r.href} className="cb-item-list-title">
      {r.title}
      <LinkPendingMark />
    </Link>
  ) : (
    <span ref={ref} className="cb-item-list-title" {...(r.meta ? {} : { tabIndex: -1 })}>
      {r.title}
    </span>
  );
}

/** The row an item list with more pages shows at its end while the next page loads. */
function SkeletonRow() {
  return (
    <li
      className="cb-item-list-row"
      data-part="item-list-row"
      data-skeleton="true"
      data-end="skeleton"
      aria-hidden
    >
      <span className="cb-item-list-text">
        <SkeletonText width="45%" />
      </span>
    </li>
  );
}

export type ItemListItemProps = {
  /** The row's name (`body` 500): what the old card's title said. */
  title: string;
  /** A mono id after the title (`small`, `muted`): a purpose id, a key. */
  code?: string;
  /** Marks after the title and the id on the title line: a `Badge`, a muted state word. */
  marks?: ReactNode;
  /** A short kind label before the title. */
  tag?: { label: string; tone?: "default" | "accent" };
  /**
   * A mark tile before the title for a thing a plugin brings (spec §6.17): its icon (`image`),
   * else the initial of `text`.
   */
  mark?: { text: string; image?: string | null };
  /** The title links here. */
  href?: string;
  /** Buttons at the end of the title line (dense). */
  actions?: ReactNode;
  /** Lines under the title line (`small` text, `space.1` apart): who declares it, a default. */
  meta?: ReactNode;
  /** A 2px `fail` bar on the row's left: something in it needs fixing. */
  invalid?: boolean;
  /** The row's body under its lines: fields, a list, a warning and its code. */
  children?: ReactNode;
};

/**
 * One row of an {@link ItemList} that holds more than a line (spec §6.12): the title line (the
 * title, its mono id, marks, and actions at the right), `meta` lines under it, then the body
 * (fields, a review), `space.3` below. With a body the row is a `group` named by its title, so its
 * fields read as that row's ("用途 eval › 模型").
 */
export function ItemListItem({
  title,
  code,
  marks,
  tag,
  mark,
  href,
  actions,
  meta,
  invalid,
  children,
}: ItemListItemProps) {
  const Link = useDesignLink();
  const id = useId();
  // Empty nodes (null, false, an empty array) draw no lines and no body.
  const body = Children.toArray(children).length > 0;
  const lines = Children.toArray(meta).length > 0;
  return (
    <li
      className="cb-item-list-row"
      data-part="item-list-row"
      data-shape="item"
      data-invalid={invalid ? "true" : undefined}
    >
      <div
        className="cb-item-list-item"
        {...(body ? { role: "group", "aria-labelledby": id } : {})}
      >
        <div className="cb-item-list-head" data-part="item-list-head">
          {tag ? (
            <span className="cb-item-list-tag" data-tone={tag.tone ?? "default"}>
              {tag.label}
            </span>
          ) : null}
          {mark ? <ObjectMark text={mark.text} image={mark.image ?? null} size={24} /> : null}
          <span className="cb-item-list-titles">
            {href ? (
              <Link href={href} className="cb-item-list-title" data-part="item-list-title">
                <span id={id}>{title}</span>
                <LinkPendingMark />
              </Link>
            ) : (
              <span className="cb-item-list-title" data-part="item-list-title" id={id}>
                {title}
              </span>
            )}
            {code ? (
              <span className="cb-item-list-code" data-part="item-list-code">
                {code}
              </span>
            ) : null}
            {marks}
          </span>
          {actions ? <span className="cb-item-list-actions">{actions}</span> : null}
        </div>
        {lines ? (
          <div className="cb-item-list-lines" data-part="item-list-meta">
            {meta}
          </div>
        ) : null}
        {body ? (
          <div className="cb-item-list-body" data-part="item-list-body">
            {children}
          </div>
        ) : null}
      </div>
    </li>
  );
}
