import { Controller, Get, Inject, Post } from "@nestjs/common";
import { z } from "zod";
import { DeviceParamsDto } from "../devices/dto.js";
import {
  CurrentPrincipal,
  type Principal,
  requireUser,
  SessionOnly,
} from "../identity/principal.js";
import { createZodDto } from "../infra/validation/create-zod-dto.js";
import { ZBody, ZParam } from "../infra/validation/zod-params.js";
import { CurrentOrg, OrgAction, type OrgContext } from "../orgs/org.guard.js";
import { HostIntents } from "./host-intents.js";

class HostDecisionDto extends createZodDto(
  z.strictObject({ intentId: z.uuid(), allow: z.boolean() }),
  "HostDecision",
) {}
@Controller("api/v1/orgs/:orgId/devices")
export class HostDecisionsController {
  constructor(@Inject(HostIntents) private readonly intents: HostIntents) {}
  @Get(":id/host-decisions")
  @SessionOnly()
  @OrgAction("approvals.decide")
  async list(
    @CurrentOrg() org: OrgContext,
    @CurrentPrincipal() p: Principal,
    @ZParam(DeviceParamsDto) params: DeviceParamsDto,
  ) {
    return this.intents.list({
      orgId: org.orgId,
      accountId: requireUser(p).account.id,
      deviceId: params.id,
    });
  }
  @Post(":id/host-decisions")
  @SessionOnly()
  @OrgAction("approvals.decide")
  async decide(
    @CurrentOrg() org: OrgContext,
    @CurrentPrincipal() p: Principal,
    @ZParam(DeviceParamsDto) params: DeviceParamsDto,
    @ZBody(HostDecisionDto) body: HostDecisionDto,
  ) {
    return this.intents.decide(
      { orgId: org.orgId, accountId: requireUser(p).account.id, deviceId: params.id },
      body.intentId,
      body.allow,
    );
  }
}
