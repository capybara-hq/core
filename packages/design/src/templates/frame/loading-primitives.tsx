import { SkeletonBox, SkeletonText } from "../../display/index";
import { Stack } from "../../layout/index";

/**
 * Stat card placeholders in the loaded card's box (spec §5): the `.cb-stat-card` frame, a `small`
 * label slot and a `metric` value slot.
 */
export function LoadingStats({ count }: { count: number }) {
  if (count <= 0) return null;
  return (
    <div className="cb-stat-cards" data-part="stat-cards">
      {Array.from({ length: count }, (_, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: the placeholders are positional
        <div key={i} className="cb-stat-card" data-part="stat-card">
          <div className="cb-stat-label" data-part="stat-label">
            <SkeletonText width="55%" size="small" />
          </div>
          <div className="cb-stat-value" data-part="stat-value">
            <SkeletonText width="45%" size="metric" />
          </div>
        </div>
      ))}
    </div>
  );
}

/**
 * Card-shaped section placeholders (spec §5.2): the `cb-card` panel with its head band (a title
 * slot) and three text lines in the body.
 */
export function LoadingCards({ count }: { count: number }) {
  return (
    <>
      {Array.from({ length: count }, (_, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: the placeholders are positional
        <section key={i} className="cb-card" data-part="loading-card">
          <header className="cb-card-head">
            <SkeletonText width="30%" />
          </header>
          <div className="cb-card-body cb-loading-stack">
            <SkeletonText width="100%" />
            <SkeletonText width="70%" />
            <SkeletonText width="55%" />
          </div>
        </section>
      ))}
    </>
  );
}

/**
 * The inspector's properties as placeholders, in KeyValue's own box (spec §5.2): the same `dl`,
 * one row per key (`rows`, default 4) with the key slot (`keyWidth`, default 8ch) and the value
 * slot, each a `body` line.
 */
export function LoadingInspector({
  rows = 4,
  keyWidth = "8ch",
  variant,
}: {
  rows?: number;
  keyWidth?: string;
  /** `facts`: the KeyValue facts variant's small slots (an open list-detail item, spec §6.47). */
  variant?: "facts";
}) {
  const size = variant === "facts" ? "small" : "body";
  return (
    <dl className="cb-kv" data-part="loading-inspector" data-variant={variant}>
      {Array.from({ length: Math.max(0, rows) }, (_, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: the placeholders are positional
        <div key={i} className="cb-kv-row" data-part="loading-inspector-row">
          <dt className="cb-kv-key" style={{ width: keyWidth }}>
            <SkeletonText width="100%" size={size} />
          </dt>
          <dd className="cb-kv-value">
            <SkeletonText width="55%" size={size} />
          </dd>
        </div>
      ))}
    </dl>
  );
}

/** A labelled list's small lines: its label, then `count` items (gap 4). */
export function LoadingList({ count }: { count: number }) {
  return (
    <Stack gap={4}>
      <SkeletonText width="30%" size="small" />
      {Array.from({ length: Math.max(0, count) }, (_, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: the placeholders are positional
        <SkeletonText key={i} width="55%" size="small" />
      ))}
    </Stack>
  );
}

/** KeyValue's own `dl` with a key slot and a value slot per row (`columns`: KeyValue's grid). */
export function LoadingKeyValue({
  rows,
  keyWidth,
  columns = 1,
}: {
  rows: number;
  keyWidth: string;
  columns?: 1 | 2;
}) {
  const grid = columns === 2;
  return (
    <dl className="cb-kv" data-part="loading-key-value" data-columns={grid ? "2" : undefined}>
      {Array.from({ length: Math.max(0, rows) }, (_, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: the placeholders are positional
        <div key={i} className="cb-kv-row" data-part="key-value-row">
          {/* The key slot keeps `keyWidth` in the grid too: a max-content column would make its
              percentage bar 0 px wide. */}
          <dt className="cb-kv-key" style={{ width: keyWidth }}>
            <SkeletonText width="100%" />
          </dt>
          <dd className="cb-kv-value">
            <SkeletonText width="55%" />
          </dd>
        </div>
      ))}
    </dl>
  );
}

/**
 * A detail page's facts while they load (spec §5.2): KeyValue's own `dl` with `rows` rows (default
 * 4), a `keyWidth` key slot (default 8ch) and a 55% value slot, one or two `columns`. `lead` puts a
 * `prose` line over the rows (gap 12), for a facts block that starts with the object's description.
 */
export function LoadingFacts({
  rows = 4,
  keyWidth = "8ch",
  columns = 1,
  lead,
}: {
  rows?: number;
  keyWidth?: string;
  columns?: 1 | 2;
  lead?: boolean;
}) {
  const kv = <LoadingKeyValue rows={rows} keyWidth={keyWidth} columns={columns} />;
  if (!lead) return kv;
  return (
    <Stack gap={12}>
      <SkeletonText width="70%" size="prose" />
      {kv}
    </Stack>
  );
}

/** A row (gap 8) of `count` 88 px control-height button slots. */
export function LoadingButtonRow({ count }: { count: number }) {
  return (
    <div className="cb-loading-buttons" data-part="loading-buttons">
      {Array.from({ length: Math.max(0, count) }, (_, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: the placeholders are positional
        <SkeletonBox key={i} part="default" width={88} />
      ))}
    </div>
  );
}

/**
 * Switch row placeholders for a flush form section (spec §5.3): SwitchList's own `ul` and `li`
 * (divider, padding, roomy row height), each with a name slot and a description slot in the text
 * column and a box in the switch's own size (32 x 20, the `Switch` box).
 */
export function LoadingSwitchRows({ count }: { count: number }) {
  return (
    <ul className="cb-switch-list" data-part="loading-switch-list">
      {Array.from({ length: Math.max(0, count) }, (_, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: the placeholders are positional
        <li key={i} className="cb-switch-row" data-part="loading-switch-row">
          <span className="cb-switch-row-text">
            <SkeletonText width="30%" />
            <SkeletonText width="55%" size="small" />
          </span>
          <SkeletonBox part="block" width={32} height={20} />
        </li>
      ))}
    </ul>
  );
}
