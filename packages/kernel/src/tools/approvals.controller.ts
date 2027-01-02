import { Controller, Delete, Get, Header, HttpCode, Inject, Param, Post } from "@nestjs/common";
import { z } from "zod";
import { NETWORK_ASK_MAX_HOSTS, NETWORK_HOST_MAX_CHARS } from "../conversations/events.js";
import {
  CurrentPrincipal,
  type Principal,
  patTokenId,
  requireUser,
  SessionOnly,
} from "../identity/principal.js";
import { createZodDto } from "../infra/validation/create-zod-dto.js";
import { ZBody, ZQuery } from "../infra/validation/zod-params.js";
import { CurrentOrg, OrgAction, type OrgContext } from "../orgs/org.guard.js";
import { PERSON_FIELD_MAX_BYTES, PERSON_FIELDS_MAX } from "../platform/person-fields.js";
import { CONTROL_OR_HIDDEN_RE } from "../text.js";
import { ApprovalsListQuerySchema } from "./approvals.schemas.js";
import {
  APPROVAL_DENY_REASON_MAX_CHARS,
  type ApprovalPublicRecord,
  ApprovalsService,
  type ApprovalView,
  publicRecord,
  type ToolGrantView,
} from "./approvals.service.js";

const ListQuery = ApprovalsListQuerySchema;
/** The longest input path: the person field paths' own limit (`askPerson`). */
const INPUT_PATH_MAX_CHARS = 200;

const DecisionFields = z
  .object({
    decision: z.enum(["approve", "deny"]),
    scope: z.enum(["once", "session", "always"]).optional(),
    digest: z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .optional(),
    note: z.string().max(1000).optional(),
    /** Only with `deny`: passed to the model with the denied call's result. */
    // no control characters but newline and tab, and no format characters (bidi, invisible; ZWNJ
    // and ZWJ allowed): the title rule (final review m1; PG also rejects NUL)
    reason: z
      .string()
      .trim()
      .min(1)
      .max(APPROVAL_DENY_REASON_MAX_CHARS)
      .refine(
        (r) => !CONTROL_OR_HIDDEN_RE.test(r.replace(/[\n\t]/g, " ")),
        "reason must not contain control or format characters",
      )
      .optional(),
    /**
     * A network ask only: the hosts allowed, a subset of those asked (absent: all of them); the
     * others count as denied.
     */
    hosts: z
      .array(z.string().min(1).max(NETWORK_HOST_MAX_CHARS))
      .min(1)
      .max(NETWORK_ASK_MAX_HOSTS)
      .optional(),
    /**
     * An approval with person fields only: the values the person entered on the card, by field
     * path (platform web parity spec §4.2). Never logged, never stored but sealed.
     */
    inputs: z
      // the value's max counts characters (a cheap upper bound); the 16 KiB byte limit is
      // checkPersonValue's, in the decision
      .record(z.string().min(1).max(INPUT_PATH_MAX_CHARS), z.string().max(PERSON_FIELD_MAX_BYTES))
      .refine((r) => Object.keys(r).length <= PERSON_FIELDS_MAX, {
        message: `At most ${PERSON_FIELDS_MAX} inputs`,
      })
      .optional(),
  })
  .strict()
  .refine((b) => b.inputs === undefined || b.decision === "approve", {
    path: ["inputs"],
    message: "Inputs can only be given with approve",
  })
  .refine((b) => b.reason === undefined || b.decision === "deny", {
    path: ["reason"],
    message: "A reason can only be given with deny",
  })
  .refine((b) => b.hosts === undefined || b.decision === "approve", {
    path: ["hosts"],
    message: "Hosts can only be given with approve",
  });

// Denying grants nothing, even if the client sent stale or malformed review evidence.
const DecisionBody = z.preprocess((body) => {
  if (body && typeof body === "object" && "decision" in body && body.decision === "deny") {
    return { ...body, digest: undefined };
  }
  return body;
}, DecisionFields);

class ApprovalsListQuery extends createZodDto(ListQuery, "ApprovalsListQuery") {}
class ApprovalDecisionBody extends createZodDto(DecisionBody, "ApprovalDecisionBody") {}

/**
 * 工具调用审批（`/api/v1/orgs/:orgId/approvals`，`approvals.decide`：访客起、仅限用户主体——agent 不能审批，R2）。
 * 能否看到 / 处理某条审批由 `requested_for` / `approver_role` 判定（见 `ApprovalsService`），看不到的一律 404。
 */
@Controller("api/v1/orgs/:orgId/approvals")
export class ApprovalsController {
  constructor(@Inject(ApprovalsService) private readonly approvals: ApprovalsService) {}

  @Get()
  @OrgAction("approvals.decide")
  async list(
    @CurrentPrincipal() principal: Principal,
    @CurrentOrg() org: OrgContext,
    @ZQuery(ApprovalsListQuery) q: z.infer<typeof ListQuery>,
  ): Promise<{ approvals: ApprovalView[] }> {
    const p = requireUser(principal);
    return { approvals: await this.approvals.list(org.orgId, p.account.id, q.status) };
  }

  @Get(":id")
  @Header("Cache-Control", "private, no-store")
  @OrgAction("approvals.decide")
  async get(
    @CurrentPrincipal() principal: Principal,
    @CurrentOrg() org: OrgContext,
    @Param("id") id: string,
  ): Promise<{ approval: ApprovalView }> {
    const p = requireUser(principal);
    return { approval: await this.approvals.get(org.orgId, id, p.account.id, p) };
  }

  @SessionOnly()
  @Post(":id/decision")
  @HttpCode(200)
  @OrgAction("approvals.decide")
  async decide(
    @CurrentPrincipal() principal: Principal,
    @CurrentOrg() org: OrgContext,
    @Param("id") id: string,
    @ZBody(ApprovalDecisionBody) body: z.infer<typeof DecisionBody>,
  ): Promise<{ approval: ApprovalPublicRecord }> {
    // A network ask's kept command result stays in the kernel.
    return {
      approval: publicRecord(await this.approvals.decide(org.orgId, id, principal, body)),
    };
  }
}

/** 本人的「以后都允许」授权（`/api/v1/orgs/:orgId/me/tool-grants`）：查看与撤销，只动自己的。 */
@Controller("api/v1/orgs/:orgId/me/tool-grants")
export class ToolGrantsController {
  constructor(@Inject(ApprovalsService) private readonly approvals: ApprovalsService) {}

  @Get()
  @SessionOnly()
  @OrgAction("approvals.decide")
  async list(
    @CurrentPrincipal() principal: Principal,
    @CurrentOrg() org: OrgContext,
  ): Promise<{ grants: ToolGrantView[] }> {
    const p = requireUser(principal);
    return { grants: await this.approvals.listGrants(org.orgId, p.account.id) };
  }

  @Delete(":agentId/:toolKey")
  @HttpCode(204)
  @OrgAction("approvals.decide")
  async revoke(
    @CurrentPrincipal() principal: Principal,
    @CurrentOrg() org: OrgContext,
    @Param("agentId") agentId: string,
    @Param("toolKey") toolKey: string,
  ): Promise<void> {
    const p = requireUser(principal);
    await this.approvals.revokeGrant(org.orgId, p.account.id, agentId, toolKey, patTokenId(p));
  }
}
