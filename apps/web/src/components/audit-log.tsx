"use client";

import {
  Avatar,
  Button,
  CellTitle,
  type Column,
  DataTable,
  DateTime,
  Input,
  PersonName,
  Select,
  type SelectEntry,
  Sheet,
  Stack,
  Text,
  useTimeZone,
} from "@capybara-hq/design";
import { useLocale, useTranslations } from "next-intl";
import { type ReactNode, useEffect, useRef, useState } from "react";
import type { AuditActors, AuditEvent } from "../lib/admin";
import { auditActionKey } from "../lib/audit-actions";
import {
  AUDIT_RANGES,
  type AuditFilters,
  auditActionAreas,
  auditFilterCount,
} from "../lib/audit-filters";
import { addDays, dayIn, startOfDay } from "../lib/automation-calendar";
import type { PagedQuery } from "../lib/query/paged";
import { restoreFilterFocus } from "./paged-table";

function actorLabel(e: AuditEvent, t: ReturnType<typeof useTranslations<"admin.audit">>) {
  const name =
    e.actor === null ? t("system") : (e.actor.name ?? e.actor.email ?? t("deletedAccount"));
  const via = [...(e.viaAgent ? [t("viaAgent")] : []), ...(e.viaToken ? [t("viaToken")] : [])].join(
    " · ",
  );
  return { name, via };
}

function ActorDetail({ event }: { event: AuditEvent }) {
  const t = useTranslations("admin.audit");
  const { name, via } = actorLabel(event, t);
  const url = event.actor?.avatarUrl;
  return (
    <>
      <Stack direction="row" align="start" gap={4}>
        {event.actor && (
          <Avatar
            shape="circle"
            size={16}
            name={name}
            value={url ? { kind: "image", src: url } : null}
          />
        )}
        <Text pre>{name}</Text>
      </Stack>
      {via && (
        <Text variant="small" tone="muted">
          {via}
        </Text>
      )}
    </>
  );
}

/**
 * An audit table's columns, shared by the admin overview, `/admin/audit` and the org's
 * `/settings/audit` (admin overview spec §6.4; table pagination spec §3.1): Time, Actor (the name,
 * System for the kernel, with "Through an agent" / "Personal token" under it), Action (its label,
 * or the raw action in mono when it has none) and Target (the object's name with its id on hover,
 * the id in mono when the kernel cannot name it, Deleted under a deleted object). Below 600 the
 * action leads, the actor under it, the target as meta and the time at the end.
 */
export function useAuditColumns(): Column<AuditEvent>[] {
  const t = useTranslations("admin.audit");
  return [
    {
      key: "at",
      header: t("columns.time"),
      tone: "muted",
      fit: true,
      compact: "trailing",
      cell: (e) => <DateTime value={e.at} />,
    },
    {
      key: "actor",
      header: t("columns.actor"),
      compact: "subtitle",
      cell: (e) => {
        const { name, via } = actorLabel(e, t);
        if (e.actor === null) {
          return <CellTitle title={name} {...(via !== "" ? { description: via } : {})} />;
        }
        return (
          <PersonName
            name={name}
            avatarUrl={e.actor.avatarUrl}
            size={16}
            {...(via !== "" ? { secondary: via } : {})}
          />
        );
      },
    },
    {
      key: "action",
      header: t("columns.action"),
      compact: "title",
      cell: (e) => {
        const key = auditActionKey(e.action);
        return key === null ? (
          <Text variant="body">{e.action}</Text>
        ) : (
          <Text variant="prose">{t(`actions.${key}`)}</Text>
        );
      },
    },
    {
      key: "target",
      header: t("columns.target"),
      compact: "meta",
      cell: (e) => {
        if (e.target === null) {
          return (
            <Text variant="body" tone="muted">
              —
            </Text>
          );
        }
        if (e.targetDeleted) {
          return <CellTitle title={e.targetLabel ?? e.target} description={t("targetDeleted")} />;
        }
        return e.targetLabel === null ? (
          <Text variant="body" tone="muted">
            {e.target}
          </Text>
        ) : (
          <Text variant="prose" title={e.target}>
            {e.targetLabel}
          </Text>
        );
      },
    },
  ];
}

/** The value of the Actor list's last, disabled line saying the kernel cut the list. */
const ACTORS_CUT = "(truncated)";

/** The search box's debounce (a browser timer; no server state involved). */
const SEARCH_DEBOUNCE_MS = 300;

/** The zone the custom range's days are read in: the reader's (the process's before hydration). */
const zoneOr = (tz: string | undefined): string =>
  tz ?? new Intl.DateTimeFormat().resolvedOptions().timeZone;

/** The audit filters' controls and what the page and the table need from them. */
export interface AuditFilterBar {
  /** The controls for ListPage `filters` (a fragment: each control is one item of its row). */
  controls: ReactNode;
  /** How many filters are set, the search aside (the compact Filter button's count). */
  count: number;
  /** The page head's Target search, written to the address after typing stops. */
  search: { label: string; value: string; onChange(v: string): void };
  /** The filters set, named ("Actor: Grant · Time: Last 7 days"): the no-results state's text. */
  summary: string;
  /** Clears every filter, the search too. */
  clear(): void;
}

/**
 * The audit logs' filter bar A (table pagination spec §3; maintainer pick 2026-12-02): unlabelled
 * selects whose values name themselves, each with its accessible name: the time (presets, all time,
 * Custom with two date fields after it), the actor (System, the accounts with their avatars, the
 * tokens), the action (all, then one group per area, each led by its whole-area choice), the org
 * on the platform page (`orgs` given: Platform only is the platform's own log), then Clear filters while any
 * filter or the search is set. The Target search is the page head's.
 */
type AuditT = ReturnType<typeof useTranslations<"admin.audit">>;
type AuditFilterT = ReturnType<typeof useTranslations<"admin.audit.filters">>;

/** An option for a value the lists do not hold (a shared link), so select and filter agree. */
function keepSelectOption(entries: SelectEntry[], value: string): SelectEntry[] {
  const known = entries.some((e) =>
    "group" in e ? e.options.some((o) => o.value === value) : e.value === value,
  );
  return known || value === "" ? entries : [...entries, { value, label: value }];
}

function selectEntryLabel(entries: SelectEntry[], value: string): string {
  for (const e of entries) {
    if ("group" in e) {
      const o = e.options.find((x) => x.value === value);
      if (o) return o.label;
    } else if (e.value === value) {
      return e.label;
    }
  }
  return value;
}

function formatRangeLabel(r: string, tf: AuditFilterT): string {
  if (r === "") return tf("ranges.all");
  if (r === "custom") return tf("ranges.custom");
  return tf(`ranges.last${r}`);
}

function buildActorOptions(
  actors: AuditActors | undefined,
  currentActor: string,
  t: AuditT,
  tf: AuditFilterT,
): SelectEntry[] {
  const accounts = actors?.accounts ?? [];
  const tokens = actors?.tokens ?? [];
  const base: SelectEntry[] = [
    { value: "", label: tf("allActors") },
    { value: "system", label: t("system") },
  ];
  if (accounts.length > 0) {
    base.push({
      group: tf("accounts"),
      options: accounts.map((a) => ({
        value: a.id,
        label: a.name ?? a.email ?? t("deletedAccount"),
        person: { avatarUrl: a.avatarUrl },
      })),
    });
  }
  if (tokens.length > 0) {
    base.push({
      group: tf("tokens"),
      options: tokens.map((k) => ({ value: `token:${k.id}`, label: k.name })),
    });
  }
  const kept = keepSelectOption(base, currentActor);
  // the kernel lists at most 200 accounts and 200 tokens: the cut is said, never picked
  if (actors?.truncated === true) {
    return [...kept, { value: ACTORS_CUT, label: tf("actorsTruncated"), disabled: true }];
  }
  return kept;
}

function buildActionOptions(
  log: "org" | "platform",
  currentAction: string,
  locale: string,
  t: AuditT,
  tf: AuditFilterT,
): SelectEntry[] {
  const collator = new Intl.Collator(locale === "zh" ? "zh-CN" : "en");
  const areas = auditActionAreas(log)
    .map((a) => ({ ...a, title: tf(`areas.${a.area}`) }))
    .sort((a, b) => collator.compare(a.title, b.title));
  return keepSelectOption(
    [
      { value: "", label: tf("allActions") },
      ...areas.map((a) => ({
        group: a.title,
        options: [
          { value: a.prefix, label: tf("areaAll", { area: a.title }) },
          ...a.actions.map((x) => ({ value: x.action, label: t(`actions.${x.key}`) })),
        ],
      })),
    ],
    currentAction,
  );
}

function buildFilterSummary({
  filters,
  custom,
  fromDay,
  toDay,
  actorOptions,
  actionOptions,
  orgOptions,
  t,
  tf,
}: {
  filters: AuditFilters & { orgId?: string };
  custom: boolean;
  fromDay: string;
  toDay: string;
  actorOptions: SelectEntry[];
  actionOptions: SelectEntry[];
  orgOptions: SelectEntry[] | null;
  t: AuditT;
  tf: AuditFilterT;
}): string {
  const item = (name: string, value: string) => tf("item", { name, value });
  const parts: string[] = [];
  if (filters.range !== "") {
    parts.push(
      item(
        tf("time"),
        custom
          ? tf("customRange", { from: fromDay || "…", to: toDay || "…" })
          : formatRangeLabel(filters.range, tf),
      ),
    );
  }
  if (filters.actor !== "") {
    parts.push(item(tf("actor"), selectEntryLabel(actorOptions, filters.actor)));
  }
  if (filters.action !== "") {
    parts.push(item(tf("action"), selectEntryLabel(actionOptions, filters.action)));
  }
  if (orgOptions !== null && (filters.orgId ?? "") !== "") {
    parts.push(item(tf("org"), selectEntryLabel(orgOptions, filters.orgId ?? "")));
  }
  if (filters.q !== "") {
    parts.push(item(t("columns.target"), filters.q));
  }
  return parts.join(" · ");
}

export function useAuditFilterBar<F extends AuditFilters & { orgId?: string }>({
  filters,
  setFilters,
  blank,
  actors,
  orgs,
}: {
  filters: F;
  setFilters(next: F): void;
  blank: F;
  actors: AuditActors | undefined;
  /** The orgs of the platform page's Org filter; absent on an org's own page. */
  orgs?: { id: string; name: string }[];
}): AuditFilterBar {
  const t = useTranslations("admin.audit");
  const tf = useTranslations("admin.audit.filters");
  const locale = useLocale();
  const tz = zoneOr(useTimeZone());

  // The search box: typed here, written to the address after typing stops; an address change
  // (clear, Back) is followed.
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
  const onSearch = (v: string) => {
    setText(v);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      const q = v.trim();
      if (q !== latest.current.q) setFilters({ ...latest.current, q });
    }, SEARCH_DEBOUNCE_MS);
  };
  const set = (patch: Partial<AuditFilters> & { orgId?: string }) => {
    clearTimeout(timer.current);
    setFilters({ ...filters, q: text.trim(), ...patch });
  };
  const clear = () => {
    restoreFilterFocus(tf("search"));
    clearTimeout(timer.current);
    setText("");
    setFilters(blank);
  };

  const timeOptions = AUDIT_RANGES.map((r) => ({ value: r, label: formatRangeLabel(r, tf) }));
  const actorOptions = buildActorOptions(actors, filters.actor, t, tf);
  // the actions the log shown can hold: an org's (the org page, or the platform page with an org
  // picked) or the platform's own
  const log = orgs === undefined || (filters.orgId ?? "") !== "" ? "org" : "platform";
  const actionOptions = buildActionOptions(log, filters.action, locale, t, tf);
  const orgOptions =
    orgs === undefined
      ? null
      : keepSelectOption(
          [
            { value: "", label: tf("platformOnly") },
            ...orgs.map((o) => ({ value: o.id, label: o.name })),
          ],
          filters.orgId ?? "",
        );

  // The custom range's days (the address holds the instants of their local midnights).
  const dayOf = (iso: string, back = 0): string => {
    const ms = Date.parse(iso);
    return iso === "" || Number.isNaN(ms) ? "" : dayIn(ms - back, tz);
  };
  const fromDay = dayOf(filters.from);
  const toDay = dayOf(filters.to, 1);
  const custom = filters.range === "custom";

  const count = auditFilterCount(filters);
  const any = count > 0 || filters.q !== "" || text.trim() !== "";
  const controls = (
    <>
      <Select
        aria-label={tf("time")}
        value={filters.range}
        onChange={(e) => set({ range: e.target.value, from: "", to: "" })}
        options={timeOptions}
      />
      {custom ? (
        <>
          <Input
            type="date"
            aria-label={tf("from")}
            value={fromDay}
            max={toDay || undefined}
            onChange={(e) => {
              const v = e.target.value;
              set({ from: v === "" ? "" : new Date(startOfDay(v, tz)).toISOString() });
            }}
          />
          <Input
            type="date"
            aria-label={tf("to")}
            value={toDay}
            min={fromDay || undefined}
            onChange={(e) => {
              const v = e.target.value;
              // `to` is exclusive: the midnight after the last day picked
              set({ to: v === "" ? "" : new Date(startOfDay(addDays(v, 1), tz)).toISOString() });
            }}
          />
        </>
      ) : null}
      <Select
        aria-label={tf("actor")}
        value={filters.actor}
        onChange={(e) => set({ actor: e.target.value })}
        options={actorOptions}
      />
      <Select
        aria-label={tf("action")}
        value={filters.action}
        onChange={(e) => set({ action: e.target.value })}
        options={actionOptions}
      />
      {orgOptions !== null ? (
        <Select
          aria-label={tf("org")}
          value={filters.orgId ?? ""}
          onChange={(e) => set({ orgId: e.target.value })}
          options={orgOptions}
        />
      ) : null}
      {any ? (
        <Button variant="ghost" onClick={clear}>
          {tf("clear")}
        </Button>
      ) : null}
    </>
  );

  const summary = buildFilterSummary({
    filters,
    custom,
    fromDay,
    toDay,
    actorOptions,
    actionOptions,
    orgOptions,
    t,
    tf,
  });

  return {
    controls,
    count,
    search: { label: tf("search"), value: text, onChange: onSearch },
    summary,
    clear,
  };
}

/** The head's count chip: the total, or "10,000+" over the count's cap; none before an answer. */
export function useAuditCount(): (
  answer: { total: number; totalCapped: boolean } | undefined,
) => string | undefined {
  const locale = useLocale();
  const n = new Intl.NumberFormat(locale === "zh" ? "zh-CN" : "en");
  return (answer) => {
    if (answer === undefined) return undefined;
    return answer.totalCapped ? `${n.format(answer.total)}+` : n.format(answer.total);
  };
}

function AuditDetailCell({ column, event }: { column: Column<AuditEvent>; event: AuditEvent }) {
  const t = useTranslations("admin.audit");
  if (column.key === "actor") return <ActorDetail event={event} />;
  if (column.key === "target" && event.target !== null) {
    return (
      <>
        {event.targetLabel && event.targetLabel !== event.target && (
          <Text variant="prose" pre>
            {event.targetLabel}
          </Text>
        )}
        <Text pre>{event.target}</Text>
        {event.targetDeleted && <Text tone="muted">{t("targetDeleted")}</Text>}
      </>
    );
  }
  if (column.key === "action" && auditActionKey(event.action) === null) {
    return <Text pre>{event.action}</Text>;
  }
  return <>{column.cell(event)}</>;
}

/**
 * An audit log's table read page by page (table pagination spec §2.2): Pagination from 600, the
 * rows' end below; the quiet line "N new events · Refresh" above it while rows arrived since the
 * snapshot; with a filter set, an empty answer is the no-results state naming the filters.
 */
export function AuditTable<F extends AuditFilters>({
  label,
  query: p,
  columns,
  bar,
  empty,
}: {
  label: string;
  query: PagedQuery<AuditEvent, F>;
  columns: Column<AuditEvent>[];
  bar: AuditFilterBar;
  empty: { title: string; hint?: string };
}) {
  const t = useTranslations("admin.audit");
  const locale = useLocale();
  const n = new Intl.NumberFormat(locale === "zh" ? "zh-CN" : "en");
  // A replacement can retain unrelated rows while pending or after failure. During compact
  // appends the first read still identifies the current snapshot and its rows remain usable.
  const first = p.pageReads()[0];
  const scope =
    first?.data && !first.isPlaceholderData && !first.error
      ? JSON.stringify([p.filters, first.data.page, first.data.size, first.data.asOf])
      : undefined;
  const [selection, select] = useState<{ scope: string; id: string }>();
  const selected =
    selection && selection.scope === scope
      ? p.rows.find((event) => event.id === selection.id)
      : undefined;
  if (selection && !selected) select(undefined);
  const table = (
    <>
      <DataTable<AuditEvent>
        {...(scope !== undefined
          ? { onOpen: (event: AuditEvent) => select({ scope, id: event.id }) }
          : {})}
        label={label}
        columns={columns}
        compactSummary="event"
        rows={p.rows}
        rowKey={(e) => e.id}
        state="ready"
        empty={empty}
        {...(p.filtered ? { noResults: { description: bar.summary, onClear: bar.clear } } : {})}
        paging={p.paging}
      />
      {selected && (
        <Sheet
          open
          onOpenChange={(open) => {
            if (!open) select(undefined);
          }}
          title={label}
        >
          <Stack gap={16}>
            {columns.map((column) => (
              <Stack key={column.key} gap={4}>
                <Text variant="small" tone="muted">
                  {column.header}
                </Text>
                <AuditDetailCell column={column} event={selected} />
              </Stack>
            ))}
          </Stack>
        </Sheet>
      )}
    </>
  );
  if (p.newer <= 0) return table;
  // the kernel stops counting at 1,000
  const count = p.newer >= 1000 ? `${n.format(1000)}+` : n.format(p.newer);
  return (
    <Stack gap={8}>
      <Stack direction="row" gap={8} align="center">
        <Text variant="small" tone="muted">
          {t("newer", { count })}
        </Text>
        <Button variant="ghost" density="dense" onClick={p.refreshNewer}>
          {t("refresh")}
        </Button>
      </Stack>
      {table}
    </Stack>
  );
}
