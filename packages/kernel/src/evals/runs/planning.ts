import { sql } from "kysely";
import { type AgentDefinition, type ModelRef, paramIssues } from "../../agents/definition.js";
import { ApiError } from "../../errors.js";
import { costOf, costOfUsageTotals, priceKey } from "../../models/prices.js";
import type { ModelPurposesService } from "../../models/purposes.js";
import { ProviderListError, type ProviderRegistry } from "../../runtime/providers.js";
import { usageTokens } from "../budget.js";
import { judgeOverheadTokens } from "../judge.js";
import type { CasePlan } from "../plan.js";
import { candidateModel, type EvalCandidate, type SubagentSource } from "../step-replay.js";
import { assertAgentLive, candidateInvalid, liveSet, versionDefinition } from "./helpers.js";
import type {
  CaseProblem,
  EvalEstimate,
  EvalRunStartInput,
  EvalRunsDeps,
  EvalTokenCaps,
  JudgePricing,
  PlannedCase,
} from "./types.js";

type ResolvedModelInfo = Awaited<ReturnType<ProviderRegistry["resolve"]>>["info"];

/**
 * Resolve a model; missing or unavailable maps to `eval.candidate_invalid`
 * (transient provider list failures propagate unchanged).
 * Resolved for the org (its effective provider config), as the runtime does; per-org model
 * admission must cover eval candidates the same way.
 */
export async function resolveModel(d: EvalRunsDeps, orgId: string, ref: ModelRef) {
  try {
    return await d.registry.resolve(orgId, ref);
  } catch (e) {
    if (e instanceof ProviderListError) throw e;
    if (e instanceof ApiError && e.code === "agent.model_unavailable") {
      throw candidateInvalid(`Model ${ref.provider}/${ref.model} is not available`, [
        { path: "candidate.model", message: "model is not available" },
      ]);
    }
    throw e;
  }
}

/**
 * Validate the candidate: version exists for the set's agent, model resolves, and parameters
 * strictly match the model's declaration (`paramIssues`).
 * Effective model = candidate model, else candidate version model, else agent current version model.
 * Returns the candidate version's definition when specified.
 */
export async function checkCandidate(
  d: EvalRunsDeps,
  orgId: string,
  agentId: string,
  c: EvalCandidate,
): Promise<AgentDefinition | undefined> {
  const versionDef = await versionDefinition(d.db, agentId, c.agentVersion);
  if (c.agentVersion !== undefined && versionDef === undefined) {
    throw candidateInvalid(`Agent version ${c.agentVersion} does not exist`, [
      { path: "candidate.agentVersion", message: "version does not exist" },
    ]);
  }
  let model = c.model ?? versionDef?.model;
  if (model === undefined && c.modelParams !== undefined) {
    const current = await d.db
      .selectFrom("agents as a")
      .innerJoin("agent_versions as v", (j) =>
        j.onRef("v.agent_id", "=", "a.id").onRef("v.version", "=", "a.current_version"),
      )
      .select("v.definition")
      .where("a.id", "=", agentId)
      .where("a.org_id", "=", orgId)
      .executeTakeFirst();
    model = (current?.definition as unknown as AgentDefinition | undefined)?.model;
  }
  if (model === undefined) return versionDef;
  const { info } = await resolveModel(d, orgId, model);
  if (c.modelParams !== undefined) {
    const issues = paramIssues("candidate.modelParams", info.parameters, c.modelParams);
    if (issues.length > 0) throw candidateInvalid("Invalid candidate model parameters", issues);
  }
  return versionDef;
}

/** Resolve and memoize model info for per-case parameter validation, caching unavailable models as null. */
async function resolveCachedModelInfo(
  d: EvalRunsDeps,
  orgId: string,
  model: ModelRef,
  infos: Map<string, ResolvedModelInfo | null>,
): Promise<ResolvedModelInfo | null> {
  const key = priceKey(model.provider, model.model);
  if (infos.has(key)) return infos.get(key) ?? null;
  try {
    const { info } = await d.registry.resolve(orgId, model);
    infos.set(key, info);
    return info;
  } catch (e) {
    if (e instanceof ProviderListError) throw e;
    if (!(e instanceof ApiError && e.code === "agent.model_unavailable")) throw e;
    infos.set(key, null);
    return null;
  }
}

/** Validate candidate modelParams against the actual model a case will run on. */
async function checkCaseModelParams(
  d: EvalRunsDeps,
  orgId: string,
  model: ModelRef | null,
  modelParams: EvalCandidate["modelParams"],
  infos: Map<string, ResolvedModelInfo | null>,
): Promise<CaseProblem | null> {
  if (modelParams === undefined || !model) return null;
  const info = await resolveCachedModelInfo(d, orgId, model, infos);
  if (!info) {
    return {
      code: "run.model_unavailable",
      message: `Model ${model.provider}/${model.model} is not available`,
    };
  }
  const issues = paramIssues("candidate.modelParams", info.parameters, modelParams);
  if (issues.length === 0) return null;
  return {
    code: "eval.candidate_invalid",
    message: `Invalid candidate model parameters for ${model.provider}/${model.model}`,
    details: issues,
  };
}

/**
 * Build replay plans and costs for every case in the set using precomputed columns
 * (`plan_step` / `plan_run`, `base_model`) without reading full snapshots.
 * When `modelParams` is provided, strictly validates it against each case's effective model
 * (resolving each distinct model at most once per call).
 */
export async function planCases(
  d: EvalRunsDeps,
  orgId: string,
  setId: string,
  mode: "step" | "run",
  c: EvalCandidate,
  versionDef: AgentDefinition | undefined,
): Promise<PlannedCase[]> {
  const table = await d.prices.table();
  const versionOnly = c.agentVersion !== undefined && c.model === undefined;
  const rows = await d.db
    .selectFrom("eval_cases")
    .select([
      "id",
      "base_model",
      sql<unknown>`${sql.ref(mode === "step" ? "plan_step" : "plan_run")}`.as("plan"),
      // a child case keeps its own model under a version candidate (unless an org agent's):
      // its sub-agent source is read from the snapshot only when that matters
      (versionOnly
        ? sql<
            string | null
          >`jsonb_path_query_first(snapshot, '$.events[*] ? (@.type == "subagent_started").payload.template.source') #>> '{}'`
        : sql<string | null>`null`
      ).as("subagent_source"),
    ])
    .where("set_id", "=", setId)
    .where("org_id", "=", orgId)
    .orderBy("created_at")
    .orderBy("id")
    .execute();

  const out: PlannedCase[] = [];
  const infos = new Map<string, ResolvedModelInfo | null>();
  for (const row of rows) {
    const p = row.plan as CasePlan;
    if (p.results.length === 0) continue;
    const baseModel = row.base_model as ModelRef | null;
    // When base_model is null (definition missing), the worker records eval.definition_missing without calling the model.
    const source = (row.subagent_source ?? undefined) as SubagentSource | undefined;
    const model = baseModel
      ? candidateModel(baseModel, c, versionDef, p.switchedModel, source)
      : (c.model ?? null);
    const price = model ? table.get(priceKey(model.provider, model.model)) : undefined;
    const problem = await checkCaseModelParams(d, orgId, model, c.modelParams, infos);
    const cost = problem ? 0 : costOfUsageTotals(p.usage, price, p.cacheWriteByTtl);
    out.push({ ...p, caseId: row.id, cost, problem });
  }
  return out;
}

/**
 * Estimate judge pricing parameters (null when judge is off): output cap
 * `min(judge model maxOutputTokens, evals.judgeMaxOutputTokens)` and judge model price.
 * When the `eval` purpose is unmapped, tokens are still estimated using the configured cap and cost is null.
 */
export async function judgePricing(
  d: EvalRunsDeps,
  orgId: string,
  rubric: string | null,
  judge: boolean,
): Promise<JudgePricing | null> {
  if (!judge) return null;
  const configured = d.config.get().evals.judgeMaxOutputTokens;
  let target: Awaited<ReturnType<ModelPurposesService["resolve"]>>;
  try {
    target = await d.purposes.resolve(orgId, "eval");
  } catch (e) {
    if (e instanceof ApiError && e.code === "model.unconfigured") {
      return { rubric, maxOutputTokens: configured, price: undefined, mapped: false };
    }
    throw e;
  }
  let maxOutputTokens = configured;
  try {
    const { info } = await d.registry.resolve(orgId, target.model);
    maxOutputTokens = Math.min(configured, info.maxOutputTokens);
  } catch (e) {
    if (e instanceof ProviderListError) throw e;
    if (!(e instanceof ApiError && e.code === "agent.model_unavailable")) throw e;
  }
  const table = await d.prices.table();
  return {
    rubric,
    maxOutputTokens,
    price: table.get(priceKey(target.model.provider, target.model.model)),
    mapped: true,
  };
}

function computeEstimatedCost(
  planCount: number,
  candidateCost: number | null,
  judgeCost: number | null,
): number | null {
  if (planCount === 0) return 0;
  if (candidateCost === null || judgeCost === null) return null;
  return candidateCost + judgeCost;
}

/** Summarize cost and token estimates across valid cases; judge share is reported separately and included in totals. */
export async function summarizeEstimate(
  d: EvalRunsDeps,
  all: PlannedCase[],
  judge: JudgePricing | null,
): Promise<EvalEstimate> {
  const plans = all.filter((p) => p.problem === null);
  const { priceCurrency } = await d.settings.get();
  let cost: number | null = 0;
  for (const p of plans) cost = cost === null || p.cost === null ? null : cost + p.cost;
  const judgeRequests = judge ? plans.reduce((n, p) => n + p.results.length, 0) : 0;
  let judgeTokens = 0;
  let judgeCost: number | null = 0;
  if (judge && judgeRequests > 0) {
    const input =
      judgeRequests * judgeOverheadTokens(judge.rubric) +
      plans.reduce((n, p) => n + (p.judgeContextTokens ?? 0), 0);
    const output = judgeRequests * judge.maxOutputTokens;
    judgeTokens = input + output;
    judgeCost = judge.mapped
      ? costOf(
          { inputTokens: input, outputTokens: output, cacheReadTokens: 0, cacheWriteTokens: 0 },
          judge.price,
        )
      : null;
  }
  return {
    cases: plans.length,
    modelRequests: plans.reduce((n, p) => n + p.modelRequests, 0),
    judgeRequests,
    estimatedTokens: plans.reduce((n, p) => n + usageTokens(p.usage), 0) + judgeTokens,
    estimatedCost: computeEstimatedCost(plans.length, cost, judgeCost),
    judgeTokens,
    judgeCost,
    currency: priceCurrency,
  };
}

/** Validate token cap within [1, `evals.maxTokenCap`], defaulting to `evals.defaultTokenCap` (D5). */
export function tokenCaps(d: EvalRunsDeps, tokenCap: number | undefined): EvalTokenCaps {
  const { defaultTokenCap, maxTokenCap } = d.config.get().evals;
  const effectiveTokenCap = tokenCap ?? defaultTokenCap;
  if (
    !Number.isInteger(effectiveTokenCap) ||
    effectiveTokenCap < 1 ||
    effectiveTokenCap > maxTokenCap
  ) {
    throw new ApiError("eval.token_cap_invalid", `tokenCap must be between 1 and ${maxTokenCap}`);
  }
  return { defaultTokenCap, maxTokenCap, effectiveTokenCap };
}

/** Estimate requests, tokens, and cost for a candidate eval run before starting it. */
export async function estimateRun(
  d: EvalRunsDeps,
  orgId: string,
  setId: string,
  input: EvalRunStartInput,
): Promise<{ estimate: EvalEstimate } & EvalTokenCaps> {
  const set = await liveSet(d.db, orgId, setId);
  await assertAgentLive(d.db, orgId, set.agent_id);
  const caps = tokenCaps(d, input.tokenCap);
  const versionDef = await checkCandidate(d, orgId, set.agent_id, input.candidate);
  const plans = await planCases(d, orgId, setId, input.mode, input.candidate, versionDef);
  const judge = await judgePricing(d, orgId, set.rubric, input.judge);
  return { estimate: await summarizeEstimate(d, plans, judge), ...caps };
}
