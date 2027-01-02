import { Inject, Injectable, type OnModuleInit } from "@nestjs/common";
import { z } from "zod";
import { ApiError } from "../../errors.js";
import {
  EvalAddCaseBody,
  EvalCaseParams,
  EvalSampleBody,
  EvalSetCreateBody,
  EvalSetPatchBody,
} from "../../evals/evals.schemas.js";
import { EvalRunsService } from "../../evals/runs.service.js";
import { type EvalCaseView, EvalSetsService, type EvalSetView } from "../../evals/sets.service.js";
import { KernelConfigService } from "../../infra/config/kernel-config.service.js";
import { KernelDb } from "../../infra/database/kernel-db.js";
import { defineOperation, type OperationContext, type PrecheckResult } from "../operation.js";
import { PlatformOperations } from "../registry.js";
import { precheckBy, viaAgent } from "./errors.js";
import { buildEvalRunOps, EvalSetId, evalSetName } from "./evals-runs.ops.js";
import { Cursor, pageOf, startOf } from "./paging.js";
import { named, orElse } from "./summary.js";

const PAGE = 50;
const CaseId = EvalCaseParams.shape.caseId;

const setRow = (s: EvalSetView) => ({
  id: s.id,
  name: s.name,
  state: s.caseCount === 0 ? "empty" : "ready",
  ...(s.caseCount === 0 && { next: "Add cases with evals.add-case or evals.sample-cases." }),
  agentId: s.agentId,
  caseCount: s.caseCount,
  createdAt: s.createdAt,
});

/**
 * A case as a result shows it: a neutral label ("case 3"), never its title, which is an excerpt of
 * the person's message and so conversation content.
 */
const caseRow = (c: EvalCaseView, n: number) => ({
  id: c.id,
  name: `case ${n}`,
  sourceConversationId: c.sourceConversationId,
  sourceRunId: c.sourceRunId,
  agentVersion: c.agentVersion,
  replayableSteps: c.replayableSteps,
});

/**
 * Eval operations of the `Platform` tool (spec §14): eval sets, their cases, runs and results,
 * all for org admins (`evals.manage`), like the routes. Cases and full results are copies of
 * conversation content: reading one is audited (`trajectory.viewed`, `eval.results_viewed`) with
 * the operation that did it.
 */
@Injectable()
export class EvalsOperations implements OnModuleInit {
  constructor(
    @Inject(PlatformOperations) private readonly registry: PlatformOperations,
    @Inject(EvalSetsService) private readonly sets: EvalSetsService,
    @Inject(EvalRunsService) private readonly runs: EvalRunsService,
    @Inject(KernelDb) private readonly kdb: KernelDb,
    @Inject(KernelConfigService) private readonly config: Pick<KernelConfigService, "get">,
  ) {}

  /** The position of a case in its set, from 1 (0 when it is not there): the case's label. */
  private async caseNo(ctx: OperationContext, setId: string, caseId: string): Promise<number> {
    const set = await orElse(() => this.sets.get(ctx.orgId, setId), null);
    return (set?.cases.findIndex((c) => c.id === caseId) ?? -1) + 1;
  }

  /** The set's eval-set row of the org, or the refusal the routes give. */
  private setCheck(ctx: OperationContext, setId: string): Promise<PrecheckResult> {
    return precheckBy(() => this.sets.get(ctx.orgId, setId));
  }

  /** Whether the set may take one more case (the configured maximum). */
  private async roomCheck(ctx: OperationContext, setId: string): Promise<PrecheckResult> {
    const found = await this.setCheck(ctx, setId);
    if (!found.ok) return found;
    const max = this.config.get().evals.maxCasesPerSet;
    const set = await this.sets.get(ctx.orgId, setId);
    return set.cases.length >= max
      ? {
          ok: false,
          code: "eval.too_many_cases",
          message: `The eval set already has ${max} cases, the most it can hold`,
        }
      : { ok: true };
  }

  onModuleInit(): void {
    this.registry.register([
      defineOperation({
        id: "evals.list-sets",
        description:
          "List the org's eval sets (org admins): name, agent, number of cases. Pages by 50: pass the returned next as params.cursor.",
        input: z.object({ cursor: Cursor.optional() }).strict(),
        example: {},
        authz: { orgAction: "evals.manage" },
        mirrors: ["GET /api/v1/orgs/:orgId/eval-sets"],
        extras: ["cursor"],
        confirm: "read",
        run: async (input, ctx) => {
          const all = (await this.sets.list(ctx.orgId)).map(setRow);
          return pageOf(all, startOf(input.cursor), PAGE);
        },
      }),
      defineOperation({
        id: "evals.get-set",
        description:
          "Read one eval set with its cases, labelled case 1, case 2, ... (source conversation and run ids, agent version, replayable steps). Case titles and content are conversation content and are never returned; an org admin reads them on the web.",
        input: z.object({ setId: EvalSetId }).strict(),
        example: { setId: "3b1f0c52-8d2a-4a57-9a43-6f1d2c9e7a10" },
        authz: { orgAction: "evals.manage" },
        mirrors: ["GET /api/v1/orgs/:orgId/eval-sets/:setId"],
        confirm: "read",
        errors: [
          { code: "eval.set_not_found", next: "Check the eval set id with evals.list-sets." },
        ],
        run: async (input, ctx) => {
          const { cases, ...set } = await this.sets.get(ctx.orgId, input.setId);
          return { set, cases: cases.map((c, i) => caseRow(c, i + 1)) };
        },
      }),
      defineOperation({
        id: "evals.create-set",
        description:
          "Create an eval set for one agent (org admins), optionally with a rubric the judge scores by. Add cases afterwards with evals.add-case or evals.sample-cases.",
        input: EvalSetCreateBody,
        example: {
          agentId: "7c1a5b0e-9a53-4c6b-8d64-2f5a1b0c3e77",
          name: "Refund questions",
          rubric: "The answer states the refund window and does not promise exceptions.",
        },
        authz: { orgAction: "evals.manage" },
        mirrors: ["POST /api/v1/orgs/:orgId/eval-sets"],
        confirm: "org",
        errors: [
          {
            code: "agent.not_found",
            next: "Check the agent id with agents.list; an eval set belongs to one agent of this org.",
          },
        ],
        precheck: async (i, ctx) => {
          const a = await this.kdb.db
            .selectFrom("agents")
            .where("agents.is_direct", "=", false)
            .select("id")
            .where("id", "=", i.agentId)
            .where("org_id", "=", ctx.orgId)
            .where("deleted_at", "is", null)
            .executeTakeFirst();
          return a === undefined
            ? { ok: false, code: "agent.not_found", message: "Agent not found" }
            : { ok: true };
        },
        summary: (i) => ({
          zh: `新建评测集「${named(i.name)}」（智能体 ${i.agentId}）`,
          en: `Create eval set "${named(i.name)}" for agent ${i.agentId}`,
        }),
        run: async (input, ctx) => ({
          set: setRow(
            await this.sets.create(
              ctx.orgId,
              ctx.actorAccountId,
              {
                agentId: input.agentId,
                name: input.name,
                ...(input.description !== undefined && { description: input.description }),
                ...(input.rubric !== undefined && { rubric: input.rubric }),
              },
              undefined,
              viaAgent("evals.create-set", ctx),
            ),
          ),
        }),
      }),
      defineOperation({
        id: "evals.update-set",
        description:
          "Change an eval set's name, description or rubric (org admins); send only the fields to change. A null rubric clears it.",
        input: EvalSetPatchBody.extend({ setId: EvalSetId })
          .strict()
          .refine(
            (v) => v.name !== undefined || v.description !== undefined || v.rubric !== undefined,
            {
              message: "Send at least one of name, description or rubric",
            },
          ),
        example: { setId: "3b1f0c52-8d2a-4a57-9a43-6f1d2c9e7a10", name: "Refund questions v2" },
        authz: { orgAction: "evals.manage" },
        mirrors: ["PATCH /api/v1/orgs/:orgId/eval-sets/:setId"],
        confirm: "org",
        errors: [
          { code: "eval.set_not_found", next: "Check the eval set id with evals.list-sets." },
        ],
        precheck: (i, ctx) => this.setCheck(ctx, i.setId),
        summary: async (i, ctx) => {
          const n = await evalSetName(this.sets, ctx, i.setId);
          return {
            zh: `修改评测集「${n}」`,
            en: `Update eval set "${n}"`,
          };
        },
        run: async (input, ctx) => {
          const { setId, ...patch } = input;
          return {
            set: setRow(
              await this.sets.update(
                ctx.orgId,
                ctx.actorAccountId,
                setId,
                {
                  ...(patch.name !== undefined && { name: patch.name }),
                  ...(patch.description !== undefined && { description: patch.description }),
                  ...(patch.rubric !== undefined && { rubric: patch.rubric }),
                },
                undefined,
                viaAgent("evals.update-set", ctx),
              ),
            ),
          };
        },
      }),
      defineOperation({
        id: "evals.delete-set",
        description:
          "Delete an eval set (org admins): its cases and their copied conversation content are removed, runs in progress are cancelled, past results disappear with it.",
        input: z.object({ setId: EvalSetId }).strict(),
        example: { setId: "3b1f0c52-8d2a-4a57-9a43-6f1d2c9e7a10" },
        authz: { orgAction: "evals.manage" },
        mirrors: ["DELETE /api/v1/orgs/:orgId/eval-sets/:setId"],
        confirm: "org",
        errors: [
          { code: "eval.set_not_found", next: "Check the eval set id with evals.list-sets." },
        ],
        precheck: (i, ctx) => precheckBy(() => this.sets.get(ctx.orgId, i.setId)),
        summary: async (i, ctx) => {
          const set = await orElse(() => this.sets.get(ctx.orgId, i.setId), null);
          const n = named(set?.name ?? i.setId);
          const cases = set?.cases.length ?? 0;
          return {
            zh: `删除评测集「${n}」：${cases} 个用例及其复制的对话内容将被删除，进行中的运行将被取消`,
            en: `Delete eval set "${n}": its ${cases} cases and their copied conversation content are removed and runs in progress are cancelled`,
          };
        },
        run: async (input, ctx) => {
          await this.sets.remove(
            ctx.orgId,
            ctx.actorAccountId,
            input.setId,
            undefined,
            viaAgent("evals.delete-set", ctx),
          );
          return { id: input.setId, deleted: true };
        },
      }),
      defineOperation({
        id: "evals.add-case",
        description:
          "Add one finished run of a conversation to an eval set as a case (org admins): a snapshot of that run is stored in the set. The conversation must belong to the set's agent.",
        input: EvalAddCaseBody.extend({ setId: EvalSetId }).strict(),
        example: {
          setId: "3b1f0c52-8d2a-4a57-9a43-6f1d2c9e7a10",
          conversationId: "5d2e8f1a-0b3c-4d5e-8f9a-1b2c3d4e5f60",
          runId: "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d",
        },
        authz: { orgAction: "evals.manage" },
        mirrors: ["POST /api/v1/orgs/:orgId/eval-sets/:setId/cases"],
        confirm: "org",
        errors: [
          { code: "eval.set_not_found", next: "Check the eval set id with evals.list-sets." },
          {
            code: "conversation.not_found",
            next: "The conversation or run is not in this org; check the ids on the conversation's page.",
          },
          {
            code: "eval.agent_mismatch",
            next: "The run belongs to another agent than the set's; add runs of the set's agent.",
          },
          { code: "eval.case_exists", next: "That run is already a case of the set." },
          {
            code: "eval.compact_not_replayable",
            next: "A manual compaction run has no step to replay; pick an ordinary run of the conversation.",
          },
          {
            code: "eval.too_many_cases",
            next: "The set is full; remove a case with evals.remove-case or use another set.",
          },
          {
            code: "eval.run_not_finished",
            next: "The run has not finished; add it after it ends.",
          },
          {
            code: "eval.case_too_large",
            next: "The run's snapshot is too large to store as a case.",
          },
        ],
        precheck: async (i, ctx) => {
          return precheckBy(() => this.sets.checkAddCase(ctx.orgId, i.setId, i));
        },
        summary: async (i, ctx) => {
          const n = await evalSetName(this.sets, ctx, i.setId);
          return {
            zh: `把对话 ${i.conversationId} 的一次运行加入评测集「${n}」作为用例`,
            en: `Add a run of conversation ${i.conversationId} to eval set "${n}" as a case`,
          };
        },
        run: async (input, ctx) => {
          const { setId, ...body } = input;
          const added = await this.sets.addCase(
            ctx.orgId,
            ctx.actorAccountId,
            setId,
            body,
            undefined,
            viaAgent("evals.add-case", ctx),
          );
          return { case: caseRow(added, await this.caseNo(ctx, setId, added.id)) };
        },
      }),
      defineOperation({
        id: "evals.sample-cases",
        description:
          "Add random finished runs of the set's agent to an eval set as cases (org admins), up to count, optionally within a time range, by status or with a minimum number of tool calls. Returns how many were added and skipped.",
        input: EvalSampleBody.extend({ setId: EvalSetId }).strict(),
        example: { setId: "3b1f0c52-8d2a-4a57-9a43-6f1d2c9e7a10", count: 10 },
        authz: { orgAction: "evals.manage" },
        mirrors: ["POST /api/v1/orgs/:orgId/eval-sets/:setId/cases/sample"],
        confirm: "org",
        errors: [
          { code: "eval.set_not_found", next: "Check the eval set id with evals.list-sets." },
          {
            code: "eval.too_many_cases",
            next: "The set is full; remove a case with evals.remove-case or use another set.",
          },
        ],
        precheck: (i, ctx) => this.roomCheck(ctx, i.setId),
        summary: async (i, ctx) => {
          const n = await evalSetName(this.sets, ctx, i.setId);
          return {
            zh: `从评测集「${n}」的智能体的历史运行中随机抽样至多 ${i.count} 个用例`,
            en: `Sample up to ${i.count} cases from the history of the agent of eval set "${n}"`,
          };
        },
        run: async (input, ctx) => {
          const { setId, ...body } = input;
          return this.sets.sample(
            ctx.orgId,
            ctx.actorAccountId,
            setId,
            {
              count: body.count,
              ...(body.from !== undefined && { from: body.from }),
              ...(body.to !== undefined && { to: body.to }),
              ...(body.status !== undefined && { status: body.status }),
              ...(body.minToolCalls !== undefined && { minToolCalls: body.minToolCalls }),
            },
            undefined,
            viaAgent("evals.sample-cases", ctx),
          );
        },
      }),
      defineOperation({
        id: "evals.get-case",
        description:
          "Read one eval case's metadata (org admins): its label in the set, source conversation and run ids, agent version and how many steps can be replayed. The case's messages and trajectory are conversation content and are never returned; an org admin reads them on the web.",
        input: z.object({ setId: EvalSetId, caseId: CaseId }).strict(),
        example: {
          setId: "3b1f0c52-8d2a-4a57-9a43-6f1d2c9e7a10",
          caseId: "6e5d4c3b-2a19-4f08-9e7d-6c5b4a392817",
        },
        authz: { orgAction: "evals.manage" },
        mirrors: ["GET /api/v1/orgs/:orgId/eval-sets/:setId/cases/:caseId"],
        confirm: "read",
        errors: [
          { code: "eval.set_not_found", next: "Check the eval set id with evals.list-sets." },
          {
            code: "eval.case_not_found",
            next: "Check the case id with evals.get-set.",
          },
        ],
        run: async (input, ctx) => {
          const set = await this.sets.get(ctx.orgId, input.setId);
          const i = set.cases.findIndex((c) => c.id === input.caseId);
          const found = set.cases[i];
          if (found === undefined) throw new ApiError("eval.case_not_found", "Eval case not found");
          return { case: caseRow(found, i + 1) };
        },
      }),
      defineOperation({
        id: "evals.remove-case",
        description:
          "Remove one case from an eval set (org admins); its copied conversation content and its results are deleted. Use the case id from evals.get-set.",
        input: z.object({ setId: EvalSetId, caseId: CaseId }).strict(),
        example: {
          setId: "3b1f0c52-8d2a-4a57-9a43-6f1d2c9e7a10",
          caseId: "6e5d4c3b-2a19-4f08-9e7d-6c5b4a392817",
        },
        authz: { orgAction: "evals.manage" },
        mirrors: ["DELETE /api/v1/orgs/:orgId/eval-sets/:setId/cases/:caseId"],
        confirm: "org",
        errors: [
          { code: "eval.set_not_found", next: "Check the eval set id with evals.list-sets." },
          { code: "eval.case_not_found", next: "Check the case id with evals.get-set." },
        ],
        precheck: async (i, ctx) => {
          const found = await this.setCheck(ctx, i.setId);
          if (!found.ok) return found;
          return (await this.caseNo(ctx, i.setId, i.caseId)) === 0
            ? { ok: false, code: "eval.case_not_found", message: "Eval case not found" }
            : { ok: true };
        },
        summary: async (i, ctx) => {
          const set = await orElse(() => this.sets.get(ctx.orgId, i.setId), null);
          const no = (set?.cases.findIndex((c) => c.id === i.caseId) ?? -1) + 1;
          const label = no === 0 ? i.caseId : `case ${no}`;
          const n = named(set?.name ?? i.setId);
          return {
            zh: `从评测集「${n}」移除用例 ${label}`,
            en: `Remove ${label} from eval set "${n}"`,
          };
        },
        run: async (input, ctx) => {
          await this.sets.removeCase(
            ctx.orgId,
            ctx.actorAccountId,
            input.setId,
            input.caseId,
            undefined,
            viaAgent("evals.remove-case", ctx),
          );
          return { id: input.caseId, removed: true };
        },
      }),
      ...buildEvalRunOps({
        sets: this.sets,
        runs: this.runs,
        kdb: this.kdb,
      }),
    ]);
  }
}
