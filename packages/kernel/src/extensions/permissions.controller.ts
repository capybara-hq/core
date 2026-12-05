import { Controller, Get, HttpCode, Inject, Param, Post } from "@nestjs/common";
import type { z } from "zod";
import {
  CurrentPrincipal,
  type Principal,
  patTokenId,
  requireUser,
  SuperAdmin,
} from "../identity/principal.js";
import { createZodDto } from "../infra/validation/create-zod-dto.js";
import { ZBody } from "../infra/validation/zod-params.js";
import {
  type IsolationStatus,
  PermissionApproveBody,
  type PermissionApproveResult,
  type PermissionInventory,
  type PermissionReviewView,
  PermissionRevokeBody,
  type PermissionRevokeResult,
} from "./permissions.schemas.js";
import { ExtensionPermissions } from "./permissions.service.js";

class PermissionApproveBodyDto extends createZodDto(
  PermissionApproveBody,
  "ExtensionPermissionApproveBody",
) {}
class PermissionRevokeBodyDto extends createZodDto(
  PermissionRevokeBody,
  "ExtensionPermissionRevokeBody",
) {}

import { refuseTokenAcknowledgement } from "./ack-token.js";

const actorOpts = (actor: ReturnType<typeof requireUser>) => {
  const tokenId = patTokenId(actor);
  return tokenId !== undefined ? { actorTokenId: tokenId } : {};
};

/**
 * The extension permission routes (plan task 1.4a; `permissions.schemas.ts` has the contract)
 * and the isolation status (1.4j). Super admins only.
 */
@Controller("api/v1/admin")
@SuperAdmin()
export class ExtensionPermissionsController {
  constructor(@Inject(ExtensionPermissions) private readonly permissions: ExtensionPermissions) {}

  /** Every install record with its shadow decision, grants and shadow placements. */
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
  review(@Param("name") name: string): Promise<PermissionReviewView> {
    return this.permissions.review(name);
  }

  /**
   * A person approves that review (a human security consent: no Platform operation): the revision
   * grant and the legacy approval in one transaction. Another revision or review -> 409
   * `extension.permission_review_stale`; a wrong full-access acknowledgement -> 409
   * `plugin.full_access_ack_invalid`; a missing one -> 200 with the grant skipped (until 1.5a).
   */
  @Post("extension-permissions/:name/approve")
  @HttpCode(200)
  approve(
    @CurrentPrincipal() principal: Principal,
    @Param("name") name: string,
    @ZBody(PermissionApproveBodyDto) body: z.infer<typeof PermissionApproveBody>,
  ): Promise<PermissionApproveResult> {
    const actor = requireUser(principal);
    refuseTokenAcknowledgement(patTokenId(actor), body.fullAccessAcknowledgement);
    return this.permissions.approve(actor.account.id, name, body, actorOpts(actor));
  }

  /**
   * Revokes keys of a revision's live grant, or the whole grant. Unknown or unrevocable keys -> 409
   * `extension.permission_keys_unknown`; no live grant -> 404
   * `extension.permission_grant_not_found`.
   */
  @Post("extension-permissions/:name/revoke")
  @HttpCode(200)
  revoke(
    @CurrentPrincipal() principal: Principal,
    @Param("name") name: string,
    @ZBody(PermissionRevokeBodyDto) body: z.infer<typeof PermissionRevokeBody>,
  ): Promise<PermissionRevokeResult> {
    const actor = requireUser(principal);
    return this.permissions.revoke(actor.account.id, name, body, actorOpts(actor));
  }

  /** The isolation status: `not_configured`, or each live replica's supervisor checks. */
  @Get("extension-isolation")
  isolation(): Promise<IsolationStatus> {
    return this.permissions.isolationStatus();
  }
}
