"use client";

import { CheckList, Field, Input, Repeater, Select, Stack, Text } from "@capybara-hq/design";
import { useQuery } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import {
  clauseOf,
  type EventDraft,
  type EventFilterClause,
  type FilterableFact,
  type FilterRowDraft,
  filterableFacts,
  newRowKey,
  opsOf,
  selectableTypes,
} from "../../lib/automations";
import { extensionLabel, labelLocale } from "../../lib/extension-label";
import { eventSourcesQuery } from "../../lib/query/automations";
import { retryOnMountOf } from "../../lib/query/client";

/**
 * The event trigger (collaboration spec §4.1, §4.3): the source (a trigger source that serves the
 * org), its event types (not the directed ones) and a filter of rows built from the selected
 * types' filterable facts. The sources load when the trigger is events.
 */
export function EventTriggerFields({
  orgId,
  event,
  disabled,
  onChange,
}: {
  orgId: string;
  event: EventDraft;
  disabled: boolean;
  onChange(f: (e: EventDraft) => EventDraft): void;
}) {
  const t = useTranslations("automations.form");
  const locale = labelLocale(useLocale());
  const q = eventSourcesQuery(orgId);
  const read = useQuery({ ...q, retryOnMount: retryOnMountOf(q.queryKey) });
  const sources = read.data?.items;
  const source = sources?.find((x) => x.source === event.source);
  const sourceOptions = (sources ?? []).map((x) => ({
    value: x.source,
    label: extensionLabel({ name: x.source, displayName: x.name }, locale),
  }));
  if (event.source !== "" && !sourceOptions.some((o) => o.value === event.source)) {
    sourceOptions.push({ value: event.source, label: event.source });
  }
  const types = selectableTypes(source);
  const facts = filterableFacts(source, event.types);
  const noSources = sources !== undefined && sources.length === 0;
  const pickTypes = (id: string, on: boolean) =>
    onChange((e) => {
      const next = on ? [...e.types.filter((x) => x !== id), id] : e.types.filter((x) => x !== id);
      // A row stays while its fact is still filterable on every selected type, as the same type.
      const kept = filterableFacts(source, next);
      return {
        ...e,
        types: next,
        filter: e.filter.filter((r) =>
          kept.some((f) => f.fact === r.fact && f.type === r.factType),
        ),
      };
    });
  return (
    <Stack gap={12}>
      <Field
        label={t("eventSource")}
        required
        {...(noSources ? { error: t("noEventSources") } : {})}
      >
        <Select
          value={event.source}
          disabled={disabled || sourceOptions.length === 0}
          placeholder={t("pickEventSource")}
          onChange={(e) => onChange(() => ({ source: e.target.value, types: [], filter: [] }))}
          options={sourceOptions}
        />
      </Field>
      {source !== undefined && (
        <CheckList
          label={t("eventTypes")}
          title={t("eventTypes")}
          disabled={disabled}
          rows={types.map((e) => ({
            id: e.type,
            title: extensionLabel({ name: e.type, displayName: e.name }, locale),
            description: e.type,
            checked: event.types.includes(e.type),
          }))}
          onCheck={pickTypes}
        />
      )}
      {source !== undefined && event.types.length > 0 && (
        <FilterRows rows={event.filter} facts={facts} disabled={disabled} onChange={onChange} />
      )}
    </Stack>
  );
}

/** The filter rows: a fact, an operator that fits its type and a value (all must match). */
function FilterRows({
  rows,
  facts,
  disabled,
  onChange,
}: {
  rows: FilterRowDraft[];
  facts: FilterableFact[];
  disabled: boolean;
  onChange(f: (e: EventDraft) => EventDraft): void;
}) {
  const t = useTranslations("automations.form");
  const locale = labelLocale(useLocale());
  const setRow = (key: string, f: (r: FilterRowDraft) => FilterRowDraft) =>
    onChange((e) => ({ ...e, filter: e.filter.map((r) => (r.key === key ? f(r) : r)) }));
  const rowFor = (fact: FilterableFact): FilterRowDraft => ({
    key: newRowKey(),
    fact: fact.fact,
    factType: fact.type,
    op: opsOf(fact.type)[0] ?? "eq",
    value: fact.type === "boolean" ? "true" : "",
  });
  const factName = (fact: string) => {
    const f = facts.find((x) => x.fact === fact);
    return f === undefined ? fact : extensionLabel({ name: fact, displayName: f.name }, locale);
  };
  const first = facts[0];
  return (
    <Stack gap={8}>
      <Text variant="small" tone="muted">
        {t("filterHint")}
      </Text>
      <Repeater
        variant="rows"
        label={t("filter")}
        addLabel={t("addFilter")}
        empty={t("filterEmpty")}
        disabled={disabled || (first === undefined && rows.length === 0)}
        items={rows.map((r) => ({
          key: r.key,
          title: factName(r.fact),
          invalid: clauseOf(r) === null,
          body: (
            <Stack direction="row" gap={8} align="end">
              <Select
                aria-label={t("filterFact")}
                value={r.fact}
                disabled={disabled}
                onChange={(e) => {
                  const f = facts.find((x) => x.fact === e.target.value);
                  if (f !== undefined) setRow(r.key, () => ({ ...rowFor(f), key: r.key }));
                }}
                options={[
                  ...facts.map((f) => ({
                    value: f.fact,
                    label: extensionLabel({ name: f.fact, displayName: f.name }, locale),
                  })),
                  ...(facts.some((f) => f.fact === r.fact)
                    ? []
                    : [{ value: r.fact, label: r.fact }]),
                ]}
              />
              <Select
                aria-label={t("filterOp")}
                value={r.op}
                disabled={disabled}
                onChange={(e) =>
                  setRow(r.key, (x) => ({ ...x, op: e.target.value as EventFilterClause["op"] }))
                }
                options={opsOf(r.factType).map((op) => ({ value: op, label: t(`op.${op}`) }))}
              />
              {r.factType === "boolean" ? (
                <Select
                  aria-label={t("filterValue")}
                  value={r.value}
                  disabled={disabled}
                  onChange={(e) => setRow(r.key, (x) => ({ ...x, value: e.target.value }))}
                  options={[
                    { value: "true", label: t("yes") },
                    { value: "false", label: t("no") },
                  ]}
                />
              ) : (
                <Input
                  aria-label={t("filterValue")}
                  value={r.value}
                  maxLength={500}
                  disabled={disabled}
                  placeholder={r.op === "in" ? t("filterListPlaceholder") : ""}
                  onChange={(e) => setRow(r.key, (x) => ({ ...x, value: e.target.value }))}
                />
              )}
            </Stack>
          ),
        }))}
        onAdd={() => {
          if (first !== undefined)
            onChange((e) => ({ ...e, filter: [...e.filter, rowFor(first)] }));
        }}
        onRemove={(key) => {
          let before: FilterRowDraft[] = [];
          onChange((e) => {
            before = e.filter;
            return { ...e, filter: e.filter.filter((r) => r.key !== key) };
          });
          return () => onChange((e) => ({ ...e, filter: before }));
        }}
      />
    </Stack>
  );
}
