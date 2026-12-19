import { Controller, Get, HttpCode, Inject, Post } from "@nestjs/common";
import type { z } from "zod";
import { CloudCredentialAdmin } from "../erasure/cloud-credential-retire.js";
import {
  CurrentPrincipal,
  type Principal,
  requireUser,
  SessionOnly,
  SuperAdmin,
} from "../identity/principal.js";
import { createZodDto } from "../infra/validation/create-zod-dto.js";
import { ZBody, ZParam } from "../infra/validation/zod-params.js";
import { CloudCredentialParams, CloudCredentialRetireBody } from "./cloud-credentials.schemas.js";

class CloudCredentialParamsDto extends createZodDto(
  CloudCredentialParams,
  "CloudCredentialParams",
) {}
class CloudCredentialRetireBodyDto extends createZodDto(
  CloudCredentialRetireBody,
  "CloudCredentialRetireBody",
) {}

/**
 * Retained cloud credential versions (E2B transport spec §3.4): the list (also the Platform
 * operation `devices.list-cloud-credentials`) and the human-only retire. Super admins only.
 */
@Controller("api/v1/admin/devices/cloud-credentials")
@SuperAdmin()
export class AdminCloudCredentialsController {
  constructor(@Inject(CloudCredentialAdmin) private readonly admin: CloudCredentialAdmin) {}

  @Get()
  list() {
    return this.admin.list();
  }

  @Post(":versionId/retire")
  @SessionOnly()
  @HttpCode(200)
  retire(
    @CurrentPrincipal() principal: Principal,
    @ZParam(CloudCredentialParamsDto) { versionId }: z.infer<typeof CloudCredentialParams>,
    @ZBody(CloudCredentialRetireBodyDto) body: z.infer<typeof CloudCredentialRetireBody>,
  ) {
    return this.admin.retire(requireUser(principal).account.id, versionId, body.endpoint);
  }
}
