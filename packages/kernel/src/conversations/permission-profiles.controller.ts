import { Controller, Get, Inject, Patch, Post, Res } from "@nestjs/common";
import type { FastifyReply } from "fastify";
import { z } from "zod";
import { ReadinessService } from "../agents/readiness.service.js";
import { computerRequired } from "../devices/conversation-policy.js";
import { DeviceProjectFilesQuery } from "../devices/dto.js";
import { ApiError } from "../errors.js";
import { requestSignal } from "../http/request-signal.js";
import {
  CurrentPrincipal,
  type Principal,
  requireUser,
  SessionOnly,
} from "../identity/principal.js";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { createZodDto } from "../infra/validation/create-zod-dto.js";
import { ZBody, ZParam, ZQuery } from "../infra/validation/zod-params.js";
import { CurrentOrg, OrgAction, type OrgContext } from "../orgs/org.guard.js";
import { MentionableConnectorsService } from "../tools/mentionable-connectors.js";
import { ConversationLocations, type DraftLocation } from "./conversation-locations.js";
import { CreateBody } from "./conversations.controller.js";
import { LocationReference } from "./conversations.schemas.js";
import { ConversationsService, type ConversationView } from "./conversations.service.js";
import type { ConversationEvent } from "./events.js";
import { ExternalTargetRef, TargetOptionId } from "./external/external.schemas.js";
import {
  type ConversationTargetItem,
  ExternalConversationsService,
} from "./external/external-conversations.service.js";
import {
  PermissionGetParams,
  PermissionPatchBody,
  PermissionPreviewQuery,
  PermissionSelectionSchema,
} from "./permission-profiles.schemas.js";
import { PermissionProfilesService } from "./permission-profiles.service.js";
/**
 * `POST …/conversations/first-message`: exactly one of direct, agentId (with `permission`) or `target`
 * (local agents spec Part 2: an external conversation, with the target's `model`, `effort` and
 * `mode`; `deviceId` and `project` as for an agent). Mixing the two kinds' fields is
 * `conversation.target_fields`.
 */
export const FirstMessageBody = CreateBody.required({ message: true })
  .extend({
    direct: z.literal(true).optional(),
    agentId: z.string().min(1).max(100).optional(),
    permission: PermissionSelectionSchema.optional(),
    locationRef: LocationReference.optional(),
    projectBinding: DeviceProjectFilesQuery.shape.projectBinding,
    target: ExternalTargetRef.optional(),
    model: TargetOptionId.optional(),
    effort: TargetOptionId.optional(),
    mode: TargetOptionId.optional(),
    confirmedLaunch: z
      .strictObject({ deviceId: z.string(), agent: z.string(), mode: z.string(), root: z.string() })
      .optional(),
  })
  .strict()
  .superRefine((b, ctx) => {
    if (b.projectBinding && (!b.deviceId || !b.project))
      ctx.addIssue({
        code: "custom",
        message: "projectBinding requires deviceId and project",
        path: ["projectBinding"],
      });
    if (b.direct && (!b.devicePolicy || b.devicePolicy === "auto"))
      ctx.addIssue({
        code: "custom",
        message: "Choose none or selected for direct chat",
        path: ["devicePolicy"],
      });
    if ([b.direct, b.agentId, b.target].filter((x) => x !== undefined).length !== 1)
      ctx.addIssue({
        code: "custom",
        message: "Give exactly one of direct, agentId or target",
        path: ["agentId"],
      });
    else if (b.target === undefined && b.permission === undefined)
      ctx.addIssue({
        code: "custom",
        message: "permission is required for native chat",
        path: ["permission"],
      });
  });

/** The message fields a first message to a target does not take (it has its own options). */
const NOT_TARGET_MESSAGE_FIELDS = ["tokens", "files", "model", "effort", "skill"] as const;
class PermissionParamsDto extends createZodDto(PermissionGetParams, "PermissionParams") {}
class PermissionPatchDto extends createZodDto(PermissionPatchBody, "PermissionPatch") {}
class PermissionPreviewDto extends createZodDto(PermissionPreviewQuery, "PermissionPreview") {}
class LocationDto extends createZodDto(LocationReference, "ConversationLocation") {}
class FirstMessageDto extends createZodDto(FirstMessageBody, "ConversationFirstMessage") {}
@Controller("api/v1/orgs/:orgId")
export class PermissionProfilesController {
  constructor(
    @Inject(KernelConfigService) private readonly config: KernelConfigService,
    @Inject(ReadinessService) private readonly readiness: ReadinessService,
    @Inject(MentionableConnectorsService) private readonly mentions: MentionableConnectorsService,
    @Inject(ConversationLocations) private readonly locations: ConversationLocations,
    @Inject(PermissionProfilesService) private readonly permissions: PermissionProfilesService,
    @Inject(ConversationsService) private readonly conversations: ConversationsService,
    @Inject(ExternalConversationsService)
    private readonly external: Pick<ExternalConversationsService, "targets" | "createWithMessage">,
  ) {}

  /**
   * The conversation targets (local agents) the caller can start a conversation with, from every
   * `conversation-target@1` provider serving the org (local agents spec Part 2); a provider that
   * fails or does not answer within `tools.timeoutMs` is left out.
   */
  @Get("conversation-targets")
  @SessionOnly()
  @OrgAction("agents.use")
  async targets(
    @CurrentOrg() org: OrgContext,
    @CurrentPrincipal() p: Principal,
  ): Promise<{ targets: ConversationTargetItem[] }> {
    return { targets: await this.external.targets(org.orgId, requireUser(p).account.id) };
  }
  @Get("direct-chat")
  @SessionOnly()
  @OrgAction("agents.use")
  async direct(@CurrentOrg() org: OrgContext, @CurrentPrincipal() p: Principal) {
    const { account } = requireUser(p);
    if (!this.config.get().directChat)
      return {
        enabled: false,
        available: false,
        reason: "disabled",
        model: null,
        repair: null,
        connectors: [],
      };
    const [state, mentions] = await Promise.all([
      this.readiness.direct(org.orgId, org.role, account),
      this.mentions.forDefinition(org, account.id, { disabledTools: [] }),
    ]);
    return { enabled: true, ...state, ...mentions };
  }

  @Get("conversations/:id/permissions")
  @SessionOnly()
  @OrgAction("agents.use")
  get(
    @CurrentOrg() org: OrgContext,
    @CurrentPrincipal() p: Principal,
    @ZParam(PermissionParamsDto) { id }: z.infer<typeof PermissionGetParams>,
  ) {
    return this.permissions.get(org.orgId, id, requireUser(p).account.id);
  }
  @Patch("conversations/:id/permissions")
  @SessionOnly()
  @OrgAction("agents.use")
  set(
    @CurrentOrg() org: OrgContext,
    @CurrentPrincipal() p: Principal,
    @ZParam(PermissionParamsDto) { id }: z.infer<typeof PermissionGetParams>,
    @ZBody(PermissionPatchDto) body: z.infer<typeof PermissionPatchBody>,
  ) {
    return this.permissions.set(org.orgId, id, requireUser(p).account.id, body);
  }
  @Get("conversation-location")
  @SessionOnly()
  @OrgAction("agents.use")
  location(
    @CurrentOrg() org: OrgContext,
    @CurrentPrincipal() p: Principal,
    @ZQuery(LocationDto) ref: z.infer<typeof LocationReference>,
  ): Promise<DraftLocation> {
    return this.locations.validate(org.orgId, requireUser(p).account.id, ref);
  }

  @Get("conversation-permission-preview")
  @SessionOnly()
  @OrgAction("agents.use")
  async preview(
    @CurrentOrg() org: OrgContext,
    @CurrentPrincipal() p: Principal,
    @ZQuery(PermissionPreviewDto) q: z.infer<typeof PermissionPreviewQuery>,
  ) {
    const accountId = requireUser(p).account.id;
    if (!q.deviceId) return this.permissions.previewWithoutDevice(org.orgId);
    return this.permissions.preview(org.orgId, accountId, q.deviceId, q.project);
  }
  @Post("conversations/first-message")
  @SessionOnly()
  @OrgAction("agents.use")
  async first(
    @CurrentOrg() org: OrgContext,
    @CurrentPrincipal() p: Principal,
    @ZBody(FirstMessageDto) body: z.infer<typeof FirstMessageBody>,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<{
    conversation: ConversationView;
    event: ConversationEvent;
    events: ConversationEvent[];
  }> {
    const { permission, agentId, target, message, deviceId, project } = body;
    const accountId = requireUser(p).account.id;
    if (body.locationRef && !deviceId && !body.devicePolicy)
      throw new ApiError(
        "conflict",
        "This location is unavailable or changed. Choose the device and project again.",
      );
    if (target !== undefined) {
      if (body.devicePolicy === "none") throw computerRequired();
      if (body.devicePolicy === "selected" && !deviceId)
        throw new ApiError("conversation.target_device", "Select a computer.");
      return this.firstForTarget(org.orgId, accountId, target, body, reply);
    }
    const mixed = (["model", "effort", "mode", "confirmedLaunch"] as const).filter(
      (k) => body[k] !== undefined,
    );
    if (mixed.length > 0)
      throw new ApiError(
        "conversation.target_fields",
        `A first message to an agent takes no ${mixed.join(", ")}`,
      );
    if (permission === undefined) throw new ApiError("validation_failed", "permission is required");
    const out = await this.conversations.createWithMessage(
      org.orgId,
      accountId,
      agentId ?? null,
      {
        text: message.text,
        clientMessageId: message.clientMessageId,
        ...(message.tokens !== undefined ? { tokens: message.tokens } : {}),
        ...(message.files !== undefined ? { files: message.files } : {}),
        ...(message.model !== undefined ? { model: message.model } : {}),
        ...(message.effort !== undefined ? { effort: message.effort } : {}),
        ...(message.skill !== undefined ? { skill: message.skill } : {}),
        ...(message.timeZone !== undefined ? { timeZone: message.timeZone } : {}),
        ...(message.locale !== undefined ? { locale: message.locale } : {}),
      },
      {
        ...(body.devicePolicy && { devicePolicy: body.devicePolicy }),
        ...(body.projectBinding && { projectBinding: body.projectBinding }),
        ...(body.locationRef && { locationRef: body.locationRef }),
        ...(deviceId !== undefined ? { deviceId } : {}),
        ...(project !== undefined ? { project } : {}),
      },
      { source: "web", initialPermission: permission, signal: requestSignal(reply) },
    );
    reply.status(out.created ? 201 : 200);
    return { conversation: out.conversation, event: out.event, events: out.events };
  }

  private async firstForTarget(
    orgId: string,
    accountId: string,
    target: NonNullable<z.infer<typeof FirstMessageBody>["target"]>,
    body: z.infer<typeof FirstMessageBody>,
    reply: FastifyReply,
  ): Promise<{
    conversation: ConversationView;
    event: ConversationEvent;
    events: ConversationEvent[];
  }> {
    const { permission, message, deviceId, project } = body;
    const mixed = [
      ...(permission !== undefined ? ["permission"] : []),
      ...NOT_TARGET_MESSAGE_FIELDS.filter((k) => message[k] !== undefined).map(
        (k) => `message.${k}`,
      ),
    ];
    if (mixed.length > 0) {
      throw new ApiError(
        "conversation.target_fields",
        `A first message to a target takes no ${mixed.join(", ")}`,
      );
    }
    const out = await this.external.createWithMessage(orgId, accountId, {
      extension: target.extension,
      ...(body.devicePolicy && { devicePolicy: body.devicePolicy }),
      ...(message.timeZone !== undefined && { timeZone: message.timeZone }),
      ...(body.projectBinding && { projectBinding: body.projectBinding }),
      ...(body.locationRef && { locationRef: body.locationRef }),
      ...(body.confirmedLaunch && { confirmedLaunch: body.confirmedLaunch }),
      targetKey: target.targetKey,
      text: message.text,
      clientMessageId: message.clientMessageId,
      ...(deviceId !== undefined && { deviceId }),
      ...(project !== undefined && { project }),
      ...(body.model !== undefined && { model: body.model }),
      ...(body.effort !== undefined && { effort: body.effort }),
      ...(body.mode !== undefined && { mode: body.mode }),
      ...(message.locale !== undefined && { locale: message.locale }),
    });
    reply.status(out.created ? 201 : 200);
    return { conversation: out.conversation, event: out.event, events: out.events };
  }
}
