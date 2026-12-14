import { Controller, Get, HttpCode, Inject, Post } from "@nestjs/common";
import {
  CurrentPrincipal,
  type Principal,
  requireUser,
  SessionOnly,
} from "../identity/principal.js";
import { CurrentOrg, OrgAction, type OrgContext } from "../orgs/org.guard.js";
import { type OrgReadiness, ReadinessService } from "./readiness.service.js";

/** Service tokens have no account: they see `visibility='org'` agents only (as the agent list). */
const viewerOf = (p: Principal): string | null => (p.kind === "user" ? p.account.id : null);

/**
 * Whether the org can run (`/api/v1/orgs/:orgId/readiness`, web-order spec §3.8): the web app
 * decides between the shell and the setup layout with it ({@link OrgReadiness}: `ready`,
 * `no_models` with the providers that are paused or give no chat model and why, `org_fixable` with
 * the providers an org admin can switch on or configure, or `none`; and the agents the caller can
 * see). Computed by {@link ReadinessService}: extension state first, then the cached model lists
 * of the providers past that gate. Humans and service tokens (`org.read`).
 */
@Controller("api/v1/orgs/:orgId/readiness")
export class ReadinessController {
  constructor(@Inject(ReadinessService) private readonly readiness: ReadinessService) {}

  @Get()
  @OrgAction("org.read")
  get(
    @CurrentPrincipal() principal: Principal,
    @CurrentOrg() org: OrgContext,
  ): Promise<OrgReadiness> {
    return this.readiness.get(org.orgId, viewerOf(principal));
  }

  @Post("dismiss")
  @SessionOnly()
  @OrgAction("org.onboarding.dismiss")
  @HttpCode(204)
  dismiss(@CurrentPrincipal() principal: Principal, @CurrentOrg() org: OrgContext): Promise<void> {
    return this.readiness.dismissChecklist(org.orgId, requireUser(principal).account.id);
  }
}
