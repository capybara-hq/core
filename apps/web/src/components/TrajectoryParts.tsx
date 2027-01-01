"use client";

import {
  Card,
  DateTime,
  formatSpanDuration,
  IoBlock,
  KeyValue,
  type MetricProps,
  Stack,
  Subsection,
  Text,
} from "@capybara-hq/design";
import { useLocale, useTranslations } from "next-intl";
import { type ReactNode, useState } from "react";
import { Link } from "../i18n/navigation";
import { useHashItem } from "../lib/hash-item";
import type { PersonRef } from "../lib/people";
import { toolLabelOfKey, toolLabelText } from "../lib/tool-label";
import {
  inputTotal,
  type ModelUsage,
  type SpanLabels,
  type SpanSource,
  type TrajectoryHookDenial,
  type TrajectoryModelCall,
  type TrajectoryRun,
  type TrajectoryToolCall,
} from "../lib/trajectories";
import {
  formatUsageCosts,
  formatUsageCoverage,
  sumUsageCosts,
  type UsageCost,
} from "../lib/usage-cost";
import { Person } from "./Person";

/**
 * 轨迹查看器的共用部件（运行记录页 `/trajectories/[conversationId]` 与评测用例的快照轨迹
 * `/evals/[setId]/cases/[caseId]` 共用）：瀑布 span 名称、页头指标、选中 span 的详情。
 */

export const grouped = new Intl.NumberFormat("en-US");

/**
 * 估算成本：按界面语言的货币格式（`Intl.NumberFormat` 的 currency 样式，最多 6 位小数，如 `$0.0064`）；
 * 没有价格为 `—`（C2）。币种不是合法的 ISO 4217 代码时退回 `0.0064 XYZ`。
 */
export function formatCost(cost: number | null, currency: string, locale: string): string {
  if (cost === null) return "—";
  try {
    return new Intl.NumberFormat(locale, {
      style: "currency",
      currency,
      maximumFractionDigits: 6,
    }).format(cost);
  } catch {
    return `${new Intl.NumberFormat(locale, { maximumFractionDigits: 6 }).format(cost)} ${currency}`;
  }
}

/** 按当前界面语言格式化成本（见 {@link formatCost}）。 */
export function useFormatCost(): (cost: number | null, currency: string) => string {
  const locale = useLocale();
  return (cost, currency) => formatCost(cost, currency, locale);
}

export const usageTotal = (u: ModelUsage) => inputTotal(u) + u.outputTokens;

/** 瀑布 span 名称（按界面语言）。 */
export function useSpanLabels(): SpanLabels {
  const t = useTranslations("trajectories.detail.spans");
  return {
    run: (version) => t("run", { version }),
    step: (n) => t("step", { n }),
    approval: t("approval"),
    question: t("question"),
  };
}

function useRecordedCost(): (cost: UsageCost | null) => string {
  const locale = useLocale();
  const t = useTranslations("trajectories.detail.metrics");
  return (cost) => {
    if (cost === null) return "—";
    const amount = formatUsageCosts(cost.amounts, locale);
    const coverage = formatUsageCoverage(cost, (key, count) => t(key, { count }));
    return coverage
      ? t("costWithCoverage", { amount: amount || t("unknownCost"), coverage })
      : amount || "0";
  };
}

/** Only opened spans create history entries. Browsing or closing keeps the active row. */
export function useTrajectorySpan(sources: ReadonlyMap<string, SpanSource>) {
  const hash = useHashItem("span");
  const id = hash.id !== null && sources.has(hash.id) ? hash.id : null;
  const [cursor, navigate] = useState<string | null>(null);
  const close = () => {
    // A deep link can open a span before the user has moved through the tree.
    if (id !== null) navigate(id);
    hash.close();
  };
  const open = (next: string) => {
    // Browser Back bypasses close, including after a wide trace becomes compact.
    navigate(next);
    hash.open(next);
  };
  return { open, isOpen: id !== null, close, navigate, selected: id ?? cursor };
}

/** Header metrics cover the loaded runs. */
export function useTrajectoryMetrics(runs: TrajectoryRun[]): MetricProps[] {
  const t = useTranslations("trajectories.detail.metrics");
  const recordedCost = useRecordedCost();
  const tokens = runs.reduce((n, r) => n + usageTotal(r.totals.usage), 0);
  const cost = sumUsageCosts(runs.map((run) => run.totals.cost));
  const unpriced =
    cost.unpricedTokens > 0 &&
    cost.historicalUnknownTokens === 0 &&
    Object.keys(cost.amounts).length === 0;
  const price = unpriced ? (
    <Stack gap={4}>
      {t("unknownCost")}
      <Text variant="small" tone="muted">
        {t("unpricedSummary", { count: cost.unpricedTokens })}
      </Text>
    </Stack>
  ) : (
    recordedCost(runs.length === 0 ? null : cost)
  );
  const calls = runs.reduce((n, r) => n + r.totals.modelCalls + r.totals.toolCalls, 0);
  const durations = runs.flatMap((r) =>
    r.totals.durationMs === null ? [] : [r.totals.durationMs],
  );
  return [
    { label: t("tokens"), value: grouped.format(tokens) },
    { label: t("cost"), value: price },
    { label: t("calls"), value: grouped.format(calls) },
    {
      label: t("duration"),
      value: formatSpanDuration(
        durations.length === 0 ? null : durations.reduce((a, b) => a + b, 0),
      ),
    },
  ];
}

/** 选中 span 的详情。 */
export function SpanDetail({
  source,
  people,
}: {
  source: SpanSource;
  /** Account id -> person (the response's `people`): who started, decided or answered. */
  people?: Readonly<Record<string, PersonRef>>;
}) {
  switch (source.kind) {
    case "run":
      return <RunDetail run={source.run} people={people ?? {}} />;
    case "step":
      return <StepDetail step={source.step} />;
    case "model":
      return <ModelDetail call={source.call} />;
    default:
      // 工具调用与它的审批 / 提问等待：都显示该工具调用（含审批链与提问）
      return <ToolDetail call={source.call} people={people ?? {}} />;
  }
}

/**
 * 运行结束的原因（`end.detail`）：结束 / 中止原因走 `trajectories.endDetail.*`，失败码走 `errors.*`，都没有时显示原始码。
 */
function useEndDetail(): (detail: string) => string {
  const td = useTranslations("trajectories.endDetail");
  const te = useTranslations("errors");
  return (detail) => {
    if (td.has(detail)) return td(detail);
    if (te.has(detail)) return te(detail);
    return detail;
  };
}

function RunDetail({
  run,
  people,
}: {
  run: TrajectoryRun;
  people: Readonly<Record<string, PersonRef>>;
}) {
  const t = useTranslations("trajectories.detail.run");
  const recordedCost = useRecordedCost();
  const endDetail = useEndDetail();
  const rows: { k: ReactNode; v: ReactNode }[] = [
    { k: t("version"), v: `v${run.agentVersion}` },
    {
      k: t("trigger"),
      v: <Person person={people[run.triggerAccountId] ?? null} size={16} />,
    },
    { k: t("started"), v: <DateTime value={run.startedAt} /> },
    { k: t("ended"), v: run.endedAt === null ? t("running") : <DateTime value={run.endedAt} /> },
    {
      k: t("result"),
      v:
        run.end === null
          ? t("running")
          : `${t(`end.${run.end.kind}`)} · ${endDetail(run.end.detail)}`,
    },
    { k: t("tokens"), v: grouped.format(usageTotal(run.totals.usage)) },
    ...(run.totals.usage.outputImages === undefined
      ? []
      : [{ k: t("images"), v: grouped.format(run.totals.usage.outputImages) }]),
    { k: t("cost"), v: recordedCost(run.totals.cost) },
    {
      k: t("calls"),
      v: t("callsValue", { model: run.totals.modelCalls, tool: run.totals.toolCalls }),
    },
    { k: t("duration"), v: formatSpanDuration(run.totals.durationMs) },
  ];
  return (
    <Card title={t("title", { id: run.runId })}>
      <KeyValue wrap keyWidth="11ch" rows={rows} />
    </Card>
  );
}

/** Rows describing a policy hook denial (shared by step and tool details). */
function useHookRows() {
  const t = useTranslations("trajectories.detail.hook");
  // `grouped`: the rows sit under a heading that already says 被策略 hook 拦截, so the extension
  // is keyed by its own name
  return (
    d: TrajectoryHookDenial & { attempt?: number },
    grouped = false,
  ): { k: ReactNode; v: ReactNode }[] => [
    { k: grouped ? t("plugin") : t("title"), v: <Text tone="fail">{d.plugin}</Text> },
    { k: t("cause"), v: t(`causes.${d.cause}`) },
    { k: t("reason"), v: d.reason },
    ...(d.attempt !== undefined ? [{ k: t("attempt"), v: String(d.attempt) }] : []),
  ];
}

function StepDetail({ step }: { step: TrajectoryRun["steps"][number] }) {
  const t = useTranslations("trajectories.detail.step");
  const hookRows = useHookRows();
  const rows: { k: ReactNode; v: ReactNode }[] = [
    { k: t("stopReason"), v: step.stopReason ?? "—" },
    ...(step.modelHookDenied !== undefined ? hookRows(step.modelHookDenied) : []),
  ];
  return (
    <Card title={t("title", { n: step.step })}>
      <Stack gap={12}>
        <KeyValue wrap keyWidth="11ch" rows={rows} />
        <Stack gap={4}>
          <Text variant="small" tone="muted">
            {t("text")}
          </Text>
          {step.text === "" ? (
            <Text tone="muted">{t("noText")}</Text>
          ) : (
            <Text pre>{step.text}</Text>
          )}
        </Stack>
      </Stack>
    </Card>
  );
}

function ModelDetail({ call }: { call: TrajectoryModelCall }) {
  const t = useTranslations("trajectories.detail.model");
  const recordedCost = useRecordedCost();
  const params = Object.entries(call.request.params);
  const tools = call.request.tools.map((x) => x.key);
  const u = call.usage;
  const rows: { k: ReactNode; v: ReactNode }[] = [
    { k: t("provider"), v: call.provider },
    { k: t("model"), v: call.model },
    { k: t("attempt"), v: t("attemptValue", { n: call.attempt + 1 }) },
    { k: t("fallback"), v: call.fallback ? t("fallbackYes") : t("fallbackNo") },
    { k: t("outcome"), v: t(`outcomes.${call.outcome}`) },
    {
      k: t("tokens"),
      v:
        u === null
          ? "—"
          : t("tokensValue", {
              input: grouped.format(u.inputTokens),
              output: grouped.format(u.outputTokens),
              cacheRead: grouped.format(u.cacheReadTokens),
              cacheWrite: grouped.format(u.cacheWriteTokens),
            }),
    },
    ...(u?.outputImages === undefined
      ? []
      : [{ k: t("images"), v: grouped.format(u.outputImages) }]),
    { k: t("latency"), v: formatSpanDuration(call.latencyMs) },
    { k: t("cost"), v: recordedCost(call.cost) },
    {
      k: t("params"),
      v: params.length === 0 ? "—" : params.map(([k, v]) => `${k}=${v}`).join(", "),
    },
    { k: t("tools"), v: tools.length === 0 ? "—" : tools.join(", ") },
    { k: t("started"), v: <DateTime value={call.startedAt} /> },
  ];
  return (
    <Card title={t("title", { name: `${call.provider}/${call.model}` })}>
      <KeyValue wrap keyWidth="11ch" rows={rows} />
    </Card>
  );
}

/** 任意值的展示文本：字符串原样，其余缩进 JSON。 */
export const pretty = (v: unknown) => {
  if (typeof v === "string") return v;
  try {
    return JSON.stringify(v, null, 2) ?? "";
  } catch {
    return String(v);
  }
};

/** A sub-agent's trajectory (or eval case) links to its parent conversation's trajectory. */
export function ParentTrajectoryLink({ conversationId }: { conversationId: string }) {
  const t = useTranslations("trajectories");
  return (
    <Text variant="small">
      <Link href={`/trajectories/${encodeURIComponent(conversationId)}`}>{t("parentLink")}</Link>
    </Text>
  );
}

function ToolDetail({
  call,
  people,
}: {
  call: TrajectoryToolCall;
  people: Readonly<Record<string, PersonRef>>;
}) {
  const t = useTranslations("trajectories.detail.tool");
  const th = useTranslations("trajectories.detail.hook");
  const ts = useTranslations("subagents");
  const tc = useTranslations("chat");
  const hookRows = useHookRows();
  const rows: { k: ReactNode; v: ReactNode }[] = [
    // the raw key stays as secondary text under the label
    { k: t("key"), v: call.toolKey },
    { k: t("duration"), v: formatSpanDuration(call.durationMs) },
    {
      k: t("started"),
      v: call.startedAt === null ? t("notStarted") : <DateTime value={call.startedAt} />,
    },
  ];
  if (call.result?.isError) rows.push({ k: t("result"), v: <Text tone="fail">{t("error")}</Text> });
  const sub = call.subagent;
  const ap = call.approval;
  const q = call.question;
  // The call's facts, then one titled group per kind it has (hook denial, sub-agent, approval,
  // question), each only when there is something in it
  return (
    <Card title={t("title", { name: toolLabelText(toolLabelOfKey(call.toolKey)) })}>
      <Stack gap={12}>
        <IoBlock label="IN" text={pretty(call.input)} />
        <IoBlock label="OUT" text={call.result === null ? t("noResult") : call.result.content} />
        <KeyValue wrap keyWidth="11ch" rows={rows} />
        {call.hookDenied !== undefined && (
          <Subsection title={th("title")}>
            <KeyValue wrap keyWidth="11ch" rows={hookRows(call.hookDenied, true)} />
          </Subsection>
        )}
        {sub !== undefined && (
          <Subsection title={t("subagent")}>
            <KeyValue
              wrap
              keyWidth="11ch"
              rows={[
                {
                  k: t("subagentTrajectory"),
                  v: (
                    <Link href={`/trajectories/${encodeURIComponent(sub.subagentId)}`}>
                      {`${sub.agentType} · ${sub.subagentId}`}
                    </Link>
                  ),
                },
                {
                  k: ts("status.label"),
                  v: sub.status === "running" ? tc("running") : ts(`status.${sub.status}`),
                },
              ]}
            />
          </Subsection>
        )}
        {ap !== null && (
          <Subsection title={t("approval")}>
            <KeyValue
              wrap
              keyWidth="11ch"
              rows={[
                { k: t("approvalRequested"), v: <DateTime value={ap.requestedAt} /> },
                { k: t("decision"), v: t(`decisions.${ap.decision ?? "pending"}`) },
                ...(ap.scope !== undefined ? [{ k: t("scope"), v: t(`scopes.${ap.scope}`) }] : []),
                ...(ap.byAccountId !== null
                  ? [
                      {
                        k: t("by"),
                        v: <Person person={people[ap.byAccountId] ?? null} size={16} />,
                      },
                    ]
                  : []),
                ...(ap.decidedAt !== null
                  ? [{ k: t("decidedAt"), v: <DateTime value={ap.decidedAt} /> }]
                  : []),
              ]}
            />
          </Subsection>
        )}
        {q !== null && (
          <Subsection title={t("question")}>
            <KeyValue
              wrap
              keyWidth="11ch"
              rows={[
                { k: t("asked"), v: <DateTime value={q.askedAt} /> },
                { k: t("questionOutcome"), v: t(`questionOutcomes.${q.outcome ?? "pending"}`) },
                // the message that skipped it, by its seq (the trajectory lists no messages)
                ...(q.skippedBySeq !== undefined
                  ? [{ k: t("skippedBy"), v: `#${q.skippedBySeq}` }]
                  : []),
                ...(q.byAccountId !== null
                  ? [{ k: t("by"), v: <Person person={people[q.byAccountId] ?? null} size={16} /> }]
                  : []),
              ]}
            />
          </Subsection>
        )}
      </Stack>
    </Card>
  );
}
