"use client";

import { Card, CodeBlock, KeyValue, Stack, Subsection, Text } from "@capybara-hq/design";
import { useTranslations } from "next-intl";
import { grouped, useFormatCost } from "../../../../../components/TrajectoryParts";
import { type EvalRun, formatRate } from "../../../../../lib/evals";

export function SummaryTab({ run }: { run: EvalRun }) {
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
