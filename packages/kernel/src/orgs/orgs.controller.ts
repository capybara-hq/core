import { Controller, Delete, Get, HttpCode, Inject, Param, Patch, Post } from "@nestjs/common";
import { z } from "zod";
import { ApiError } from "../errors.js";
import { type ApiTokenRecord, ApiTokenService, FutureIsoDate } from "../identity/api-tokens.js";
import {
  CurrentPrincipal,
  type Principal,
  patTokenId,
  requireUser,
  SessionOnly,
} from "../identity/principal.js";
import { SessionStepUp } from "../identity/session-step-up.js";
import type { Page } from "../infra/paging/paged-read.js";
import { createZodDto } from "../infra/validation/create-zod-dto.js";
import { ZBody, ZParam, ZQuery } from "../infra/validation/zod-params.js";
import { MemberBudgetBody } from "../models/budget-policy.js";
import { type Member, type MemberDirectoryEntry, MembersService } from "./members.service.js";
import { OrgNetworkAllowances } from "./network-allowances.service.js";
import { CurrentOrg, OrgAction, type OrgContext } from "./org.guard.js";
import {
  MemberListQuery,
  MemberParams,
  MemberRoleBody,
  type NetworkAllowanceView,
  networkAllowanceView,
  OrgUpdateBody,
} from "./orgs.schemas.js";
import { type DeletionPreview, type Org, OrgsService } from "./orgs.service.js";
import type { OrgRole } from "./roles.js";

const OrgDeletionBody = createZodDto(
  z
    .object({ count: z.number().int().nonnegative(), revision: z.string().regex(/^[a-f0-9]{64}$/) })
    .optional(),
  "OrgDeletionBody",
);
const CreateSchema = z.object({
  name: z.string().min(1).max(100),
  slug: z.string().min(1).max(40).optional(),
});
class OrgCreateBody extends createZodDto(CreateSchema, "OrgCreateBody") {}
class OrgUpdateBodyDto extends createZodDto(OrgUpdateBody, "OrgUpdateBody") {}
const TransferSchema = z.object({ toAccountId: z.string().min(1) });
class OrgTransferBody extends createZodDto(TransferSchema, "OrgTransferBody") {}
const ServiceTokenSchema = z.object({
  name: z.string().min(1).max(100),
  role: z.enum(["admin", "member", "guest"]),
  expiresAt: FutureIsoDate.optional(),
});
class ServiceTokenBody extends createZodDto(ServiceTokenSchema, "ServiceTokenBody") {}
class MemberBudgetDto extends createZodDto(MemberBudgetBody, "MemberBudget") {}
class MemberRoleBodyDto extends createZodDto(MemberRoleBody, "MemberRoleBody") {}
class MemberParamsDto extends createZodDto(MemberParams, "MemberParams") {}
class MemberListQueryDto extends createZodDto(MemberListQuery, "MemberListQuery") {}

/** 组织与成员（`/api/v1/orgs`）。组织级路由由 `@OrgAction` + OrgGuard 每请求实时鉴权。 */
@Controller("api/v1/orgs")
export class OrgsController {
  constructor(
    @Inject(OrgsService) private readonly orgs: OrgsService,
    @Inject(MembersService) private readonly members: MembersService,
    @Inject(ApiTokenService) private readonly tokens: ApiTokenService,
    @Inject(OrgNetworkAllowances) private readonly allowances: OrgNetworkAllowances,
    @Inject(SessionStepUp) private readonly stepUp: SessionStepUp,
  ) {}

  @Post()
  @SessionOnly()
  async create(
    @CurrentPrincipal() principal: Principal,
    @ZBody(OrgCreateBody) body: z.infer<typeof CreateSchema>,
  ): Promise<{ org: Org; role: "owner" }> {
    const p = requireUser(principal);
    const org = await this.orgs.create(body, p.account, { actorTokenId: patTokenId(p) });
    return { org, role: "owner" };
  }

  @Get()
  async list(
    @CurrentPrincipal() principal: Principal,
  ): Promise<{ orgs: (Org & { role: OrgRole })[] }> {
    const p = requireUser(principal);
    return { orgs: await this.orgs.listForAccount(p.account.id) };
  }

  @Get(":orgId")
  @OrgAction("org.read")
  async get(@CurrentOrg() org: OrgContext): Promise<{ org: Org; role: OrgRole }> {
    const found = await this.orgs.get(org.orgId);
    if (!found) throw new ApiError("org.not_found", "Organization not found");
    return { org: found, role: org.role };
  }

  @Patch(":orgId")
  @OrgAction("org.update")
  async update(
    @CurrentPrincipal() principal: Principal,
    @CurrentOrg() org: OrgContext,
    @ZBody(OrgUpdateBodyDto) body: z.infer<typeof OrgUpdateBody>,
  ): Promise<{ org: Org }> {
    const p = requireUser(principal);
    return { org: await this.orgs.update(org.orgId, body, p.account, patTokenId(p)) };
  }

  @Get(":orgId/deletion-preview")
  @SessionOnly()
  @OrgAction("org.delete")
  deletionPreview(@CurrentOrg() org: OrgContext): Promise<DeletionPreview> {
    return this.orgs.deletionPreview(org.orgId);
  }

  @Delete(":orgId")
  @SessionOnly()
  @OrgAction("org.delete")
  @HttpCode(204)
  async remove(
    @ZBody(OrgDeletionBody) preview: DeletionPreview | undefined,
    @CurrentPrincipal() principal: Principal,
    @CurrentOrg() org: OrgContext,
  ): Promise<void> {
    const p = requireUser(principal);
    await this.orgs.softDelete(org.orgId, p.account, patTokenId(p), preview);
  }

  @Post(":orgId/transfer")
  @SessionOnly()
  @OrgAction("org.transfer")
  @HttpCode(204)
  async transfer(
    @CurrentPrincipal() principal: Principal,
    @CurrentOrg() org: OrgContext,
    @ZBody(OrgTransferBody) body: z.infer<typeof TransferSchema>,
  ): Promise<void> {
    const p = requireUser(principal);
    await this.members.transferOwnership(org.orgId, p.account.id, body.toAccountId, patTokenId(p));
  }

  @Post(":orgId/leave")
  @SessionOnly()
  @OrgAction("org.read")
  @HttpCode(204)
  async leave(
    @CurrentPrincipal() principal: Principal,
    @CurrentOrg() org: OrgContext,
  ): Promise<void> {
    const p = requireUser(principal);
    await this.members.leave(org.orgId, p.account.id, patTokenId(p));
  }

  @Get(":orgId/members")
  @OrgAction("org.members.read")
  async listMembers(
    @CurrentOrg() org: OrgContext,
    @ZQuery(MemberListQueryDto) q: z.infer<typeof MemberListQuery>,
  ): Promise<Page<Member>> {
    return this.members.page(org.orgId, {
      page: q.page,
      size: q.size,
      ...(q.q !== undefined && { q: q.q }),
    });
  }

  /**
   * Every member at once in the compact directory shape (account id, name, email, avatar, role,
   * anonymous), for the web's owner pickers and member names; the members table pages
   * `GET :orgId/members`. Readable by whoever may read that list.
   */
  @Get(":orgId/members/directory")
  @OrgAction("org.members.read")
  async memberDirectory(
    @CurrentOrg() org: OrgContext,
  ): Promise<{ members: MemberDirectoryEntry[] }> {
    return { members: await this.members.directory(org.orgId) };
  }

  /**
   * The internal endpoints a super admin lets this org's extension requests reach (plugin safe
   * fetch spec), read-only for org admins so a refused request is explainable; members get 403.
   */
  @Get(":orgId/network-allowances")
  @OrgAction("org.update")
  async listNetworkAllowances(
    @CurrentOrg() org: OrgContext,
  ): Promise<{ allowances: NetworkAllowanceView[] }> {
    return { allowances: (await this.allowances.list(org.orgId)).map(networkAllowanceView) };
  }

  @Get(":orgId/members/:accountId/model-budget")
  @OrgAction("org.members.manage")
  modelBudget(
    @CurrentOrg() org: OrgContext,
    @ZParam(MemberParamsDto) { accountId }: z.infer<typeof MemberParams>,
  ) {
    return this.members.modelBudget(org.orgId, accountId);
  }

  @Patch(":orgId/members/:accountId/model-budget")
  @OrgAction("org.members.manage")
  setModelBudget(
    @CurrentPrincipal() principal: Principal,
    @CurrentOrg() org: OrgContext,
    @ZParam(MemberParamsDto) { accountId }: z.infer<typeof MemberParams>,
    @ZBody(MemberBudgetDto) body: z.infer<typeof MemberBudgetBody>,
  ) {
    const person = requireUser(principal);
    return this.members.setModelBudget(
      org.orgId,
      accountId,
      body.budget,
      person.account.id,
      patTokenId(person),
    );
  }

  @Patch(":orgId/members/:accountId")
  @OrgAction("org.members.manage")
  async changeRole(
    @CurrentPrincipal() principal: Principal,
    @CurrentOrg() org: OrgContext,
    @ZParam(MemberParamsDto) { accountId }: z.infer<typeof MemberParams>,
    @ZBody(MemberRoleBodyDto) body: z.infer<typeof MemberRoleBody>,
  ): Promise<{ accountId: string; role: OrgRole }> {
    const p = requireUser(principal);
    await this.members.changeRole(org.orgId, accountId, body.role, p.account.id, patTokenId(p));
    return { accountId, role: body.role };
  }

  @Delete(":orgId/members/:accountId")
  @OrgAction("org.members.manage")
  @HttpCode(204)
  async removeMember(
    @CurrentPrincipal() principal: Principal,
    @CurrentOrg() org: OrgContext,
    @ZParam(MemberParamsDto) { accountId }: z.infer<typeof MemberParams>,
  ): Promise<void> {
    const p = requireUser(principal);
    await this.members.remove(org.orgId, accountId, p.account.id, patTokenId(p));
  }

  @Post(":orgId/service-tokens")
  @OrgAction("org.tokens.manage")
  @SessionOnly()
  async createServiceToken(
    @CurrentPrincipal() principal: Principal,
    @CurrentOrg() org: OrgContext,
    @ZBody(ServiceTokenBody) body: z.infer<typeof ServiceTokenSchema>,
  ): Promise<{ token: string; record: ApiTokenRecord }> {
    const p = requireUser(principal);
    await this.stepUp.requireRecent(p);
    return this.tokens.createServiceAs(org.orgId, p.account.id, body);
  }

  @Get(":orgId/service-tokens")
  @OrgAction("org.tokens.manage")
  @SessionOnly()
  async listServiceTokens(@CurrentOrg() org: OrgContext): Promise<{ tokens: ApiTokenRecord[] }> {
    return { tokens: await this.tokens.list({ orgId: org.orgId }) };
  }

  @Delete(":orgId/service-tokens/:tokenId")
  @OrgAction("org.tokens.manage")
  @SessionOnly()
  @HttpCode(204)
  async revokeServiceToken(
    @CurrentPrincipal() principal: Principal,
    @CurrentOrg() org: OrgContext,
    @Param("tokenId") tokenId: string,
  ): Promise<void> {
    const p = requireUser(principal);
    await this.tokens.revokeServiceAs(org.orgId, tokenId, p.account.id);
  }
}
