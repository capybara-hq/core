import { isDeviceProjectName } from "@capybara-hq/plugin-sdk";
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
import { z } from "zod";
import { ModelRef } from "../agents/definition.js";
import type { NewConversationDevice } from "../devices/conversation-devices.js";
import type { DeviceView } from "../devices/devices.service.js";
import { ApiError } from "../errors.js";
import { requestSignal } from "../http/request-signal.js";
import type { PersonRef } from "../identity/account-avatar.js";
import {
  CurrentPrincipal,
  type Principal,
  requireUser,
  SessionOnly,
} from "../identity/principal.js";
import { createZodDto } from "../infra/validation/create-zod-dto.js";
import { ZBody, ZParam, ZQuery } from "../infra/validation/zod-params.js";
import { CurrentOrg, OrgAction, type OrgContext } from "../orgs/org.guard.js";
import { MAX_ATTACHMENTS } from "../tools/connector-content.js";
import {
  ConversationToolInfo,
  TOOL_INFO_KEY_MAX,
  TOOL_INFO_MAX_KEYS,
  type ToolInfo,
} from "../tools/info.js";
import type { AgentTreeNode } from "./agent-tree.js";
import {
  ARTIFACT_DOWNLOAD_CACHE_SECONDS,
  type ArtifactPreview,
  ConversationArtifacts,
} from "./artifacts.js";
import { MAX_CONVERSATION_REFS } from "./conversation-ref.js";
import {
  CompactBody,
  DOWNLOAD_AS,
  EventsQuery,
  FilesQuery,
  IdParams,
  ListQuery,
  PatchBody,
  SubagentsQuery,
  searchFields,
  targetRefOf,
} from "./conversations.schemas.js";
import {
  type ConversationGroup,
  type ConversationListRow,
  ConversationsService,
  type ConversationView,
  MAX_PROJECT_FILES,
  type SubagentView,
  type UsageTotals,
} from "./conversations.service.js";
import { ConversationDeviceStatus } from "./device-status.js";
import type { ConversationEvent } from "./events.js";
import { ExternalAnswerBody, ExternalRequestParams } from "./external/external.schemas.js";
import { ExternalConversationsService } from "./external/external-conversations.service.js";
import { ConversationFiles, FILE_CONTENT_MAX_BYTES, type FileOutput } from "./files.js";
import {
  countMarkers,
  MAX_CONNECTOR_MENTIONS,
  MAX_TOKENS,
  type MessageToken,
  tokenEntityKey,
} from "./inline-tokens.js";
import { ConversationOutputs, OUTPUT_PAGE_MAX_CHARS, type OutputPage } from "./outputs-read.js";
import type { QueueItem, QueuePauseReason } from "./queue.js";
import { ConversationQueue } from "./queue.service.js";

const GroupsQuery = z.object({
  perGroup: z.coerce.number().int().min(1).max(20).default(5),
  limit: z.coerce.number().int().min(1).max(50).default(20),
  /**
   * The last group's key from the previous page (`next`): an agent id, or
   * `target/<extension>/<targetKey>/<deviceId>`.
   */
  after: z.string().min(1).max(300).optional(),
  ...searchFields,
});

/** `?keys=a,b`: 1–100 comma-separated tool keys of 1–200 characters each. */
const ToolsQuery = z.object({
  keys: z
    .string()
    .max(TOOL_INFO_MAX_KEYS * (TOOL_INFO_KEY_MAX + 1))
    .transform((s) => s.split(","))
    .pipe(z.array(z.string().min(1).max(TOOL_INFO_KEY_MAX)).min(1).max(TOOL_INFO_MAX_KEYS)),
});

const OutputQuery = z.object({
  offset: z.coerce.number().int().min(0).default(0),
  limit: z.coerce.number().int().min(1).max(OUTPUT_PAGE_MAX_CHARS).default(OUTPUT_PAGE_MAX_CHARS),
});

const FileContentQuery = z.object({
  limit: z.coerce.number().int().min(1).max(FILE_CONTENT_MAX_BYTES).default(FILE_CONTENT_MAX_BYTES),
});

/**
 * `inline=1`: open inline (bitmaps only, see ConversationArtifacts). `as=url`: answer `{ url }`
 * (the presigned location the 302 would send) instead of redirecting, so a page can hand a
 * cookie-free URL to the system browser (a native shell's `openExternal@1`).
 */
const DownloadQuery = z.object({
  inline: z.enum(["0", "1"]).optional(),
  as: DOWNLOAD_AS.optional(),
});

/** One inline token of a message (composer inline tokens spec §3.1); its place is a U+FFFC in `text`. */
export const MessageTokenSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("connector"), connectorId: z.uuid() }).strict(),
  z
    .object({
      type: z.literal("resource"),
      connectorId: z.uuid(),
      uri: z.string().min(1).max(2000),
    })
    .strict(),
  z.object({ type: z.literal("file"), id: z.uuid() }).strict(),
  z.object({ type: z.literal("projectFile"), path: z.string().min(1).max(4096) }).strict(),
  z.object({ type: z.literal("conversation"), id: z.string().min(1).max(100) }).strict(),
]);

const MessageFields = z.object({
  /**
   * The person's text; each U+FFFC marks one token's place, in order. Empty only with a skill, or
   * with `files` and no tokens (an upload-only message).
   */
  text: z.string().max(100_000),
  clientMessageId: z.string().min(1).max(200).optional(),
  /**
   * Inline tokens (composer inline tokens spec §3.1), in text order: connectors, connector
   * resources, library files, project files and the sender's conversations. A repeated entity is
   * resolved and counted once. A project file token needs the conversation's device project (a
   * new conversation: `project` in the create body).
   */
  tokens: z.array(MessageTokenSchema).max(MAX_TOKENS).optional(),
  /**
   * Uploaded file ids (finalized, see the files routes); the per-message cap is
   * `attachments.maxPerMessage` (file tokens count toward it), 100 is only the hard ceiling here.
   */
  files: z.array(z.uuid()).max(100).optional(),
  /** Switch the conversation's model from the next run (UI refresh B); the agent's own = back. */
  model: ModelRef.strict().optional(),
  /** Switch the effort: one of the (selected) model's declared `effort` values. */
  effort: z.enum(["low", "medium", "high", "xhigh", "max"]).optional(),
  /** A retry after a failed run: the seq of the message it repeats (display only, decision 6). */
  retryOf: z.number().int().positive().optional(),
  /**
   * Invoke a skill of the agent (phase D, `/name args`): `text` is the arguments (may be empty);
   * `name` is the skill's name or `<plugin>:<name>`.
   */
  skill: z
    .object({
      name: z
        .string()
        .min(1)
        .max(130)
        .regex(/^[a-z0-9-]+(?::[a-z0-9-]+)?$/, "name must be a skill name or <plugin>:<name>"),
    })
    .strict()
    .optional(),
  /**
   * The browser's IANA time zone (run context spec §3.4). An unknown name is ignored, never a
   * 400; the sender's account setting overrides it.
   */
  timeZone: z.string().min(1).max(64).optional(),
  /** The sender's UI language (run context spec §3.4). */
  locale: z.enum(["zh", "en"]).optional(),
});

// `content[0]` is the person's text and the referenced blocks follow it; a token always leaves a
// placeholder in it, so text may be empty only with a skill (whose `content[0]` is the rendered
// skill) or with uploads and no tokens (composer inline tokens spec §3.1).
type RuleBody = {
  text: string;
  files?: string[] | undefined;
  tokens?: unknown[] | undefined;
  skill?: unknown;
};

const textRule: [(b: RuleBody) => boolean, { message: string; path: string[] }] = [
  (b) =>
    b.text.length > 0 || b.skill !== undefined || ((b.files?.length ?? 0) > 0 && !b.tokens?.length),
  {
    message: "Text is required unless the message invokes a skill or carries files and no tokens",
    path: ["text"],
  },
];

/** The per-kind token caps (a repeated entity counts once); file tokens are capped with `files`. */
const TOKEN_KIND_MAX: Partial<Record<MessageToken["type"], number>> = {
  connector: MAX_CONNECTOR_MENTIONS,
  resource: MAX_ATTACHMENTS,
  projectFile: MAX_PROJECT_FILES,
  conversation: MAX_CONVERSATION_REFS,
};

/**
 * The token rules: one U+FFFC per token, the per-kind caps. A project file path that leaves the
 * project is counted by its raw text here and refused with `device.path_outside_project` when the
 * message resolves it, before anything is written.
 */
function tokenRules(b: RuleBody & { tokens?: MessageToken[] | undefined }, ctx: z.RefinementCtx) {
  const tokens = b.tokens ?? [];
  if (countMarkers(b.text) !== tokens.length) {
    ctx.addIssue({
      code: "custom",
      message: "Each token needs one U+FFFC marker in text, in order",
      path: ["text"],
    });
  }
  if (b.tokens === undefined) return;
  const seen = new Map<MessageToken["type"], Set<string>>();
  for (const t of tokens) {
    let key: string;
    try {
      key = tokenEntityKey(t);
    } catch {
      key = `${t.type}:raw:${t.type === "projectFile" ? t.path : ""}`;
    }
    const keys = seen.get(t.type) ?? new Set<string>();
    keys.add(key);
    seen.set(t.type, keys);
  }
  for (const [kind, keys] of seen) {
    const max = TOKEN_KIND_MAX[kind];
    if (max !== undefined && keys.size > max) {
      ctx.addIssue({
        code: "custom",
        message: `At most ${max} different ${kind} tokens per message`,
        path: ["tokens"],
      });
    }
  }
}

/**
 * `POST …/messages`. On an external conversation only `text` (with `clientMessageId` and the
 * browser context), `interrupt` and an optional personal mode revision are taken.
 * A chat conversation refuses both external-only fields.
 */
const MessageBody = MessageFields.extend({
  interrupt: z.boolean().optional(),
  expectedLocalModeRevision: z.number().int().positive().optional(),
})
  .strict()
  .refine(...textRule)
  .superRefine(tokenRules);

/** The message fields an external conversation does not take. */
const NOT_EXTERNAL_FIELDS = ["tokens", "files", "model", "effort", "retryOf", "skill"] as const;

/**
 * `POST /conversations`: `message` creates the conversation with its first message (create on
 * first send; `clientMessageId` is required and makes a retry return the same conversation).
 * Without it the conversation is created empty (API clients; the web never does).
 * `deviceId` binds it to one of the caller's devices; without it the caller's default
 * device (environments spec §4.1 item 1). `project` binds it to one of that device's projects
 * (project root design §4.3; the device's owner only, refused when the device's current mode
 * cannot read it); without it the conversation runs in free mode.
 */
export const CreateBody = z
  .object({
    agentId: z.string().min(1).max(100),
    deviceId: z.string().min(1).max(100).optional(),
    project: z
      .string()
      .refine(isDeviceProjectName, {
        message:
          "A project name is 1-64 characters, not . or .., without / or control characters, and without leading or trailing spaces",
      })
      .optional(),
    message: MessageFields.omit({ retryOf: true })
      .extend({ clientMessageId: z.string().min(1).max(200) })
      .strict()
      .refine(...textRule)
      .superRefine(tokenRules)
      .optional(),
  })
  .strict();

/** `PATCH …/queue/:itemId`: only the text changes (the text rule is checked against the item). */
const QueueEditBody = z.object({ text: z.string().max(100_000) }).strict();

class ConversationCreateBodyDto extends createZodDto(CreateBody, "ConversationCreateBody") {}
class ConversationPatchBodyDto extends createZodDto(PatchBody, "ConversationPatchBody") {}
class ConversationIdParamsDto extends createZodDto(IdParams, "ConversationIdParams") {}
class ConversationListQueryDto extends createZodDto(ListQuery, "ConversationListQuery") {}
class ConversationGroupsQueryDto extends createZodDto(GroupsQuery, "ConversationGroupsQuery") {}
class ConversationEventsQueryDto extends createZodDto(EventsQuery, "ConversationEventsQuery") {}
class ConversationSubagentsQueryDto extends createZodDto(
  SubagentsQuery,
  "ConversationSubagentsQuery",
) {}
class ConversationOutputQueryDto extends createZodDto(OutputQuery, "ConversationOutputQuery") {}
class ConversationDownloadQueryDto extends createZodDto(
  DownloadQuery,
  "ConversationDownloadQuery",
) {}
class ConversationFilesQueryDto extends createZodDto(FilesQuery, "ConversationFilesQuery") {}
class ConversationFileContentQueryDto extends createZodDto(
  FileContentQuery,
  "ConversationFileContentQuery",
) {}
class ConversationToolsQueryDto extends createZodDto(ToolsQuery, "ConversationToolsQuery") {}
class ConversationMessageBodyDto extends createZodDto(MessageBody, "ConversationMessageBody") {}
class ConversationQueueEditBodyDto extends createZodDto(
  QueueEditBody,
  "ConversationQueueEditBody",
) {}
class ConversationCompactBodyDto extends createZodDto(CompactBody, "ConversationCompactBody") {}
class ExternalRequestParamsDto extends createZodDto(
  ExternalRequestParams,
  "ConversationExternalRequestParams",
) {}
const LocalMode = z.strictObject({
  expectedRevision: z.number().int().nonnegative().max(2147483646),
  deviceId: z.string().min(1),
  agent: z.string().min(1),
  mode: z.string().min(1),
  root: z.string().min(1),
});
class LocalModeDto extends createZodDto(LocalMode, "LocalAgentMode") {}
class ExternalAnswerBodyDto extends createZodDto(
  ExternalAnswerBody,
  "ConversationExternalAnswer",
) {}

/**
 * 会话（`/api/v1/orgs/:orgId/conversations`）：`agents.use`（访客以上），只接受人类用户；
 * 服务令牌 → 403 `forbidden`。只有会话所有者可见，其他人一律 `conversation.not_found`。
 */
@Controller("api/v1/orgs/:orgId/conversations")
export class ConversationsController {
  constructor(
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
      "targets" | "find" | "send" | "stop" | "answer" | "changeLocalMode"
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
   * My conversations, most recently updated first, each with its agent (null for an external
   * conversation; `target` keeps one target's, local agents spec Part 2): `next` is the next page's
   * cursor (passed back as `after`), null when there are no more; `total` counts every match of
   * the filters and comes only when asked (`withTotal=true`) on the first page (no `after`).
   */
  @Get()
  @OrgAction("agents.use")
  async list(
    @CurrentPrincipal() principal: Principal,
    @CurrentOrg() org: OrgContext,
    @ZQuery(ConversationListQueryDto) q: z.infer<typeof ListQuery>,
  ): Promise<{ conversations: ConversationListRow[]; next: string | null; total?: number }> {
    const p = requireUser(principal);
    const { conversations: rows, total } = await this.conversations.listMine(
      org.orgId,
      p.account.id,
      {
        limit: q.limit + 1,
        total: q.withTotal === "true" && q.after === undefined,
        ...(q.after !== undefined && { after: q.after }),
        ...(q.agentId !== undefined && { agentId: q.agentId }),
        ...(q.deviceId !== undefined ? { deviceId: q.deviceId } : {}),
        ...(q.target !== undefined && { target: targetRefOf(q.target) }),
        ...(q.q !== undefined && { q: q.q }),
        ...(q.state !== undefined && { state: q.state }),
        ...(q.archived !== undefined && { archived: true }),
      },
    );
    const conversations = rows.slice(0, q.limit);
    const next = rows.length > q.limit ? (conversations.at(-1)?.id ?? null) : null;
    return { conversations, next, ...(total !== undefined && { total }) };
  }

  /**
   * My conversations grouped by agent, and my external ones by target, for the sidebar: groups by
   * latest activity, `perGroup` newest conversations each with `more`; `next` is the last group's
   * key (passed back as
   * `after`), null when there are no more groups. Declared before `:id` so it is not captured.
   */
  @Get("groups")
  @OrgAction("agents.use")
  async groups(
    @CurrentPrincipal() principal: Principal,
    @CurrentOrg() org: OrgContext,
    @ZQuery(ConversationGroupsQueryDto) q: z.infer<typeof GroupsQuery>,
  ): Promise<{ groups: ConversationGroup[]; next: string | null; archivedCount: number }> {
    const p = requireUser(principal);
    const result = await this.conversations.listGroups(org.orgId, p.account.id, {
      perGroup: q.perGroup,
      limit: q.limit,
      ...(q.after !== undefined && { after: q.after }),
      ...(q.q !== undefined && { q: q.q }),
      ...(q.state !== undefined && { state: q.state }),
      ...(q.archived !== undefined && { archived: true }),
    });
    // Only consult live capabilities for pages with external history. An absent
    // target leaves the history readable without offering a new launch.
    if (result.groups.some((g) => g.target !== null)) {
      const targets = await this.external.targets(org.orgId, p.account.id);
      for (const { target } of result.groups) {
        if (!target) continue;
        const info = targets.find(
          (x) => x.extension === target.extension && x.target.key === target.targetKey,
        )?.target;
        const device = info?.devices.find((d) => d.deviceId === target.deviceId);
        target.canNew =
          target.deviceAvailable &&
          device !== undefined &&
          device.ready !== false &&
          !device.restarting;
      }
    }
    return result;
  }

  @Get(":id")
  @OrgAction("agents.use")
  async get(
    @CurrentPrincipal() principal: Principal,
    @CurrentOrg() org: OrgContext,
    @Param("id") id: string,
  ): Promise<{ conversation: ConversationView & { owner: PersonRef | null } }> {
    const p = requireUser(principal);
    return { conversation: await this.conversations.getWithOwner(org.orgId, id, p.account.id) };
  }

  /**
   * Events in ascending seq. `after`: those after it (at most `limit`; the client passes the last
   * seq back as the next `after`). `before` (a seq, or `end` for the log's last page): the
   * turn-aligned page before it, `{ events, turnsBefore }` (history paging spec §2).
   */
  @Get(":id/events")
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
    return this.conversations.listEventsWithPeople(
      org.orgId,
      id,
      p.account.id,
      q.before !== undefined
        ? { before: q.before === "end" ? null : q.before, limit: q.limit }
        : { after: q.after ?? 0, limit: q.limit },
    );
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
   * 工具输出存档（内核截断并转存的大结果）的全文，按字符分页（`offset` / `limit`，`next` 为下一页起点）。
   * 会话可见性与会话流相同，不可见 → `conversation.not_found`；存档不属于该会话或已过期 → `conversation.output_not_found`。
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
   * 会话可见性与会话流相同，不可见 → `conversation.not_found`；不是该会话的产物 → `conversation.artifact_not_found`。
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
   * 文本产物的开头若干行（`{ preview: { text, truncated } }`，网页按纯文本显示）。
   * 不是文本类、或开头有 NUL 字节 → `conversation.artifact_not_previewable`；可见性与下载相同。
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
    return this.external.answer(org.orgId, params.id, principal, params.requestId, body.optionId);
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
