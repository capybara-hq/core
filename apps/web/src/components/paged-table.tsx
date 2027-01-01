"use client";

import { Button, Stack, Text } from "@capybara-hq/design";
import { useLocale, useTranslations } from "next-intl";
import { type ReactNode, useEffect, useRef, useState } from "react";
import type { PagedFilters } from "../lib/paged-url";

export function restoreFilterFocus(label: string) {
  // Clearing removes the triggering button. Keep keyboard users in the same list or sheet.
  const active = document.activeElement;
  const sheet = active?.closest('[role="dialog"]');
  const page = active?.closest("[data-template]");
  if (sheet) sheet.querySelector<HTMLElement>('[role="combobox"]')?.focus();
  else if (page && active?.matches(":focus-visible")) {
    const fields = page.querySelectorAll<HTMLInputElement>('input[type="search"]');
    Array.from(fields)
      .find((field) => field.getAttribute("aria-label") === label)
      ?.focus();
  }
}

/** The search box's debounce (a browser timer; no server state involved). */
export const SEARCH_DEBOUNCE_MS = 300;

/** What a page's filter row and head search need from a paged table's filters. */
export interface PagedSearch<F extends PagedFilters> {
  /** The page head's search, written to the address after typing stops. */
  search: { label: string; value: string; onChange(v: string): void };
  /** Sets filters (the typed search kept): page 1, the snapshot dropped (spec §2.5). */
  set(patch: Partial<F>): void;
  /** Clears every filter and the search. */
  clear(): void;
  /** Whether a filter or the search is set (the filter row's Clear filters). */
  any: boolean;
}

/**
 * The page head's search of a paged table (`filters.q`) and the setters of its filter row (table
 * pagination spec §2.5, §2.6): typed text is written to the address 300 ms after typing stops, an
 * address change (Back, Clear filters) is followed, and every change goes back to page 1 without
 * the snapshot (`setFilters` of `usePagedQuery`).
 */
export function usePagedSearch<F extends PagedFilters & { q: string }>(
  p: { filters: F; setFilters(next: F): void },
  blank: F,
  label: string,
): PagedSearch<F> {
  const { filters, setFilters } = p;
  const [text, setText] = useState(filters.q);
  const [seenQ, setSeenQ] = useState(filters.q);
  if (seenQ !== filters.q) {
    setSeenQ(filters.q);
    setText(filters.q);
  }
  const latest = useRef(filters);
  latest.current = filters;
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const onChange = (v: string) => {
    setText(v);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      const q = v.trim();
      if (q !== latest.current.q) setFilters({ ...latest.current, q });
    }, SEARCH_DEBOUNCE_MS);
  };
  const set = (patch: Partial<F>) => {
    clearTimeout(timer.current);
    setFilters({ ...filters, q: text.trim(), ...patch });
  };
  const clear = () => {
    restoreFilterFocus(label);
    clearTimeout(timer.current);
    setText("");
    setFilters(blank);
  };
  const any = Object.values(filters).some((v) => v !== "") || text.trim() !== "";
  return { search: { label, value: text, onChange }, set, clear, any };
}

/** The filter row's Clear filters (shown while a filter or the search is set). */
export function ClearFilters({ show, onClear }: { show: boolean; onClear(): void }) {
  const t = useTranslations("common.paging");
  return show ? (
    <Button variant="ghost" onClick={onClear}>
      {t("clearFilters")}
    </Button>
  ) : null;
}

/**
 * A snapshotted table with the quiet line "N new since this page was read · Refresh" above it
 * while rows arrived after its snapshot (table pagination spec §2.2); `newer` 0: the table alone.
 */
export function NewerRows({
  newer,
  onRefresh,
  children,
}: {
  newer: number;
  onRefresh(): void;
  children: ReactNode;
}) {
  const t = useTranslations("common.paging");
  const locale = useLocale();
  if (newer <= 0) return children;
  const n = new Intl.NumberFormat(locale === "zh" ? "zh-CN" : "en");
  // the kernel stops counting at 1,000
  const count = newer >= 1000 ? `${n.format(1000)}+` : n.format(newer);
  return (
    <Stack gap={8}>
      <Stack direction="row" gap={8} align="center">
        <Text variant="small" tone="muted">
          {t("newer", { count })}
        </Text>
        <Button variant="ghost" density="dense" onClick={onRefresh}>
          {t("refresh")}
        </Button>
      </Stack>
      {children}
    </Stack>
  );
}

/** The head's count chip of a paged table: the total, or "10,000+" over the cap. */
export function usePagedCount(): (
  answer: { total: number; totalCapped: boolean } | undefined,
) => string | undefined {
  const locale = useLocale();
  const n = new Intl.NumberFormat(locale === "zh" ? "zh-CN" : "en");
  return (answer) => {
    if (answer === undefined) return undefined;
    return answer.totalCapped ? `${n.format(answer.total)}+` : n.format(answer.total);
  };
}
