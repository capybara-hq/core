import { Controller, Get, Inject, Patch, Put } from "@nestjs/common";
import type { z } from "zod";
import {
  CurrentPrincipal,
  type Principal,
  patTokenId,
  requireUser,
  SessionOnly,
  SuperAdmin,
} from "../../identity/principal.js";
import { SessionStepUp } from "../../identity/session-step-up.js";
import { createZodDto } from "../../infra/validation/create-zod-dto.js";
import { ZBody, ZParam } from "../../infra/validation/zod-params.js";
import { ExtensionAdmin } from "../admin-view.js";
import { CapacityOverrides } from "./capacity-overrides.js";
import {
  CapacityParams,
  DeploymentCapacityModeBody,
  DeploymentCapacityPatch,
  OrgCapacityModeBody,
  OrgCapacityParams,
  OrgCapacityPatch,
} from "./capacity-overrides.schemas.js";

class CapacityPath extends createZodDto(CapacityParams, "CapacityPath") {}
class OrgCapacityPath extends createZodDto(OrgCapacityParams, "OrgCapacityPath") {}
class CapacityPatchDto extends createZodDto(DeploymentCapacityPatch, "CapacityPatch") {}
class OrgCapacityPatchDto extends createZodDto(OrgCapacityPatch, "OrgCapacityPatch") {}
class CapacityModeDto extends createZodDto(DeploymentCapacityModeBody, "CapacityMode") {}
class OrgCapacityModeDto extends createZodDto(OrgCapacityModeBody, "OrgCapacityMode") {}

@Controller("api/v1/admin/extensions")
@SuperAdmin()
export class CapacityOverridesController {
  constructor(
    @Inject(CapacityOverrides) private readonly overrides: CapacityOverrides,
    @Inject(ExtensionAdmin) private readonly admin: ExtensionAdmin,
    @Inject(SessionStepUp) private readonly stepUp: SessionStepUp,
  ) {}

  @Get(":name/capacity")
  async deployment(@ZParam(CapacityPath) { name }: z.infer<typeof CapacityParams>) {
    await this.admin.assertKnown(name);
    return { overrides: await this.overrides.view(name, null) };
  }

  @Get(":name/capacity/orgs/:targetOrgId")
  async org(@ZParam(OrgCapacityPath) { name, targetOrgId }: z.infer<typeof OrgCapacityParams>) {
    await this.admin.assertKnown(name);
    return { overrides: await this.overrides.view(name, targetOrgId) };
  }

  @Patch(":name/capacity")
  async patchDeployment(
    @ZParam(CapacityPath) { name }: z.infer<typeof CapacityParams>,
    @ZBody(CapacityPatchDto) body: z.infer<typeof DeploymentCapacityPatch>,
    @CurrentPrincipal() principal: Principal,
  ) {
    const actor = requireUser(principal);
    await this.admin.assertKnown(name);
    return {
      overrides: await this.overrides.patch(name, null, body, {
        accountId: actor.account.id,
        tokenId: patTokenId(actor),
      }),
    };
  }

  @Patch(":name/capacity/orgs/:targetOrgId")
  async patchOrg(
    @ZParam(OrgCapacityPath) { name, targetOrgId }: z.infer<typeof OrgCapacityParams>,
    @ZBody(OrgCapacityPatchDto) body: z.infer<typeof OrgCapacityPatch>,
    @CurrentPrincipal() principal: Principal,
  ) {
    const actor = requireUser(principal);
    await this.admin.assertKnown(name);
    return {
      overrides: await this.overrides.patch(name, targetOrgId, body, {
        accountId: actor.account.id,
        tokenId: patTokenId(actor),
      }),
    };
  }

  @Put(":name/capacity/mode")
  @SessionOnly()
  async deploymentMode(
    @ZParam(CapacityPath) { name }: z.infer<typeof CapacityParams>,
    @ZBody(CapacityModeDto) body: z.infer<typeof DeploymentCapacityModeBody>,
    @CurrentPrincipal() principal: Principal,
  ) {
    const actor = requireUser(principal);
    await this.admin.assertKnown(name);
    return {
      overrides: await this.overrides.patch(name, null, body, {
        accountId: actor.account.id,
        requireRecentBrowser: () => this.stepUp.requireRecent(actor, { browserOnly: true }),
      }),
    };
  }

  @Put(":name/capacity/orgs/:targetOrgId/mode")
  @SessionOnly()
  async orgMode(
    @ZParam(OrgCapacityPath) { name, targetOrgId }: z.infer<typeof OrgCapacityParams>,
    @ZBody(OrgCapacityModeDto) body: z.infer<typeof OrgCapacityModeBody>,
    @CurrentPrincipal() principal: Principal,
  ) {
    const actor = requireUser(principal);
    await this.admin.assertKnown(name);
    return {
      overrides: await this.overrides.patch(name, targetOrgId, body, {
        accountId: actor.account.id,
        requireRecentBrowser: () => this.stepUp.requireRecent(actor, { browserOnly: true }),
      }),
    };
  }
}
