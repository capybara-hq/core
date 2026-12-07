import { Controller, Get, Inject, Put } from "@nestjs/common";
import type { z } from "zod";
import {
  CurrentPrincipal,
  type Principal,
  requireUser,
  SessionOnly,
  SuperAdmin,
} from "../identity/principal.js";
import { createZodDto } from "../infra/validation/create-zod-dto.js";
import { ZBody, ZParam } from "../infra/validation/zod-params.js";
import { CurrentOrg, OrgAction, type OrgContext } from "../orgs/org.guard.js";
import { CapabilityAvailability, type CapabilityProviderView } from "./capability-availability.js";
import {
  CapabilityAvailabilityBody,
  CapabilityPointParams,
  CapabilityProviderParams,
} from "./capability-availability.schemas.js";

class CapabilityPointDto extends createZodDto(CapabilityPointParams, "CapabilityPoint") {}
class CapabilityProviderDto extends createZodDto(CapabilityProviderParams, "CapabilityProvider") {}
class CapabilityAvailabilityDto extends createZodDto(
  CapabilityAvailabilityBody,
  "CapabilityAvailability",
) {}

@Controller("api/v1/admin/capability-availability")
@SuperAdmin()
export class PlatformCapabilityAvailabilityController {
  constructor(
    @Inject(CapabilityAvailability) private readonly availability: CapabilityAvailability,
  ) {}

  @Get(":point")
  async list(@ZParam(CapabilityPointDto) { point }: z.infer<typeof CapabilityPointParams>) {
    return { providers: await this.availability.listPlatform(point) };
  }

  @Put(":point/:extension")
  @SessionOnly()
  set(
    @CurrentPrincipal() principal: Principal,
    @ZParam(CapabilityProviderDto) { point, extension }: z.infer<typeof CapabilityProviderParams>,
    @ZBody(CapabilityAvailabilityDto) { enabled }: z.infer<typeof CapabilityAvailabilityBody>,
  ): Promise<CapabilityProviderView> {
    return this.availability.setPlatform(
      point,
      extension,
      enabled,
      requireUser(principal).account.id,
    );
  }
}

@Controller("api/v1/orgs/:orgId/capability-availability")
export class OrgCapabilityAvailabilityController {
  constructor(
    @Inject(CapabilityAvailability) private readonly availability: CapabilityAvailability,
  ) {}

  @Get(":point")
  @OrgAction("org.extensions.manage")
  async list(
    @CurrentOrg() org: OrgContext,
    @ZParam(CapabilityPointDto) { point }: z.infer<typeof CapabilityPointParams>,
  ) {
    return { providers: await this.availability.listOrg(org.orgId, point) };
  }

  @Put(":point/:extension")
  @OrgAction("org.extensions.manage")
  @SessionOnly()
  set(
    @CurrentOrg() org: OrgContext,
    @CurrentPrincipal() principal: Principal,
    @ZParam(CapabilityProviderDto) { point, extension }: z.infer<typeof CapabilityProviderParams>,
    @ZBody(CapabilityAvailabilityDto) { enabled }: z.infer<typeof CapabilityAvailabilityBody>,
  ): Promise<CapabilityProviderView> {
    return this.availability.setOrg(
      org.orgId,
      point,
      extension,
      enabled,
      requireUser(principal).account.id,
    );
  }
}
