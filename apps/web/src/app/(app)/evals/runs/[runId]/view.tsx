"use client";

import {
  Button,
  Card,
  CodeBlock,
  type Column,
  DataTable,
  DetailPage,
  Field,
  formatDateTime,
  Input,
  KeyValue,
  type MetricProps,
  Sheet,
  Skeleton,
  Stack,
  StatusMark,
  Subsection,
  Text,
  useTimeZone,
  useToast,
} from "@capybara-hq/design";
import { keepPreviousData, type Query, useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { type ReactNode, useCallback, useState } from "react";
import { ErrorFrame } from "../../../../../components/ErrorFrame";
import { FormError } from "../../../../../components/form-error";
import { NoAccess } from "../../../../../components/NoAccess";
import { usePagePath, usePathWord } from "../../../../../components/shell/path";
import { grouped, useFormatCost } from "../../../../../components/TrajectoryParts";
import { Link } from "../../../../../i18n/navigation";
import { ApiClientError } from "../../../../../lib/api";
import { lineDiff } from "../../../../../lib/diff";
import {
  cancelEvalRun,
  type EvalLabel,
  type EvalResult,
  type EvalResultRow,
  type EvalRun,
  evalResultMark,
  evalRunMark,
  formatRate,
  labelEvalResult,
  mergeResultRows,
  rowOf,
  runActive,
  sideOf,
  type ToolCallDiffEntry,
} from "../../../../../lib/evals";
import { type BudgetFailure, isBudgetError } from "../../../../../lib/model-budgets";
import { retryOnMountOf } from "../../../../../lib/query/client";
import {
  type EvalRunState,
  evalResultPageQuery,
  evalResultQuery,
  evalRunPollMs,
  evalRunQuery,
  evalSetQuery,
} from "../../../../../lib/query/evals";
import { keys } from "../../../../../lib/query/keys";
import { useAppMutation } from "../../../../../lib/query/mutation";
import { usePageQuery } from "../../../../../lib/query/page-query";
import { useWorkspace } from "../../../../../lib/query/workspace";
import { useErrorMessage } from "../../../../../lib/use-error-message";
import NotFound from "../../../not-found";

const TABS = ["results", "summary"] as const;
type Tab = (typeof TABS)[number];

/**
 * `/evals/runs/[runId]`: an eval run (DetailPage). The header is the status, progress, token use /
 * cap and the summary rates. From the query cache (the layout prefetched it on a first load): the
 * run with the first page of results, and the set (a section, for the case titles and the path).
 * Further pages load in the browser ("Load more"). While queued or running the page polls the run
 * and the results after first paint (`refetchInterval`: one read at a time, 5 s after a change,
 * doubling up to 30 s while nothing changes), and it can be cancelled. The table reads the light
 * view (no content blocks); the polling reads only rows changed since the last read
 * (`updatedSince`) and merges them by id. One centred column (no inspector). The "Results" tab
 * lists every result; opening one loads its full row in a right-side Sheet: the text diff (lineDiff + CodeBlock), the tool call diff, drift
 * reasons, the judge's reason and the human label; a whole-run replay's result links to the eval
 * conversation's trajectory. The "Summary" tab is the summary and the candidate.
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

export default function EvalRunPageView({ runId }: { runId: string }) {
  const ws = useWorkspace({ min: "admin" });
  if (ws.kind === "pending" || ws.kind === "noOrg") return null;
  if (ws.kind === "noAccess") return <NoAccess need={ws.need} />;
  return <EvalRunInOrg orgId={ws.orgId} runId={runId} />;
}

/** How often the run is polled: by its cached state (none once it ended). */
const pollInterval = (q: Query<EvalRunState, ApiClientError>) => evalRunPollMs(q.state.data);

function EvalRunInOrg({ orgId, runId }: { orgId: string; runId: string }) {
  const scope = usePagePath("org");
  const pw = usePathWord("org");
  const t = useTranslations("evals");
  const qc = useQueryClient();
  // A read on top of the cached rows is a poll (see `evalRunQuery`).
  const runQ = evalRunQuery(orgId, runId, qc);
  const read = usePageQuery({ ...runQ, refetchInterval: pollInterval });
  const setId = read.kind === "ready" ? read.data.run.setId : undefined;
  const setQ = evalSetQuery(orgId, setId ?? "");
  const set = useQuery({
    ...setQ,
    enabled: setId !== undefined,
    retryOnMount: retryOnMountOf(setQ.queryKey),
  }).data;
  const [tab, setTab] = useState<Tab>("results");
  /** Reads the run and the changed result rows again (a poll now). */
  const refresh = useCallback(
    () => void qc.invalidateQueries({ queryKey: runQ.queryKey }),
    [qc, runQ.queryKey],
  );
  /** The next page of results after the loaded ones (merged by id: polled rows may be in it). */
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadMoreError, setLoadMoreError] = useState<string | null>(null);
  const errorMessage = useErrorMessage();
  const loadMore = async () => {
    const after = qc.getQueryData<EvalRunState>(runQ.queryKey)?.next;
    if (after == null) return;
    setLoadingMore(true);
    setLoadMoreError(null);
    try {
      const page = await qc.fetchQuery(evalResultPageQuery(orgId, runId, after));
      qc.setQueryData<EvalRunState>(runQ.queryKey, (prev) =>
        prev === undefined
          ? prev
          : { ...prev, rows: mergeResultRows(prev.rows, page.rows), next: page.next },
      );
    } catch (e) {
      // The rows stay as they were; the list's end shows the error and a retry.
      setLoadMoreError(errorMessage(e));
    } finally {
      setLoadingMore(false);
    }
  };
  if (read.kind === "notFound") return <NotFound />;
  if (read.kind === "error") return <ErrorFrame reset={read.retry} />;
  const tabs = {
    label: t("run.tabsLabel"),
    items: TABS.map((x) => ({ id: x, label: t(`run.tabs.${x}`) })),
    value: tab,
    onChange: (x: string) => setTab(x as Tab),
  };
  if (read.kind === "loading") {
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
      tab={tab}
      onTab={setTab}
      onRefresh={refresh}
      loadingMore={loadingMore}
      loadMoreError={loadMoreError}
      onLoadMore={() => void loadMore()}
    />
  );
}

function EvalRunView({
  orgId,
  data,
  tab,
  onTab,
  onRefresh,
  loadingMore,
  loadMoreError,
  onLoadMore,
}: {
  orgId: string;
  data: EvalRunData;
  tab: Tab;
  onTab(tab: Tab): void;
  onRefresh(): void;
  loadingMore: boolean;
  loadMoreError: string | null;
  onLoadMore(): void;
}) {
  const timeZone = useTimeZone();
  const scope = usePagePath("org");
  const pw = usePathWord("org");
  const t = useTranslations("evals");
  const te = useTranslations("errors");
  const toast = useToast();
  const errorMessage = useErrorMessage();
  const { run, rows, titles } = data;
  const qc = useQueryClient();
  const runKey = keys.org(orgId).evalRun(run.id);
  const [selected, setSelected] = useState<string | null>(null);
  const [cancelling, setCancelling] = useState(false);
  const active = runActive(run.status);
  const title = (r: { caseId: string }) => titles[r.caseId] ?? r.caseId;
  const current = rows.find((r) => r.id === selected);
  const s = run.summary;

  // The run (read again: a poll) and the set's runs change.
  const cancelRun = useAppMutation({
    fn: () => cancelEvalRun(orgId, run.id),
    invalidates: () => [runKey, keys.org(orgId).evalRuns(run.setId)],
  });
  const cancel = async () => {
    // 页头按钮没有加载态：请求进行中再点不重复发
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

  /** 标注写入后：就地更新表里这一行（沿用原 `updatedAt`，下一次轮询再带回新的），再重读运行（汇总随之更新）。 */
  const labeled = useCallback(
    (r: EvalResult) => {
      qc.setQueryData<EvalRunState>(runKey, (prev) =>
        prev === undefined
          ? prev
          : { ...prev, rows: prev.rows.map((x) => (x.id === r.id ? rowOf(r, x.updatedAt) : x)) },
      );
      onRefresh();
    },
    [qc, runKey, onRefresh],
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
  const notice: ReactNode =
    run.status === "capped" ? (
      <Text tone="warn">
        {t("run.capped", {
          used: grouped.format(run.tokensUsed),
          cap: grouped.format(run.tokenCap),
        })}
      </Text>
    ) : run.status === "failed" ? (
      <Text tone="fail">{t("run.failed", { reason: reason(run.error?.code ?? "unknown") })}</Text>
    ) : run.status === "cancelled" ? (
      <Text tone="muted">{t("run.cancelledNotice")}</Text>
    ) : active ? (
      <Text tone="muted">{t("run.polling")}</Text>
    ) : null;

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
            ...(x === "results" && { count: rows.length }),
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
              hasMore={data.next !== null}
              loadingMore={loadingMore}
              loadMoreError={loadMoreError}
              onLoadMore={onLoadMore}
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

function SummaryTab({ run }: { run: EvalRun }) {
  const t = useTranslations("evals");
  const formatCost = useFormatCost();
  const s = run.summary;
  const c = run.candidate;
  const e = run.estimate;
  const keep = t("run.candidate.keep");
  const params = Object.entries(c.modelParams ?? {});
  return (
    <Stack gap={16}>
      <Card title={t("run.summary.title")}>
        {s === null ? (
          <Text tone="muted">{t("run.summary.pending")}</Text>
        ) : (
          <KeyValue
            keyWidth="18ch"
            rows={[
              { k: t("run.summary.done"), v: grouped.format(s.done) },
              { k: t("run.summary.errors"), v: grouped.format(s.errors) },
              { k: t("run.summary.skipped"), v: grouped.format(s.skipped) },
              { k: t("run.summary.toolMatch"), v: formatRate(s.toolCallsMatchRate) },
              { k: t("run.summary.similarity"), v: formatRate(s.meanTextSimilarity) },
              { k: t("run.summary.judgePass"), v: formatRate(s.judgePassRate) },
              { k: t("run.summary.judgeErrors"), v: grouped.format(s.judgeErrors) },
              { k: t("run.summary.humanPass"), v: formatRate(s.humanPassRate) },
              { k: t("run.summary.labeled"), v: grouped.format(s.labeled) },
              { k: t("run.summary.drifted"), v: grouped.format(s.drifted) },
            ]}
          />
        )}
      </Card>
      <Card title={t("run.candidate.title")}>
        <KeyValue
          keyWidth="18ch"
          rows={[
            { k: t("run.candidate.mode"), v: t(`mode.${run.mode}`) },
            {
              k: t("run.candidate.version"),
              v: c.agentVersion === undefined ? keep : `v${c.agentVersion}`,
            },
            {
              k: t("run.candidate.model"),
              v: c.model === undefined ? keep : `${c.model.provider}/${c.model.model}`,
            },
            {
              k: t("run.candidate.params"),
              v: params.length === 0 ? "—" : params.map(([k, v]) => `${k}=${v}`).join(", "),
            },
            {
              k: t("run.candidate.instructions"),
              v: c.instructions === undefined ? keep : t("run.candidate.overridden"),
            },
            {
              k: t("run.candidate.judge"),
              v: run.judge ? t("wizard.summary.on") : t("wizard.summary.off"),
            },
            {
              k: t("run.candidate.estimate"),
              v: t("run.candidate.estimateValue", {
                model: grouped.format(e.modelRequests),
                judge: grouped.format(e.judgeRequests),
                tokens: grouped.format(e.estimatedTokens),
                cost: formatCost(e.estimatedCost, e.currency),
              }),
            },
            ...(e.judgeTokens !== undefined && e.judgeTokens > 0
              ? [
                  {
                    k: t("run.candidate.judgeShare"),
                    v: t("run.candidate.judgeShareValue", {
                      tokens: grouped.format(e.judgeTokens),
                      cost: formatCost(e.judgeCost ?? null, e.currency),
                    }),
                  },
                ]
              : []),
          ]}
        />
        {c.instructions !== undefined ? (
          <Subsection title={t("run.candidate.instructionsTitle")}>
            <CodeBlock text={c.instructions} />
          </Subsection>
        ) : null}
      </Card>
    </Stack>
  );
}

const compact = (v: unknown) => {
  try {
    return JSON.stringify(v) ?? "";
  } catch {
    return String(v);
  }
};

/** 工具调用差异的一行：`= name {args}`、`~ name {基线} → {候选}` 等。 */
function toolLine(e: ToolCallDiffEntry, kind: string): string {
  const b = e.baseline;
  const c = e.candidate;
  switch (e.kind) {
    case "same":
      return `= ${b?.name} ${compact(b?.input)}  (${kind})`;
    case "args_changed":
      return `~ ${b?.name} ${compact(b?.input)} → ${compact(c?.input)}  (${kind})`;
    case "name_changed":
      return `~ ${b?.name} ${compact(b?.input)} → ${c?.name} ${compact(c?.input)}  (${kind})`;
    case "added":
      return `+ ${c?.name} ${compact(c?.input)}  (${kind})`;
    default:
      return `- ${b?.name} ${compact(b?.input)}  (${kind})`;
  }
}

/**
 * The open result's Sheet (spec §6.7): the full row is read when a result opens (the results table
 * has light rows only); a newer `updatedAt` from the polling is read again, the last content kept
 * meanwhile. The body is titled regions (概要, 文本差异, 工具调用差异, 评委, 人工标注) and the labeling
 * buttons sit in the Sheet's footer.
 */
function ResultSheet({
  orgId,
  runId,
  mode,
  row,
  title,
  onClose,
  onLabeled,
}: {
  orgId: string;
  runId: string;
  mode: EvalRun["mode"];
  row: EvalResultRow | undefined;
  title: string;
  onClose(): void;
  onLabeled(r: EvalResult): void;
}) {
  const t = useTranslations("evals.run");
  const errorMessage = useErrorMessage();
  const qc = useQueryClient();
  const q = evalResultQuery(orgId, runId, row?.id ?? "", row?.updatedAt ?? "");
  const read = useQuery({ ...q, enabled: row !== undefined, placeholderData: keepPreviousData });
  // The kept content belongs to this row only (another row shows its own loading state)
  const r = read.data !== undefined && read.data.id === row?.id ? read.data : undefined;
  const [noteFor, setNoteFor] = useState<string | null>(null);
  const [note, setNote] = useState("");
  const [pending, setPending] = useState<EvalLabel | "clear" | null>(null);
  const [error, setError] = useState<string | null>(null);
  // A newly opened result starts from its own note
  if (r !== undefined && noteFor !== r.id) {
    setNoteFor(r.id);
    setNote(r.labelNote ?? "");
    setError(null);
  }
  // The answer is the labeled result: it is written into the cache (no read).
  const labelResult = useAppMutation({
    fn: (body: { id: string; label: EvalLabel | null; note?: string }) =>
      labelEvalResult(orgId, body.id, {
        label: body.label,
        ...(body.note !== undefined && { note: body.note }),
      }),
    invalidates: () => [],
  });
  const label = async (value: EvalLabel | null) => {
    if (r === undefined) return;
    setPending(value ?? "clear");
    setError(null);
    try {
      const res = await labelResult.mutateAsync({
        id: r.id,
        label: value,
        ...(value !== null && note.trim() !== "" && { note }),
      });
      if (value === null) setNote("");
      qc.setQueryData(q.queryKey, res.result);
      onLabeled(res.result);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setPending(null);
    }
  };
  return (
    <Sheet
      open={row !== undefined}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title={t("inspector.title")}
      {...(row !== undefined && { meta: title })}
      width={720}
      {...(r !== undefined && {
        footer: (
          <>
            {r.label !== null ? (
              <Button
                variant="ghost"
                loading={pending === "clear"}
                disabled={pending !== null}
                onClick={() => void label(null)}
              >
                {t("inspector.clear")}
              </Button>
            ) : null}
            <Button
              variant={r.label === "fail" ? "danger" : "default"}
              loading={pending === "fail"}
              disabled={pending !== null}
              onClick={() => void label("fail")}
            >
              {t("inspector.fail")}
            </Button>
            <Button
              variant={r.label === "pass" ? "primary" : "default"}
              loading={pending === "pass"}
              disabled={pending !== null}
              onClick={() => void label("pass")}
            >
              {t("inspector.pass")}
            </Button>
          </>
        ),
      })}
    >
      {row === undefined ? null : r !== undefined ? (
        <ResultInspector
          mode={mode}
          result={r}
          title={title}
          note={note}
          onNote={setNote}
          error={error}
        />
      ) : read.error ? (
        <FormError message={errorMessage(read.error)} />
      ) : (
        <Skeleton rows={4} />
      )}
    </Sheet>
  );
}

function ResultInspector({
  mode,
  result: r,
  title,
  note,
  onNote,
  error,
}: {
  mode: EvalRun["mode"];
  result: EvalResult;
  title: string;
  note: string;
  onNote(next: string): void;
  error: string | null;
}) {
  const t = useTranslations("evals.run");
  const td = useTranslations("evals.drift");
  const te = useTranslations("errors");
  const errorMessage = useErrorMessage();
  const reason = (code: string, failure?: { message?: string; budget?: BudgetFailure }) => {
    if (!isBudgetError(code)) return te.has(code) ? te(code) : code;
    const details = failure?.budget ? [failure.budget] : [];
    return errorMessage(new ApiClientError(0, code, failure?.message ?? "", [], details));
  };
  const base = sideOf(mode, r.baseline);
  const cand = sideOf(mode, r.candidate);
  const textDiff = lineDiff(base.text, cand.text);
  const tools = r.diff?.toolCalls ?? [];

  const j = r.judge;
  const judgeBody: ReactNode =
    j !== null && "verdict" in j ? (
      <>
        <KeyValue
          keyWidth="8ch"
          rows={[
            {
              k: t("inspector.verdict"),
              v: (
                <Text tone={j.verdict === "pass" ? "ok" : "fail"}>{t(`verdict.${j.verdict}`)}</Text>
              ),
            },
            { k: t("inspector.score"), v: String(j.score) },
          ]}
        />
        <Text variant="prose" pre>
          {j.reason}
        </Text>
      </>
    ) : j !== null ? (
      <Text variant="prose" tone="fail">
        {t("inspector.judgeError", {
          reason: j.error === "unparseable" ? t("inspector.unparseable") : reason(j.error, j),
        })}
      </Text>
    ) : (
      <Text variant="prose" tone="muted">
        {t(`judgeStatus.${r.judgeStatus}`)}
      </Text>
    );

  return (
    <Stack gap={16}>
      <Subsection title={t("inspector.summary")} variant="divided">
        <KeyValue
          keyWidth="8ch"
          rows={[
            { k: t("inspector.case"), v: title },
            {
              k: t("columns.step"),
              v: r.step === null ? t("wholeRun") : t("stepValue", { n: r.step }),
            },
            {
              k: t("inspector.status"),
              v: (
                <StatusMark
                  status={evalResultMark(r.status)}
                  label={t(`resultStatus.${r.status}`)}
                />
              ),
            },
            ...(r.drift.length > 0
              ? [
                  {
                    k: t("inspector.drift"),
                    // Drift reasons go through i18n; an unknown one shows its code
                    v: r.drift
                      .map((d) => (td.has(d) ? td(d) : d))
                      .join(t("inspector.driftSeparator")),
                  },
                ]
              : []),
            ...(r.error !== null
              ? [
                  {
                    k: t("inspector.error"),
                    v: <Text tone="fail">{reason(r.error.code, r.error)}</Text>,
                  },
                ]
              : []),
            ...(r.evalConversationId !== null
              ? [
                  {
                    k: t("inspector.trajectory"),
                    v: (
                      <Link href={`/trajectories/${encodeURIComponent(r.evalConversationId)}`}>
                        {t("inspector.evalTrajectory")}
                      </Link>
                    ),
                  },
                ]
              : []),
          ]}
        />
      </Subsection>
      {r.status === "done" ? (
        <>
          <Subsection
            title={t("inspector.textDiff")}
            description={t("inspector.textDiffHint")}
            variant="divided"
          >
            {textDiff === "" ? (
              <Text variant="prose" tone="muted">
                {t("inspector.noTextDiff")}
              </Text>
            ) : (
              <CodeBlock language={t("inspector.diffCaption")} text={textDiff} />
            )}
          </Subsection>
          <Subsection
            title={t("inspector.toolDiff")}
            variant="divided"
            {...(tools.length > 0 ? { count: tools.length } : {})}
          >
            {tools.length === 0 ? (
              <Text variant="prose" tone="muted">
                {t("inspector.noToolCalls")}
              </Text>
            ) : (
              <CodeBlock
                text={tools.map((e) => toolLine(e, t(`inspector.toolKinds.${e.kind}`))).join("\n")}
              />
            )}
          </Subsection>
          <Subsection title={t("inspector.judge")} variant="divided">
            {judgeBody}
          </Subsection>
        </>
      ) : null}
      <Subsection
        title={t("inspector.label")}
        variant="divided"
        description={
          r.label !== null
            ? t("inspector.labelCurrent", { label: t(`verdict.${r.label}`) })
            : t("inspector.labelNone")
        }
      >
        <Field label={t("inspector.note")} optional>
          <Input value={note} maxLength={2000} onChange={(e) => onNote(e.target.value)} />
        </Field>
        {error !== null ? <FormError message={error} /> : null}
      </Subsection>
    </Stack>
  );
}
