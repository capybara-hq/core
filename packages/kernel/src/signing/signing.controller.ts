import type { SignedApproval } from "@capybara-hq/plugin-sdk";
import { Controller, Delete, Get, HttpCode, Inject, Post } from "@nestjs/common";
import type { z } from "zod";
import {
  CurrentPrincipal,
  type Principal,
  requireUser,
  SessionOnly,
} from "../identity/principal.js";
import { ZBody, ZParam } from "../infra/validation/zod-params.js";
import { CurrentOrg, OrgAction, type OrgContext } from "../orgs/org.guard.js";
import { Delegations } from "./delegations.service.js";
import {
  type DelegationInput,
  DelegationInputDto,
  DelegationParamsDto,
  type RegistrationBody,
  RegistrationBodyDto,
  type RemoveKeyBody,
  RemoveKeyBodyDto,
  SignedApprovalBodyDto,
  SigningIdParamsDto,
  SigningKeyParamsDto,
} from "./dto.js";
import { SigningKeys } from "./signing-keys.service.js";
import { SigningRequests, signingRefusal } from "./signing-requests.service.js";
@Controller("api/v1/orgs/:orgId")
export class SigningController {
  constructor(
    @Inject(Delegations) private readonly delegations: Delegations,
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
    @ZParam(SigningKeyParamsDto) { keyId }: SigningKeyParamsDto,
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

  @Post("signing-requests/:id/review")
  @OrgAction("signing.manage")
  @SessionOnly()
  async review(
    @CurrentOrg() org: OrgContext,
    @CurrentPrincipal() p: Principal,
    @ZParam(SigningIdParamsDto) { id }: SigningIdParamsDto,
  ) {
    return {
      signingRequest: await this.requests.reviewDelegation(
        org.orgId,
        requireUser(p).account.id,
        id,
      ),
    };
  }

  @Post("signing-requests/:id/assertion")
  @HttpCode(204)
  @OrgAction("signing.manage")
  @SessionOnly()
  assertion(
    @CurrentOrg() org: OrgContext,
    @CurrentPrincipal() p: Principal,
    @ZParam(SigningIdParamsDto) { id }: SigningIdParamsDto,
    @ZBody(SignedApprovalBodyDto) body: SignedApproval,
  ): Promise<void> {
    return this.requests.assert(org.orgId, requireUser(p).account.id, id, body);
  }

  @Post("devices/:id/delegations")
  @OrgAction("signing.manage")
  @SessionOnly()
  async delegate(
    @CurrentOrg() org: OrgContext,
    @CurrentPrincipal() p: Principal,
    @ZParam(SigningIdParamsDto) { id }: SigningIdParamsDto,
    @ZBody(DelegationInputDto) body: z.infer<typeof DelegationInput>,
  ) {
    const who = { orgId: org.orgId, deviceId: id, accountId: requireUser(p).account.id };
    return {
      signingRequest: await this.requests.create(await this.delegations.prepare(who, body)),
    };
  }
  @Get("devices/:id/delegations")
  @OrgAction("signing.manage")
  @SessionOnly()
  listDelegations(
    @CurrentOrg() org: OrgContext,
    @CurrentPrincipal() p: Principal,
    @ZParam(SigningIdParamsDto) { id }: SigningIdParamsDto,
  ) {
    return this.delegations.list({
      orgId: org.orgId,
      deviceId: id,
      accountId: requireUser(p).account.id,
    });
  }
  @Delete("devices/:id/delegations/:delegationId")
  @HttpCode(204)
  @OrgAction("signing.manage")
  @SessionOnly()
  revoke(
    @CurrentOrg() org: OrgContext,
    @CurrentPrincipal() p: Principal,
    @ZParam(DelegationParamsDto) { id, delegationId }: DelegationParamsDto,
  ) {
    return this.delegations.revoke(
      { orgId: org.orgId, deviceId: id, accountId: requireUser(p).account.id },
      delegationId,
    );
  }
  @Get("devices/:id/signing-requests")
  @OrgAction("signing.manage")
  @SessionOnly()
  async listDevice(
    @CurrentOrg() org: OrgContext,
    @CurrentPrincipal() p: Principal,
    @ZParam(SigningIdParamsDto) { id }: SigningIdParamsDto,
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
    @ZParam(SigningIdParamsDto) { id }: SigningIdParamsDto,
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
    @ZParam(SigningIdParamsDto) { id }: SigningIdParamsDto,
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
