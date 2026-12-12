import type { SignedApproval } from "@capybara-hq/plugin-sdk";
import { Controller, Delete, Get, HttpCode, Inject, Param, Post } from "@nestjs/common";
import type { z } from "zod";
import {
  CurrentPrincipal,
  type Principal,
  requireUser,
  SessionOnly,
} from "../identity/principal.js";
import { ZBody } from "../infra/validation/zod-params.js";
import { CurrentOrg, OrgAction, type OrgContext } from "../orgs/org.guard.js";
import {
  type RegistrationBody,
  RegistrationBodyDto,
  type RemoveKeyBody,
  RemoveKeyBodyDto,
  SignedApprovalBodyDto,
} from "./dto.js";
import { SigningKeys } from "./signing-keys.service.js";
import { SigningRequests, signingRefusal } from "./signing-requests.service.js";

@Controller("api/v1/orgs/:orgId")
export class SigningController {
  constructor(
    @Inject(SigningKeys) private readonly keys: SigningKeys,
    @Inject(SigningRequests) private readonly requests: SigningRequests,
  ) {}

  @Post("signing-keys/registration-options")
  @HttpCode(200)
  @OrgAction("signing.manage")
  @SessionOnly()
  registrationOptions(@CurrentOrg() org: OrgContext, @CurrentPrincipal() p: Principal) {
    return this.keys.registrationOptions(org.orgId, requireUser(p).account.id);
  }

  @Post("signing-keys")
  @OrgAction("signing.manage")
  @SessionOnly()
  async register(
    @CurrentOrg() org: OrgContext,
    @CurrentPrincipal() p: Principal,
    @ZBody(RegistrationBodyDto) body: z.infer<typeof RegistrationBody>,
  ) {
    return { key: await this.keys.register(org.orgId, requireUser(p).account.id, body) };
  }

  @Get("signing-keys")
  @OrgAction("signing.manage")
  @SessionOnly()
  async list(@CurrentOrg() org: OrgContext, @CurrentPrincipal() p: Principal) {
    return { keys: await this.keys.list(org.orgId, requireUser(p).account.id) };
  }

  @Delete("signing-keys/:keyId")
  @HttpCode(204)
  @OrgAction("signing.manage")
  @SessionOnly()
  async removeKey(
    @CurrentOrg() org: OrgContext,
    @CurrentPrincipal() p: Principal,
    @Param("keyId") keyId: string,
    @ZBody(RemoveKeyBodyDto) body: z.infer<typeof RemoveKeyBody>,
  ): Promise<void> {
    const reason = await this.requests.removeKey(
      org.orgId,
      requireUser(p).account.id,
      keyId,
      body.approvals,
    );
    if (reason !== null) throw signingRefusal(reason);
  }

  @Post("signing-requests/:id/assertion")
  @HttpCode(204)
  @OrgAction("signing.manage")
  @SessionOnly()
  assertion(
    @CurrentOrg() org: OrgContext,
    @CurrentPrincipal() p: Principal,
    @Param("id") id: string,
    @ZBody(SignedApprovalBodyDto) body: SignedApproval,
  ): Promise<void> {
    return this.requests.assert(org.orgId, requireUser(p).account.id, id, body);
  }

  @Get("devices/:id/signing-requests")
  @OrgAction("signing.manage")
  @SessionOnly()
  async listDevice(
    @CurrentOrg() org: OrgContext,
    @CurrentPrincipal() p: Principal,
    @Param("id") id: string,
  ) {
    return {
      signingRequests: await this.requests.listDevice(org.orgId, requireUser(p).account.id, id),
    };
  }

  @Get("devices/:id/machine-consents")
  @OrgAction("signing.manage")
  @SessionOnly()
  machineConsents(
    @CurrentOrg() org: OrgContext,
    @CurrentPrincipal() p: Principal,
    @Param("id") id: string,
  ) {
    return this.requests.machineConsents(org.orgId, requireUser(p).account.id, id);
  }

  @Delete("devices/:id/machine-consents")
  @HttpCode(204)
  @OrgAction("signing.manage")
  @SessionOnly()
  async removeConsent(
    @CurrentOrg() org: OrgContext,
    @CurrentPrincipal() p: Principal,
    @Param("id") id: string,
    @ZBody(SignedApprovalBodyDto) body: SignedApproval,
  ): Promise<void> {
    const reason = await this.requests.removeMachineConsent(
      org.orgId,
      requireUser(p).account.id,
      id,
      body,
    );
    if (reason !== null) throw signingRefusal(reason);
  }
}
