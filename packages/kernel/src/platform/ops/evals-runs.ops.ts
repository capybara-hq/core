import { z } from "zod";
import { ModelRef } from "../../agents/definition.js";
import {
  EvalCandidateSchema,
  EvalLabelBody,
  EvalResultParams,
  EvalRunEstimateBody,
  EvalRunParams,
  EvalRunResultsQuery,
  EvalSetParams,
  EvalSetRunsQuery,
} from "../../evals/evals.schemas.js";
import type { EvalRunsService, EvalRunView } from "../../evals/runs.service.js";
import type { EvalSetsService } from "../../evals/sets.service.js";
import type { EvalCandidate } from "../../evals/step-replay.js";
import type { KernelDb } from "../../infra/database/kernel-db.js";
import { defineOperation, type OperationContext, type PlatformOperation } from "../operation.js";
import { precheckBy, viaAgent } from "./errors.js";
import { named, orElse } from "./summary.js";

export const EvalSetId = EvalSetParams.shape.setId;
const RunId = EvalRunParams.shape.runId;
const ResultId = EvalResultParams.shape.resultId;

/** The candidate with every string bounded (the route's model and params strings are not). */
const Candidate = EvalCandidateSchema.extend({
  model: ModelRef.strict()
    .extend({ provider: z.string().min(1).max(200), model: z.string().min(1).max(200) })
    .optional(),
  modelParams: z
    .record(z.string().min(1).max(100), z.union([z.string().max(1000), z.number(), z.boolean()]))
    .optional(),
}).strict();

/** The body of `evals.estimate-run` and `evals.start-run`: the route's, with the bounded candidate. */
const RunBody = EvalRunEstimateBody.extend({
  setId: EvalSetId,
  candidate: Candidate,
  tokenCap: z.number().int().min(1).max(1_000_000_000).optional(),
}).strict();

const runRow = (r: EvalRunView) => ({
  id: r.id,
  name: `${r.mode} run`,
  state: r.status,
  ...(r.error !== null && { reason: r.error.code }),
  mode: r.mode,
  progress: `${r.casesDone}/${r.casesTotal}`,
  createdAt: r.createdAt,
});

/** What a run summary line says about the candidate. */
const candidateText = (c: EvalCandidate): string => {
  const bits: string[] = [];
  if (c.model !== undefined) bits.push(`${c.model.provider}/${c.model.model}`);
  if (c.agentVersion !== undefined) bits.push(`agent version ${c.agentVersion}`);
  if (c.instructions !== undefined) bits.push("new instructions");
  if (c.modelParams !== undefined) bits.push("model params");
  return bits.length === 0 ? "the unchanged agent" : bits.join(", ");
};

/** The candidate without the keys zod left undefined (exactOptionalPropertyTypes). */
const candidateOf = (c: z.infer<typeof Candidate>): EvalCandidate => ({
  ...(c.agentVersion !== undefined && { agentVersion: c.agentVersion }),
  ...(c.model !== undefined && { model: c.model }),
  ...(c.modelParams !== undefined && { modelParams: c.modelParams }),
  ...(c.instructions !== undefined && { instructions: c.instructions }),
});

export function evalSetName(
  sets: EvalSetsService,
  ctx: OperationContext,
  setId: string,
): Promise<string> {
  return orElse(async () => named((await sets.get(ctx.orgId, setId)).name), setId);
}

export interface EvalRunOpsDeps {
  sets: EvalSetsService;
  runs: EvalRunsService;
  kdb: KernelDb;
}

/** Eval run and result operations (estimate, start, list, get, cancel, label). */
export function buildEvalRunOps(deps: EvalRunOpsDeps): PlatformOperation[] {
  const { sets, runs, kdb } = deps;
  return [
    defineOperation({
      id: "evals.estimate-run",
      description:
        "Estimate an eval run without starting it (org admins): the candidate (another agent version, model, model params or instructions) replayed over the set's cases, in step mode (one model call per case step) or run mode (whole runs). Returns request counts, estimated tokens and cost, and the token cap that would apply.",
      input: RunBody,
      example: {
        setId: "3b1f0c52-8d2a-4a57-9a43-6f1d2c9e7a10",
        mode: "step",
        candidate: {},
        judge: false,
      },
      authz: { orgAction: "evals.manage" },
      mirrors: ["POST /api/v1/orgs/:orgId/eval-sets/:setId/runs/estimate"],
      confirm: "read",
      errors: [
        { code: "eval.set_not_found", next: "Check the eval set id with evals.list-sets." },
        {
          code: "eval.candidate_invalid",
          next: "The candidate cannot run on the cases; fix it as the message and details say.",
        },
        {
          code: "eval.token_cap_invalid",
          next: "Send a tokenCap within the limits of the estimate, or leave it out for the default.",
        },
      ],
      run: async (input, ctx) =>
        runs.estimate(ctx.orgId, input.setId, {
          mode: input.mode,
          candidate: candidateOf(input.candidate),
          judge: input.judge,
          ...(input.tokenCap !== undefined && { tokenCap: input.tokenCap }),
        }),
    }),
    defineOperation({
      id: "evals.start-run",
      description:
        "Start an eval run over a set's cases (org admins): the candidate is replayed on each case, optionally scored by the judge with the set's rubric. It spends model tokens up to the token cap; read evals.estimate-run first and show the estimate to the person.",
      input: RunBody,
      example: {
        setId: "3b1f0c52-8d2a-4a57-9a43-6f1d2c9e7a10",
        mode: "step",
        candidate: {},
        judge: false,
      },
      authz: { orgAction: "evals.manage" },
      // the same body as the estimate, with the setId of the path
      mirrors: ["POST /api/v1/orgs/:orgId/eval-sets/:setId/runs"],
      confirm: "org",
      errors: [
        { code: "eval.set_not_found", next: "Check the eval set id with evals.list-sets." },
        {
          code: "eval.candidate_invalid",
          next: "The candidate cannot run on the cases; fix it as the message and details say.",
        },
        {
          code: "eval.nothing_to_replay",
          next: "The set has nothing to replay in this mode; add cases with evals.add-case.",
        },
        {
          code: "eval.token_cap_invalid",
          next: "Send a tokenCap within the limits shown by evals.estimate-run, or leave it out.",
        },
        {
          code: "agent.model_unavailable",
          next: {
            superAdmin:
              "The model cannot be used: configure its provider in the admin console, then start again.",
            orgAdmin:
              "The model cannot be used in this org; choose another or ask the super admin.",
            member: "The model cannot be used in this org; ask an org admin.",
          },
        },
      ],
      // a candidate or set the run cannot start with is denied before the card (read-only)
      precheck: async (i, ctx) => {
        let cases = 0;
        const checked = await precheckBy(async () => {
          const e = await runs.estimate(ctx.orgId, i.setId, {
            mode: i.mode,
            candidate: candidateOf(i.candidate),
            judge: i.judge,
            ...(i.tokenCap !== undefined && { tokenCap: i.tokenCap }),
          });
          cases = e.estimate.cases;
        });
        if (checked.ok && cases === 0) {
          return {
            ok: false,
            code: "eval.nothing_to_replay",
            message: "The eval set has nothing to replay",
          };
        }
        return checked;
      },
      summary: async (i, ctx) => {
        const n = await evalSetName(sets, ctx, i.setId);
        const est = await orElse(
          () =>
            runs.estimate(ctx.orgId, i.setId, {
              mode: i.mode,
              candidate: candidateOf(i.candidate),
              judge: i.judge,
              ...(i.tokenCap !== undefined && { tokenCap: i.tokenCap }),
            }),
          null,
        );
        const cand = candidateText(candidateOf(i.candidate));
        const judge = i.judge;
        const cost =
          est?.estimate.estimatedCost == null
            ? ""
            : ` ${est.estimate.estimatedCost} ${est.estimate.currency}`;
        const tokens = est === null ? "" : `${est.estimate.estimatedTokens}`;
        return {
          zh: `在评测集「${n}」上运行评测（${i.mode === "step" ? "单步" : "整轮"}，候选：${cand}${judge ? "，含评委" : ""}）${tokens ? `：约 ${tokens} tokens${cost}，上限 ${est?.effectiveTokenCap}` : ""}`,
          en: `Run an eval on set "${n}" (${i.mode} mode, candidate: ${cand}${judge ? ", with the judge" : ""})${tokens ? `: about ${tokens} tokens${cost}, capped at ${est?.effectiveTokenCap}` : ""}`,
        };
      },
      run: async (input, ctx) => ({
        run: runRow(
          await runs.start(
            ctx.orgId,
            ctx.actorAccountId,
            input.setId,
            {
              mode: input.mode,
              candidate: candidateOf(input.candidate),
              judge: input.judge,
              ...(input.tokenCap !== undefined && { tokenCap: input.tokenCap }),
            },
            undefined,
            viaAgent("evals.start-run", ctx),
          ),
        ),
      }),
    }),
    defineOperation({
      id: "evals.list-runs",
      description:
        "List the runs of one eval set, newest first (org admins): id, mode, state and progress. Read one with evals.get-run. Paged by page number: page (1-based) and size (20, 50 or 100); the answer has items, total (capped at 10000, totalCapped true above), asOf and newer. Pass the returned asOf with the next pages so they stay the same while new runs start; newer counts runs started after asOf.",
      input: EvalSetRunsQuery.extend({ setId: EvalSetId }).strict(),
      example: { setId: "3b1f0c52-8d2a-4a57-9a43-6f1d2c9e7a10", page: 1, size: 20 },
      authz: { orgAction: "evals.manage" },
      mirrors: ["GET /api/v1/orgs/:orgId/eval-sets/:setId/runs"],
      confirm: "read",
      errors: [{ code: "eval.set_not_found", next: "Check the eval set id with evals.list-sets." }],
      run: async (input, ctx) => {
        const page = await runs.listForSet(ctx.orgId, input.setId, {
          page: input.page,
          size: input.size,
          ...(input.asOf !== undefined && { asOf: input.asOf }),
        });
        return { ...page, items: page.items.map(runRow) };
      },
    }),
    defineOperation({
      id: "evals.get-run",
      description:
        "Read one eval run: its candidate, state, progress, token use, estimate and, once finished, the summary (match rates, judge and human pass rates).",
      input: z.object({ runId: RunId }).strict(),
      example: { runId: "2c3d4e5f-6a7b-4c8d-9e0f-1a2b3c4d5e6f" },
      authz: { orgAction: "evals.manage" },
      mirrors: ["GET /api/v1/orgs/:orgId/eval-runs/:runId"],
      confirm: "read",
      errors: [{ code: "eval.run_not_found", next: "Check the run id with evals.list-runs." }],
      run: async (input, ctx) => ({ run: await runs.get(ctx.orgId, input.runId) }),
    }),
    defineOperation({
      id: "evals.list-results",
      description:
        "List the results of one eval run without their content (org admins): state, judge verdict, your label, drift and error code per case step. Paged by page number: page (1-based) and size (20 or 50); the answer has items, page, size and total (capped at 10000, totalCapped true above). Read one result's scalar fields with evals.get-result.",
      // model-visible: at most 50 rows a call (the route's tables also offer 100)
      input: EvalRunResultsQuery.pick({ page: true, size: true })
        .extend({
          runId: RunId,
          size: z.coerce
            .number()
            .int()
            .refine((v) => v === 20 || v === 50, "size must be 20 or 50")
            .default(20)
            .describe("Rows per page: 20 or 50 (default 20)."),
        })
        .strict(),
      example: { runId: "2c3d4e5f-6a7b-4c8d-9e0f-1a2b3c4d5e6f", page: 1, size: 50 },
      authz: { orgAction: "evals.manage" },
      mirrors: ["GET /api/v1/orgs/:orgId/eval-runs/:runId/results"],
      // the light view only
      omits: ["view"],
      confirm: "read",
      errors: [{ code: "eval.run_not_found", next: "Check the run id with evals.list-runs." }],
      run: async (input, ctx) => {
        const out = await runs.resultsLight(
          ctx.orgId,
          ctx.actorAccountId,
          input.runId,
          { page: input.page, size: input.size },
          undefined,
          viaAgent("evals.list-results", ctx),
        );
        return {
          ...out,
          items: out.items.map((r) => ({
            id: r.id,
            name: r.step === null ? "whole run" : `step ${r.step}`,
            state: r.status,
            ...(r.errorCode !== null && { reason: r.errorCode }),
            caseId: r.caseId,
            verdict: r.label ?? r.verdict,
            toolCallsMatch: r.toolCallsMatch,
          })),
        };
      },
    }),
    defineOperation({
      id: "evals.get-result",
      description:
        "Read one eval result without its content (org admins): status, judge status and verdict, your label and note, whether the tool calls matched, text similarity, drift reasons and the error code. The baseline and candidate outputs and the diff are conversation content and are never returned; an org admin reads them on the web.",
      input: z.object({ runId: RunId, resultId: ResultId }).strict(),
      example: {
        runId: "2c3d4e5f-6a7b-4c8d-9e0f-1a2b3c4d5e6f",
        resultId: "7f6e5d4c-3b2a-4190-8f7e-6d5c4b3a2918",
      },
      authz: { orgAction: "evals.manage" },
      mirrors: ["GET /api/v1/orgs/:orgId/eval-runs/:runId/results/:resultId"],
      confirm: "read",
      errors: [
        { code: "eval.run_not_found", next: "Check the run id with evals.list-runs." },
        {
          code: "eval.result_not_found",
          next: "Check the result id with evals.list-results.",
        },
      ],
      run: async (input, ctx) => {
        const r = await runs.result(
          ctx.orgId,
          ctx.actorAccountId,
          input.runId,
          input.resultId,
          undefined,
          viaAgent("evals.get-result", ctx),
        );
        const diff = (r.diff ?? {}) as { toolCallsMatch?: boolean; textSimilarity?: number };
        const judge = (r.judge ?? {}) as { verdict?: string };
        const error = (r.error ?? {}) as { code?: string };
        return {
          result: {
            id: r.id,
            caseId: r.caseId,
            step: r.step,
            state: r.status,
            judgeStatus: r.judgeStatus,
            verdict: judge.verdict ?? null,
            label: r.label,
            labelNote: r.labelNote,
            toolCallsMatch: diff.toolCallsMatch ?? null,
            textSimilarity: diff.textSimilarity ?? null,
            drift: r.drift,
            errorCode: error.code ?? null,
          },
        };
      },
    }),
    defineOperation({
      id: "evals.cancel-run",
      description:
        "Cancel an eval run that is queued or running (org admins): cases not started are skipped; requests in flight finish and are recorded.",
      input: z.object({ runId: RunId }).strict(),
      example: { runId: "2c3d4e5f-6a7b-4c8d-9e0f-1a2b3c4d5e6f" },
      authz: { orgAction: "evals.manage" },
      mirrors: ["POST /api/v1/orgs/:orgId/eval-runs/:runId/cancel"],
      confirm: "org",
      errors: [
        { code: "eval.run_not_found", next: "Check the run id with evals.list-runs." },
        { code: "eval.run_finished", next: "The run has already finished; nothing to cancel." },
      ],
      precheck: async (i, ctx) => {
        const found = await precheckBy(() => runs.get(ctx.orgId, i.runId));
        if (!found.ok) return found;
        const run = await runs.get(ctx.orgId, i.runId);
        return run.status === "queued" || run.status === "running"
          ? { ok: true }
          : {
              ok: false,
              code: "eval.run_finished",
              message: "The eval run has already finished",
            };
      },
      summary: async (i, ctx) => {
        const run = await orElse(() => runs.get(ctx.orgId, i.runId), null);
        const progress = run === null ? "" : ` (${run.casesDone}/${run.casesTotal} cases done)`;
        return {
          zh: `取消评测运行 ${i.runId}${progress}`,
          en: `Cancel eval run ${i.runId}${progress}`,
        };
      },
      run: async (input, ctx) => ({
        run: runRow(
          await runs.cancel(
            ctx.orgId,
            ctx.actorAccountId,
            input.runId,
            undefined,
            viaAgent("evals.cancel-run", ctx),
          ),
        ),
      }),
    }),
    defineOperation({
      id: "evals.label-result",
      description:
        "Label one eval result pass or fail with an optional note (org admins); a null label clears the label and its note.",
      input: EvalLabelBody.extend({ resultId: ResultId }).strict(),
      example: { resultId: "7f6e5d4c-3b2a-4190-8f7e-6d5c4b3a2918", label: "pass" },
      authz: { orgAction: "evals.manage" },
      mirrors: ["PUT /api/v1/orgs/:orgId/eval-results/:resultId/label"],
      confirm: "org",
      errors: [
        {
          code: "eval.result_not_found",
          next: "Check the result id with evals.list-results.",
        },
      ],
      precheck: async (i, ctx) => {
        const r = await kdb.db
          .selectFrom("eval_results as r")
          .innerJoin("eval_runs as er", "er.id", "r.run_id")
          .innerJoin("eval_sets as es", "es.id", "er.set_id")
          .select("r.id")
          .where("r.id", "=", i.resultId)
          .where("r.org_id", "=", ctx.orgId)
          .where("es.deleted_at", "is", null)
          .executeTakeFirst();
        return r === undefined
          ? { ok: false, code: "eval.result_not_found", message: "Eval result not found" }
          : { ok: true };
      },
      summary: (i) => ({
        zh:
          i.label === null
            ? `清除评测结果 ${i.resultId} 的人工标注`
            : `把评测结果 ${i.resultId} 标注为${i.label === "pass" ? "通过" : "不通过"}`,
        en:
          i.label === null
            ? `Clear the label of eval result ${i.resultId}`
            : `Label eval result ${i.resultId} as ${i.label}`,
      }),
      run: async (input, ctx) => {
        const r = await runs.label(
          ctx.orgId,
          ctx.actorAccountId,
          input.resultId,
          { label: input.label, ...(input.note !== undefined && { note: input.note }) },
          undefined,
          viaAgent("evals.label-result", ctx),
        );
        return { id: r.id, label: r.label, labelNote: r.labelNote };
      },
    }),
  ];
}
