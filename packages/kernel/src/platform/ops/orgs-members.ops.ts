import { z } from "zod";
import { ApiError, type ErrorCode } from "../../errors.js";
import type { AccountsService } from "../../identity/accounts.js";
import type { KernelDb } from "../../infra/database/kernel-db.js";
import { MemberBudgetBody } from "../../models/budget-policy.js";
import type { Invitation, InvitationsService } from "../../orgs/invitations.service.js";
import type { MembersService } from "../../orgs/members.service.js";
import {
  InvitationCreateBody,
  InvitationIdParams,
  InvitationListQuery,
  MemberListQuery,
  MemberParams,
  MemberRoleBody,
} from "../../orgs/orgs.schemas.js";
import { type OrgRole, roleAtLeast } from "../../orgs/roles.js";
import {
  defineOperation,
  type OperationContext,
  type PlatformOperation,
  type PrecheckResult,
} from "../operation.js";
import { SEALED_REVEAL_TTL_MS, type SealedReveals } from "../sealed-reveals.js";
import { viaAgent } from "./errors.js";
import { roleOf } from "./role.js";
import { named, orElse } from "./summary.js";

/** The role names a card summary uses. */
const ROLE_WORDS: Record<OrgRole, { zh: string; en: string }> = {
  owner: { zh: "所有者", en: "owner" },
  admin: { zh: "管理员", en: "admin" },
  member: { zh: "成员", en: "member" },
  guest: { zh: "访客", en: "guest" },
};

/** What `orgs.invite` returns in place of the token (model-visible English). */
export const INVITATION_LINK_NOTE = `The invitation link is shown once, on the web, to the person this call was made for, under the tool call in this conversation; they share it with the invitee. It is never shown to you. If it is not read within ${SEALED_REVEAL_TTL_MS / 3_600_000} hours it is lost: revoke the invitation (orgs.revoke-invitation) and invite again.`;

/**
 * Why a member operation through the tool is never offered (spec §7.2, maintainer decision Q2):
 * the actor's own membership (`member.self`), an owner or granting owner
 * (`member.owner_untouchable`), or a role above the actor's own (`member.role_above_actor`). Null:
 * allowed here; the service's own checks still run. A target that is no member is left to the
 * service (`member.not_found`).
 */
export function memberChangeRefusal(
  actor: { id: string; role: OrgRole | null },
  target: { id: string; role: OrgRole | null },
  role?: OrgRole,
): { code: ErrorCode; message: string } | null {
  if (target.id === actor.id) {
    return {
      code: "member.self",
      message: "The Platform tool never changes or removes your own membership",
    };
  }
  if (target.role === "owner" || role === "owner") {
    return {
      code: "member.owner_untouchable",
      message: "The Platform tool never touches an owner or makes anyone an owner",
    };
  }
  return role === undefined ? null : roleAboveActor(actor.role, role);
}

/** `member.role_above_actor` when `role` is above the actor's own (or the actor has none). */
export function roleAboveActor(
  actorRole: OrgRole | null,
  role: OrgRole,
): { code: ErrorCode; message: string } | null {
  return actorRole !== null && roleAtLeast(actorRole, role)
    ? null
    : {
        code: "member.role_above_actor",
        message: `The Platform tool never gives a role above your own (${actorRole ?? "none"})`,
      };
}

/** Throws a refusal as the {@link ApiError} of its code. */
function refuse(r: { code: ErrorCode; message: string } | null): void {
  if (r !== null) throw new ApiError(r.code, r.message);
}

/**
 * The member service's guard (`MemberWriteOptions.guard`): {@link memberChangeRefusal} on the roles
 * read under the org row lock, so a role that changed after the precheck is still refused.
 */
const memberGuard =
  (actorId: string, targetId: string, role?: OrgRole) =>
  (actorRole: OrgRole, targetRole: OrgRole): void =>
    refuse(
      memberChangeRefusal(
        { id: actorId, role: actorRole },
        { id: targetId, role: targetRole },
        role,
      ),
    );

/** The invitation as the tool shows it: never a token (the list has none; create's is sealed). */
const invitationView = (i: Invitation & { status?: string }) => ({
  id: i.id,
  role: i.role,
  ...(i.status !== undefined && { status: i.status }),
  createdBy: i.createdBy,
  createdAt: i.createdAt,
  expiresAt: i.expiresAt,
  acceptedAt: i.acceptedAt,
  revokedAt: i.revokedAt,
});

export interface OrgMemberOpsDeps {
  members: MembersService;
  invitations: InvitationsService;
  reveals: SealedReveals;
  accounts: AccountsService;
  kdb: KernelDb;
}

/** Organization member and invitation operations of the `Platform` tool. */
export function buildOrgMemberOperations(deps: OrgMemberOpsDeps): PlatformOperation[] {
  const memberCheck = async (
    ctx: OperationContext,
    targetId: string,
    role?: OrgRole,
  ): Promise<PrecheckResult> => {
    const [actorRole, targetRole] = await Promise.all([
      roleOf(deps.kdb.db, ctx.orgId, ctx.actorAccountId),
      roleOf(deps.kdb.db, ctx.orgId, targetId),
    ]);
    const refused = memberChangeRefusal(
      { id: ctx.actorAccountId, role: actorRole },
      { id: targetId, role: targetRole },
      role,
    );
    return refused === null ? { ok: true } : { ok: false, ...refused };
  };

  const inviteRefusal = async (ctx: OperationContext, role: OrgRole) =>
    roleAboveActor(await roleOf(deps.kdb.db, ctx.orgId, ctx.actorAccountId), role);

  const memberName = async (accountId: string): Promise<string> =>
    orElse(async () => {
      const a = await deps.accounts.get(accountId);
      return a === undefined || a === null ? accountId : named(a.displayName);
    }, accountId);

  return [
    defineOperation({
      id: "orgs.members",
      description:
        "List the members of this conversation's org, one compact row each: account id, display name, role, email and when they joined, by join time. q keeps the members whose display name or email contains it. Org admins change roles with orgs.set-member-role and remove members with orgs.remove-member. Paged by page number: page (1-based) and size (20, 50 or 100); the answer has items, page, size and total (capped at 10000, totalCapped true above).",
      input: MemberListQuery.strict(),
      example: { page: 1, size: 50 },
      authz: { orgAction: "org.members.read" },
      mirrors: ["GET /api/v1/orgs/:orgId/members"],
      confirm: "read",
      run: async (input, ctx) => {
        const page = await deps.members.page(ctx.orgId, {
          page: input.page,
          size: input.size,
          ...(input.q !== undefined && { q: input.q }),
        });
        return {
          ...page,
          items: page.items.map((m) => ({
            id: m.account.id,
            name: m.account.displayName,
            state: m.role,
            email: m.account.email,
            joinedAt: m.joinedAt,
            ...(m.anonymous && { anonymous: true }),
          })),
        };
      },
    }),
    defineOperation({
      id: "orgs.invitations",
      description:
        "List the invitations of this conversation's org (org admins), every one ever made, newest first: id, role, status (pending, accepted, expired or revoked), who created it and when, when it expires. Never the link: an invitation's link is shown only once, to the person who approved its creation. Paged by page number: page (1-based) and size (20, 50 or 100); the answer has items, page, size and total (capped at 10000, totalCapped true above).",
      input: InvitationListQuery.strict(),
      example: { page: 1, size: 20 },
      authz: { orgAction: "org.invitations.manage" },
      mirrors: ["GET /api/v1/orgs/:orgId/invitations"],
      confirm: "read",
      run: async (input, ctx) => {
        const page = await deps.invitations.page(ctx.orgId, input);
        return { ...page, items: page.items.map(invitationView) };
      },
    }),
    defineOperation({
      id: "orgs.invite",
      description:
        "Invite a person into this conversation's org (org admins) with a role: admin, member or guest (never owner; never above your own role). expiresInHours is 1 to 720 (default 168). You never see the link: it is shown once, on the web, to the person the call is made for (under the tool call in the conversation), who shares it with the invitee. If it is not read within 24 hours it is lost: revoke the invitation (orgs.revoke-invitation) and invite again.",
      input: InvitationCreateBody.strict(),
      example: { role: "member" },
      authz: { orgAction: "org.invitations.manage" },
      mirrors: ["POST /api/v1/orgs/:orgId/invitations"],
      confirm: "org",
      rememberable: false,
      revealsOnce: "invitation_link",
      errors: [
        {
          code: "member.role_above_actor",
          next: "Invite with a role no higher than your own, or ask an owner to invite on the web.",
        },
        {
          code: "invitation.create_needs_approval",
          next: "Call it from a conversation where you approve the call yourself, or invite on the web (the org's Members page).",
        },
        {
          code: "validation_failed",
          next: "Pass role admin, member or guest and expiresInHours from 1 to 720.",
        },
      ],
      precheck: async (i, ctx) => {
        const refused = await inviteRefusal(ctx, i.role);
        return refused === null ? { ok: true } : { ok: false, ...refused };
      },
      summary: (i) => {
        const h = i.expiresInHours;
        return {
          zh: `邀请一位${ROLE_WORDS[i.role].zh}加入本组织${h === undefined ? "" : `，${h} 小时后过期`}；批准后邀请链接仅向你显示一次`,
          en: `Invite a new ${ROLE_WORDS[i.role].en} into this org${h === undefined ? "" : `, expiring in ${h} hours`}; the invitation link is shown once to you after approval`,
        };
      },
      run: async (input, ctx) => {
        if (ctx.callId === undefined || ctx.runId === null) {
          // the link reaches the approver through the approved call; without one it could never
          // be shown, so nothing is created
          throw new ApiError(
            "invitation.create_needs_approval",
            "orgs.invite runs only as a Platform call you approve in a conversation",
          );
        }
        // the service re-checks the role under the org row lock (`forbidden`)
        refuse(await inviteRefusal(ctx, input.role));
        const to = {
          conversationId: ctx.conversationId,
          runId: ctx.runId,
          callId: ctx.callId,
          recipientAccountId: ctx.actorAccountId,
        };
        const { invitation } = await deps.invitations.create(
          ctx.orgId,
          input,
          ctx.actorAccountId,
          undefined,
          {
            auditDetail: viaAgent("orgs.invite", ctx),
            inTransaction: (inv, token) => deps.reveals.sealIn(ctx.orgId, inv.id, token, to),
          },
        );
        return { invitation: invitationView(invitation), link: INVITATION_LINK_NOTE };
      },
    }),
    defineOperation({
      id: "orgs.revoke-invitation",
      description:
        "Revoke an invitation of this conversation's org (org admins) by its id (orgs.invitations): its link stops working at once. An accepted invitation cannot be revoked (remove the member instead); revoking one already revoked does nothing.",
      input: z.object({ invitationId: InvitationIdParams.shape.id }).strict(),
      example: { invitationId: "00000000-0000-4000-8000-000000000000" },
      authz: { orgAction: "org.invitations.manage" },
      mirrors: ["DELETE /api/v1/orgs/:orgId/invitations/:id"],
      renames: { invitationId: "id" },
      confirm: "org",
      rememberable: false,
      errors: [
        {
          code: "invitation.invalid",
          next: "List the invitations with orgs.invitations and pass one of their ids.",
        },
        {
          code: "invitation.used",
          next: "The invitation was accepted; remove the member with orgs.remove-member if they should leave.",
        },
      ],
      summary: async (i, ctx) => {
        const inv = await orElse(
          async () => (await deps.invitations.list(ctx.orgId)).find((x) => x.id === i.invitationId),
          undefined,
        );
        const role = inv === undefined ? undefined : ROLE_WORDS[inv.role];
        return {
          zh: `撤销${role === undefined ? "" : `${role.zh}`}邀请 ${i.invitationId}，它的链接将立即失效`,
          en: `Revoke the ${role === undefined ? "" : `${role.en} `}invitation ${i.invitationId}; its link stops working at once`,
        };
      },
      run: async (input, ctx) => {
        await deps.invitations.revoke(
          ctx.orgId,
          input.invitationId,
          ctx.actorAccountId,
          undefined,
          viaAgent("orgs.revoke-invitation", ctx),
        );
        return { id: input.invitationId, revoked: true };
      },
    }),
    defineOperation({
      id: "orgs.member-model-budget",
      description:
        "Read one member's configured and effective monthly model budget in this organization.",
      input: MemberParams.strict(),
      example: { accountId: "00000000-0000-4000-8000-000000000000" },
      authz: { orgAction: "org.members.manage" },
      mirrors: ["GET /api/v1/orgs/:orgId/members/:accountId/model-budget"],
      confirm: "read",
      run: (i, ctx) => deps.members.modelBudget(ctx.orgId, i.accountId),
    }),
    defineOperation({
      id: "orgs.set-member-model-budget",
      description:
        "Set one member's monthly token and spend budget. Supply null to inherit the organization default. An omitted constraint inherits its default.",
      input: MemberParams.extend(MemberBudgetBody.shape).strict(),
      example: { accountId: "00000000-0000-4000-8000-000000000000", budget: { tokens: 1000 } },
      authz: { orgAction: "org.members.manage" },
      mirrors: ["PATCH /api/v1/orgs/:orgId/members/:accountId/model-budget"],
      confirm: "org",
      summary: (i) => ({
        en: `Change the monthly model budget for ${i.accountId}`,
        zh: `修改成员 ${i.accountId} 的每月模型预算`,
      }),
      run: (i, ctx) =>
        deps.members.setModelBudget(
          ctx.orgId,
          i.accountId,
          i.budget,
          ctx.actorAccountId,
          undefined,
          viaAgent("orgs.set-member-model-budget", ctx),
        ),
    }),
    defineOperation({
      id: "orgs.set-member-role",
      description:
        "Change a member's role in this conversation's org (org admins): guest, member or admin, never above your own role. Never offered: changing your own role, changing an owner's role or making anyone an owner (an owner does that on the web).",
      input: MemberParams.extend(MemberRoleBody.shape).strict(),
      example: { accountId: "00000000-0000-4000-8000-000000000000", role: "member" as const },
      authz: { orgAction: "org.members.manage" },
      mirrors: ["PATCH /api/v1/orgs/:orgId/members/:accountId"],
      confirm: "org",
      rememberable: false,
      errors: [
        {
          code: "member.role_above_actor",
          next: "Choose a role no higher than your own, or ask an owner to change it on the web.",
        },
        {
          code: "member.self",
          next: "Your own membership is changed by you on the web, never through this tool.",
        },
        {
          code: "member.owner_untouchable",
          next: "Owners and ownership are changed by an owner on the web (the org's Members page), never through this tool.",
        },
        {
          code: "member.not_found",
          next: "List the members with orgs.members and pass one of their ids.",
        },
        {
          code: "member.anonymous_guest",
          next: "The anonymous guest has no role to change; switch the channel connection back to binding on the web if it is no longer wanted.",
        },
      ],
      precheck: (i, ctx) => memberCheck(ctx, i.accountId, i.role),
      summary: async (i) => {
        const name = await memberName(i.accountId);
        return {
          zh: `将成员「${name}」的角色改为${ROLE_WORDS[i.role].zh}`,
          en: `Change the role of member "${name}" to ${ROLE_WORDS[i.role].en}`,
        };
      },
      run: async (input, ctx) => {
        await deps.members.changeRole(
          ctx.orgId,
          input.accountId,
          input.role,
          ctx.actorAccountId,
          undefined,
          {
            auditDetail: viaAgent("orgs.set-member-role", ctx),
            guard: memberGuard(ctx.actorAccountId, input.accountId, input.role),
          },
        );
        return { accountId: input.accountId, role: input.role };
      },
    }),
    defineOperation({
      id: "orgs.remove-member",
      description:
        "Remove a member from this conversation's org (org admins): they lose access at once; every session and personal access token of the account is revoked, their runs in the org stop, their devices and file shares in the org are removed, and the org agents they own pass to an owner for reassignment. Never offered: removing yourself or an owner.",
      input: MemberParams.strict(),
      example: { accountId: "00000000-0000-4000-8000-000000000000" },
      authz: { orgAction: "org.members.manage" },
      mirrors: ["DELETE /api/v1/orgs/:orgId/members/:accountId"],
      confirm: "org",
      rememberable: false,
      errors: [
        {
          code: "member.self",
          next: "Your own membership is changed by you on the web, never through this tool.",
        },
        {
          code: "member.owner_untouchable",
          next: "Owners and ownership are changed by an owner on the web (the org's Members page), never through this tool.",
        },
        {
          code: "member.not_found",
          next: "List the members with orgs.members and pass one of their ids.",
        },
        {
          code: "member.anonymous_guest",
          next: "The anonymous guest cannot be removed; switch the channel connection back to binding on the web if anonymous access is no longer wanted.",
        },
      ],
      precheck: (i, ctx) => memberCheck(ctx, i.accountId),
      summary: async (i) => {
        const name = await memberName(i.accountId);
        return {
          zh: `将成员「${name}」移出本组织，其访问权限立即失效`,
          en: `Remove member "${name}" from this org; their access ends at once`,
        };
      },
      run: async (input, ctx) => {
        await deps.members.remove(ctx.orgId, input.accountId, ctx.actorAccountId, undefined, {
          auditDetail: viaAgent("orgs.remove-member", ctx),
          guard: memberGuard(ctx.actorAccountId, input.accountId),
        });
        return { accountId: input.accountId, removed: true };
      },
    }),
  ];
}
