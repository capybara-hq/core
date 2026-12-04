import { Controller, Get, HttpCode, Inject, Param, Post } from "@nestjs/common";
import type { z } from "zod";
import {
  CurrentPrincipal,
  type Principal,
  patTokenId,
  requireUser,
} from "../identity/principal.js";
import { createZodDto } from "../infra/validation/create-zod-dto.js";
import { ZParam } from "../infra/validation/zod-params.js";
import { DirectorySync } from "./directory-sync.js";
import { OrgDirectoryParams } from "./directory-sync.schemas.js";
import { type DirectorySyncState, DirectorySyncStates } from "./directory-sync-state.js";
import { CurrentOrg, OrgAction, type OrgContext } from "./org.guard.js";

class OrgDirectoryParamsDto extends createZodDto(OrgDirectoryParams, "OrgDirectoryParams") {}

/**
 * An org's directory of one extension (`/api/v1/orgs/:orgId/extensions/:extension/directory`):
 * its sync state, and the manual sync, which adds and removes members, so only an admin and only
 * a human may start it.
 */
@Controller("api/v1/orgs/:orgId/extensions/:extension/directory")
export class DirectorySyncController {
  constructor(
    @Inject(DirectorySync) private readonly directory: DirectorySync,
    @Inject(DirectorySyncStates) private readonly states: DirectorySyncStates,
  ) {}

  /**
   * The org's directory sync state of the extension (last run, its outcome and reason, people,
   * whether a run holds the lock now), or `{ state: null }` before the first recorded run. The
   * same role as the manual sync reads it.
   */
  @Get()
  @OrgAction("org.members.manage")
  async state(
    @CurrentOrg() org: OrgContext,
    @ZParam(OrgDirectoryParamsDto) { extension }: z.infer<typeof OrgDirectoryParams>,
  ): Promise<DirectorySyncState | { state: null }> {
    return (await this.states.get(org.orgId, extension)) ?? { state: null };
  }

  @Post("sync")
  @HttpCode(202)
  @OrgAction("org.members.manage")
  async sync(
    @CurrentPrincipal() principal: Principal,
    @CurrentOrg() org: OrgContext,
    @Param("extension") extension: string,
  ): Promise<{ jobId: string }> {
    const p = requireUser(principal);
    return this.directory.request(org.orgId, extension, p.account.id, patTokenId(p));
  }
}
