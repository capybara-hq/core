import { Controller, Get, Header, Inject, Put } from "@nestjs/common";
import {
  CurrentPrincipal,
  type Principal,
  requireUser,
  SessionOnly,
} from "../identity/principal.js";
import { ZBody, ZParam } from "../infra/validation/zod-params.js";
import { CurrentOrg, OrgAction, type OrgContext } from "../orgs/org.guard.js";
import {
  type SidebarPinBody,
  SidebarPinBodyDto,
  type SidebarPinParams,
  SidebarPinParamsDto,
} from "./sidebar-pins.schemas.js";
import {
  type SidebarPinMutationResponse,
  type SidebarPinsResponse,
  SidebarPinsService,
} from "./sidebar-pins.service.js";

/**
 * Personal sidebar pins (`/api/v1/orgs/:orgId/me/sidebar-pins`): interactive web sessions only.
 * Pins are scoped to the authenticated account and organization and never mutate shared objects.
 */
@Controller("api/v1/orgs/:orgId/me/sidebar-pins")
export class SidebarPinsController {
  constructor(@Inject(SidebarPinsService) private readonly pins: SidebarPinsService) {}

  @Get()
  @SessionOnly()
  @OrgAction("agents.use")
  @Header("cache-control", "private, no-store")
  async list(
    @CurrentPrincipal() principal: Principal,
    @CurrentOrg() org: OrgContext,
  ): Promise<SidebarPinsResponse> {
    return this.pins.list(org.orgId, requireUser(principal).account.id);
  }

  @Put(":kind/:id")
  @SessionOnly()
  @OrgAction("agents.use")
  async set(
    @CurrentPrincipal() principal: Principal,
    @CurrentOrg() org: OrgContext,
    @ZParam(SidebarPinParamsDto) params: SidebarPinParams,
    @ZBody(SidebarPinBodyDto) body: SidebarPinBody,
  ): Promise<SidebarPinMutationResponse> {
    return this.pins.setPinned(
      org.orgId,
      requireUser(principal).account.id,
      params.kind,
      params.id,
      body.pinned,
    );
  }
}
