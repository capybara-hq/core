import { Controller, Get, HttpCode, Inject, Param, Post, Put } from "@nestjs/common";
import type { z } from "zod";
import {
  CurrentPrincipal,
  type Principal,
  patTokenId,
  requireUser,
} from "../identity/principal.js";
import type { Page, Paged } from "../infra/paging/paged-read.js";
import { createZodDto } from "../infra/validation/create-zod-dto.js";
import { ZBody, ZQuery } from "../infra/validation/zod-params.js";
import { CurrentOrg, OrgAction, type OrgContext } from "../orgs/org.guard.js";
import {
  type EvalCandidateSchema as Candidate,
  EvalRunEstimateBody as EstimateBody,
  EvalLabelBody as LabelBody,
  EvalRunResultsQuery as ResultsQuery,
  EvalSetRunsQuery as SetRunsQuery,
  EvalRunStartBody as StartBody,
} from "./evals.schemas.js";
import {
  type EvalEstimate,
  type EvalResultLight,
  type EvalResultView,
  EvalRunsService,
  type EvalRunView,
  type EvalTokenCaps,
} from "./runs.service.js";
import type { EvalCandidate } from "./step-replay.js";

/** 去掉 zod 输出里值为 undefined 的键（exactOptionalPropertyTypes）。 */
function candidateOf(c: z.infer<typeof Candidate>): EvalCandidate {
  return {
    ...(c.agentVersion !== undefined && { agentVersion: c.agentVersion }),
    ...(c.model !== undefined && { model: c.model }),
    ...(c.modelParams !== undefined && { modelParams: c.modelParams }),
    ...(c.instructions !== undefined && { instructions: c.instructions }),
  };
}

class EstimateBodyDto extends createZodDto(EstimateBody, "EvalRunEstimateBody") {}
class StartBodyDto extends createZodDto(StartBody, "EvalRunStartBody") {}
class ResultsQueryDto extends createZodDto(ResultsQuery, "EvalRunResultsQuery") {}
class SetRunsQueryDto extends createZodDto(SetRunsQuery, "EvalSetRunsQuery") {}
class LabelBodyDto extends createZodDto(LabelBody, "EvalRunLabelBody") {}

/**
 * 评测运行（`/api/v1/orgs/:orgId/eval-sets/:setId/runs`、`/api/v1/orgs/:orgId/eval-runs/:runId[/results[/:resultId]]`）与
 * 结果的人工标注（`/api/v1/orgs/:orgId/eval-results/:resultId/label`）：
 * 全部 `evals.manage`（admin 起、只给人）。
 */
@Controller("api/v1/orgs/:orgId")
export class EvalRunsController {
  constructor(@Inject(EvalRunsService) private readonly runs: EvalRunsService) {}

  @Post("eval-sets/:setId/runs/estimate")
  @HttpCode(200)
  @OrgAction("evals.manage")
  async estimate(
    @CurrentPrincipal() principal: Principal,
    @CurrentOrg() org: OrgContext,
    @Param("setId") setId: string,
    @ZBody(EstimateBodyDto) body: z.infer<typeof EstimateBody>,
  ): Promise<{ estimate: EvalEstimate } & EvalTokenCaps> {
    requireUser(principal);
    return this.runs.estimate(org.orgId, setId, {
      mode: body.mode,
      candidate: candidateOf(body.candidate),
      judge: body.judge,
      ...(body.tokenCap !== undefined && { tokenCap: body.tokenCap }),
    });
  }

  @Post("eval-sets/:setId/runs")
  @OrgAction("evals.manage")
  async start(
    @CurrentPrincipal() principal: Principal,
    @CurrentOrg() org: OrgContext,
    @Param("setId") setId: string,
    @ZBody(StartBodyDto) body: z.infer<typeof StartBody>,
  ): Promise<{ run: EvalRunView }> {
    const p = requireUser(principal);
    const run = await this.runs.start(
      org.orgId,
      p.account.id,
      setId,
      {
        mode: body.mode,
        candidate: candidateOf(body.candidate),
        judge: body.judge,
        ...(body.tokenCap !== undefined && { tokenCap: body.tokenCap }),
      },
      patTokenId(p),
    );
    return { run };
  }

  @Get("eval-sets/:setId/runs")
  @OrgAction("evals.manage")
  async list(
    @CurrentPrincipal() principal: Principal,
    @CurrentOrg() org: OrgContext,
    @Param("setId") setId: string,
    @ZQuery(SetRunsQueryDto) q: z.infer<typeof SetRunsQuery>,
  ): Promise<Paged<EvalRunView>> {
    requireUser(principal);
    return this.runs.listForSet(org.orgId, setId, {
      page: q.page,
      size: q.size,
      ...(q.asOf !== undefined && { asOf: q.asOf }),
    });
  }

  @Get("eval-runs/:runId")
  @OrgAction("evals.manage")
  async get(
    @CurrentPrincipal() principal: Principal,
    @CurrentOrg() org: OrgContext,
    @Param("runId") runId: string,
  ): Promise<{ run: EvalRunView }> {
    requireUser(principal);
    return { run: await this.runs.get(org.orgId, runId) };
  }

  @Get("eval-runs/:runId/results")
  @OrgAction("evals.manage")
  async results(
    @CurrentPrincipal() principal: Principal,
    @CurrentOrg() org: OrgContext,
    @Param("runId") runId: string,
    @ZQuery(ResultsQueryDto) q: z.infer<typeof ResultsQuery>,
  ): Promise<Page<EvalResultView> | Page<EvalResultLight>> {
    const p = requireUser(principal);
    const page = { page: q.page, size: q.size };
    return q.view === "light"
      ? this.runs.resultsLight(org.orgId, p.account.id, runId, page, patTokenId(p))
      : this.runs.results(org.orgId, p.account.id, runId, page, patTokenId(p));
  }

  /** 一条结果的完整行（查看器按需读取）。 */
  @Get("eval-runs/:runId/results/:resultId")
  @OrgAction("evals.manage")
  async result(
    @CurrentPrincipal() principal: Principal,
    @CurrentOrg() org: OrgContext,
    @Param("runId") runId: string,
    @Param("resultId") resultId: string,
  ): Promise<{ result: EvalResultView }> {
    const p = requireUser(principal);
    return {
      result: await this.runs.result(org.orgId, p.account.id, runId, resultId, patTokenId(p)),
    };
  }

  @Post("eval-runs/:runId/cancel")
  @HttpCode(200)
  @OrgAction("evals.manage")
  async cancel(
    @CurrentPrincipal() principal: Principal,
    @CurrentOrg() org: OrgContext,
    @Param("runId") runId: string,
  ): Promise<{ run: EvalRunView }> {
    const p = requireUser(principal);
    return { run: await this.runs.cancel(org.orgId, p.account.id, runId, patTokenId(p)) };
  }

  /** 人工标注一条结果：`label` 为 pass / fail，或 null 清除（备注随之清除）。 */
  @Put("eval-results/:resultId/label")
  @OrgAction("evals.manage")
  async label(
    @CurrentPrincipal() principal: Principal,
    @CurrentOrg() org: OrgContext,
    @Param("resultId") resultId: string,
    @ZBody(LabelBodyDto) body: z.infer<typeof LabelBody>,
  ): Promise<{ result: EvalResultView }> {
    const p = requireUser(principal);
    const result = await this.runs.label(
      org.orgId,
      p.account.id,
      resultId,
      { label: body.label, ...(body.note !== undefined && { note: body.note }) },
      patTokenId(p),
    );
    return { result };
  }
}
