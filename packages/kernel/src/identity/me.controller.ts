import type { Logger, PresignedUpload } from "@capybara-hq/plugin-sdk";
import {
  Controller,
  Delete,
  Get,
  HttpCode,
  Inject,
  Param,
  Patch,
  Post,
  Put,
  Req,
  Res,
} from "@nestjs/common";
import type { FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { ApiError } from "../errors.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import {
  CHANGE_PASSWORD_THROTTLERS,
  CredentialThrottler,
} from "../infra/throttler/credential-throttler.js";
import { KERNEL_LOGGER } from "../infra/tokens.js";
import { createZodDto } from "../infra/validation/create-zod-dto.js";
import { ZBody } from "../infra/validation/zod-params.js";
import { OrgsService } from "../orgs/orgs.service.js";
import type { OrgRole } from "../orgs/roles.js";
import { type AccountView, withAvatarUrl } from "./account-avatar.js";
import { AccountAvatarsService } from "./account-avatars.service.js";
import { AccountsService } from "./accounts.js";
import { type ApiTokenRecord, ApiTokenService, FutureIsoDate } from "./api-tokens.js";
import { MAX_PASSWORD_LENGTH } from "./login.js";
import {
  AvatarUploadBody,
  type AvatarUploadSchema,
  type Preferences,
  PreferencesBody,
  type PreferencesSchema,
  ProfilePatchBody,
  type ProfilePatchSchema,
} from "./me.schemas.js";
import {
  AllowPendingPasswordChange,
  CurrentPrincipal,
  type Principal,
  patTokenId,
  requireUser,
  SessionOnly,
} from "./principal.js";
import { SessionStepUp } from "./session-step-up.js";
import { SessionService } from "./sessions.js";
import { SettingsService } from "./settings.js";

const ChangePasswordSchema = z.object({
  currentPassword: z.string().min(1),
  newPassword: z.string().min(12).max(MAX_PASSWORD_LENGTH),
});
class ChangePasswordBody extends createZodDto(ChangePasswordSchema, "ChangePasswordBody") {}

const TokenSchema = z.object({
  name: z.string().min(1).max(100),
  expiresAt: FutureIsoDate.optional(),
});
class PersonalTokenBody extends createZodDto(TokenSchema, "PersonalTokenBody") {}

const CurrentOrgSchema = z.object({ orgId: z.string().min(1).nullable() });
class CurrentOrgBody extends createZodDto(CurrentOrgSchema, "CurrentOrgBody") {}

type MembershipView = { orgId: string; slug: string; name: string; role: OrgRole };

/** 当前用户（`/api/v1/me`）。 */
@Controller("api/v1/me")
export class MeController {
  constructor(
    @Inject(AccountsService) private readonly accounts: AccountsService,
    @Inject(SessionService) private readonly sessions: SessionService,
    @Inject(SessionStepUp) private readonly stepUp: SessionStepUp,
    @Inject(OrgsService) private readonly orgs: OrgsService,
    @Inject(ApiTokenService) private readonly tokens: ApiTokenService,
    @Inject(CredentialThrottler) private readonly throttler: CredentialThrottler,
    @Inject(KERNEL_LOGGER) private readonly log: Logger,
    @Inject(SettingsService) private readonly settings: SettingsService,
    @Inject(KernelDb) private readonly db: KernelDb,
    @Inject(AccountAvatarsService) private readonly avatars: AccountAvatarsService,
  ) {}

  @Get()
  @AllowPendingPasswordChange()
  async me(@CurrentPrincipal() principal: Principal): Promise<{
    account: AccountView;
    via: "session" | "pat";
    currentOrgId: string | null;
    memberships: MembershipView[];
    /** Whether `POST /api/v1/orgs` would accept this account (the `orgCreation` setting). */
    canCreateOrg: boolean;
  }> {
    const p = requireUser(principal);
    const currentOrgId =
      p.via === "session" ? ((await this.sessions.get(p.sessionId))?.currentOrgId ?? null) : null;
    const memberships = (await this.orgs.listForAccount(p.account.id)).map((o) => ({
      orgId: o.id,
      slug: o.slug,
      name: o.name,
      role: o.role,
    }));
    // a session's org the account has since left reads as none (removal clears it, but a session
    // created at that moment may still name it)
    const current = memberships.some((m) => m.orgId === currentOrgId) ? currentOrgId : null;
    const { orgCreation } = await this.settings.get();
    const canCreateOrg = orgCreation === "anyone" || p.account.isSuperAdmin;
    return {
      account: await withAvatarUrl(this.db.db, p.account),
      via: p.via,
      currentOrgId: current,
      memberships,
      canCreateOrg,
    };
  }

  /**
   * Registers an upload of the person's avatar (png / jpeg / webp, at most 2 MB); the browser
   * uploads to `upload`, then saves it with `PATCH /me/profile`. No object store → 503
   * `storage.unavailable`.
   */
  @Post("avatar/uploads")
  @SessionOnly()
  @HttpCode(201)
  async createAvatarUpload(
    @CurrentPrincipal() principal: Principal,
    @ZBody(AvatarUploadBody) body: z.infer<typeof AvatarUploadSchema>,
  ): Promise<{ uploadId: string; upload: PresignedUpload; expiresAt: string }> {
    return this.avatars.createUpload(requireUser(principal).account.id, body);
  }

  /**
   * Changes the person's own name and avatar (a field left out keeps its value). An upload avatar
   * is checked against the object store first (outside the transaction), then bound in the
   * profile write's transaction; `avatar: null` removes it. A changed name over 64 characters →
   * 400 `account.display_name_too_long`.
   */
  @Patch("profile")
  @SessionOnly()
  async updateProfile(
    @CurrentPrincipal() principal: Principal,
    @ZBody(ProfilePatchBody) body: z.infer<typeof ProfilePatchSchema>,
  ): Promise<{ account: AccountView }> {
    const p = requireUser(principal);
    const accountId = p.account.id;
    if (body.avatar) await this.avatars.prepare(accountId, body.avatar.uploadId);
    const account = await this.accounts.updateProfile(
      accountId,
      {
        ...(body.displayName !== undefined && { displayName: body.displayName }),
        ...(body.avatar !== undefined && { avatar: body.avatar }),
      },
      patTokenId(p),
      { bindAvatar: (uploadId) => this.avatars.bind(accountId, uploadId) },
    );
    return { account };
  }

  /**
   * The person's preferences: `timeZone` null = follow the browser's time zone sent with each
   * message, a set zone overrides it for the messages sent afterwards (run context spec §3.4);
   * `theme` null = follow the org (themes spec §7); `idleCompaction` "off" = never compact this
   * person's conversations while idle, null = follow the org (idle compaction spec §6.3).
   */
  @Get("preferences")
  async preferences(@CurrentPrincipal() principal: Principal): Promise<Preferences> {
    return this.accounts.preferences(requireUser(principal).account.id);
  }

  /**
   * Updates the preferences given; a field left out keeps its value. An unknown time zone → 400
   * `validation_failed`; a theme on in none of the person's orgs → 400 `theme.not_available`;
   * `idleCompaction` accepts only "off" or null (anything else → 400 `validation_failed`).
   */
  @Put("preferences")
  async setPreferences(
    @CurrentPrincipal() principal: Principal,
    @ZBody(PreferencesBody) body: z.infer<typeof PreferencesSchema>,
  ): Promise<Preferences> {
    return this.accounts.setPreferences(requireUser(principal).account.id, body);
  }

  /** 切换当前组织（仅 Web 会话）；`null` 清空。非成员或已软删除的组织 → `org.not_found`。 */
  @Put("current-org")
  @SessionOnly()
  @HttpCode(204)
  async setCurrentOrg(
    @CurrentPrincipal() principal: Principal,
    @ZBody(CurrentOrgBody) body: z.infer<typeof CurrentOrgSchema>,
  ): Promise<void> {
    const p = requireUser(principal);
    if (p.via !== "session") {
      throw new ApiError("auth.session_required", "This endpoint requires a web session");
    }
    await this.sessions.switchCurrentOrg(p.sessionId, p.account.id, body.orgId);
  }

  /**
   * 改密码：核对旧密码；成功后吊销该账号除当前会话外的所有会话，并吊销其全部个人访问令牌（R24）——
   * 三者在同一个 PG 事务里生效，之后再尽力写 Redis 吊销标记。
   * Before the check one attempt is reserved (per account id 10, per client IP 50, apart from the
   * login IP budget), so a stolen session cannot guess the old password forever; over the limit →
   * 429 `auth.rate_limited`; a successful check clears the account counter.
   */
  @Put("password")
  @SessionOnly()
  @AllowPendingPasswordChange()
  @HttpCode(204)
  async changePassword(
    @CurrentPrincipal() principal: Principal,
    @ZBody(ChangePasswordBody) body: z.infer<typeof ChangePasswordSchema>,
    @Req() req: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<void> {
    const p = requireUser(principal);
    if (p.via !== "session") {
      throw new ApiError("auth.session_required", "This endpoint requires a web session");
    }
    await this.throttler.reserve(CHANGE_PASSWORD_THROTTLERS, req, reply);
    if (!(await this.accounts.verifyPassword(p.account.id, body.currentPassword))) {
      throw new ApiError("auth.invalid_credentials", "Current password is incorrect");
    }
    await this.throttler.succeeded(CHANGE_PASSWORD_THROTTLERS, req);
    if (p.account.mustChangePassword && body.newPassword === body.currentPassword) {
      throw new ApiError("validation_failed", "Choose a password other than the initial one", [
        { path: "newPassword", message: "must differ from the initial password" },
      ]);
    }
    // 新密码、吊销其他会话（PG revoked_at）与个人令牌在同一个 PG 事务里完成
    const revoked = await this.accounts.changePassword(p.account.id, body.newPassword, p.sessionId);
    try {
      await this.sessions.markRevoked(revoked);
    } catch (err) {
      // Redis 标记只是快速路径：鉴权每次都查 PG revoked_at，这些会话已经无法使用
      this.log.warn("failed to write session revocation markers after password change", {
        accountId: p.account.id,
        err,
      });
    }
  }

  @Post("tokens")
  @SessionOnly()
  async createToken(
    @CurrentPrincipal() principal: Principal,
    @ZBody(PersonalTokenBody) body: z.infer<typeof TokenSchema>,
  ): Promise<{ token: string; record: ApiTokenRecord }> {
    const p = requireUser(principal);
    await this.stepUp.requireRecent(p);
    return this.tokens.createPersonal(p.account.id, body);
  }

  @Get("tokens")
  @SessionOnly()
  async listTokens(
    @CurrentPrincipal() principal: Principal,
  ): Promise<{ tokens: ApiTokenRecord[] }> {
    const p = requireUser(principal);
    return { tokens: await this.tokens.list({ accountId: p.account.id }) };
  }

  @Delete("tokens/:tokenId")
  @SessionOnly()
  @HttpCode(204)
  async revokeToken(
    @CurrentPrincipal() principal: Principal,
    @Param("tokenId") tokenId: string,
  ): Promise<void> {
    const p = requireUser(principal);
    await this.tokens.revoke(tokenId, { accountId: p.account.id });
  }
}
