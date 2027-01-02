import { isDeviceProjectName } from "@capybara-hq/plugin-sdk";
import { z } from "zod";
import { ModelRef } from "../agents/definition.js";
import { createZodDto } from "../infra/validation/create-zod-dto.js";
import { MAX_ATTACHMENTS } from "../tools/connector-content.js";
import { TOOL_INFO_KEY_MAX, TOOL_INFO_MAX_KEYS } from "../tools/info.js";
import { MAX_CONVERSATION_REFS } from "./conversation-ref.js";
import {
  CompactBody,
  DOWNLOAD_AS,
  EventsQuery,
  FilesQuery,
  GroupsQuery,
  IdParams,
  ListQuery,
  PatchBody,
  SubagentsQuery,
} from "./conversations.schemas.js";
import { MAX_PROJECT_FILES } from "./conversations.service.js";
import { ExternalAnswerBody, ExternalRequestParams } from "./external/external.schemas.js";
import { FILE_CONTENT_MAX_BYTES } from "./files.js";
import {
  countMarkers,
  MAX_CONNECTOR_MENTIONS,
  MAX_TOKENS,
  type MessageToken,
  tokenEntityKey,
} from "./inline-tokens.js";
import { OUTPUT_PAGE_MAX_CHARS } from "./outputs-read.js";

/** `?keys=a,b`: 1–100 comma-separated tool keys of 1–200 characters each. */
export const ToolsQuery = z.object({
  keys: z
    .string()
    .max(TOOL_INFO_MAX_KEYS * (TOOL_INFO_KEY_MAX + 1))
    .transform((s) => s.split(","))
    .pipe(z.array(z.string().min(1).max(TOOL_INFO_KEY_MAX)).min(1).max(TOOL_INFO_MAX_KEYS)),
});

export const OutputQuery = z.object({
  offset: z.coerce.number().int().min(0).default(0),
  limit: z.coerce.number().int().min(1).max(OUTPUT_PAGE_MAX_CHARS).default(OUTPUT_PAGE_MAX_CHARS),
});

export const FileContentQuery = z.object({
  limit: z.coerce.number().int().min(1).max(FILE_CONTENT_MAX_BYTES).default(FILE_CONTENT_MAX_BYTES),
});

/**
 * `inline=1`: open inline (bitmaps only, see ConversationArtifacts). `as=url`: answer `{ url }`
 * (the presigned location the 302 would send) instead of redirecting, so a page can hand a
 * cookie-free URL to the system browser (a native shell's `openExternal@1`).
 */
export const DownloadQuery = z.object({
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
const TOKEN_KIND_MAX: ReadonlyMap<MessageToken["type"], number> = new Map<
  MessageToken["type"],
  number
>([
  ["connector", MAX_CONNECTOR_MENTIONS],
  ["resource", MAX_ATTACHMENTS],
  ["projectFile", MAX_PROJECT_FILES],
  ["conversation", MAX_CONVERSATION_REFS],
]);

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
    const max = TOKEN_KIND_MAX.get(kind);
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
export const MessageBody = MessageFields.extend({
  interrupt: z.boolean().optional(),
  expectedLocalModeRevision: z.number().int().positive().optional(),
})
  .strict()
  .refine(...textRule)
  .superRefine(tokenRules);

/** The message fields an external conversation does not take. */
export const NOT_EXTERNAL_FIELDS = [
  "tokens",
  "files",
  "model",
  "effort",
  "retryOf",
  "skill",
] as const;

/**
 * `POST /conversations`: `message` creates the conversation with its first message (create on
 * first send; `clientMessageId` is required and makes a retry return the same conversation).
 * Without it the conversation is created empty (API clients; the web never does).
 * `deviceId` binds it to one of the caller's devices; omitting both fields keeps automatic device selection.
 * `project` binds it to one of that device's projects
 * (project root design §4.3; the device's owner only, refused when the device's current mode
 * cannot read it); without it the conversation runs in free mode.
 */
export const CreateBody = z
  .object({
    agentId: z.string().min(1).max(100),
    devicePolicy: z.enum(["auto", "none", "selected"]).optional(),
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
export const QueueEditBody = z.object({ text: z.string().max(100_000) }).strict();

export const LocalMode = z.strictObject({
  expectedRevision: z.number().int().nonnegative().max(2147483646),
  deviceId: z.string().min(1),
  agent: z.string().min(1),
  mode: z.string().min(1),
  root: z.string().min(1),
});

export class ConversationCreateBodyDto extends createZodDto(CreateBody, "ConversationCreateBody") {}
export class ConversationPatchBodyDto extends createZodDto(PatchBody, "ConversationPatchBody") {}
export class ConversationIdParamsDto extends createZodDto(IdParams, "ConversationIdParams") {}
export class ConversationListQueryDto extends createZodDto(ListQuery, "ConversationListQuery") {}
export class ConversationGroupsQueryDto extends createZodDto(
  GroupsQuery,
  "ConversationGroupsQuery",
) {}
export class ConversationEventsQueryDto extends createZodDto(
  EventsQuery,
  "ConversationEventsQuery",
) {}
export class ConversationSubagentsQueryDto extends createZodDto(
  SubagentsQuery,
  "ConversationSubagentsQuery",
) {}
export class ConversationOutputQueryDto extends createZodDto(
  OutputQuery,
  "ConversationOutputQuery",
) {}
export class ConversationDownloadQueryDto extends createZodDto(
  DownloadQuery,
  "ConversationDownloadQuery",
) {}
export class ConversationFilesQueryDto extends createZodDto(FilesQuery, "ConversationFilesQuery") {}
export class ConversationFileContentQueryDto extends createZodDto(
  FileContentQuery,
  "ConversationFileContentQuery",
) {}
export class ConversationToolsQueryDto extends createZodDto(ToolsQuery, "ConversationToolsQuery") {}
export class ConversationMessageBodyDto extends createZodDto(
  MessageBody,
  "ConversationMessageBody",
) {}
export class ConversationQueueEditBodyDto extends createZodDto(
  QueueEditBody,
  "ConversationQueueEditBody",
) {}
export class ConversationCompactBodyDto extends createZodDto(
  CompactBody,
  "ConversationCompactBody",
) {}
export class ExternalRequestParamsDto extends createZodDto(
  ExternalRequestParams,
  "ConversationExternalRequestParams",
) {}
export class LocalModeDto extends createZodDto(LocalMode, "LocalAgentMode") {}
export class ExternalAnswerBodyDto extends createZodDto(
  ExternalAnswerBody,
  "ConversationExternalAnswer",
) {}
