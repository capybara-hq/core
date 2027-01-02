import type { ReactNode } from "react";

export type KeyValueProps = {
  /** `mono`: the value in the UI's mono face (a tool key) where the variant draws values in prose. */
  rows: { k: ReactNode; v: ReactNode; mono?: boolean }[];
  /** In a single column, show long labels and values in full. */
  wrap?: boolean;
  /** Key width for a single column. Wrapped facts and two-column grids size keys intrinsically by default. */
  keyWidth?: `${number}ch`;
  /**
   * `2`: the pairs flow into two columns (an overview card's figures, an extension's facts): each
   * key `space.3` from its value, the second column `space.7` (32 px) from the first (spec §6.5).
   */
  columns?: 1 | 2;
  /**
   * `facts`: an open item's facts in a list-detail region (spec §6.47): `small` type, the keys in
   * the mono face (`muted`), the values in the prose face unless a row is `mono`.
   */
  variant?: "facts";
};

/** A compact list of facts. Keep inspector values on one line by default. */
export function KeyValue({ rows, keyWidth, columns = 1, variant, wrap }: KeyValueProps) {
  const grid = columns === 2;
  const fitKeys = !grid && wrap && variant === "facts" && keyWidth === undefined;
  return (
    <dl
      className="cb-kv"
      data-part="key-value"
      data-fit-keys={fitKeys ? "true" : undefined}
      data-columns={grid ? "2" : undefined}
      data-variant={variant}
      data-wrap={!grid && wrap ? "true" : undefined}
    >
      {rows.map((r, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: 行顺序由调用方给定
        <div key={i} className="cb-kv-row" data-part="key-value-row">
          <dt
            className="cb-kv-key"
            data-part={variant === "facts" ? "fact-key" : undefined}
            style={grid || fitKeys ? undefined : { width: keyWidth ?? "8ch" }}
          >
            {r.k}
          </dt>
          <dd
            className="cb-kv-value"
            data-mono={r.mono ? "true" : undefined}
            title={typeof r.v === "string" || typeof r.v === "number" ? String(r.v) : undefined}
          >
            {r.v}
          </dd>
        </div>
      ))}
    </dl>
  );
}
