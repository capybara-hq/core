import {
  Controller,
  Delete,
  Get,
  Header,
  HttpCode,
  Inject,
  Param,
  Patch,
  Post,
  Res,
} from "@nestjs/common";
import type { FastifyReply } from "fastify";
import type { z } from "zod";
import type { NewConversationDevice } from "../devices/conversation-devices.js";
import type { DeviceView } from "../devices/devices.service.js";
import { DialInRelay } from "../dial-in/relay.js";
import { ApiError } from "../errors.js";
import { requestSignal } from "../http/request-signal.js";
import type { PersonRef } from "../identity/account-avatar.js";
import {
  CurrentPrincipal,
  type Principal,
  requireUser,
  SessionOnly,
} from "../identity/principal.js";
import { ZBody, ZParam, ZQuery } from "../infra/validation/zod-params.js";
import { CurrentOrg, OrgAction, type OrgContext } from "../orgs/org.guard.js";
import { ConversationToolInfo, type ToolInfo } from "../tools/info.js";
import type { AgentTreeNode } from "./agent-tree.js";
import {
  ARTIFACT_DOWNLOAD_CACHE_SECONDS,
  type ArtifactPreview,
  ConversationArtifacts,
} from "./artifacts.js";
import type { GroupsPage, HistoryPage } from "./conversation-lists.js";
import {
  ConversationCompactBodyDto,
  ConversationCreateBodyDto,
  ConversationDownloadQueryDto,
  ConversationEventsQueryDto,
  ConversationFileContentQueryDto,
  ConversationFilesQueryDto,
  ConversationGroupsQueryDto,
  ConversationIdParamsDto,
  ConversationListQueryDto,
  ConversationMessageBodyDto,
  ConversationOutputQueryDto,
  ConversationPatchBodyDto,
  ConversationQueueEditBodyDto,
  ConversationSubagentsQueryDto,
  ConversationToolsQueryDto,
  CreateBody,
  type DownloadQuery,
  ExternalAnswerBodyDto,
  ExternalRequestParamsDto,
  type FileContentQuery,
  type LocalMode,
  LocalModeDto,
  type MessageBody,
  MessageTokenSchema,
  NOT_EXTERNAL_FIELDS,
  type OutputQuery,
  type QueueEditBody,
  type ToolsQuery,
} from "./conversations.controller-dtos.js";
import {
  type CompactBody,
  type EventsQuery,
  type FilesQuery,
  type GroupsQuery,
  type IdParams,
  type ListQuery,
  type PatchBody,
  type SubagentsQuery,
  targetRefOf,
} from "./conversations.schemas.js";
import {
  ConversationsService,
  type ConversationView,
  type SubagentView,
  type UsageTotals,
} from "./conversations.service.js";
import { ConversationDeviceStatus } from "./device-status.js";
import type { ConversationEvent } from "./events.js";
import type { ExternalAnswerBody, ExternalRequestParams } from "./external/external.schemas.js";
import { ExternalConversationsService } from "./external/external-conversations.service.js";
import { ConversationFiles, type FileOutput } from "./files.js";
import { ConversationOutputs, type OutputPage } from "./outputs-read.js";
import type { QueueItem, QueuePauseReason } from "./queue.js";
import { ConversationQueue } from "./queue.service.js";
import { SidebarObservations } from "./sidebar-observations.js";

export { CreateBody, MessageTokenSchema };

type ExternalReads = "targets" | "find" | "openReview";

/**
 * Conversations (`/api/v1/orgs/:orgId/conversations`): `agents.use` (guest and above), human users
 * only; service tokens receive 403 `forbidden`. Visible only to the conversation owner; all others
 * receive `conversation.not_found`.
 */
@Controller("api/v1/orgs/:orgId/conversations")
export class ConversationsController {
  constructor(
    @Inject(DialInRelay) private readonly relay: Pick<DialInRelay, "online">,
    @Inject(SidebarObservations) private readonly observations: SidebarObservations,
    @Inject(ConversationsService) private readonly conversations: ConversationsService,
    @Inject(ConversationOutputs) private readonly outputs: ConversationOutputs,
    @Inject(ConversationArtifacts) private readonly artifacts: ConversationArtifacts,
    @Inject(ConversationDeviceStatus)
    private readonly deviceStatus: ConversationDeviceStatus,
    @Inject(ConversationToolInfo) private readonly toolInfo: ConversationToolInfo,
    @Inject(ConversationQueue) private readonly queue: ConversationQueue,
    @Inject(ConversationFiles) private readonly files: ConversationFiles,
    @Inject(ExternalConversationsService)
    private readonly external: Pick<
      ExternalConversationsService,
      ExternalReads | "send" | "cancelSend" | "stop" | "answer" | "changeLocalMode"
    >,
  ) {}

  /**
   * 201 when created; 200 when `message.clientMessageId` repeats an earlier first send. With a
   * message the answer has `event` (the `user_message`) and `events`: every event the first send
   * wrote, in seq order from seq 1 (a `model_switched` first when it switched).
   */
  @Post()
  @OrgAction("agents.use")
  async create(
    @CurrentPrincipal() principal: Principal,
    @CurrentOrg() org: OrgContext,
    @ZBody(ConversationCreateBodyDto) body: z.infer<typeof CreateBody>,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<{
    conversation: ConversationView;
    event?: ConversationEvent;
    events?: ConversationEvent[];
  }> {
    const p = requireUser(principal);
    const pick: NewConversationDevice = {
      ...(body.devicePolicy && { devicePolicy: body.devicePolicy }),
      ...(body.deviceId !== undefined && { deviceId: body.deviceId }),
      ...(body.project !== undefined && { project: body.project }),
    };
    if (body.message === undefined) {
      return {
        conversation: await this.conversations.create(org.orgId, p.account.id, body.agentId, pick, {
          source: "web",
        }),
      };
    }
    const m = body.message;
    const out = await this.conversations.createWithMessage(
      org.orgId,
      p.account.id,
      body.agentId,
      {
        text: m.text,
        clientMessageId: m.clientMessageId,
        ...(m.tokens !== undefined && { tokens: m.tokens }),
        ...(m.files !== undefined && { files: m.files }),
        ...(m.model !== undefined && { model: m.model }),
        ...(m.effort !== undefined && { effort: m.effort }),
        ...(m.skill !== undefined && { skill: m.skill }),
        ...(m.timeZone !== undefined && { timeZone: m.timeZone }),
        ...(m.locale !== undefined && { locale: m.locale }),
      },
      pick,
      { source: "web", signal: requestSignal(reply) },
    );
    reply.status(out.created ? 201 : 200);
    return { conversation: out.conversation, event: out.event, events: out.events };
  }

  /**
   * Rename and / or archive (owner only). A rename makes `titleSource` `manual`, so the title is
   * never regenerated; `archived` archives or unarchives. Returns the final view.
   */
  @Patch(":id")
  @OrgAction("agents.use")
  async patch(
    @CurrentPrincipal() principal: Principal,
    @CurrentOrg() org: OrgContext,
    @Param("id") id: string,
    @ZBody(ConversationPatchBodyDto) body: z.infer<typeof PatchBody>,
  ): Promise<{ conversation: ConversationView }> {
    const p = requireUser(principal);
    const renamed =
      body.title === undefined
        ? undefined
        : await this.conversations.rename(org.orgId, id, p.account.id, body.title);
    if (body.archived === undefined) {
      // The refine guarantees a title when there is no `archived`
      return {
        conversation: renamed ?? (await this.conversations.get(org.orgId, id, p.account.id)),
      };
    }
    return {
      conversation: await this.conversations.setArchived(
        org.orgId,
        id,
        p.account.id,
        body.archived,
      ),
    };
  }

  /** Soft delete (owner only): stops an active run and hides the conversation everywhere. */
  @Delete(":id")
  @HttpCode(204)
  @OrgAction("agents.use")
  async remove(
    @CurrentPrincipal() principal: Principal,
    @CurrentOrg() org: OrgContext,
    @ZParam(ConversationIdParamsDto) { id }: z.infer<typeof IdParams>,
  ): Promise<void> {
    const p = requireUser(principal);
    await this.conversations.remove(org.orgId, id, p.account.id);
  }

  /**
   * My conversations by recency, with each agent (null for external targets). Pass next as after.
   * Only the first page with withTotal=true includes the total count of all matching rows.
   */
  @Get()
  @OrgAction("agents.use")
  async list(
    @CurrentPrincipal() principal: Principal,
    @CurrentOrg() org: OrgContext,
    @ZQuery(ConversationListQueryDto) q: z.infer<typeof ListQuery>,
  ): Promise<HistoryPage> {
    const p = requireUser(principal);
    const interactive = p.via === "session" && !!p.sessionId;
    return this.conversations.listMine(org.orgId, p.account.id, {
      interactive,
      ...(interactive && !q.archived && { relay: this.relay }),
      ...(interactive &&
        q.locationKey &&
        !q.archived && { observations: this.observations.projection }),
      ...(q.entry && { entry: q.entry }),
      limit: q.limit,
      total: q.withTotal === "true" && q.after === undefined,
      facets: q.withFacets === "true",
      ...(q.after !== undefined && { after: q.after }),
      ...(q.locationKey !== undefined && { locationKey: q.locationKey }),
      ...(q.agentId !== undefined && { agentId: q.agentId }),
      ...(q.deviceId !== undefined ? { deviceId: q.deviceId } : {}),
      ...(q.target !== undefined && { target: targetRefOf(q.target) }),
      ...(q.q !== undefined && { q: q.q }),
      ...(q.state !== undefined && { state: q.state }),
      ...(q.archived !== undefined && { archived: true }),
    });
  }

  /** Most recent working locations and their newest matching rows. Pass next as after. */
  @Get("groups")
  @OrgAction("agents.use")
  async groups(
    @CurrentPrincipal() principal: Principal,
    @CurrentOrg() org: OrgContext,
    @ZQuery(ConversationGroupsQueryDto) q: z.infer<typeof GroupsQuery>,
  ): Promise<GroupsPage> {
    const p = requireUser(principal);
    const interactive = p.via === "session" && !!p.sessionId;
    return this.conversations.listGroups(org.orgId, p.account.id, {
      interactive,
      ...(interactive && !q.archived && { relay: this.relay }),
      ...(interactive && !q.archived && { observations: this.observations.projection }),
      ...(q.entry && { entry: q.entry }),
      perGroup: q.perGroup,
      limit: q.limit,
      ...(q.after !== undefined && { after: q.after }),
      ...(q.q !== undefined && { q: q.q }),
      ...(q.state !== undefined && { state: q.state }),
      ...(q.archived !== undefined && { archived: true }),
    });
  }

  @Get(":id")
  @OrgAction("agents.use")
  async get(
    @CurrentPrincipal() principal: Principal,
    @CurrentOrg() org: OrgContext,
    @Param("id") id: string,
  ): Promise<{ conversation: ConversationView & { owner: PersonRef | null } }> {
    const p = requireUser(principal);
    const interactive = p.via === "session" && !!p.sessionId;
    return {
      conversation: await this.conversations.getWithOwner(
        org.orgId,
        id,
        p.account.id,
        interactive,
        this.relay,
      ),
    };
  }

  /**
   * Events in ascending seq. `after`: those after it (at most `limit`; the client passes the last
   * seq back as the next `after`). `before` (a seq, or `end` for the log's last page): the
   * turn-aligned page before it, `{ events, turnsBefore }` (history paging spec §2).
   */
  @Get(":id/events")
  @Header("cache-control", "private, no-store")
  @OrgAction("agents.use")
  async events(
    @CurrentPrincipal() principal: Principal,
    @CurrentOrg() org: OrgContext,
    @Param("id") id: string,
    @ZQuery(ConversationEventsQueryDto) q: z.infer<typeof EventsQuery>,
  ): Promise<{
    events: ConversationEvent[];
    turnsBefore?: number;
    people: Record<string, PersonRef>;
  }> {
    const p = requireUser(principal);
    const page = await this.conversations.listEventsWithPeople(
      org.orgId,
      id,
      p.account.id,
      q.before !== undefined
        ? { before: q.before === "end" ? null : q.before, limit: q.limit }
        : { after: q.after ?? 0, limit: q.limit },
    );
    const event = page.events[0];
    if (
      p.via === "session" &&
      q.after !== undefined &&
      q.limit === 1 &&
      event?.seq === q.after + 1 &&
      event.type === "external_request"
    ) {
      await this.external.openReview(org.orgId, p.account.id, event);
    }
    return page;
  }

  /**
   * The conversation's sub-agents, newest first (sub-agents spec §14.3): `{ subagents, next }`,
   * `next` the cursor passed back as `after` (null when there are no more). Owner only, as the
   * conversation itself (`conversation.not_found`).
   */
  @Get(":id/subagents")
  @Header("cache-control", "private, no-store")
  @OrgAction("agents.use")
  async subagents(
    @CurrentPrincipal() principal: Principal,
    @CurrentOrg() org: OrgContext,
    @Param("id") id: string,
    @ZQuery(ConversationSubagentsQueryDto) q: z.infer<typeof SubagentsQuery>,
  ): Promise<{ subagents: SubagentView[]; next: string | null }> {
    const p = requireUser(principal);
    return this.conversations.listSubagents(org.orgId, id, p.account.id, {
      limit: q.limit,
      ...(q.after !== undefined && { after: q.after }),
    });
  }

  /**
   * The agent tree of a root conversation (agent map spec §8, §9.2): `{ root }`, each node with its
   * status, model, time, tokens, tool calls and children. Owner only; a sub-agent's id is
   * `conversation.not_found`.
   */
  @Get(":id/agent-tree")
  @Header("cache-control", "private, no-store")
  @OrgAction("agents.use")
  async agentTree(
    @CurrentPrincipal() principal: Principal,
    @CurrentOrg() org: OrgContext,
    @ZParam(ConversationIdParamsDto) { id }: z.infer<typeof IdParams>,
  ): Promise<{ root: AgentTreeNode }> {
    const p = requireUser(principal);
    return this.conversations.agentTree(org.orgId, id, p.account.id);
  }

  /**
   * The conversation's token usage, its sub-agents' included (sub-agents spec §8.3):
   * Includes the cache write breakdown by TTL when available. Owner only.
   */
  @Get(":id/usage")
  @Header("cache-control", "private, no-store")
  @OrgAction("agents.use")
  async usage(
    @CurrentPrincipal() principal: Principal,
    @CurrentOrg() org: OrgContext,
    @Param("id") id: string,
  ): Promise<{ usage: UsageTotals }> {
    const p = requireUser(principal);
    return { usage: await this.conversations.usage(org.orgId, id, p.account.id) };
  }

  /**
   * Full text of a tool output archive (large result truncated and archived by the kernel), paged
   * by character (`offset` / `limit`, `next` is the start of the next page). Same visibility as
   * the conversation stream (`conversation.not_found` when invisible); archive not belonging to
   * this conversation or expired -> `conversation.output_not_found`.
   */
  @Get(":id/outputs/:outputId")
  @OrgAction("agents.use")
  async output(
    @CurrentPrincipal() principal: Principal,
    @CurrentOrg() org: OrgContext,
    @Param("id") id: string,
    @Param("outputId") outputId: string,
    @ZQuery(ConversationOutputQueryDto) q: z.infer<typeof OutputQuery>,
  ): Promise<{ output: OutputPage }> {
    const p = requireUser(principal);
    return { output: await this.outputs.read(org.orgId, id, p.account.id, outputId, q) };
  }

  /**
   * Download an artifact the agent delivered (`artifact_created`): a 302 to the presigned URL (always
   * `attachment`, with the file name);
   * `as=url` answers `{ url }` with that address instead (never cached).
   * Same visibility as the conversation stream (`conversation.not_found` when invisible); artifact
   * not belonging to this conversation -> `conversation.artifact_not_found`.
   */
  @Get(":id/artifacts/:artifactId/download")
  @OrgAction("agents.use")
  async downloadArtifact(
    @CurrentPrincipal() principal: Principal,
    @CurrentOrg() org: OrgContext,
    @Param("id") id: string,
    @Param("artifactId") artifactId: string,
    @ZQuery(ConversationDownloadQueryDto) q: z.infer<typeof DownloadQuery>,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    const p = requireUser(principal);
    const { url } = await this.artifacts.downloadUrl(org.orgId, id, p.account.id, artifactId, {
      inline: q.inline === "1",
    });
    if (q.as === "url") {
      await reply.header("cache-control", "private, no-store").send({ url });
      return;
    }
    await reply
      .header("cache-control", `private, max-age=${ARTIFACT_DOWNLOAD_CACHE_SECONDS}`)
      .redirect(url, 302);
  }

  /**
   * Leading lines of a text artifact (`{ preview: { text, truncated } }`, shown as plain text in
   * the web app). Non-text or leading NUL bytes -> `conversation.artifact_not_previewable`; same
   * visibility as download.
   */
  @Get(":id/artifacts/:artifactId/preview")
  @Header("cache-control", "private, no-store")
  @OrgAction("agents.use")
  async previewArtifact(
    @CurrentPrincipal() principal: Principal,
    @CurrentOrg() org: OrgContext,
    @Param("id") id: string,
    @Param("artifactId") artifactId: string,
  ): Promise<{ preview: ArtifactPreview }> {
    const p = requireUser(principal);
    return { preview: await this.artifacts.preview(org.orgId, id, p.account.id, artifactId) };
  }

  /**
   * The conversation's file outputs and the attachments sent in it, newest first, grouped by source path into versions (UI
   * refresh B). `next` is the last file's id (passed back as `after`), null at the end.
   */
  @Get(":id/files")
  @Header("cache-control", "private, no-store")
  @OrgAction("agents.use")
  async listFiles(
    @CurrentPrincipal() principal: Principal,
    @CurrentOrg() org: OrgContext,
    @Param("id") id: string,
    @ZQuery(ConversationFilesQueryDto) q: z.infer<typeof FilesQuery>,
  ): Promise<{ files: FileOutput[]; next: string | null }> {
    const p = requireUser(principal);
    return this.files.list(org.orgId, id, p.account.id, {
      limit: q.limit,
      ...(q.after !== undefined && { after: q.after }),
    });
  }

  /**
   * The first `limit` bytes (≤ 1 MiB) of a text file version, always as `text/plain; charset=utf-8`
   * with the stored type in `X-Content-Original-Type` (sandboxed, never sniffed);
   * `X-Content-Truncated: true` when cut. Not text → 400 `conversation.artifact_not_previewable`;
   * object gone → 410 `conversation.artifact_removed`.
   */
  @Get(":id/files/:fileId/content")
  @OrgAction("agents.use")
  async fileContent(
    @CurrentPrincipal() principal: Principal,
    @CurrentOrg() org: OrgContext,
    @Param("id") id: string,
    @Param("fileId") fileId: string,
    @ZQuery(ConversationFileContentQueryDto) q: z.infer<typeof FileContentQuery>,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    const p = requireUser(principal);
    const c = await this.files.content(org.orgId, id, p.account.id, fileId, q.limit);
    reply
      .header("content-type", c.contentType)
      .header("x-content-original-type", c.originalType)
      .header("cache-control", "private, no-store")
      .header("x-content-type-options", "nosniff")
      .header("content-security-policy", "sandbox; default-src 'none'");
    if (c.truncated) reply.header("x-content-truncated", "true");
    await reply.send(c.body);
  }

  /**
   * The device the conversation works in (a sub-agent: its root's), as its owner sees it,
   * with its instance state; `null` while unbound, or when the device was deleted. Same
   * visibility as the event stream.
   */
  @Get(":id/device")
  @Header("cache-control", "private, no-store")
  @OrgAction("agents.use")
  async device(
    @CurrentPrincipal() principal: Principal,
    @CurrentOrg() org: OrgContext,
    @Param("id") id: string,
  ): Promise<{ device: DeviceView | null }> {
    const p = requireUser(principal);
    return { device: await this.deviceStatus.get(org.orgId, id, p.account.id) };
  }

  /**
   * Display metadata (title, kind, key arguments, source) of the tools a conversation's calls name,
   * for the tool rows (UI refresh B). Same visibility as the event stream; never model-visible.
   */
  @Get(":id/tools")
  @Header("cache-control", "private, no-store")
  @OrgAction("agents.use")
  async tools(
    @CurrentPrincipal() principal: Principal,
    @CurrentOrg() org: OrgContext,
    @Param("id") id: string,
    @ZQuery(ConversationToolsQueryDto) q: z.infer<typeof ToolsQuery>,
  ): Promise<{ tools: ToolInfo[] }> {
    const p = requireUser(principal);
    return { tools: await this.toolInfo.get(org.orgId, id, p.account.id, q.keys) };
  }

  @Post(":id/messages")
  @HttpCode(202)
  @OrgAction("agents.use")
  async postMessage(
    @CurrentPrincipal() principal: Principal,
    @CurrentOrg() org: OrgContext,
    @Param("id") id: string,
    @ZBody(ConversationMessageBodyDto) body: z.infer<typeof MessageBody>,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<{ event: ConversationEvent }> {
    const p = requireUser(principal);
    const toExternal = async (): Promise<{ event: ConversationEvent } | null> => {
      if (!(await this.external.find(org.orgId, id, p.account.id))) return null;
      if (p.via !== "session")
        throw new ApiError(
          "auth.session_required",
          "Send local agent messages in a signed-in session.",
        );
      const extra = NOT_EXTERNAL_FIELDS.filter((k) => body[k] !== undefined);
      if (extra.length > 0)
        throw new ApiError(
          "conversation.external_fields",
          `A local agent's conversation takes text only, not ${extra.join(", ")}`,
        );
      return {
        event: await this.external.send(org.orgId, id, p.account.id, {
          interactive: true,
          text: body.text,
          interrupt: body.interrupt ?? false,
          ...(body.expectedLocalModeRevision !== undefined && {
            expectedLocalModeRevision: body.expectedLocalModeRevision,
          }),
          ...(body.clientMessageId !== undefined && { clientMessageId: body.clientMessageId }),
        }),
      };
    };
    if (body.interrupt !== undefined || body.expectedLocalModeRevision !== undefined) {
      const sent = await toExternal();
      if (sent) return sent;
      throw new ApiError(
        "conversation.external_fields",
        "interrupt and expectedLocalModeRevision are only for local agent conversations",
      );
    }
    // A chat message pays no external lookup: the chat path's own row read refuses an external
    // conversation (`external_read_only`, or not found while its target does not serve the org),
    // and only then is it looked up as one.
    try {
      return await this.postChatMessage(org.orgId, id, p.account.id, body, reply);
    } catch (err) {
      if (
        err instanceof ApiError &&
        (err.code === "conversation.external_read_only" || err.code === "conversation.not_found")
      ) {
        const sent = await toExternal();
        if (sent) return sent;
      }
      throw err;
    }
  }

  /** {@link postMessage} on a conversation Capybara runs. */
  private async postChatMessage(
    orgId: string,
    id: string,
    accountId: string,
    body: z.infer<typeof MessageBody>,
    reply: FastifyReply,
  ): Promise<{ event: ConversationEvent }> {
    return {
      event: await this.conversations.postUserMessage(
        orgId,
        id,
        accountId,
        {
          text: body.text,
          ...(body.clientMessageId !== undefined && { clientMessageId: body.clientMessageId }),
          ...(body.tokens !== undefined && { tokens: body.tokens }),
          ...(body.files !== undefined && { files: body.files }),
          ...(body.model !== undefined && { model: body.model }),
          ...(body.effort !== undefined && { effort: body.effort }),
          ...(body.retryOf !== undefined && { retryOf: body.retryOf }),
          ...(body.skill !== undefined && { skill: body.skill }),
          ...(body.timeZone !== undefined && { timeZone: body.timeZone }),
          ...(body.locale !== undefined && { locale: body.locale }),
        },
        requestSignal(reply),
      ),
    };
  }

  /**
   * Queued messages (owner only): `paused` after a run failed or was stopped with items queued, or
   * the head item could not be sent; `pauseReason` says which (absent when not recorded).
   */
  @Get(":id/queue")
  @Header("cache-control", "private, no-store")
  @OrgAction("agents.use")
  async listQueue(
    @CurrentPrincipal() principal: Principal,
    @CurrentOrg() org: OrgContext,
    @Param("id") id: string,
  ): Promise<{ items: QueueItem[]; paused: boolean; pauseReason?: QueuePauseReason }> {
    const p = requireUser(principal);
    return this.queue.list(org.orgId, id, p.account.id);
  }

  /** "Continue sending" after a pause (202). Declared before `:itemId` routes. */
  @Post(":id/queue/resume")
  @HttpCode(202)
  @OrgAction("agents.use")
  async resumeQueue(
    @CurrentPrincipal() principal: Principal,
    @CurrentOrg() org: OrgContext,
    @Param("id") id: string,
  ): Promise<Record<string, never>> {
    const p = requireUser(principal);
    await this.queue.resume(org.orgId, id, p.account.id);
    return {};
  }

  @Patch(":id/queue/:itemId")
  @OrgAction("agents.use")
  async editQueued(
    @CurrentPrincipal() principal: Principal,
    @CurrentOrg() org: OrgContext,
    @Param("id") id: string,
    @Param("itemId") itemId: string,
    @ZBody(ConversationQueueEditBodyDto) body: z.infer<typeof QueueEditBody>,
  ): Promise<{ item: QueueItem }> {
    const p = requireUser(principal);
    return { item: await this.queue.edit(org.orgId, id, p.account.id, itemId, body.text) };
  }

  @Delete(":id/queue/:itemId")
  @HttpCode(204)
  @OrgAction("agents.use")
  async deleteQueued(
    @CurrentPrincipal() principal: Principal,
    @CurrentOrg() org: OrgContext,
    @Param("id") id: string,
    @Param("itemId") itemId: string,
  ): Promise<void> {
    const p = requireUser(principal);
    await this.queue.remove(org.orgId, id, p.account.id, itemId);
  }

  /** Sends a queued message now, as an interjection when a run is active (202 `{ event }`). */
  @Post(":id/queue/:itemId/send")
  @HttpCode(202)
  @OrgAction("agents.use")
  async sendQueued(
    @CurrentPrincipal() principal: Principal,
    @CurrentOrg() org: OrgContext,
    @Param("id") id: string,
    @Param("itemId") itemId: string,
  ): Promise<{ event: ConversationEvent }> {
    const p = requireUser(principal);
    return { event: await this.queue.sendNow(org.orgId, id, p.account.id, itemId) };
  }

  /**
   * Stops the current run (the conversation's owner): 202 `{ runId }`; nothing active → 409
   * `run.not_active`. On a root conversation every active sub-agent of its tree stops with its
   * run, and nothing they deliver starts the root again until its next run (agent map spec §6,
   * changed in acceptance 2026-11-13); `runId` is the stopped run (the latest when only sub-agents
   * ran). On a sub-agent's conversation (the root's owner, at any depth) the
   * sub-agent stops with every sub-agent below it, and `runId` is the sub-agent's latest run,
   * which may already be finished when only its descendants were working (agent map spec §6).
   * On an external conversation the target's `stop` is owed and `runId` is null.
   */
  @Post(":id/abort")
  @HttpCode(202)
  @OrgAction("agents.use")
  async abort(
    @CurrentPrincipal() principal: Principal,
    @CurrentOrg() org: OrgContext,
    @Param("id") id: string,
  ): Promise<{ runId: string | null }> {
    const p = requireUser(principal);
    // an external conversation has no runs: its target is asked to stop (owed, `runId` null)
    if (await this.external.find(org.orgId, id, p.account.id)) {
      await this.external.stop(org.orgId, id, p.account.id);
      return { runId: null };
    }
    return { runId: await this.conversations.abort(org.orgId, id, p.account.id) };
  }

  @Post(":id/local-sends/:messageId/cancel")
  @SessionOnly()
  @HttpCode(200)
  @OrgAction("agents.use")
  async cancelLocalSend(
    @CurrentPrincipal() principal: Principal,
    @CurrentOrg() org: OrgContext,
    @Param("id") id: string,
    @Param("messageId") messageId: string,
  ) {
    const p = requireUser(principal);
    return { result: await this.external.cancelSend(org.orgId, id, p.account.id, messageId) };
  }

  @Post(":id/local-mode")
  @SessionOnly()
  @OrgAction("agents.use")
  async localMode(
    @CurrentPrincipal() p: Principal,
    @CurrentOrg() org: OrgContext,
    @Param("id") id: string,
    @ZBody(LocalModeDto) body: z.infer<typeof LocalMode>,
  ) {
    return this.external.changeLocalMode(org.orgId, id, p, body);
  }

  /**
   * The person's answer to a local agent's request (`external_request`, local agents spec Part 2,
   * call 8): 202 `{ event, held }`, the `external_request_answered` written once (the first answer wins;
   * a second → 409 `conversation.request_answered`; one the target closed → 409
   * `conversation.request_closed`) and the target's `answer` owed. An unknown request → 404
   * `conversation.request_not_found`; an option it does not offer → 400.
   */
  @Post(":id/external-requests/:requestId")
  @SessionOnly()
  @HttpCode(202)
  @OrgAction("agents.use")
  async answerExternal(
    @CurrentPrincipal() principal: Principal,
    @CurrentOrg() org: OrgContext,
    @ZParam(ExternalRequestParamsDto) params: z.infer<typeof ExternalRequestParams>,
    @ZBody(ExternalAnswerBodyDto) body: z.infer<typeof ExternalAnswerBody>,
  ): Promise<{ event: ConversationEvent; held: boolean }> {
    const { id, requestId } = params;
    return this.external.answer(org.orgId, id, principal, requestId, body.optionId, body.digest);
  }

  /**
   * Manual compaction (context compaction spec §4.7): starts a compact run that summarizes the
   * conversation's earlier history and returns its id (`202 { runId }`); while one is queued or
   * running the same run id comes back (the request is idempotent). Member and above, the caller's
   * own chat conversation: an eval or someone else's is `conversation.not_found`, a sub-agent's is
   * `conversation.read_only`, and an active ordinary run is `409 conversation.busy`.
   */
  @Post(":id/compact")
  @HttpCode(202)
  @OrgAction("conversations.compact")
  async compact(
    @CurrentPrincipal() principal: Principal,
    @CurrentOrg() org: OrgContext,
    @ZParam(ConversationIdParamsDto) { id }: z.infer<typeof IdParams>,
    // the body is validated for shape only: the queued/running compact run is the idempotency key
    @ZBody(ConversationCompactBodyDto) _body: z.infer<typeof CompactBody>,
  ): Promise<{ runId: string }> {
    const p = requireUser(principal);
    return { runId: await this.conversations.compact(org.orgId, id, p.account.id) };
  }
}
