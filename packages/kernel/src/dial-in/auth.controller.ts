import { Controller, Get, HttpCode, Inject, Post, Req, Res } from "@nestjs/common";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { z } from "zod";
import {
  CurrentPrincipal,
  type Principal,
  Public,
  requireUser,
  SessionOnly,
} from "../identity/principal.js";
import { withOrgScope } from "../infra/database/org-scope.js";
import { CredentialThrottler } from "../infra/throttler/credential-throttler.js";
import { Throttled } from "../infra/throttler/throttler.guard.js";
import { ZBody, ZParam, ZQuery } from "../infra/validation/zod-params.js";
import {
  type ConfirmResult,
  type DeviceAuthorization,
  type DeviceGrant,
  type DeviceMachineInfo,
  DialInAuthService,
  type DialInProviderChoice,
} from "./auth.service.js";
import {
  type DeviceAuthorizeBody,
  DeviceAuthorizeBodyDto,
  type DeviceAuthorizeLocalBody,
  DeviceAuthorizeLocalBodyDto,
  type DeviceConfirmBody,
  DeviceConfirmBodyDto,
  type DeviceFinishBody,
  DeviceFinishBodyDto,
  type DeviceLogoutBody,
  DeviceLogoutBodyDto,
  type DeviceProvidersQuery,
  DeviceProvidersQueryDto,
  type DeviceTokenBody,
  DeviceTokenBodyDto,
  type DeviceUserCodeBody,
  DeviceUserCodeBodyDto,
  type DeviceUserCodeParams,
  DeviceUserCodeParamsDto,
} from "./dto.js";
import { type Decision, DeviceRelogin } from "./relogin.js";

/** The throttler of every route that takes a user code (guessing another machine's code). */
const CODE_THROTTLER = ["device-code-account"] as const;

/**
 * Device sign-in (`/api/v1/device`, environments spec §13.3; the shape of RFC 8628).
 *
 * The program's routes are public (it has no credential yet); like every public unsafe route
 * they need `X-Capybara-Csrf: 1`, which `capybara-device` sends:
 * - `POST /authorize { name, os, arch, programVersion, protocol }` → `{ deviceCode, userCode,
 *   verificationUri, verificationUriComplete, interval, expiresIn }` (`device-authorize-ip`);
 * - `POST /token { deviceCode }` → `{ credential, orgId, deviceId, connectUrl,
 *   reconnectGraceSeconds, maxFrameBytes, deviceName, orgName }` once, else `device_sign_in.authorization_pending` / `device_sign_in.slow_down` /
 *   `device_sign_in.denied` / `device_sign_in.expired` (`device-token-ip`);
 * - `POST /logout { credential }` → 204 (`capybara-device logout`, #1556 e4): revokes the machine
 *   the credential names, and its device shows as logged out until a login to it; an unknown or
 *   revoked credential is 204 too (nothing to end) (`device-token-ip`).
 *
 * The person's routes need a web session (the confirmation page `/device`); each try of a user
 * code counts on `device-code-account` (refunded on success):
 * - `GET /pending/:userCode` → `{ machine, expiresAt }`;
 * - `GET /providers?orgId&userCode` → `{ providers: [{ plugin, displayName, devices }] }`: the
 *   dial-in providers on in the org that speak the program's protocol, each with the person's
 *   devices of it (`agents.use` in the org);
 * - `POST /authorize-local` (the matched program): `authorize` for the local protocol, whose
 *   existing devices are replaced only through a reviewed selection and `POST /finish`;
 * - `POST /finish { mode: commit | resolve, orgId, deviceId, candidate, original? }` → the
 *   replacement decision (`device-token-ip`; the staged candidate and the original credential
 *   authenticate it);
 * - `POST /confirm { userCode, orgId, provider, deviceId | name, selection? }` → `{ deviceId,
 *   machineId }`, or `{ deviceId, pending: true, predecessorId }` for a deferred replacement
 *   (`device_sign_in.expired` / `device_sign_in.unavailable` when the credential could not be handed over: the
 *   machine is revoked again and the person runs login again);
 * - `POST /deny { userCode }` → 204.
 */
@Controller("api/v1/device")
export class DialInAuthController {
  constructor(
    @Inject(DialInAuthService) private readonly auth: DialInAuthService,
    @Inject(CredentialThrottler) private readonly throttler: CredentialThrottler,
    @Inject(DeviceRelogin) private readonly relogin: DeviceRelogin,
  ) {}

  @Post("authorize")
  @Public()
  @HttpCode(200)
  @Throttled("device-authorize-ip")
  async authorize(
    @ZBody(DeviceAuthorizeBodyDto) body: z.infer<typeof DeviceAuthorizeBody>,
  ): Promise<DeviceAuthorization> {
    return this.auth.authorize(body);
  }

  @Post("authorize-local")
  @Public()
  @HttpCode(200)
  @Throttled("device-authorize-ip")
  async authorizeLocal(
    @ZBody(DeviceAuthorizeLocalBodyDto) body: z.infer<typeof DeviceAuthorizeLocalBody>,
  ): Promise<DeviceAuthorization> {
    return this.auth.authorize(body, true);
  }

  @Post("finish")
  @Public()
  @HttpCode(200)
  @Throttled("device-token-ip")
  async finish(
    @ZBody(DeviceFinishBodyDto) body: z.infer<typeof DeviceFinishBody>,
  ): Promise<Decision> {
    const { orgId, deviceId, candidate, original } = body;
    return withOrgScope(orgId, () =>
      this.relogin.finish(
        body.mode === "commit"
          ? { mode: "commit", orgId, deviceId, candidate, original: original as string }
          : { mode: "resolve", orgId, deviceId, candidate },
      ),
    );
  }

  @Post("token")
  @Public()
  @HttpCode(200)
  @Throttled("device-token-ip")
  async token(
    @ZBody(DeviceTokenBodyDto) body: z.infer<typeof DeviceTokenBody>,
  ): Promise<DeviceGrant> {
    return this.auth.token(body.deviceCode);
  }

  @Post("logout")
  @Public()
  @HttpCode(204)
  @Throttled("device-token-ip")
  async logout(@ZBody(DeviceLogoutBodyDto) body: z.infer<typeof DeviceLogoutBody>): Promise<void> {
    await this.auth.logout(body.credential);
  }

  @Get("pending/:userCode")
  @SessionOnly()
  async pending(
    @CurrentPrincipal() principal: Principal,
    @ZParam(DeviceUserCodeParamsDto) params: z.infer<typeof DeviceUserCodeParams>,
    @Req() req: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<{ machine: DeviceMachineInfo; expiresAt: string }> {
    const p = requireUser(principal);
    return this.counted(req, reply, () => this.auth.pending(params.userCode, p.account.id));
  }

  @Get("providers")
  @SessionOnly()
  async providers(
    @CurrentPrincipal() principal: Principal,
    @ZQuery(DeviceProvidersQueryDto) query: z.infer<typeof DeviceProvidersQuery>,
    @Req() req: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<{ providers: DialInProviderChoice[]; requiredProtocol?: string }> {
    const p = requireUser(principal);
    return this.counted(req, reply, () =>
      withOrgScope(query.orgId, () => this.auth.providers(p, query)),
    );
  }

  @Post("confirm")
  @SessionOnly()
  @HttpCode(200)
  async confirm(
    @CurrentPrincipal() principal: Principal,
    @ZBody(DeviceConfirmBodyDto) body: z.infer<typeof DeviceConfirmBody>,
    @Req() req: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<ConfirmResult> {
    const p = requireUser(principal);
    return this.counted(req, reply, () =>
      withOrgScope(body.orgId, () => this.auth.confirm(p, body)),
    );
  }

  @Post("deny")
  @SessionOnly()
  @HttpCode(204)
  async deny(
    @CurrentPrincipal() principal: Principal,
    @ZBody(DeviceUserCodeBodyDto) body: z.infer<typeof DeviceUserCodeBody>,
    @Req() req: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<void> {
    const p = requireUser(principal);
    await this.counted(req, reply, () => this.auth.deny(body.userCode, p.account.id));
  }

  /** Runs `fn` as one counted try of a user code; a success gives the try back. */
  private async counted<T>(
    req: FastifyRequest,
    reply: FastifyReply,
    fn: () => Promise<T>,
  ): Promise<T> {
    await this.throttler.reserve(CODE_THROTTLER, req, reply);
    const out = await fn();
    await this.throttler.succeeded(CODE_THROTTLER, req);
    return out;
  }
}
