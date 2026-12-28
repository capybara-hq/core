import type { ReactNode } from "react";
import { SkeletonBox, SkeletonText } from "../../display/index";
import { Grid, Stack } from "../../layout/index";
import { LoadingKeyValue } from "./loading-primitives";

/**
 * What a loading field looks like (spec §5.3): the page's static layout, which it knows before its
 * data arrives. `control` is the kind of control (default `input`; `input`, `select` and `segmented`
 * share the default control height); `rows` the textarea's lines (default 2); `help` a small line
 * under the control (help text, an error message or a counter); `pair` puts this field and the next
 * one in one row, as the loaded section's two-column grid does.
 *
 * Three shapes stand for a control group that is no `Field` (spec §5.8), each in a `Stack` (gap 8)
 * with the `help` line under it, as a settings section draws a group and its hint: `radio-cards`
 * is a card RadioGroup of `options` cards (default 2), each with its label and description lines;
 * `key-value` is a KeyValue of `rows` rows (default 3) with a `keyWidth` key column (default 8ch);
 * `switch` is a switch and its state word on one row; `radios` is a plain RadioGroup of `options`
 * rows (default 3), each its box and a label slot. Two more stand for static text and a list
 * beside the controls (no stack): `text` is one `prose` line (a hint the section always shows, the
 * prose-small line); `item-group` is a small label line over an `ItemList`'s own rows (`options`
 * rows, default {@link LOADING_GROUP_ITEMS}), each a `body` title line over `rows` `small` lines
 * (default 2), split by `line-soft` hairlines, as a labelled list inside a form card (an
 * extension's permissions) draws: rows, never cards (spec §1 "One box is enough"). `list-editor`
 * is a list beside the open item's fields (`Grid columns="list-detail" divided`): on the left a
 * rows `Repeater`'s own list of `options` rows (default 1), each a `control.default` slot, its add
 * button slot (dense, 88 px) and a `small` count line (gap 8); then a `line-soft` column divider;
 * on the right the open item's `h3` name slot over a name field (an input with its help line) and
 * a `rows`-line textarea with its help line (default 16), gap 12, with no card around them.
 */
export type FieldShape = {
  control?:
    | "input"
    | "textarea"
    | "select"
    | "segmented"
    | "radio-cards"
    | "radios"
    | "key-value"
    | "switch"
    | "text"
    | "item-group"
    | "list-editor";
  help?: boolean;
  rows?: number;
  pair?: boolean;
  /** `radio-cards`: how many cards; `item-group`: how many rows; `radios`: how many options. */
  options?: number;
  /** `key-value`: the key column's width (KeyValue's `keyWidth`). */
  keyWidth?: string;
};

/** Rows an `item-group` draws when it is not told how many (spec §5.8). */
export const LOADING_GROUP_ITEMS = 2;

/** The shapes a bare field count stands for: that many default inputs. */
const shapesOf = (fields: number | FieldShape[]): FieldShape[] =>
  typeof fields === "number" ? Array.from({ length: Math.max(0, fields) }, () => ({})) : fields;

/** A small label over an ItemList's own rows, each a body title line over small lines. */
function LoadingItemGroup({ items, rows }: { items: number; rows: number }) {
  return (
    <Stack gap={8}>
      <SkeletonText width="30%" size="small" />
      <ul className="cb-item-list" data-part="loading-item-group">
        {Array.from({ length: Math.max(0, items) }, (_, i) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: the placeholders are positional
          <li key={i} className="cb-item-list-row" data-shape="item" data-part="loading-item-row">
            <div className="cb-item-list-item">
              <div className="cb-item-list-head" data-part="item-list-head">
                <span className="cb-item-list-titles" data-loading="true">
                  <SkeletonText width="30%" />
                </span>
              </div>
              {rows > 0 ? (
                <div className="cb-item-list-lines" data-part="item-list-meta">
                  {Array.from({ length: rows }, (_, j) => (
                    // biome-ignore lint/suspicious/noArrayIndexKey: the placeholders are positional
                    <SkeletonText key={j} width="55%" size="small" />
                  ))}
                </div>
              ) : null}
            </div>
          </li>
        ))}
      </ul>
    </Stack>
  );
}

/** A card RadioGroup's own markup with slots for each card's label and description. */
function LoadingRadioCards({ options }: { options: number }) {
  return (
    <div className="cb-radios" data-variant="card" data-part="loading-radios">
      {Array.from({ length: Math.max(0, options) }, (_, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: the placeholders are positional
        <span key={i} className="cb-radio" data-variant="card" data-part="loading-radio">
          <SkeletonBox part="block" width={14} height={14} />
          <span className="cb-radio-text" data-loading="true">
            <SkeletonText width="30%" />
            <SkeletonText width="70%" size="small" />
          </span>
        </span>
      ))}
    </div>
  );
}

/** A plain RadioGroup's own markup: per option its box and a label slot. */
function LoadingRadios({ options }: { options: number }) {
  return (
    <div className="cb-radios" data-variant="plain" data-part="loading-plain-radios">
      {Array.from({ length: Math.max(0, options) }, (_, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: the placeholders are positional
        <span key={i} className="cb-radio" data-variant="plain" data-part="loading-radio">
          <SkeletonBox part="block" width={14} height={14} />
          <span className="cb-radio-text" data-loading="true">
            <SkeletonText width="30%" />
          </span>
        </span>
      ))}
    </div>
  );
}

/** A list beside the open item's fields (`list-editor`, see {@link FieldShape}). */
function LoadingListEditor({ items, rows }: { items: number; rows: number }) {
  return (
    <div
      className="cb-grid"
      data-columns="list-detail"
      data-gap="16"
      data-divided="true"
      data-part="loading-list-editor"
    >
      <Stack gap={8}>
        <div className="cb-repeater" data-variant="rows" data-part="loading-repeater">
          <ul className="cb-repeater-list">
            {Array.from({ length: Math.max(1, items) }, (_, i) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: the placeholders are positional
              <li key={i} className="cb-repeater-li">
                <div className="cb-repeater-item" data-part="loading-repeater-item">
                  <div className="cb-repeater-body">
                    <SkeletonBox part="default" />
                  </div>
                </div>
              </li>
            ))}
          </ul>
          <div className="cb-repeater-foot">
            <SkeletonBox part="dense" width={88} />
          </div>
        </div>
        <SkeletonText width="70%" size="small" />
      </Stack>
      <div className="cb-stack" data-gap="12" data-part="loading-list-editor-detail">
        <SkeletonText width="45%" />
        <LoadingField shape={{ help: true }} />
        <LoadingField shape={{ control: "textarea", rows, help: true }} />
      </div>
    </div>
  );
}

function renderControlGroup(shape: FieldShape): ReactNode {
  switch (shape.control) {
    case "radio-cards":
      return <LoadingRadioCards options={shape.options ?? 2} />;
    case "radios":
      return <LoadingRadios options={shape.options ?? 3} />;
    case "key-value":
      return <LoadingKeyValue rows={shape.rows ?? 3} keyWidth={shape.keyWidth ?? "8ch"} />;
    case "switch":
      return (
        <Stack direction="row" gap={12} align="center">
          <span className="cb-loading-slot" data-part="loading-switch">
            <SkeletonBox part="block" width={32} height={20} />
          </span>
          <SkeletonText width={64} />
        </Stack>
      );
    default:
      return null;
  }
}

/** One field placeholder: the loaded `.cb-field`'s own markup, with slots where the data goes. */
export function LoadingField({ shape }: { shape: FieldShape }) {
  // A hint is `Text variant="prose"`, whose line is prose-small's (20, the `body` line).
  if (shape.control === "text") return <SkeletonText width="70%" />;
  if (shape.control === "list-editor") {
    return <LoadingListEditor items={shape.options ?? 1} rows={shape.rows ?? 16} />;
  }
  if (shape.control === "item-group") {
    return <LoadingItemGroup items={shape.options ?? LOADING_GROUP_ITEMS} rows={shape.rows ?? 2} />;
  }
  const group = renderControlGroup(shape);
  if (group !== null) {
    return (
      <Stack gap={8}>
        {group}
        {shape.help ? <SkeletonText width="55%" size="small" /> : null}
      </Stack>
    );
  }
  const textarea = shape.control === "textarea";
  return (
    <div className="cb-field" data-part="loading-field">
      <div className="cb-field-head">
        <SkeletonText width="30%" />
      </div>
      {textarea ? (
        <SkeletonBox part="textarea" rows={shape.rows ?? 2} />
      ) : (
        <SkeletonBox part="default" />
      )}
      {shape.help ? <SkeletonText width="55%" size="small" /> : null}
    </div>
  );
}

/**
 * Field placeholders (spec §5.3): each is the loaded `.cb-field` itself, a label slot (a `body`
 * line, 30% wide) in `.cb-field-head` where the label is, then a box at the control's own height
 * (a textarea `rows` lines high) directly in the field, so the box takes whatever width the
 * field's rule gives a control, and a `small` slot when the field has a line under it. `fields` is
 * a count (that many default inputs) or the page's static layout as `FieldShape`s; a `pair` shape
 * and the one after it share a two-column row (`Grid`), as in the loaded section. Drawn in the
 * container the loaded fields live in (a form card, a wizard card, the auth card).
 */
export function LoadingFields({ fields }: { fields: number | FieldShape[] }) {
  const shapes = shapesOf(fields);
  const out: ReactNode[] = [];
  for (let i = 0; i < shapes.length; i++) {
    const shape = shapes[i] as FieldShape;
    const next = shapes[i + 1];
    if (shape.pair && next) {
      out.push(
        <Grid key={i} columns={2} gap={12}>
          <LoadingField shape={shape} />
          <LoadingField shape={next} />
        </Grid>,
      );
      i++;
    } else {
      out.push(<LoadingField key={i} shape={shape} />);
    }
  }
  return <>{out}</>;
}

/** How many switch rows or fields a loading section draws, whichever its `fields` says. */
export const loadingCount = (fields: number | FieldShape[]): number => shapesOf(fields).length;
