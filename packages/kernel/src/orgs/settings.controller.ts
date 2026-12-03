import { Controller, Get, Inject, Patch } from "@nestjs/common";
import {
  CurrentPrincipal,
  type Principal,
  patTokenId,
  requireUser,
} from "../identity/principal.js";
import { createZodDto } from "../infra/validation/create-zod-dto.js";
import { ZBody, ZQuery } from "../infra/validation/zod-params.js";
import { resolveModelBudgets } from "../models/budget-policy.js";
import { resolveRetention } from "../retention/policy.js";
import { CurrentOrg, OrgAction, type OrgContext } from "./org.guard.js";
import {
  type OrgSecurityPatch,
  OrgSecurityPatchSchema,
  type OrgSecurityQuery,
  OrgSecurityQuerySchema,
  OrgSecuritySettingsService,
} from "./security-settings.service.js";
import {
  type OrgSettingsPatch,
  OrgSettingsPatchSchema,
  type OrgSettingsResponse,
  OrgSettingsService,
} from "./settings.service.js";

class OrgSettingsPatchBody extends createZodDto(OrgSettingsPatchSchema, "OrgSettingsPatch") {}

/** Organization settings, readable by members and writable by org admins. */
@Controller("api/v1/orgs/:orgId/settings")
export class OrgSettingsController {
  constructor(@Inject(OrgSettingsService) private readonly settings: OrgSettingsService) {}

  @Get()
  @OrgAction("org.read")
  get(
    @CurrentPrincipal() principal: Principal,
    @CurrentOrg() org: OrgContext,
  ): Promise<OrgSettingsResponse> {
    return this.settings.view(org.orgId, principal.kind === "user" ? org.role : null);
  }

  @Patch()
  @OrgAction("org.update")
  async update(
    @CurrentPrincipal() principal: Principal,
    @CurrentOrg() org: OrgContext,
    @ZBody(OrgSettingsPatchBody) body: OrgSettingsPatch,
  ): Promise<OrgSettingsResponse> {
    const p = requireUser(principal);
    // an API token may narrow auto mode and the cloud network, never widen them (auto mode spec §4.3)
    const settings = await this.settings.update(
      org.orgId,
      body,
      p.account.id,
      patTokenId(p),
      undefined,
      { onlyNarrows: patTokenId(p) !== undefined },
    );
    const deployment = await this.settings.deployment();
    return {
      settings,
      deployment,
      effectiveRetention: resolveRetention(deployment.retention, settings.retention),
      effectiveModelBudgets: resolveModelBudgets(deployment.modelBudgets, settings),
      effectiveNetwork: this.settings.effectiveNetwork(settings),
      sandboxLimits: await this.settings.sandboxLimits(org.orgId),
    };
  }
}

class OrgSecurityQueryDto extends createZodDto(OrgSecurityQuerySchema, "OrgSecurityQuery") {}
class OrgSecurityPatchDto extends createZodDto(OrgSecurityPatchSchema, "OrgSecurityPatch") {}

/** Organization security ceilings require the organization admin role even for reads. */
@Controller("api/v1/orgs/:orgId/settings/security")
export class OrgSecuritySettingsController {
  constructor(
    @Inject(OrgSecuritySettingsService) private readonly security: OrgSecuritySettingsService,
  ) {}

  @Get()
  @OrgAction("org.update")
  get(@CurrentOrg() org: OrgContext, @ZQuery(OrgSecurityQueryDto) query: OrgSecurityQuery) {
    return this.security.view(org.orgId, query);
  }

  @Patch()
  @OrgAction("org.update")
  update(
    @CurrentPrincipal() principal: Principal,
    @CurrentOrg() org: OrgContext,
    @ZBody(OrgSecurityPatchDto) body: OrgSecurityPatch,
  ) {
    const user = requireUser(principal);
    const token = patTokenId(user);
    return this.security.update(org.orgId, body, user.account.id, {
      ...(token !== undefined && { token, onlyNarrows: true }),
    });
  }
}
