import { Controller, Delete, Get, HttpCode, Inject, Post } from "@nestjs/common";
import {
  CurrentPrincipal,
  type Principal,
  requireUser,
  SessionOnly,
} from "../identity/principal.js";
import { ZBody, ZParam } from "../infra/validation/zod-params.js";
import { CurrentOrg, OrgAction, type OrgContext } from "../orgs/org.guard.js";
import { Delegations } from "./delegations.service.js";
import { DeviceProjectsService } from "./device-projects.service.js";
import { DeviceParamsDto } from "./dto.js";
import {
  ConfirmPathDto,
  ConsentDto,
  DelegationInputDto,
  DelegationParamsDto,
  LowerDto,
  RetireDto,
  RevisionDto,
} from "./owner-decisions.dto.js";
import { OwnerDecisions } from "./owner-decisions.service.js";

@Controller("api/v1/orgs/:orgId/devices")
export class OwnerDecisionsController {
  constructor(
    @Inject(Delegations) private readonly delegations: Delegations,
    @Inject(OwnerDecisions) private readonly decisions: OwnerDecisions,
    @Inject(DeviceProjectsService) private readonly projects: DeviceProjectsService,
  ) {}
  @Get(":id/delegations")
  @SessionOnly()
  @OrgAction("approvals.decide")
  async listDelegations(
    @CurrentOrg() org: OrgContext,
    @CurrentPrincipal() p: Principal,
    @ZParam(DeviceParamsDto) params: DeviceParamsDto,
  ) {
    const who = { orgId: org.orgId, deviceId: params.id, accountId: requireUser(p).account.id };
    return this.delegations.list(who);
  }
  @Post(":id/delegations")
  @SessionOnly()
  @OrgAction("approvals.decide")
  async delegate(
    @CurrentOrg() org: OrgContext,
    @CurrentPrincipal() p: Principal,
    @ZParam(DeviceParamsDto) params: DeviceParamsDto,
    @ZBody(DelegationInputDto) body: DelegationInputDto,
  ) {
    const who = { orgId: org.orgId, deviceId: params.id, accountId: requireUser(p).account.id };
    return this.delegations.grant(who, body);
  }
  @Delete(":id/delegations/:delegationId")
  @HttpCode(204)
  @SessionOnly()
  @OrgAction("approvals.decide")
  async revoke(
    @CurrentOrg() org: OrgContext,
    @CurrentPrincipal() p: Principal,
    @ZParam(DelegationParamsDto) params: DelegationParamsDto,
    @ZBody(RevisionDto) body: RevisionDto,
  ) {
    const who = { orgId: org.orgId, deviceId: params.id, accountId: requireUser(p).account.id };
    await this.delegations.revoke(who, params.delegationId, body.expectedRevision);
  }
  @Get(":id/machine-consents")
  @SessionOnly()
  @OrgAction("approvals.decide")
  async consents(
    @CurrentOrg() org: OrgContext,
    @CurrentPrincipal() p: Principal,
    @ZParam(DeviceParamsDto) params: DeviceParamsDto,
  ) {
    const who = { orgId: org.orgId, deviceId: params.id, accountId: requireUser(p).account.id };
    return this.decisions.list(who);
  }
  @Post(":id/machine-consents")
  @SessionOnly()
  @OrgAction("approvals.decide")
  async enable(
    @CurrentOrg() org: OrgContext,
    @CurrentPrincipal() p: Principal,
    @ZParam(DeviceParamsDto) params: DeviceParamsDto,
    @ZBody(ConsentDto) body: ConsentDto,
  ) {
    const who = { orgId: org.orgId, deviceId: params.id, accountId: requireUser(p).account.id };
    return this.decisions.change(who, body, true);
  }
  @Delete(":id/machine-consents")
  @HttpCode(204)
  @SessionOnly()
  @OrgAction("approvals.decide")
  async withdraw(
    @CurrentOrg() org: OrgContext,
    @CurrentPrincipal() p: Principal,
    @ZParam(DeviceParamsDto) params: DeviceParamsDto,
    @ZBody(ConsentDto) body: ConsentDto,
  ) {
    const who = { orgId: org.orgId, deviceId: params.id, accountId: requireUser(p).account.id };
    await this.decisions.change(who, body, false);
  }
  @Post(":id/lower-ceiling")
  @SessionOnly()
  @OrgAction("approvals.decide")
  async lower(
    @CurrentOrg() org: OrgContext,
    @CurrentPrincipal() p: Principal,
    @ZParam(DeviceParamsDto) params: DeviceParamsDto,
    @ZBody(LowerDto) body: LowerDto,
  ) {
    const who = { orgId: org.orgId, deviceId: params.id, accountId: requireUser(p).account.id };
    return this.decisions.lower(who, body);
  }
  @Post(":id/retire-old-work")
  @SessionOnly()
  @OrgAction("approvals.decide")
  async retire(
    @CurrentOrg() org: OrgContext,
    @CurrentPrincipal() p: Principal,
    @ZParam(DeviceParamsDto) params: DeviceParamsDto,
    @ZBody(RetireDto) body: RetireDto,
  ) {
    const who = { orgId: org.orgId, deviceId: params.id, accountId: requireUser(p).account.id };
    return this.decisions.retire(who, body);
  }
  @Post(":id/projects/confirm")
  @SessionOnly()
  @OrgAction("approvals.decide")
  async confirm(
    @CurrentOrg() org: OrgContext,
    @CurrentPrincipal() p: Principal,
    @ZParam(DeviceParamsDto) params: DeviceParamsDto,
    @ZBody(ConfirmPathDto) body: ConfirmPathDto,
  ) {
    const who = { orgId: org.orgId, deviceId: params.id, accountId: requireUser(p).account.id };
    return this.projects.confirm(who, body);
  }
}
