"use client";

import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import { retryOnMountOf } from "../../lib/query/client";
import { contributionsQuery } from "../../lib/query/conversation";
import { adminUiContributionsQuery } from "../../lib/query/ui";
import type { UiContributionItem, UiSlotId } from "../../lib/ui";
import { NONE } from "./slot-types";

/**
 * The org's contributions of one slot, in the kernel's (arranged) order. A failed read (not read
 * again on mount) lists none; `pending` while the first read is on its way. `enabled` false: no
 * read, only what the cache holds (the shell slots read only when the document has client code
 * for them; the layout prefetches the winners then, spec §6.3).
 */
export function useSlotContributions(
  orgId: string,
  slot: UiSlotId,
  enabled = true,
): { items: UiContributionItem[]; pending: boolean } {
  const q = contributionsQuery(orgId);
  const r = useQuery({ ...q, enabled, retryOnMount: retryOnMountOf(q.queryKey) });
  const all = r.data;
  const items = useMemo(() => (all ? all.filter((c) => c.slot === slot) : NONE), [all, slot]);
  return { items, pending: enabled && all === undefined && r.error === null };
}

/**
 * The platform's page contributions (slot `platform.page`, super admins), in the kernel's order. A
 * failed read (not read again on mount) lists none; `pending` while the first read is on its way.
 */
export function usePlatformPages(enabled = true): {
  items: UiContributionItem[];
  pending: boolean;
} {
  const q = adminUiContributionsQuery();
  const r = useQuery({ ...q, enabled, retryOnMount: retryOnMountOf(q.queryKey) });
  const items = r.data ?? NONE;
  return { items, pending: enabled && r.data === undefined && r.error === null };
}
