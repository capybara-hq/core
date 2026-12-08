"use client";

import {
  Button,
  type Column,
  DataTable,
  DateTime,
  EmptyState,
  Icon,
  Input,
  type MenuItem,
  Select,
  Stack,
  Subsection,
  Switch,
  Text,
} from "@capybara-hq/design";
import { useLocale, useTranslations } from "next-intl";
import { type ReactNode, useMemo, useState } from "react";
import type { ModelKind } from "../lib/agents";
import { useClientPaging } from "../lib/client-paging";
import { labelLocale } from "../lib/extension-label";
import { type AdminModelInfo, kindOf, MODEL_KINDS, type ModelDisableChange } from "../lib/models";

/** The text of a model's description in the page locale (a plain string is the same in both). */
function describe(d: AdminModelInfo["description"], lang: "zh" | "en"): string | undefined {
  if (d === undefined) return undefined;
  return typeof d === "string" ? d : d[lang] || d.en;
}

/** What a page adds to one kind's table: its columns (before the switch), a row menu, an expand. */
export interface KindExtras<M> {
  columns?: Column<M>[];
  rowMenu?: (m: M) => MenuItem[];
  expand?: (m: M) => ReactNode | null;
}

const CAPS = ["tools", "vision", "documents", "reasoning"] as const;

/** Whether the model caches prompts (`cache.mechanism` explicit or implicit). */
const caches = (m: AdminModelInfo): boolean =>
  m.cache?.mechanism === "explicit" || m.cache?.mechanism === "implicit";

/**
 * The columns the model info carries for a kind (between the model and the page's own): a chat
 * model's capabilities and context window, an embedding model's dimensions and input limit; the
 * other kinds carry nothing more than the model's name, publisher and description.
 */
function useKindColumns<M extends AdminModelInfo>(): (kind: ModelKind) => Column<M>[] {
  const t = useTranslations("models");
  const grouped = new Intl.NumberFormat(useLocale());
  const num = (n: number) => grouped.format(n);
  return (kind) => {
    if (kind === "chat") {
      return [
        {
          key: "capabilities",
          header: t("admin.columns.capabilities"),
          tone: "muted",
          // Plain text, not badges (「工具 · 缓存」), and never cut: it wraps instead of an ellipsis,
          // two or three to a line (a narrower column stacks them one per line)
          wrap: true,
          width: 160,
          // A list: DataTable joins it with 「 · 」 and breaks lines only between items
          cell: (m) => [
            ...CAPS.filter((c) => m.capabilities[c] === true).map((c) => t(`capability.${c}`)),
            ...(caches(m) ? [t("capability.caching")] : []),
          ],
        },
        {
          key: "context",
          header: t("admin.columns.context"),
          align: "right",
          cell: (m) => (typeof m.contextWindow === "number" ? num(m.contextWindow) : "—"),
        },
      ];
    }
    if (kind === "embedding") {
      return [
        {
          key: "dimensions",
          header: t("admin.columns.dimensions"),
          wrap: true,
          cell: (m) => (m.embedding === undefined ? "—" : m.embedding.dimensions.map(num)),
        },
        {
          key: "maxInput",
          header: t("admin.columns.maxInput"),
          align: "right",
          cell: (m) => (m.embedding === undefined ? "—" : num(m.embedding.maxInputTokens)),
        },
      ];
    }
    return [];
  };
}

/**
 * One provider's models, the detail of the models tab (spec B §5.3, §5.6): the provider's name as
 * an h3 over its id and state line, the search (and, when the models have several publishers, the
 * publisher filter), then one divided Subsection per kind the provider has, in {@link MODEL_KINDS}
 * order, each holding the kind's table with its count and 「全部关闭」 / 「全部开启」 (for the
 * kind's rows on screen) in the heading row and a switch per model. The switches change the
 * provider's disabled list: `onChange` gets only the ids whose state changes (`disable` /
 * `enable`); ids the page does not show keep their stored state. Used by `/capabilities/models` (the
 * org's list) and `/admin/capabilities/models/[plugin]` (the platform's, with price columns through `extras`).
 */
export function ModelCatalog<M extends AdminModelInfo>({
  provider,
  title,
  models,
  canSwitch = true,
  pending = false,
  onChange,
  extras,
}: {
  /** The provider's name for the tables' accessible names. */
  provider: string;
  title?: string;
  models: M[];
  canSwitch?: boolean;
  /** A change is being saved: the switches wait. */
  pending?: boolean;
  onChange(change: ModelDisableChange): void;
  /** A kind's own columns, row menu and expand (the platform's prices). */
  extras?: (kind: ModelKind) => KindExtras<M>;
}) {
  const t = useTranslations("models.catalog");
  const tk = useTranslations("models.kind");
  const tm = useTranslations("models");
  const lang = labelLocale(useLocale());
  const kindColumns = useKindColumns<M>();
  const [search, setSearch] = useState("");
  const [publisher, setPublisher] = useState("");

  const publishers = useMemo(
    () => [...new Set(models.flatMap((m) => (m.publisher ? [m.publisher] : [])))].sort(),
    [models],
  );
  const q = search.trim().toLowerCase();
  const matchesSearch = (m: M) =>
    q === "" ||
    m.displayName.toLowerCase().includes(q) ||
    m.id.toLowerCase().includes(q) ||
    (m.publisher ?? "").toLowerCase().includes(q);
  const inPublisher = (m: M) => publisher === "" || m.publisher === publisher;

  const groups = MODEL_KINDS.map((kind) => ({
    kind,
    all: models.filter((m) => kindOf(m) === kind),
  })).filter((g) => g.all.length > 0);
  const shown = groups
    .map((g) => ({ ...g, rows: g.all.filter((m) => matchesSearch(m) && inPublisher(m)) }))
    .filter((g) => g.rows.length > 0);

  // Only the rows on screen whose state changes are sent
  const bulk = (kind: ModelKind, off: boolean) => {
    const ids = models
      .filter(
        (m) =>
          kindOf(m) === kind && inPublisher(m) && matchesSearch(m) && (m.disabled === true) !== off,
      )
      .map((m) => m.id);
    onChange(off ? { disable: ids, enable: [] } : { disable: [], enable: ids });
  };
  const toggle = (m: M, on: boolean) =>
    onChange(on ? { disable: [], enable: [m.id] } : { disable: [m.id], enable: [] });

  const modelColumn: Column<M> = {
    key: "model",
    header: tm("admin.columns.model"),
    // A minimum for the names (「deepseek/deepseek-chat」 is not cut to 「deepseek/dee」). The cell
    // never widens the table (not a `wrap` column: a long description would set its width): the
    // display name wraps inside it (`pre`), the id and the description stay one line each with an
    // ellipsis and the full text on hover
    width: 240,
    cell: (m) => {
      const text = describe(m.description, lang);
      return (
        <Stack gap={0}>
          <Text pre>{m.displayName}</Text>
          {m.displayName !== m.id ? (
            <Text variant="small" tone="muted" truncate>
              {m.id}
            </Text>
          ) : null}
          {text !== undefined ? (
            <Text variant="small" tone="muted" truncate>
              {text}
            </Text>
          ) : null}
          {m.retiresAt !== undefined ? (
            <Stack direction="row" gap={4} align="center">
              <Text variant="small" tone="warn" icon="circle-alert">
                {t("retiring")}
              </Text>
              <DateTime value={m.retiresAt} form="compact" />
            </Stack>
          ) : null}
        </Stack>
      );
    },
  };
  const publisherColumn: Column<M> = {
    key: "publisher",
    header: t("publisher"),
    tone: "muted",
    // Common names in full (Moonshot AI, ByteDance, DeepSeek); a longer one wraps
    width: 120,
    wrap: true,
    cell: (m) => m.publisher ?? "—",
  };
  const switchColumn: Column<M> = {
    key: "enabled",
    header: t("enabled"),
    width: 72,
    align: "right",
    interactive: true,
    cell: (m) => (
      <Switch
        label={m.displayName}
        checked={m.disabled !== true}
        disabled={!canSwitch || pending}
        onChange={(on) => toggle(m, on)}
      />
    ),
  };

  const filters =
    models.length > 0 ? (
      <Stack direction="row" gap={8} align="center" wrap>
        <Input
          aria-label={t("search")}
          placeholder={t("search")}
          prefix={<Icon name="search" size={14} />}
          value={search}
          onChange={(e) => {
            setSearch(e.target.value);
          }}
        />
        {publishers.length > 1 ? (
          <Select
            aria-label={t("publisher")}
            value={publisher}
            onChange={(e) => {
              setPublisher(e.target.value);
            }}
            options={[
              { value: "", label: t("allPublishers") },
              ...publishers.map((p) => ({ value: p, label: p })),
            ]}
          />
        ) : null}
      </Stack>
    ) : null;

  const body =
    models.length === 0 ? (
      <EmptyState size="compact" text={t("none")} />
    ) : shown.length === 0 ? (
      <EmptyState size="compact" text={t("noMatch")} />
    ) : (
      shown.map((g) => {
        const kindLabel = tk(g.kind);
        const extra = extras?.(g.kind) ?? {};
        const anyOn = g.rows.some((m) => m.disabled !== true);
        const anyOff = g.rows.some((m) => m.disabled === true);
        return (
          <Subsection
            key={g.kind}
            variant="divided"
            title={kindLabel}
            count={g.rows.length}
            {...(canSwitch
              ? {
                  actions: (
                    <>
                      <Button
                        density="dense"
                        variant="default"
                        disabled={pending || !anyOn}
                        onClick={() => bulk(g.kind, true)}
                      >
                        {t("turnAllOff")}
                      </Button>
                      <Button
                        density="dense"
                        variant="default"
                        disabled={pending || !anyOff}
                        onClick={() => bulk(g.kind, false)}
                      >
                        {t("turnAllOn")}
                      </Button>
                    </>
                  ),
                }
              : {})}
          >
            <KindTable<M>
              kind={g.kind}
              label={shown.length === 1 ? provider : `${provider} · ${kindLabel}`}
              columns={[
                modelColumn,
                ...(publishers.length > 1 ? [publisherColumn] : []),
                ...kindColumns(g.kind),
                ...(extra.columns ?? []),
                switchColumn,
              ]}
              rows={g.rows}
              resetKey={`${provider}|${search}|${publisher}`}
              extra={extra}
            />
          </Subsection>
        );
      })
    );

  return (
    <Stack gap={16}>
      {title !== undefined && <Text variant="h3">{title}</Text>}
      {filters}
      {body}
    </Stack>
  );
}

/**
 * One kind's table, paged on the client (a provider can list hundreds of models): the chat
 * table pages under `page` / `size`, another kind under its own names (`embeddingPage`, …) as
 * the kinds share the page; a search or publisher change goes back to page 1.
 */
function KindTable<M extends AdminModelInfo>({
  kind,
  label,
  columns,
  rows,
  resetKey,
  extra,
}: {
  kind: ModelKind;
  label: string;
  columns: Column<M>[];
  rows: M[];
  resetKey: string;
  extra: KindExtras<M>;
}) {
  const paged = useClientPaging(rows, {
    ...(kind === "chat" ? {} : { prefix: kind }),
    resetKey,
  });
  return (
    <DataTable<M>
      label={label}
      columns={columns}
      rows={paged.rows}
      paging={paged.paging}
      rowKey={(m) => m.id}
      {...(extra.rowMenu !== undefined ? { rowMenu: extra.rowMenu } : {})}
      {...(extra.expand !== undefined ? { expand: extra.expand } : {})}
    />
  );
}
