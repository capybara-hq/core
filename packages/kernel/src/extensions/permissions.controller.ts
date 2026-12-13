import { Controller, Get, HttpCode, Inject, Param, Post } from "@nestjs/common";
import type { z } from "zod";
import { BrowserKillContainment } from "../client/kill-containment.js";
import { BrowserKillExposures } from "../client/kill-exposures.service.js";
import { ApiError } from "../errors.js";
import {
  CurrentPrincipal,
  type Principal,
  patTokenId,
  requireUser,
  SessionOnly,
  SuperAdmin,
} from "../identity/principal.js";
import { SessionStepUp } from "../identity/session-step-up.js";
import { createZodDto } from "../infra/validation/create-zod-dto.js";
import { ZBody, ZParam, ZQuery } from "../infra/validation/zod-params.js";
import {
  BrowserKillContainmentBody,
  type BrowserKillContainmentInput,
  BrowserKillReportPathParams,
  type IsolationStatus,
  PermissionApprovalScope,
  PermissionApproveBody,
  type PermissionApproveResult,
  type PermissionInventory,
  PermissionNamePathParams,
  PermissionRestoreBody,
  type PermissionRestoreInput,
  type PermissionRestoreResult,
  PermissionReviewQuery,
  type PermissionReviewView,
  PermissionRevokeBody,
  type PermissionRevokeResult,
} from "./permissions.schemas.js";
import { ExtensionPermissions } from "./permissions.service.js";

class PermissionApproveBodyDto extends createZodDto(
  PermissionApproveBody,
  "ExtensionPermissionApproveBody",
) {}
class PermissionReviewQueryDto extends createZodDto(
  PermissionReviewQuery,
  "ExtensionPermissionReviewQuery",
) {}
class PermissionRevokeBodyDto extends createZodDto(
  PermissionRevokeBody,
  "ExtensionPermissionRevokeBody",
) {}

class BrowserKillListPathDto extends createZodDto(PermissionNamePathParams) {}
class BrowserKillReportPathDto extends createZodDto(BrowserKillReportPathParams) {}

class BrowserKillContainmentBodyDto extends createZodDto(
  BrowserKillContainmentBody,
  "BrowserKillContainmentBody",
) {}

class PermissionRestoreBodyDto extends createZodDto(
  PermissionRestoreBody,
  "ExtensionPermissionRestoreBody",
) {}

import { refuseTokenGrantConfirmation } from "./ack-token.js";

const actorOpts = (actor: ReturnType<typeof requireUser>) => {
  const tokenId = patTokenId(actor);
  return tokenId !== undefined ? { actorTokenId: tokenId } : {};
};

function requireScopeReviewSession(actor: ReturnType<typeof requireUser>): void {
  if (patTokenId(actor) !== undefined) {
    throw new ApiError(
      "plugin.scope_widening_not_allowed",
      "Review and approve an extension's wider organization scope in the admin console",
    );
  }
}

/**
 * The extension permission routes (plan task 1.4a; `permissions.schemas.ts` has the contract)
 * and the isolation status (1.4j). Super admins only.
 */
@Controller("api/v1/admin")
@SuperAdmin()
export class ExtensionPermissionsController {
  constructor(
    @Inject(ExtensionPermissions) private readonly permissions: ExtensionPermissions,
    @Inject(BrowserKillContainment) private readonly containment: BrowserKillContainment,
    @Inject(BrowserKillExposures) private readonly exposures: BrowserKillExposures,
    @Inject(SessionStepUp) private readonly stepUp: SessionStepUp,
  ) {}

  /** Every install record with its admission decision, grants and placements. */
  @Get("extension-permissions")
  inventory(): Promise<PermissionInventory> {
    return this.permissions.inventory();
  }

  /**
   * The permission review of the install's current revision. Not installed -> 404
   * `extension.not_found`; digest not recorded yet or package unreadable -> 409
   * `extension.permission_review_unavailable`.
   */
  @Get("extension-permissions/:name/review")
  review(
    @CurrentPrincipal() principal: Principal,
    @Param("name") name: string,
    @ZQuery(PermissionReviewQueryDto) query: z.infer<typeof PermissionReviewQuery>,
  ): Promise<PermissionReviewView> {
    if (query.scope === undefined) return this.permissions.review(name);
    requireScopeReviewSession(requireUser(principal));
    const approvalScope =
      query.scope === "named"
        ? PermissionApprovalScope.parse({ mode: query.scope, orgs: query.orgs })
        : { mode: query.scope };
    return this.permissions.review(name, { approvalScope });
  }

  /**
   * A person approves that review (a human security consent: no Platform operation): the revision
   * grant, in one transaction with promoting the install. Another revision or review -> 409
   * `extension.permission_review_stale`; an invalid or missing required acknowledgement ->
   * 409 `plugin.full_access_ack_invalid`.
   */
  @Post("extension-permissions/:name/approve")
  @SessionOnly()
  @HttpCode(200)
  approve(
    @CurrentPrincipal() principal: Principal,
    @Param("name") name: string,
    @ZBody(PermissionApproveBodyDto) body: z.infer<typeof PermissionApproveBody>,
  ): Promise<PermissionApproveResult> {
    const actor = requireUser(principal);
    if (body.fullAccessAcknowledgement?.platformCredentialKeys?.length && actor.via !== "session") {
      throw new ApiError(
        "auth.session_required",
        "Confirm platform credentials in the web console, signed in as a super admin",
      );
    }
    refuseTokenGrantConfirmation(patTokenId(actor), body.fullAccessAcknowledgement);
    return this.permissions.approve(actor.account.id, name, body, actorOpts(actor));
  }

  /**
   * Revokes keys of a revision's live grant, or the whole grant. Unknown or unrevocable keys -> 409
   * `extension.permission_keys_unknown`; no live grant -> 404
   * `extension.permission_grant_not_found`.
   */
  @Post("extension-permissions/:name/revoke")
  @HttpCode(200)
  async revoke(
    @CurrentPrincipal() principal: Principal,
    @Param("name") name: string,
    @ZBody(PermissionRevokeBodyDto) body: z.infer<typeof PermissionRevokeBody>,
  ): Promise<PermissionRevokeResult> {
    const actor = requireUser(principal);
    if (actor.via === "session") await this.stepUp.requireRecent(actor, { browserOnly: true });
    return this.permissions.revoke(actor.account.id, name, body, actorOpts(actor));
  }

  @Get("extension-permissions/:name/kills")
  kills(@ZParam(BrowserKillListPathDto) { name }: z.infer<typeof PermissionNamePathParams>) {
    return this.exposures.list(name);
  }

  @Get("extension-permissions/:name/kills/:killId")
  kill(
    @ZParam(BrowserKillReportPathDto) { name, killId }: z.infer<typeof BrowserKillReportPathParams>,
  ) {
    return this.exposures.detail(name, killId);
  }

  @Post("extension-permissions/:name/kills/:killId/contain")
  @SessionOnly()
  @HttpCode(204)
  async contain(
    @CurrentPrincipal() principal: Principal,
    @Param("name") name: string,
    @Param("killId") killId: string,
    @ZBody(BrowserKillContainmentBodyDto) input: BrowserKillContainmentInput,
  ): Promise<void> {
    const actor = requireUser(principal);
    await this.stepUp.requireRecent(actor, { browserOnly: true });
    await this.containment.contain(actor.account.id, name, killId, input);
  }

  /** Restores selected keys from the installed grant in a super admin's web session. */
  @Post("extension-permissions/:name/restore")
  @SessionOnly()
  @HttpCode(200)
  restore(
    @CurrentPrincipal() principal: Principal,
    @Param("name") name: string,
    @ZBody(PermissionRestoreBodyDto) body: PermissionRestoreInput,
  ): Promise<PermissionRestoreResult> {
    return this.permissions.restore(requireUser(principal).account.id, name, body);
  }

  /** The isolation status: `not_configured`, or each live replica's supervisor checks. */
  @Get("extension-isolation")
  isolation(): Promise<IsolationStatus> {
    return this.permissions.isolationStatus();
  }
}
