"use client";

import { useQueries, useQuery } from "@tanstack/react-query";
import { useLocale } from "next-intl";
import { useEffect, useMemo, useRef, useState } from "react";
import type { ProcessEntry, ThreadEntry } from "../../../lib/process";
import { toolOutputSizeQuery } from "../../../lib/query/conversation";
import { uiViewQuery } from "../../../lib/query/ui";
import type { TimelineEntry } from "../../../lib/timeline";
import { uiLocale } from "../../../lib/ui";
import { useSlotContributions } from "../../extension-ui/ExtensionSlot";

/** Sizes of archived outputs (`outputId` → characters), read once each for "View all". */
export function useOutputSizes(
  orgId: string,
  conversationId: string,
  ids: readonly string[],
): ReadonlyMap<string, number> {
  const results = useQueries({
    queries: ids.map((id) => toolOutputSizeQuery(orgId, conversationId, id)),
  });
  // One map per set of answers: the entries re-render only when one arrives.
  const answered = ids.map((id, i) => `${id}=${results[i]?.data ?? ""}`).join("\n");
  // biome-ignore lint/correctness/useExhaustiveDependencies: the answers are represented by `answered`
  return useMemo(() => {
    const sizes = new Map<string, number>();
    ids.forEach((id, i) => {
      const n = results[i]?.data;
      if (n !== undefined) sizes.set(id, n);
    });
    return sizes;
  }, [answered]);
}

// A page of older history can extend a block backwards, changing its first step and
// therefore its timeline key. Match the previous first step inside the extended block.
// The timeline key still handles a draft being replaced by its logged first step.
// Consecutive calls share a timeline entry. Its key changes when an older call
// joins it, but each row keeps its own run-scoped identity.
function* blockAnchors(block: ProcessEntry): Generator<string, undefined> {
  for (const step of block.steps) {
    if (step.kind === "tools") {
      for (const tool of step.rows) yield `tool:${tool.row.id}`;
    } else yield step.key;
  }
}

export type BlockIdentity = { first: string | undefined; key: string };

type BlockKeyState = {
  scope: string;
  blocks: Map<string, BlockIdentity>;
  next: number;
};

function isUnchangedBlockKeys(
  previous: BlockKeyState,
  scope: string,
  blocks: ProcessEntry[],
): boolean {
  if (previous.scope !== scope || previous.blocks.size !== blocks.length) return false;
  return blocks.every(
    (b) =>
      previous.blocks.has(b.key) &&
      previous.blocks.get(b.key)?.first === blockAnchors(b).next().value,
  );
}

function findContinuingKey(
  block: ProcessEntry,
  byStep: ReadonlyMap<string, string>,
  claimed: ReadonlySet<string>,
): string | undefined {
  for (const anchor of blockAnchors(block)) {
    const key = byStep.get(anchor);
    if (key !== undefined && !claimed.has(key)) return key;
  }
  return undefined;
}

function computeBlockKeys(
  previous: BlockKeyState,
  scope: string,
  blocks: ProcessEntry[],
): { blocks: Map<string, BlockIdentity>; next: number } {
  const prior = previous.scope === scope ? previous.blocks : new Map<string, BlockIdentity>();
  const byStep = new Map<string, string>();
  for (const { first, key } of prior.values()) {
    if (first !== undefined) byStep.set(first, key);
  }
  const identities = new Map<string, BlockIdentity>();
  // Reserve continuing steps first. A newly loaded sibling in the same run can
  // take over an old timeline key when groupProcess numbers duplicate keys.
  const claimed = new Set<string>();
  for (const block of blocks) {
    const key = findContinuingKey(block, byStep, claimed);
    if (key === undefined) continue;
    identities.set(block.key, { first: blockAnchors(block).next().value, key });
    claimed.add(key);
  }
  let next = previous.next;
  for (const block of blocks) {
    if (identities.has(block.key)) continue;
    const fallback = prior.get(block.key)?.key;
    const key = fallback !== undefined && !claimed.has(fallback) ? fallback : `process:${next++}`;
    identities.set(block.key, { first: blockAnchors(block).next().value, key });
  }
  return { blocks: identities, next };
}

export function useBlockKeys(entries: ThreadEntry[], orgId: string, conversationId: string) {
  const scope = JSON.stringify([orgId, conversationId]);
  const [previous, setPrevious] = useState<BlockKeyState>(() => ({
    scope,
    blocks: new Map<string, BlockIdentity>(),
    next: 0,
  }));
  const blocks = entries.filter((entry): entry is ProcessEntry => entry.kind === "process");
  if (isUnchangedBlockKeys(previous, scope, blocks)) return previous.blocks;

  const computed = computeBlockKeys(previous, scope, blocks);
  setPrevious({ scope, blocks: computed.blocks, next: computed.next });
  return computed.blocks;
}

/**
 * A value that follows `value` at most every `ms`: the first change shows at once, later ones
 * wait out the interval since the last shown change. The running head's step label, so the live
 * region does not chatter (spec §7).
 */
export function useThrottled<T>(value: T, ms: number): T {
  const [shown, setShown] = useState(value);
  // 0: no change shown yet, so the first one is not held back
  const last = useRef(0);
  useEffect(() => {
    if (Object.is(value, shown)) return;
    const show = () => {
      last.current = Date.now();
      setShown(value);
    };
    const wait = last.current + ms - Date.now();
    if (wait <= 0) {
      show();
      return;
    }
    const id = setTimeout(show, wait);
    return () => clearTimeout(id);
  }, [value, shown, ms]);
  return shown;
}

/**
 * The head's pinned summary (spec §1.3: "Todos 4/4"): the first pinned card's title (its
 * contribution's) and badge. The badge is its view's in the query cache when the card has been
 * drawn, else the one the tool recorded on its result (`card.badge`), so a finished run read
 * after a reload shows it without reading every old card; with neither, nothing.
 */
export function usePinnedSummary(
  orgId: string,
  conversationId: string,
  card: Extract<TimelineEntry, { kind: "card" }> | undefined,
): { title: string; badge?: string } | undefined {
  const locale = uiLocale(useLocale());
  const { items } = useSlotContributions(
    orgId,
    "conversation.tool-result.card",
    card !== undefined,
  );
  const q = uiViewQuery(
    orgId,
    {
      plugin: card?.plugin ?? "",
      id: card?.view ?? "",
      card: {
        callId: card?.callId ?? "",
        ...(card?.cardKey !== undefined ? { key: card.cardKey } : {}),
      },
    },
    { conversationId, locale },
  );
  const view = useQuery({ ...q, enabled: false }).data;
  if (card === undefined) return undefined;
  const c = items.find((x) => x.plugin === card.plugin && x.id === card.view);
  if (c === undefined) return undefined;
  if (view === undefined) {
    return card.badge === undefined ? undefined : { title: c.title[locale], badge: card.badge };
  }
  const badge = view.badge ?? card.badge;
  return { title: c.title[locale], ...(badge !== undefined ? { badge } : {}) };
}
