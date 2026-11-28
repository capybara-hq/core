"use client";

import {
  Button,
  type Column,
  EmptyState,
  ErrorDetail,
  Field,
  FormSection,
  Input,
  ListPage,
  LoadingFormSection,
  type PageHeaderProps,
  Stack,
  Text,
  useToast,
} from "@capybara-hq/design";
import { useQueryClient } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { useState } from "react";
import type { ExtensionList } from "../../../../components/AdminExtensionPanels";
import { AdminModelServices } from "../../../../components/AdminModelServices";
import { ErrorFrame } from "../../../../components/ErrorFrame";
import { FormError } from "../../../../components/form-error";
import {
  type KindExtras,
  ModelCatalog,
  ModelProviders,
  ModelProvidersLoading,
} from "../../../../components/ModelCatalog";
import { useModelDisabling } from "../../../../components/ModelDisabling";
import { NoAccess } from "../../../../components/NoAccess";
import { usePurposeDrafts } from "../../../../components/PurposeEditor";
import { usePagePath, usePathWord } from "../../../../components/shell/path";
import type { ModelKind } from "../../../../lib/agents";
import { extensionLabel, labelLocale } from "../../../../lib/extension-label";
import {
  type AdminModelInfo,
  type AdminModels,
  type AdminProvider,
  encodeModel,
  findPrice,
  type ModelDisableChange,
  type ModelPrice,
  type ModelsTab,
  type PurposeTarget,
  type PurposeView,
  parseModelsTab,
  parsePrice,
  putAdminPurpose,
  putModelPrice,
  selectedProvider,
} from "../../../../lib/models";
import {
  adminExtensionsQuery,
  adminModelsQuery,
  adminPurposesQuery,
} from "../../../../lib/query/admin";
import { keys } from "../../../../lib/query/keys";
import { useAppMutation } from "../../../../lib/query/mutation";
import { usePageQuery } from "../../../../lib/query/page-query";
import { useAdmin } from "../../../../lib/query/workspace";
import type { Me } from "../../../../lib/session";
import { useUrlParam, useUrlTab } from "../../../../lib/url-tab";
import { useErrorMessage } from "../../../../lib/use-error-message";
import NotFound from "../../not-found";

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

/**
 * The purposes while they load, as PurposeEditor draws them: the kernel's ten (eval, title,
 * command review, web extraction, compaction, the three sub-agent tiers, image generation,
 * vision), each its own section (a title and its one line over the model select), so the count,
 * and with it the template's columns, does not change on load.
 */
const LOADING_PURPOSES = [
  "eval",
  "title",
  "review",
  "web_fetch",
  "compaction",
  "subagent_fast",
  "subagent_standard",
  "subagent_capable",
  "image",
  "vision",
];

/** The chat table's columns on this page (the loading table draws the same header). */
const CHAT_COLUMNS = [
  "model",
  "capabilities",
  "context",
  "input",
  "output",
  "cacheRead",
  "cacheWrite",
] as const;

/** The Model services rows while they load: a name over its id and version. */
const LOADING_SERVICES = [{ lines: 2 }, { lines: 2 }];

/**
 * `/admin/models`: Models (super admins, ListPage, no inner nav: the sidebar's admin context
 * navigates),
 * two tabs in the head, kept in the address:
 * - Models (the bare page): the super admin's one place to set up a model service (the setup
 *   checklist's model step leads here while the platform has none): Model services first
 *   (`AdminModelServices`: the deployed model services with their deployment config in a Sheet,
 *   and the marketplaces' model services not installed yet with Install); then the providers beside
 *   the open one's models (`?provider=<plugin>`, the first by default), one table per kind with
 *   the kind's columns (a chat model's capabilities, context and per-million-token prices, edited
 *   or cleared from the row menu; an embedding model's dimensions and input price); a provider
 *   that failed to list its models shows its error in the detail, never affecting the others;
 * - Purpose defaults (`?tab=purposes`): one row per purpose (the deployment default, which each org may
 *   override in `/settings/models`), saved by the page's ActionRow.
 * From the query cache (the layout prefetched the reads on a first load, for either tab); a saved
 * price or purpose is written into the cache.
 */
export default function AdminModelsView({
  tab = "models",
  provider = "",
}: {
  tab?: ModelsTab;
  provider?: string;
}) {
  const gate = useAdmin();
  if (gate.kind === "pending") return null;
  if (gate.kind === "noAccess") return <NoAccess need={gate.need} />;
  return <AdminModelsRead me={gate.me} initialTab={tab} initialProvider={provider} />;
}

function AdminModelsRead({
  me,
  initialTab,
  initialProvider,
}: {
  me: Me;
  initialTab: ModelsTab;
  initialProvider: string;
}) {
  const scope = usePagePath("admin");
  const pw = usePathWord("admin");
  const t = useTranslations("models");
  const tc = useTranslations("models.admin.columns");
  const models = usePageQuery(adminModelsQuery());
  const purposes = usePageQuery(adminPurposesQuery());
  const extensions = usePageQuery(adminExtensionsQuery());
  const [tab, setTab] = useUrlTab(initialTab, parseModelsTab, "models");
  const [provider, setProvider] = useUrlParam("provider", initialProvider, (r) => r ?? "", "");
  const header = {
    path: [...scope, pw("models")],
    title: t("admin.title"),
    tabs: (["models", "purposes"] as const).map((id) => ({
      id,
      label: t(`tabs.${id}`),
      onSelect: () => setTab(id),
    })),
    activeTab: tab,
    // The purposes tab's one description: each purpose is its own section under it
    ...(tab === "purposes" ? { description: t("admin.purposes.description") } : {}),
  };
  const reads = [models, purposes, extensions] as const;
  if (reads.some((r) => r.kind === "notFound")) return <NotFound />;
  for (const r of reads) if (r.kind === "error") return <ErrorFrame reset={r.retry} />;
  if (models.kind !== "ready" || purposes.kind !== "ready" || extensions.kind !== "ready") {
    // The open tab's frame: the Model services rows and the providers grid (its names come with the data),
    // or the kernel's purposes as rows.
    return (
      <ListPage header={header} loading={{ keep: true }}>
        {tab === "models" ? (
          <Stack gap={16}>
            <FormSection
              id="services"
              layout="stacked"
              title={t("admin.setup.title")}
              description={t("admin.setup.description")}
              loading={{ items: LOADING_SERVICES }}
            />
            <ModelProvidersLoading
              columns={[
                ...CHAT_COLUMNS.map((key) => ({ key, header: tc(key) })),
                { key: "enabled", header: t("catalog.enabled") },
              ]}
            />
          </Stack>
        ) : (
          LOADING_PURPOSES.map((key) => (
            <LoadingFormSection key={key} fields={[{ control: "select" }]} />
          ))
        )}
      </ListPage>
    );
  }
  return (
    <ModelsBody
      header={header}
      tab={tab}
      provider={provider}
      onProvider={setProvider}
      data={{ ...models.data, purposes: purposes.data.purposes }}
      extensions={extensions.data}
      orgId={me.currentOrgId}
    />
  );
}

function ModelsBody({
  header,
  tab,
  provider,
  onProvider,
  data,
  extensions,
  orgId,
}: {
  header: PageHeaderProps;
  tab: ModelsTab;
  provider: string;
  onProvider(plugin: string): void;
  data: AdminModels & { purposes: PurposeView[] };
  extensions: ExtensionList;
  orgId: string | null;
}) {
  const t = useTranslations("models");
  const locale = useLocale();
  const qc = useQueryClient();
  const okProviders = data.providers.filter((p) => p.status === "ok");
  // The platform's switches: a model off here is invisible to every org. The current org's lists
  // (models, catalog) change with it.
  const disabling = useModelDisabling({
    scope: "platform",
    purposes: data.purposes,
    // the overview (a provider without a usable chat model) and the audit log change too
    invalidates: () => [
      keys.deployment().adminModels(),
      keys.deployment().adminOverview(),
      keys.deployment().platformAuditAll(),
      ...(orgId === null ? [] : [keys.org(orgId).models(), keys.org(orgId).modelsCatalog()]),
    ],
  });
  // The answer is the saved purpose: it replaces that purpose in the cache (a functional update:
  // the ActionRow saves several purposes at once). The current org's purposes show the deployment
  // default, so they are read again.
  const put = useAppMutation({
    fn: (v: { purpose: string; target: PurposeTarget | null }) =>
      putAdminPurpose(v.purpose, v.target),
    invalidates: () => [
      keys.deployment().platformAuditAll(),
      ...(orgId === null
        ? []
        : [keys.org(orgId).orgPurposes(), keys.org(orgId).purposeAvailability()]),
    ],
  });
  const replacePurpose = (v: PurposeView) =>
    qc.setQueryData<{ purposes: PurposeView[] }>(adminPurposesQuery().queryKey, (d) =>
      d === undefined
        ? d
        : { ...d, purposes: d.purposes.map((p) => (p.purpose === v.purpose ? v : p)) },
    );
  const { sections, actionRow } = usePurposeDrafts({
    purposes: data.purposes,
    providers: okProviders,
    scope: "deployment",
    save: (purpose, target) => put.mutateAsync({ purpose, target }).then((r) => r.purpose),
    onSaved: replacePurpose,
  });

  if (tab === "purposes") {
    // The drafts live in this component: a switch to the models tab and back keeps them. One section per
    // purpose, siblings, so the template counts them (three or more stand in columns).
    return (
      <ListPage header={header} {...(actionRow !== undefined ? { actionRow } : {})}>
        {sections.length > 0 ? sections : <EmptyState text={t("purpose.none")} />}
      </ListPage>
    );
  }

  const open = selectedProvider(data.providers, provider);
  const nameOf = (p: AdminProvider) =>
    extensionLabel({ name: p.provider, displayName: p.displayName }, labelLocale(locale));
  return (
    <ListPage header={header}>
      {disabling.notice}
      <AdminModelServices
        extensions={extensions.extensions}
        drainSeconds={extensions.drainSeconds}
        orgId={orgId}
      />
      {open === undefined ? null : (
        <Stack gap={16}>
          <Text variant="prose" tone="muted">
            {t("admin.providers.description", { currency: data.currency })}
          </Text>
          <ModelProviders
            providers={data.providers.map((p) => ({
              plugin: p.plugin,
              name: nameOf(p),
              icon: p.icon ?? null,
              id: p.displayName ? p.provider : p.plugin,
              ...(p.status === "ok" ? { count: p.models.length } : {}),
              failed: p.status === "error",
            }))}
            selected={open.plugin}
            onSelect={onProvider}
            open={provider !== ""}
            onBack={() => onProvider("")}
          >
            <ProviderModels
              key={open.plugin}
              provider={open}
              name={nameOf(open)}
              data={data}
              pending={disabling.pending}
              onDisable={disabling.change}
            />
          </ModelProviders>
        </Stack>
      )}
    </ListPage>
  );
}

/** The open provider: its name, id and state over its models' tables (or its listing error). */
function ProviderModels({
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

  // The provider's id under its name when the name is not the id (plain metadata, mono muted);
  // a provider that failed to list its models shows its error in place of its tables; a provider
  // the orgs configure themselves says so (no list: the platform has no config of its own).
  const id = p.displayName ? p.provider : p.plugin !== p.provider ? p.plugin : undefined;
  const unlisted =
    p.status === "error" ? (
      <ErrorDetail
        summary={t("admin.providerError", { provider: providerName })}
        {...(p.error === undefined ? {} : { detail: p.error })}
      />
    ) : p.status === "org_configured" ? (
      <Text variant="prose" tone="muted">
        {t("catalog.orgsConfigure")}
      </Text>
    ) : p.status !== "ok" ? (
      <Text variant="prose" tone="muted">
        {t("catalog.none")}
      </Text>
    ) : undefined;

  return (
    <ModelCatalog<AdminModelInfo>
      provider={providerName}
      title={providerName}
      {...(id !== undefined
        ? {
            description: (
              <Text variant="small" tone="muted">
                {id}
              </Text>
            ),
          }
        : {})}
      models={p.status === "ok" ? p.models : []}
      {...(unlisted !== undefined ? { unlisted } : {})}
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
