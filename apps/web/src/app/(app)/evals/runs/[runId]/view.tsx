"use client";

import {
  type Column,
  DataTable,
  DetailPage,
  formatDateTime,
  type MetricProps,
  Stack,
  StatusMark,
  Text,
  useTimeZone,
  useToast,
} from "@capybara-hq/design";
import { type Query, useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { type ReactNode, useCallback, useMemo, useState } from "react";
import { ErrorFrame } from "../../../../../components/ErrorFrame";
import { NoAccess } from "../../../../../components/NoAccess";
import { usePagePath, usePathWord } from "../../../../../components/shell/path";
import { grouped } from "../../../../../components/TrajectoryParts";
import type { ApiClientError } from "../../../../../lib/api";
import {
  cancelEvalRun,
  type EvalResult,
  type EvalResultRow,
  type EvalRun,
  evalResultMark,
  evalRunMark,
  formatRate,
  rowOf,
  runActive,
} from "../../../../../lib/evals";
import type { NoFilters, Page, PagedArgs, PagedUrl } from "../../../../../lib/paged-url";
import { retryOnMountOf } from "../../../../../lib/query/client";
import {
  type EvalRunState,
  evalResultsQuery,
  evalRunPollMs,
  evalRunQuery,
  evalSetQuery,
} from "../../../../../lib/query/evals";
import { keys } from "../../../../../lib/query/keys";
import { useAppMutation } from "../../../../../lib/query/mutation";
import { usePageQuery } from "../../../../../lib/query/page-query";
import { type PagedQuery, usePagedQuery } from "../../../../../lib/query/paged";
import { useWorkspace } from "../../../../../lib/query/workspace";
import { useErrorMessage } from "../../../../../lib/use-error-message";
import NotFound from "../../../not-found";
import { ResultSheet } from "./ResultSheet";
import { SummaryTab } from "./SummaryTab";

const TABS = ["results", "summary"] as const;
type Tab = (typeof TABS)[number];

/**
 * `/evals/runs/[runId]`: an eval run (DetailPage). The header is the status, progress, token use /
 * cap and the summary rates. From the query cache (the layout prefetched it on a first load): the
 * run, the address's page of results (`?page=&size=`) and the set (a section, for the case titles
 * and the path). The results are read page by page (table pagination spec §2.3, no snapshot:
 * every result exists from the run's start): Pagination from 600, the rows' end below. While
 * queued or running the page polls the run after first paint (`refetchInterval`: one read at a
 * time, 5 s after a change, doubling up to 30 s while nothing changes) and reads the results page
 * shown again at the same pace, once more when the run ends; it can be cancelled. The table reads
 * the light view (no content blocks). One centred column (no inspector). The "Results" tab
 * lists every result; opening one loads its full row in a right-side Sheet: the text diff
 * (lineDiff + CodeBlock), the tool call diff, drift reasons, the judge's reason and the human
 * label; a whole-run replay's result links to the eval conversation's trajectory. The "Summary"
 * tab is the summary and the candidate.
 */
export type EvalRunData = EvalRunState & {
  /** Case titles by case id (empty when the set could not be read: the case id shows). */
  titles: Record<string, string>;
  /** The set's name for the path line (null when it could not be read). */
  setName: string | null;
};

type EvalsT = ReturnType<typeof useTranslations<"evals">>;

/** The results table's columns (the loading table draws the same header). */
function resultColumns(
  t: EvalsT,
  title: (r: { caseId: string }) => string,
): Column<EvalResultRow>[] {
  const judgeCell = (r: EvalResultRow): ReactNode => {
    if (r.verdict !== null) {
      return (
        <Text tone={r.verdict === "pass" ? "ok" : "fail"}>{t(`run.verdict.${r.verdict}`)}</Text>
      );
    }
    if (r.judgeStatus === "done") return "—";
    return <Text tone="muted">{t(`run.judgeStatus.${r.judgeStatus}`)}</Text>;
  };
  return [
    {
      key: "case",
      compact: "title",
      header: t("run.columns.case"),
      cell: (r) => <Text truncate>{title(r)}</Text>,
    },
    {
      key: "step",
      compact: "subtitle",
      header: t("run.columns.step"),
      width: 90,
      tone: "muted",
      cell: (r) => (r.step === null ? t("run.wholeRun") : t("run.stepValue", { n: r.step })),
    },
    {
      key: "status",
      compact: "trailing",
      header: t("run.columns.status"),
      width: 110,
      cell: (r) => (
        <StatusMark status={evalResultMark(r.status)} label={t(`run.resultStatus.${r.status}`)} />
      ),
    },
    {
      key: "tools",
      compact: "meta",
      header: t("run.columns.tools"),
      width: 100,
      cell: (r) =>
        r.toolCallsMatch === null ? (
          "—"
        ) : (
          <Text tone={r.toolCallsMatch ? "ok" : "fail"}>
            {r.toolCallsMatch ? t("run.match") : t("run.mismatch")}
          </Text>
        ),
    },
    {
      key: "similarity",
      compact: "meta",
      header: t("run.columns.similarity"),
      width: 110,
      align: "right",
      cell: (r) => formatRate(r.textSimilarity),
    },
    {
      key: "judge",
      compact: "hidden",
      header: t("run.columns.judge"),
      width: 100,
      cell: judgeCell,
    },
    {
      key: "label",
      compact: "hidden",
      header: t("run.columns.label"),
      width: 100,
      cell: (r) =>
        r.label === null ? (
          "—"
        ) : (
          <Text tone={r.label === "pass" ? "ok" : "fail"}>{t(`run.verdict.${r.label}`)}</Text>
        ),
    },
  ];
}

function renderRunNotice(
  run: EvalRun,
  active: boolean,
  t: EvalsT,
  reason: (code: string) => string,
): ReactNode {
  if (run.status === "capped") {
    return (
      <Text tone="warn">
        {t("run.capped", {
          used: grouped.format(run.tokensUsed),
          cap: grouped.format(run.tokenCap),
        })}
      </Text>
    );
  }
  if (run.status === "failed") {
    return (
      <Text tone="fail">{t("run.failed", { reason: reason(run.error?.code ?? "unknown") })}</Text>
    );
  }
  if (run.status === "cancelled") {
    return <Text tone="muted">{t("run.cancelledNotice")}</Text>;
  }
  if (active) {
    return <Text tone="muted">{t("run.polling")}</Text>;
  }
  return null;
}

export default function EvalRunPageView({
  runId,
  initial,
}: {
  runId: string;
  initial: PagedUrl<NoFilters>;
}) {
  const ws = useWorkspace({ min: "admin" });
  if (ws.kind === "pending" || ws.kind === "noOrg") return null;
  if (ws.kind === "noAccess") return <NoAccess need={ws.need} />;
  return <EvalRunInOrg orgId={ws.orgId} runId={runId} initial={initial} />;
}

/** How often the run is polled: by its cached state (none once it ended). */
const pollInterval = (q: Query<EvalRunState, ApiClientError>) => evalRunPollMs(q.state.data);

function EvalRunInOrg({
  orgId,
  runId,
  initial,
}: {
  orgId: string;
  runId: string;
  initial: PagedUrl<NoFilters>;
}) {
  const scope = usePagePath("org");
  const pw = usePathWord("org");
  const t = useTranslations("evals");
  const qc = useQueryClient();
  // A read on top of the cached run is a poll (see `evalRunQuery`).
  const runQ = evalRunQuery(orgId, runId, qc);
  const read = usePageQuery({ ...runQ, refetchInterval: pollInterval });
  const state = read.kind === "ready" ? read.data : undefined;
  // Each poll of the run reads the results page shown again (`evalRunQuery`), the last one too.
  const results = usePagedQuery(
    (args: PagedArgs<NoFilters>) => evalResultsQuery(orgId, runId, args),
    initial,
  );
  const setId = state?.run.setId;
  const setQ = evalSetQuery(orgId, setId ?? "");
  const set = useQuery({
    ...setQ,
    enabled: setId !== undefined,
    retryOnMount: retryOnMountOf(setQ.queryKey),
  }).data;
  const [tab, setTab] = useState<Tab>("results");
  /** Reads the run and the results page shown again (a poll now). */
  const refresh = useCallback(
    () => void qc.invalidateQueries({ queryKey: runQ.queryKey }),
    [qc, runQ.queryKey],
  );
  if (read.kind === "notFound" || results.state === "notFound") return <NotFound />;
  if (read.kind === "error") return <ErrorFrame reset={read.retry} />;
  if (results.state === "error") return <ErrorFrame reset={results.retry} />;
  const tabs = {
    label: t("run.tabsLabel"),
    items: TABS.map((x) => ({ id: x, label: t(`run.tabs.${x}`) })),
    value: tab,
    onChange: (x: string) => setTab(x as Tab),
  };
  if (read.kind === "loading" || results.state === "loading") {
    return (
      <DetailPage
        header={{ path: [...scope, pw("evals", "/evals")], title: "" }}
        tabs={tabs}
        // The five header metrics, then the results tab: its table (no facts block: what the page
        // knows about the run is in the head)
        loading={{
          stats: 5,
          content: [
            {
              kind: "table",
              label: t("run.resultsLabel"),
              columns: resultColumns(t, () => "") as Column<never>[],
            },
          ],
        }}
      />
    );
  }
  const data: EvalRunData = {
    ...read.data,
    titles: Object.fromEntries((set?.cases ?? []).map((c) => [c.id, c.title])),
    setName: set?.name ?? null,
  };
  return (
    <EvalRunView
      orgId={orgId}
      data={data}
      results={results}
      tab={tab}
      onTab={setTab}
      onRefresh={refresh}
    />
  );
}

function EvalRunView({
  orgId,
  data,
  results,
  tab,
  onTab,
  onRefresh,
}: {
  orgId: string;
  data: EvalRunData;
  results: PagedQuery<EvalResultRow, NoFilters>;
  tab: Tab;
  onTab(tab: Tab): void;
  onRefresh(): void;
}) {
  const timeZone = useTimeZone();
  const scope = usePagePath("org");
  const pw = usePathWord("org");
  const t = useTranslations("evals");
  const te = useTranslations("errors");
  const toast = useToast();
  const errorMessage = useErrorMessage();
  const { run, titles } = data;
  const rows = results.rows;
  const qc = useQueryClient();
  const runKey = keys.org(orgId).evalRun(run.id);
  const [selected, setSelected] = useState<string | null>(null);
  const [cancelling, setCancelling] = useState(false);
  const active = runActive(run.status);
  const titleMap = useMemo(() => new Map(Object.entries(titles)), [titles]);
  const title = (r: { caseId: string }) => titleMap.get(r.caseId) ?? r.caseId;
  const current = rows.find((r) => r.id === selected);
  const s = run.summary;

  // The run (read again: a poll) and the set's runs change.
  const cancelRun = useAppMutation({
    fn: () => cancelEvalRun(orgId, run.id),
    invalidates: () => [runKey, keys.org(orgId).evalRuns(run.setId)],
  });
  const cancel = async () => {
    // Header button has no loading state: ignore repeated clicks while in flight.
    if (cancelling) return;
    setCancelling(true);
    try {
      await cancelRun.mutateAsync(undefined);
      toast.success(t("run.cancelled"));
    } catch (e) {
      toast.error(errorMessage(e));
    } finally {
      setCancelling(false);
    }
  };

  /**
   * After a label is written: the row is updated in place in every cached results page (keeping
   * its `updatedAt`; the next read brings the new one), then the run is read again (its summary).
   */
  const labeled = useCallback(
    (r: EvalResult) => {
      qc.setQueriesData<Page<EvalResultRow>>(
        { queryKey: keys.org(orgId).evalResultsAll(run.id) },
        (prev) =>
          prev === undefined
            ? prev
            : {
                ...prev,
                items: prev.items.map((x) => (x.id === r.id ? rowOf(r, x.updatedAt) : x)),
              },
      );
      onRefresh();
    },
    [qc, orgId, run.id, onRefresh],
  );

  const metrics: MetricProps[] = [
    {
      label: t("run.metrics.progress"),
      value: t("run.progressValue", { done: run.casesDone, total: run.casesTotal }),
    },
    {
      label: t("run.metrics.tokens"),
      value: t("run.tokensValue", {
        used: grouped.format(run.tokensUsed),
        cap: grouped.format(run.tokenCap),
      }),
    },
    { label: t("run.metrics.toolMatch"), value: formatRate(s?.toolCallsMatchRate) },
    { label: t("run.metrics.judgePass"), value: formatRate(s?.judgePassRate) },
    { label: t("run.metrics.humanPass"), value: formatRate(s?.humanPassRate) },
  ];

  const reason = (code: string) => (te.has(code) ? te(code) : code);
  const notice = renderRunNotice(run, active, t, reason);
  const columns = resultColumns(t, title);

  return (
    <>
      <DetailPage
        header={{
          path: [
            ...scope,
            pw("evals", "/evals"),
            { label: data.setName ?? run.setId, href: `/evals/${encodeURIComponent(run.setId)}` },
            { label: formatDateTime(run.createdAt, "full", timeZone) },
          ],
          title: t("run.title", { time: formatDateTime(run.createdAt, "full", timeZone) }),
          status: (
            <StatusMark status={evalRunMark(run.status)} label={t(`runStatus.${run.status}`)} />
          ),
          metrics,
          ...(active && {
            actions: [
              { label: t("run.cancel"), variant: "default", onSelect: () => void cancel() },
            ],
          }),
        }}
        tabs={{
          label: t("run.tabsLabel"),
          items: TABS.map((x) => ({
            id: x,
            label: t(`run.tabs.${x}`),
            ...(x === "results" && { count: results.answer?.total ?? rows.length }),
          })),
          value: tab,
          onChange: (x) => onTab(x as Tab),
        }}
      >
        <Stack gap={12}>
          {notice}
          {tab === "results" ? (
            <DataTable<EvalResultRow>
              label={t("run.resultsLabel")}
              columns={columns}
              rows={rows}
              rowKey={(r) => r.id}
              rowLabel={(r) => title(r)}
              state="ready"
              empty={{ title: t("run.resultsEmpty") }}
              {...(current && { activeKey: current.id })}
              onOpen={(r) => setSelected(r.id)}
              paging={results.paging}
            />
          ) : (
            <SummaryTab run={run} />
          )}
        </Stack>
      </DetailPage>
      {/* An open result is a right-side Sheet over the one column (spec §5.2: no inspector); a
        click on another row shows that one in place. */}
      <ResultSheet
        orgId={orgId}
        runId={run.id}
        mode={run.mode}
        row={current}
        title={current !== undefined ? title(current) : ""}
        onClose={() => setSelected(null)}
        onLabeled={labeled}
      />
    </>
  );
}
