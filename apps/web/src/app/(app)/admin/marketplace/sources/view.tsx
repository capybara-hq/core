"use client";

import {
  Button,
  DangerConfirm,
  Dialog,
  ErrorDetail,
  formatDateTime,
  ListPage,
  type MenuItem,
  ObjectCard,
  type PageHeaderProps,
  Stack,
  Text,
  useTimeZone,
  useToast,
} from "@capybara-hq/design";
import { useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { useState } from "react";
import { ErrorFrame } from "../../../../../components/ErrorFrame";
import {
  MarketplaceSourceDialog,
  sourceChangeKeys,
  useProblem,
} from "../../../../../components/MarketplaceSourceDialog";
import { NoAccess } from "../../../../../components/NoAccess";
import { restoreFilterFocus } from "../../../../../components/paged-table";
import {
  type Marketplace,
  marketplaceErrorKind,
  refreshMarketplace,
  removeMarketplace,
  shortCommit,
  updateMarketplace,
} from "../../../../../lib/catalog";
import { marketplacesQuery } from "../../../../../lib/query/admin";
import { useAppMutation } from "../../../../../lib/query/mutation";
import { usePageQuery } from "../../../../../lib/query/page-query";
import { useAdmin } from "../../../../../lib/query/workspace";
import { useErrorMessage } from "../../../../../lib/use-error-message";
import NotFound from "../../../not-found";
import { useMarketplaceHead } from "../market-head";

type SourceList = { items: Marketplace[]; offline: boolean };

/**
 * `/admin/marketplace/sources`: the marketplace sources for super admins. One card per source with its kind,
 * address, state, the enable / disable switch and "Refresh now"; Details (the raw error, the skipped
 * entries, the official source's mirrors and a managed source's token note), Edit and Delete are in
 * the ⋯ menu. The official marketplace is read-only (its address is in the deployment config), as
 * is a config-managed one: only the switch and refresh. Adding and editing a custom source is the
 * {@link MarketplaceSourceDialog} (a marketplace.json URL or a git repository). From the query
 * cache (the layout prefetched it on a first load): each change reads the list again and
 * invalidates the entries and the catalog's marks.
 */
export default function PlatformMarketplaceSourcesView() {
  const gate = useAdmin();
  if (gate.kind === "pending") return null;
  if (gate.kind === "noAccess") return <NoAccess need={gate.need} />;
  return <SourcesRead />;
}

function SourcesRead() {
  const t = useTranslations("catalog.admin.marketplaces");
  const head = useMarketplaceHead("sources");
  const { path, ...headFields } = head;
  const read = usePageQuery(marketplacesQuery());
  if (read.kind === "notFound") return <NotFound />;
  if (read.kind === "error") return <ErrorFrame reset={read.retry} />;
  if (read.kind === "loading") {
    return (
      <ListPage
        header={{
          ...headFields,
          path,
          search: { label: t("search"), value: "", onChange: () => {} },
        }}
        variant="cards"
        loading
      />
    );
  }
  return <Sources data={read.data} head={head} />;
}

function Sources({ data, head }: { data: SourceList; head: PageHeaderProps }) {
  const { path, ...headFields } = head;
  const t = useTranslations("catalog.admin.marketplaces");
  const ta = useTranslations("catalog.admin.actions");
  // The dialog: `null` closed, `"add"`, or the custom source being edited
  const [dialog, setDialog] = useState<null | "add" | Marketplace>(null);
  // The head's search narrows the marketplaces shown, by name or address
  const [q, setQ] = useState("");
  const needle = q.trim().toLowerCase();
  const shown = data.items.filter(
    (s) =>
      needle === "" ||
      s.name.toLowerCase().includes(needle) ||
      s.url.toLowerCase().includes(needle),
  );
  // The official one first
  const ordered = [...shown.filter((s) => s.builtin), ...shown.filter((s) => !s.builtin)];

  return (
    <>
      <ListPage
        header={{
          ...headFields,
          path,
          search: { label: t("search"), value: q, onChange: setQ },
          actions: [
            { label: ta("addSource"), variant: "primary", onSelect: () => setDialog("add") },
          ],
        }}
        variant="cards"
        listLabel={t("title")}
        // A search matching no marketplace: the page empty state instead of the cards (§6.18)
        {...(needle !== "" && shown.length === 0
          ? {
              empty: {
                text: t("noMatch"),
                action: {
                  label: t("clearSearch"),
                  variant: "default" as const,
                  onSelect: () => {
                    restoreFilterFocus(t("search"));
                    setQ("");
                  },
                },
              },
            }
          : {})}
      >
        {ordered.map((s) => (
          <SourceCard key={s.id} source={s} offline={data.offline} onEdit={() => setDialog(s)} />
        ))}
      </ListPage>
      <MarketplaceSourceDialog
        open={dialog !== null}
        onClose={() => setDialog(null)}
        {...(dialog !== null && dialog !== "add" ? { source: dialog } : {})}
      />
    </>
  );
}

/** `host/path` of an address (a git `owner/repo` shorthand stays as it is). */
function hostPath(url: string): string {
  try {
    const u = new URL(url);
    return `${u.host}${u.pathname === "/" ? "" : u.pathname}`;
  } catch {
    return url;
  }
}

type SourcesT = ReturnType<typeof useTranslations<"catalog.admin.marketplaces">>;

function sourceSummary(
  source: Marketplace,
  errorSentence: string | null,
  timeZone: string | undefined,
  t: SourcesT,
): string | null {
  if (!source.enabled) return null;
  if (errorSentence !== null) return errorSentence;
  if (source.lastStatus === "never") return null;
  return t("statusValue.summary", {
    n: source.entryCount,
    at: source.lastRefreshedAt ? formatDateTime(source.lastRefreshedAt, "full", timeZone) : "—",
  });
}

function sourceState(
  source: Marketplace,
  t: SourcesT,
): { label: string; tone: "muted" | "fail" | "ok" } {
  if (!source.enabled) return { label: t("disabled"), tone: "muted" };
  if (source.lastStatus === "error") return { label: t("statusValue.failed"), tone: "fail" };
  if (source.lastStatus === "never") return { label: t("statusValue.never"), tone: "muted" };
  return { label: t("statusValue.ok"), tone: "ok" };
}

function sourceMeta(
  source: Marketplace,
  skippedCount: number,
  t: SourcesT,
): (string | { label: string; tone: "warn" })[] {
  const git = source.form === "git";
  const items: (string | { label: string; tone: "warn" })[] = [
    t(git ? "formGit" : "formHttp"),
    hostPath(source.url),
  ];
  if (git) items.push(t("gitInfo", { ref: source.ref ?? t("defaultBranch") }));
  if (git && source.lastCommit !== null) {
    items.push(t("lastCommit", { commit: shortCommit(source.lastCommit) }));
  }
  if (skippedCount > 0) {
    items.push({ label: t("skipped.title", { n: skippedCount }), tone: "warn" });
  }
  return items;
}

function SourceDetailsDialog({
  open,
  onOpenChange,
  title,
  mirrors,
  tokenNote,
  errorSentence,
  raw,
  skipped,
  t,
}: {
  open: boolean;
  onOpenChange(open: boolean): void;
  title: string;
  mirrors: string[];
  tokenNote: string | null;
  errorSentence: string | null;
  raw: string;
  skipped: NonNullable<Marketplace["skipped"]>;
  t: SourcesT;
}) {
  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title={t("detailsTitle", { name: title })}
      size={640}
      footer={
        <Button variant="primary" onClick={() => onOpenChange(false)}>
          {t("close")}
        </Button>
      }
    >
      <Stack gap={12}>
        {mirrors.length > 0 && (
          <Text variant="small" tone="muted">{`${t("mirrors")}: ${mirrors.join(", ")}`}</Text>
        )}
        {tokenNote !== null && (
          <Text variant="small" tone="muted">
            {tokenNote}
          </Text>
        )}
        {errorSentence !== null && (
          <ErrorDetail summary={errorSentence} {...(raw !== "" ? { detail: raw } : {})} />
        )}
        {skipped.length > 0 && (
          <Stack gap={4}>
            <Text variant="small" tone="warn">
              {t("skipped.title", { n: skipped.length })}
            </Text>
            {skipped.map((x, i) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: names may repeat; the list is static
              <Text key={i} variant="small" tone="muted">
                {t("skipped.line", {
                  name: x.name,
                  reason: t.has(`skipped.reasons.${x.reason}`)
                    ? t(`skipped.reasons.${x.reason}`)
                    : x.reason,
                })}
              </Text>
            ))}
          </Stack>
        )}
      </Stack>
    </Dialog>
  );
}

/**
 * One marketplace source (spec §5.5.3). The official source and a config-managed one are
 * read-only (no Edit / Delete). The card's switch is enable / disable; Refresh now is the primary.
 */
function SourceCard({
  source,
  offline,
  onEdit,
}: {
  source: Marketplace;
  offline: boolean;
  onEdit(): void;
}) {
  const t = useTranslations("catalog.admin.marketplaces");
  const timeZone = useTimeZone();
  const toast = useToast();
  const qc = useQueryClient();
  const errorMessage = useErrorMessage();
  const problem = useProblem();
  const [confirm, setConfirm] = useState(false);
  const [details, setDetails] = useState(false);
  const builtin = source.builtin;
  // Set by the deployment config: only the switch and the refresh work
  const locked = builtin || source.managed === "config";
  const title = builtin ? t("official") : source.name;
  const listKey = marketplacesQuery().queryKey;

  const update = useAppMutation({
    fn: (body: Parameters<typeof updateMarketplace>[1]) => updateMarketplace(source.id, body),
    invalidates: () => [listKey, ...sourceChangeKeys()],
  });
  const refresh = useAppMutation({
    fn: () => refreshMarketplace(source.id),
    invalidates: () => [listKey, ...sourceChangeKeys()],
  });
  const remove = useAppMutation({
    fn: () => removeMarketplace(source.id),
    invalidates: () => [listKey, ...sourceChangeKeys()],
  });

  const fail = (e: unknown) => {
    const p = problem(e);
    toast.error([p.message, ...p.extra].join(" "));
    // A failed refresh also recorded its status: read the list again
    void qc.invalidateQueries({ queryKey: listKey });
  };
  const toggle = async () => {
    try {
      await update.mutateAsync({ enabled: !source.enabled });
      toast.success(t("saved", { name: title }));
    } catch (e) {
      fail(e);
    }
  };
  const doRefresh = async () => {
    try {
      await refresh.mutateAsync(undefined);
      toast.success(t("refreshed", { name: title }));
    } catch (e) {
      fail(e);
    }
  };

  const skipped = source.skipped ?? [];
  const raw = source.lastStatus === "error" ? (source.lastError ?? "") : "";
  const errorSentence =
    source.lastStatus === "error" ? t(`statusValue.errors.${marketplaceErrorKind(raw)}`) : null;
  let note: string | null = null;
  if (builtin) note = offline ? t("offline") : t("officialNote");
  // The state is a short label at the head's right; what it means (the entry count and the last
  // refresh, or the error sentence) leads the description, so the name keeps the head's width.
  // The raw text and the skipped lines are in the Details dialog.
  const summary = sourceSummary(source, errorSentence, timeZone, t);
  const description = [summary, note, source.managed === "config" ? t("managed") : null]
    .filter((x): x is string => x !== null)
    .join(" ");

  const state = sourceState(source, t);
  const mirrors = source.mirrors;
  let tokenNote: string | null = null;
  if (source.managed === "config") {
    tokenNote = t(source.hasToken ? "managedTokenSet" : "managedTokenUnset");
  }
  const hasDetails =
    errorSentence !== null || skipped.length > 0 || mirrors.length > 0 || tokenNote !== null;
  const menu: MenuItem[] = [];
  if (hasDetails) menu.push({ label: t("details"), onSelect: () => setDetails(true) });
  if (!locked) {
    menu.push(
      { label: t("edit"), onSelect: onEdit },
      { label: t("remove"), danger: true, onSelect: () => setConfirm(true) },
    );
  }

  return (
    <>
      <ObjectCard
        avatar={{ icon: "store" }}
        title={title}
        {...(description !== "" ? { description } : {})}
        meta={sourceMeta(source, skipped.length, t)}
        state={state}
        toggle={{
          label: t("enabledLabel", { name: title }),
          checked: source.enabled,
          disabled: source.disabledByConfig,
          loading: update.isPending,
          onChange: () => void toggle(),
        }}
        {...(source.enabled
          ? {
              primary: {
                label: t("refresh"),
                onSelect: () => void doRefresh(),
                loading: refresh.isPending,
              },
            }
          : {})}
        {...(menu.length > 0 ? { menu } : {})}
      />
      <SourceDetailsDialog
        open={details}
        onOpenChange={setDetails}
        title={title}
        mirrors={mirrors}
        tokenNote={tokenNote}
        errorSentence={errorSentence}
        raw={raw}
        skipped={skipped}
        t={t}
      />
      {!locked && (
        <DangerConfirm
          open={confirm}
          onOpenChange={setConfirm}
          title={t("removeConfirm.title", { name: source.name })}
          description={t("removeConfirm.hint")}
          confirmName={source.name}
          confirmLabel={t("removeConfirm.confirm")}
          onConfirm={async () => {
            await remove.mutateAsync(undefined).catch((e: unknown) => {
              throw new Error(errorMessage(e));
            });
            toast.success(t("removed", { name: source.name }));
            setConfirm(false);
          }}
        />
      )}
    </>
  );
}
