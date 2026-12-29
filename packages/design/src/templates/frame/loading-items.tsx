import type { ReactNode } from "react";
import { SkeletonBox, SkeletonText } from "../../display/index";
import { Stack } from "../../layout/index";
import { type FieldShape, LoadingField } from "./loading-fields";
import { LoadingButtonRow, LoadingList } from "./loading-primitives";

/**
 * A titled item while it loads (spec §5.8): what one row of an `ItemList` holds (an item row in a
 * form card) or, on the page ground, one titled `Card`. The title line has a title slot and
 * `actions` button slots; under it `lines` text lines (`lineSize`, default `body`), and with a
 * `field` the lines (gap 4) and that field's placeholder below them (gap 12), as an item that
 * describes a setting and then edits it does (a model purpose). `buttons` is a row (gap 8) of that
 * many 88 px control-height button slots below the lines instead (gap 12), as an item that explains
 * an action and offers it. `list` adds a labelled list after the lines: a `small` label line and
 * `list` `small` lines in a gap-4 stack (an install's components).
 */
export type ItemShape = {
  lines?: number;
  lineSize?: "body" | "small";
  field?: FieldShape;
  buttons?: number;
  actions?: number;
  list?: number;
};

/** Cards a loading page draws when it is not told how many (spec §5.8). */
export const LOADING_CARDS = 3;

/** The lines, field, buttons or list under an item's title (see {@link ItemShape}). */
function LoadingItemBody({ shape }: { shape: ItemShape }) {
  const size = shape.lineSize ?? "body";
  const lines = Array.from({ length: Math.max(0, shape.lines ?? 1) }, (_, j) => (
    // biome-ignore lint/suspicious/noArrayIndexKey: the placeholders are positional
    <SkeletonText key={j} width={j === 0 ? "70%" : "55%"} size={size} />
  ));
  if (shape.field) {
    return (
      <Stack gap={12}>
        <Stack gap={4}>{lines}</Stack>
        <LoadingField shape={shape.field} />
      </Stack>
    );
  }
  if ((shape.buttons ?? 0) > 0) {
    return (
      <Stack gap={12}>
        <Stack gap={4}>{lines}</Stack>
        <LoadingButtonRow count={shape.buttons ?? 0} />
      </Stack>
    );
  }
  return (
    <Stack gap={8}>
      {lines}
      {shape.list !== undefined ? <LoadingList count={shape.list} /> : null}
    </Stack>
  );
}

/** `count` 88 px control-height button slots (an item's actions). */
function LoadingActions({ count }: { count: number }) {
  return (
    <>
      {Array.from({ length: Math.max(0, count) }, (_, j) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: the placeholders are positional
        <SkeletonBox key={j} part="default" width={88} />
      ))}
    </>
  );
}

function renderItemRowBody(c: ItemShape): ReactNode {
  if (c.field) return <LoadingField shape={c.field} />;
  if ((c.buttons ?? 0) > 0) return <LoadingButtonRow count={c.buttons ?? 0} />;
  if (c.list !== undefined) return <LoadingList count={c.list} />;
  return null;
}

/**
 * Titled card placeholders on the page ground (spec §5.8), one per `ItemShape`, in the `Card`
 * frame: a title slot (45%) and `actions` button slots (88 px, the control height) in the head,
 * then the body. Only where a card stands on the page ground (SettingsPage `loading.cards`, a
 * detail page's `card` block); inside a form card items are rows ({@link LoadingItemRows}).
 */
export function LoadingShapedCards({ cards }: { cards: ItemShape[] }) {
  return (
    <>
      {cards.map((c, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: the placeholders are positional
        <section key={i} className="cb-card" data-part="loading-shaped-card">
          <header className="cb-card-head">
            <div className="cb-card-title" data-loading="true">
              <SkeletonText width="45%" />
            </div>
            {(c.actions ?? 0) > 0 ? (
              <div className="cb-card-actions">
                <LoadingActions count={c.actions ?? 0} />
              </div>
            ) : null}
          </header>
          <div className="cb-card-body">
            <LoadingItemBody shape={c} />
          </div>
        </section>
      ))}
    </>
  );
}

/**
 * Item row placeholders (spec §5.8), one per `ItemShape`, in a flush `ItemList`'s own `ul` and
 * rows (padding `space.4`, split by `line-soft`), in the loaded row's own boxes: the title line
 * with a 45% title slot and `actions` button slots; the `lines` text slots in the meta lines' box
 * (`space.1` apart, `space.1` below the title line); then the field, buttons or list in the body's
 * box, `space.3` below. Drawn in a flush form card, as the loaded rows are (the model purposes).
 */
export function LoadingItemRows({ items }: { items: ItemShape[] }) {
  return (
    <ul className="cb-item-list" data-inset="flush" data-part="loading-item-list">
      {items.map((c, i) => {
        const size = c.lineSize ?? "body";
        const lines = Math.max(0, c.lines ?? 1);
        const body = renderItemRowBody(c);
        return (
          // biome-ignore lint/suspicious/noArrayIndexKey: the placeholders are positional
          <li key={i} className="cb-item-list-row" data-shape="item" data-part="loading-item-row">
            <div className="cb-item-list-item">
              <div className="cb-item-list-head" data-part="item-list-head">
                <span className="cb-item-list-titles" data-loading="true">
                  <SkeletonText width="45%" />
                </span>
                {(c.actions ?? 0) > 0 ? (
                  <span className="cb-item-list-actions">
                    <LoadingActions count={c.actions ?? 0} />
                  </span>
                ) : null}
              </div>
              {lines > 0 ? (
                <div className="cb-item-list-lines" data-part="item-list-meta">
                  {Array.from({ length: lines }, (_, j) => (
                    // biome-ignore lint/suspicious/noArrayIndexKey: the placeholders are positional
                    <SkeletonText key={j} width={j === 0 ? "70%" : "55%"} size={size} />
                  ))}
                </div>
              ) : null}
              {body !== null ? (
                <div className="cb-item-list-body" data-part="item-list-body">
                  {body}
                </div>
              ) : null}
            </div>
          </li>
        );
      })}
    </ul>
  );
}
