"use client";

import {
  Button,
  CodeBlock,
  Field,
  Input,
  KeyValue,
  Sheet,
  Skeleton,
  Stack,
  StatusMark,
  Subsection,
  Text,
} from "@capybara-hq/design";
import { keepPreviousData, useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { type ReactNode, useState } from "react";
import { FormError } from "../../../../../components/form-error";
import { Link } from "../../../../../i18n/navigation";
import { ApiClientError } from "../../../../../lib/api";
import { lineDiff } from "../../../../../lib/diff";
import {
  type EvalLabel,
  type EvalResult,
  type EvalResultRow,
  type EvalRun,
  evalResultMark,
  labelEvalResult,
  sideOf,
  type ToolCallDiffEntry,
} from "../../../../../lib/evals";
import { type BudgetFailure, isBudgetError } from "../../../../../lib/model-budgets";
import { evalResultQuery } from "../../../../../lib/query/evals";
import { useAppMutation } from "../../../../../lib/query/mutation";
import { useErrorMessage } from "../../../../../lib/use-error-message";

const compact = (v: unknown) => {
  try {
    return JSON.stringify(v) ?? "";
  } catch {
    return String(v);
  }
};

/** Single line of tool-call diff: `= name {args}`, `~ name {baseline} -> {candidate}`, etc. */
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
 * meanwhile. The body is titled regions (summary, text diff, tool-call diff, judge, human label)
 * and the labeling buttons sit in the Sheet's footer.
 */
export function ResultSheet({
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

  let body: ReactNode = null;
  if (row !== undefined) {
    if (r !== undefined) {
      body = (
        <ResultInspector
          mode={mode}
          result={r}
          title={title}
          note={note}
          onNote={setNote}
          error={error}
        />
      );
    } else if (read.error) {
      body = <FormError message={errorMessage(read.error)} />;
    } else {
      body = <Skeleton rows={4} />;
    }
  }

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
      {body}
    </Sheet>
  );
}

function JudgeSectionBody({
  result: r,
  reason,
}: {
  result: EvalResult;
  reason: (code: string, failure?: { message?: string; budget?: BudgetFailure }) => string;
}) {
  const t = useTranslations("evals.run");
  const j = r.judge;
  if (j !== null && "verdict" in j) {
    return (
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
    );
  }
  if (j !== null) {
    return (
      <Text variant="prose" tone="fail">
        {t("inspector.judgeError", {
          reason: j.error === "unparseable" ? t("inspector.unparseable") : reason(j.error, j),
        })}
      </Text>
    );
  }
  return (
    <Text variant="prose" tone="muted">
      {t(`judgeStatus.${r.judgeStatus}`)}
    </Text>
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
            <JudgeSectionBody result={r} reason={reason} />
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
