import type { ReactNode } from "react";
import { SkeletonText } from "../../display/index";
import { Stack, Text } from "../../layout/index";
import { type Column, DataTable } from "../../table/index";
import { type ItemShape, LoadingShapedCards } from "./loading-items";
import { LoadingButtonRow, LoadingKeyValue } from "./loading-primitives";

/**
 * A block of a page's content while it loads (spec §5.2, §5.5): the static structure a detail
 * tab or a wizard step knows before its data arrives, drawn in the loaded blocks' own boxes.
 * - `lines`: a gap-4 stack of `lines` text lines (default 2), the first `body`, the rest `small`
 *   (a heading line over its facts);
 * - `list`: a labelled list as a component section draws it: a `body` label slot over `items`
 *   `body` lines (default 1, the empty note), gap 8;
 * - `key-value`: a KeyValue of `rows` rows (default 4) in `columns` (1 or 2) with `keyWidth`;
 * - `buttons`: a row (gap 8) of `count` control-height button slots (default 1, 88 px), with a
 *   `small` line under it (gap 8) when `help` is set;
 * - `table`: a `small` muted `title` (real text: the page knows it) over the DataTable's own
 *   loading state with the caller's `label` and header `columns`, gap 8; `toolbar` is the table's
 *   static toolbar (a refresh button), rendered for real in the DataTable's toolbar row;
 * - `card`: a titled card on the page ground (an `ItemShape`, §5.8).
 */
export type BlockShape =
  | { kind: "lines"; lines?: number }
  | { kind: "list"; items?: number }
  | { kind: "key-value"; rows?: number; columns?: 1 | 2; keyWidth?: string }
  | { kind: "buttons"; count?: number; help?: boolean }
  | {
      kind: "table";
      title?: string;
      label: string;
      columns: Column<never>[];
      toolbar?: ReactNode;
    }
  | { kind: "card"; card: ItemShape };

function LoadingBlock({ block }: { block: BlockShape }) {
  switch (block.kind) {
    case "lines":
      return (
        <Stack gap={4}>
          {Array.from({ length: Math.max(0, block.lines ?? 2) }, (_, i) => (
            <SkeletonText
              // biome-ignore lint/suspicious/noArrayIndexKey: the placeholders are positional
              key={i}
              width={i === 0 ? "45%" : "70%"}
              size={i === 0 ? "body" : "small"}
            />
          ))}
        </Stack>
      );
    case "list":
      return (
        <Stack gap={8}>
          <SkeletonText width="30%" />
          {Array.from({ length: Math.max(0, block.items ?? 1) }, (_, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: the placeholders are positional
            <SkeletonText key={i} width="55%" />
          ))}
        </Stack>
      );
    case "key-value":
      return (
        <LoadingKeyValue
          rows={block.rows ?? 4}
          keyWidth={block.keyWidth ?? "8ch"}
          columns={block.columns ?? 1}
        />
      );
    case "buttons":
      return (
        <Stack gap={8}>
          <LoadingButtonRow count={block.count ?? 1} />
          {block.help ? <SkeletonText width="55%" size="small" /> : null}
        </Stack>
      );
    case "table":
      return (
        <Stack gap={8}>
          {block.title !== undefined ? (
            <Text variant="small" tone="muted">
              {block.title}
            </Text>
          ) : null}
          <DataTable<never>
            label={block.label}
            state="loading"
            columns={block.columns}
            rows={[]}
            rowKey={() => ""}
            {...(block.toolbar !== undefined ? { toolbar: block.toolbar } : {})}
          />
        </Stack>
      );
    case "card":
      return <LoadingShapedCards cards={[block.card]} />;
  }
}

/** A content column of block placeholders in a gap-16 stack, as the loaded content stacks them. */
export function LoadingBlocks({ blocks }: { blocks: BlockShape[] }) {
  return (
    <Stack gap={16}>
      {blocks.map((b, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: the placeholders are positional
        <LoadingBlock key={i} block={b} />
      ))}
    </Stack>
  );
}
