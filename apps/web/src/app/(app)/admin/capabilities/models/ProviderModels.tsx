"use client";

import { Button, type Column, Field, Input, Stack, Text, useToast } from "@capybara-hq/design";
import { useQueryClient } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { useState } from "react";
import { FormError } from "../../../../../components/form-error";
import { type KindExtras, ModelCatalog } from "../../../../../components/ModelCatalog";
import type { ModelKind } from "../../../../../lib/agents";
import {
  type AdminModelInfo,
  type AdminModels,
  type AdminProvider,
  encodeModel,
  findPrice,
  type ModelDisableChange,
  type ModelPrice,
  parsePrice,
  putModelPrice,
} from "../../../../../lib/models";
import { adminModelsQuery } from "../../../../../lib/query/admin";
import { keys } from "../../../../../lib/query/keys";
import { useAppMutation } from "../../../../../lib/query/mutation";
import { useErrorMessage } from "../../../../../lib/use-error-message";

/**
 * A price change: the answer is the whole price table, which replaces the cached one (the
 * providers and their models stay).
 */
function usePutPrice() {
  const qc = useQueryClient();
  return useAppMutation({
    fn: putModelPrice,
    invalidates: () => [keys.deployment().platformAuditAll()],
    onSuccess: (r) =>
      qc.setQueryData<AdminModels>(adminModelsQuery().queryKey, (d) =>
        d === undefined ? d : { ...d, ...r },
      ),
  });
}

/** The platform model tables and the price editor for billed model kinds. */
export function ProviderModels({
  provider: p,
  name: providerName,
  data,
  pending,
  onDisable,
}: {
  provider: AdminProvider;
  name: string;
  data: AdminModels;
  pending: boolean;
  onDisable(provider: string, change: ModelDisableChange): void;
}) {
  const t = useTranslations("models");
  const locale = useLocale();
  const toast = useToast();
  const errorMessage = useErrorMessage();
  const [editing, setEditing] = useState<string>();
  const putPrice = usePutPrice();
  const grouped = new Intl.NumberFormat(locale);
  const num = (n: number) => grouped.format(n);
  const priceOf = (m: AdminModelInfo) => findPrice(data.prices, p.provider, m.id);
  const keyOf = (m: AdminModelInfo) => encodeModel({ provider: p.provider, model: m.id });

  async function clear(m: AdminModelInfo) {
    try {
      await putPrice.mutateAsync({ provider: p.provider, model: m.id, price: null });
      toast.success(t("admin.price.cleared", { model: m.displayName }));
    } catch (e) {
      toast.error(errorMessage(e));
    }
  }

  const priceColumn = (k: PriceField): Column<AdminModelInfo> => ({
    key: k,
    header: t(`admin.columns.${k}`),
    // Narrow: the mono figures fit, so the table fits the content width
    width: 80,
    align: "right",
    ...(k === "cacheWrite" && { wrap: true }),
    ...(k === "cacheRead" || k === "cacheWrite" ? { tone: "muted" as const } : {}),
    cell: (m) => {
      const pr = priceOf(m);
      if (pr === undefined) return "—";
      if (k === "input") return num(pr.inputPerMTok);
      if (k === "output") return num(pr.outputPerMTok);
      const v = k === "cacheRead" ? pr.cacheReadPerMTok : pr.cacheWritePerMTok;
      const fallback = v === null ? t("admin.sameAsInput") : num(v);
      const tiers = k === "cacheWrite" ? Object.entries(pr.cacheWritePerMTokByTtl ?? {}) : [];
      if (tiers.length === 0) return fallback;
      return (
        <Stack gap={0}>
          <Text variant="small" tone="muted">
            {fallback}
          </Text>
          {tiers
            .sort(([a], [b]) => Number(a) - Number(b))
            .map(([ttl, price]) => (
              <Text key={ttl} variant="small" tone="muted">
                {t("admin.price.cacheTierRate", { ttl, price: num(price) })}
              </Text>
            ))}
        </Stack>
      );
    },
  });

  // Prices are the billed kinds' (usage is recorded for chat and embedding calls only): a chat
  // model has the four, an embedding model only its input price.
  const extras = (kind: ModelKind): KindExtras<AdminModelInfo> => {
    const fields = PRICED[kind];
    if (fields === undefined) return {};
    return {
      columns: fields.map(priceColumn),
      rowMenu: (m) => [
        { label: t("admin.menu.editPrice"), onSelect: () => setEditing(keyOf(m)) },
        ...(priceOf(m) === undefined
          ? []
          : [
              "separator" as const,
              {
                label: t("admin.menu.clearPrice"),
                danger: true,
                onSelect: () => void clear(m),
              },
            ]),
      ],
      expand: (m) =>
        editing === keyOf(m) ? (
          <PriceEditor
            provider={p.provider}
            model={m}
            fields={fields}
            price={priceOf(m)}
            onCancel={() => setEditing(undefined)}
            onSaved={() => setEditing(undefined)}
          />
        ) : null,
    };
  };

  return (
    <ModelCatalog<AdminModelInfo>
      provider={providerName}
      models={p.models}
      pending={pending}
      onChange={(change) => onDisable(p.provider, change)}
      extras={extras}
    />
  );
}

const PRICE_FIELDS = ["input", "output", "cacheRead", "cacheWrite"] as const;
type PriceField = (typeof PRICE_FIELDS)[number];

/** The price fields of the billed kinds: a chat model's four, an embedding model's input. */
const PRICED: Partial<Record<ModelKind, readonly PriceField[]>> = {
  chat: PRICE_FIELDS,
  embedding: ["input"],
};

/** Inline editing for the billed token kinds and any declared or saved cache-write tiers. */
function PriceEditor({
  provider,
  model,
  fields,
  price,
  onCancel,
  onSaved,
}: {
  provider: string;
  model: AdminModelInfo;
  fields: readonly PriceField[];
  price: ModelPrice | undefined;
  onCancel(): void;
  onSaved(): void;
}) {
  const t = useTranslations("models.admin.price");
  const putPrice = usePutPrice();
  const toast = useToast();
  const errorMessage = useErrorMessage();
  const initial = (v: number | null | undefined) =>
    v === null || v === undefined ? "" : String(v);
  const [draft, setDraft] = useState<Record<PriceField, string>>({
    input: initial(price?.inputPerMTok),
    output: initial(price?.outputPerMTok),
    cacheRead: initial(price?.cacheReadPerMTok),
    cacheWrite: initial(price?.cacheWritePerMTok),
  });
  const [tierDraft, setTierDraft] = useState(() => {
    if (!fields.includes("cacheWrite")) return {};
    const options = model.cache?.ttlOptions;
    const declared = Array.isArray(options)
      ? options.filter((ttl) => Number.isSafeInteger(ttl) && ttl > 0).map(String)
      : [];
    const all = new Set([...declared, ...Object.keys(price?.cacheWritePerMTokByTtl ?? {})]);
    return Object.fromEntries(
      [...all]
        .sort((a, b) => Number(a) - Number(b))
        .map((ttl) => [ttl, initial(price?.cacheWritePerMTokByTtl?.[ttl])]),
    );
  });
  const tiers = Object.entries(tierDraft).map(([ttl, value]) => ({
    ttl,
    value,
    price: parsePrice(value),
  }));
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string>();
  const parsed = Object.fromEntries(PRICE_FIELDS.map((f) => [f, parsePrice(draft[f])])) as Record<
    PriceField,
    number | null | "invalid"
  >;
  const invalid =
    fields.some((f) => parsed[f] === "invalid") || tiers.some((tier) => tier.price === "invalid");
  const input = parsed.input;
  const output = fields.includes("output") ? parsed.output : (price?.outputPerMTok ?? 0);
  const canSave = !invalid && typeof input === "number" && typeof output === "number";

  async function save() {
    if (typeof input !== "number" || typeof output !== "number") return;
    const cache = (v: number | null | "invalid") => (typeof v === "number" ? v : null);
    setPending(true);
    setError(undefined);
    try {
      await putPrice.mutateAsync({
        provider,
        model: model.id,
        inputPerMTok: input,
        outputPerMTok: output,
        cacheReadPerMTok: fields.includes("cacheRead") ? cache(parsed.cacheRead) : null,
        cacheWritePerMTok: fields.includes("cacheWrite") ? cache(parsed.cacheWrite) : null,
        ...(tiers.length > 0 && {
          cacheWritePerMTokByTtl: Object.fromEntries(
            tiers.flatMap(({ ttl, price }) => (typeof price === "number" ? [[ttl, price]] : [])),
          ),
        }),
      });
      toast.success(t("saved", { model: model.displayName }));
      onSaved();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setPending(false);
    }
  }

  return (
    <Stack gap={12}>
      <Stack direction="row" gap={12} wrap>
        {fields.map((f) => (
          <Field
            key={f}
            label={t(f)}
            {...(f === "cacheRead" || f === "cacheWrite" ? { help: t("cacheHint") } : {})}
            {...(parsed[f] === "invalid" ? { error: t("invalid") } : {})}
          >
            <Input
              inputMode="decimal"
              value={draft[f]}
              disabled={pending}
              onChange={(e) => setDraft((d) => ({ ...d, [f]: e.target.value }))}
            />
          </Field>
        ))}
      </Stack>
      {tiers.length > 0 ? (
        <Stack direction="row" gap={12} wrap>
          {tiers.map(({ ttl, value, price }) => (
            <Field
              key={ttl}
              label={t("cacheTier", { ttl })}
              help={t("cacheTierHint")}
              {...(price === "invalid" ? { error: t("invalid") } : {})}
            >
              <Input
                inputMode="decimal"
                value={value}
                disabled={pending}
                onChange={(e) => setTierDraft((d) => ({ ...d, [ttl]: e.target.value }))}
              />
            </Field>
          ))}
        </Stack>
      ) : null}
      {error !== undefined ? <FormError message={error} /> : null}
      <Stack direction="row" gap={8}>
        <Button
          variant="secondary"
          loading={pending}
          disabled={pending || !canSave}
          aria-label={t("saveLabel", { model: model.displayName })}
          onClick={() => void save()}
        >
          {t("save")}
        </Button>
        <Button disabled={pending} onClick={onCancel}>
          {t("cancel")}
        </Button>
      </Stack>
    </Stack>
  );
}
