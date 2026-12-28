import {
  type ContentBlock,
  DOCUMENT_MEDIA_TYPES,
  hasControlChars,
  IMAGE_MEDIA_TYPES,
  isAttachmentId,
  isFileId,
  MEDIA_NAME_MAX_CHARS,
  type MediaSource,
} from "@capybara-hq/plugin-sdk";
import { z } from "zod";
import { ORG_ROLES } from "../../orgs/roles.js";

export const ev = <T extends string, P extends z.ZodType>(type: T, payload: P) =>
  z.object({ type: z.literal(type), payload });

export const seqNo = z.number().int().nonnegative();
export const count = z.number().int().nonnegative();

export const STOP_REASONS = ["end_turn", "tool_use", "max_tokens", "refusal", "other"] as const;
/** The standard effort values (plugin-sdk `EFFORT_VALUES`, as a tuple for zod). */
export const EFFORT_ENUM = ["low", "medium", "high", "xhigh", "max"] as const;

/** Provider-private data (`ProviderOpaque`): stored verbatim and replayed only to the same provider. */
const ProviderOpaqueSchema = z.object({
  provider: z.string(),
  model: z.string(),
  data: z.unknown(),
});

export const AttachmentIdSchema = z.string().refine(isAttachmentId, "attachmentId must be a UUID");

/**
 * A media source in the log is only a file reference. Bytes (`base64`) never enter the event log:
 * the log is the source of truth, bytes are not; request building fetches the bytes by `fileId`
 * and swaps in `base64` (see {@link LogContentBlock}).
 *
 * Blocks logged before the file library name the same id `attachmentId`: parsing accepts that key
 * as an alias of `fileId` (the stored JSON is never rewritten, so readers of stored payloads go
 * through {@link refFileId}).
 */
const RefMediaSourceSchema = z.preprocess(
  (v) => {
    if (v === null || typeof v !== "object" || Array.isArray(v)) return v;
    const o = v as Record<string, unknown>;
    if (o.fileId !== undefined || !Object.hasOwn(o, "attachmentId")) return v;
    const { attachmentId, ...rest } = o;
    return { ...rest, fileId: attachmentId };
  },
  z.object({
    kind: z.literal("ref"),
    fileId: z.string().refine(isFileId, "fileId must be a UUID"),
  }),
);

/**
 * The file id a logged media ref names. Events are validated on write but read back as stored, so
 * a block logged before the rename still carries the same id as `attachmentId`; every reader of a
 * stored ref takes the id through here.
 */
export function refFileId(source: Extract<MediaSource, { kind: "ref" }>): string {
  const s = source as { fileId?: string; attachmentId?: string };
  return (s.fileId ?? s.attachmentId) as string;
}

/**
 * Who may decide an approval, as the approval row says (display only): the assigned account
 * (`requestedFor`), else the escalation role (`approverRole`). Pages word the waiting state with it
 * ("Waiting for Alice to approve") for viewers who cannot decide.
 */
export const ApproverFields = {
  requestedFor: z.string().nullable(),
  approverRole: z.enum(ORG_ROLES).nullable(),
};

/** Maximum number of attachments in one `media_excluded` event. */
export const MEDIA_EXCLUDED_MAX_IDS = 50;
/** Maximum number of skills in one `skills_catalog` snapshot (org skill refs cap at 100, leaving room for the agent's own skills). */
export const SKILLS_CATALOG_MAX = 1000;

/** Media block name: same rules as plugin-sdk `validateMediaBlock` (at most 255 chars, no control characters). */
const MediaNameSchema = z
  .string()
  .max(MEDIA_NAME_MAX_CHARS)
  .refine((s) => !hasControlChars(s), "name must not contain control characters");

export const ArtifactNameSchema = MediaNameSchema.min(1);

/** Whether an artifact name (`artifact_created.name`) is valid: same rule as the log schema (non-empty, at most 255 chars, no control characters). */
export const isValidArtifactName = (name: string): boolean =>
  ArtifactNameSchema.safeParse(name).success;

/**
 * A `file` block's media type: any non-empty `type/subtype` with no whitespace or control
 * characters, the rule of plugin-sdk's `validateMediaBlock`.
 */
const FileMediaTypeSchema = z
  .string()
  .regex(/^[^/\s]+\/[^/\s]+$/, "mediaType must be a non-empty type/subtype string")
  .refine((s) => !hasControlChars(s), "mediaType must not contain control characters");

/** `size` on a media block: display metadata (the UI chip, the reference line), never sent. */
const MediaBlockSizeSchema = z.number().int().nonnegative().optional();

/**
 * A content block as the log carries it: plugin-sdk's `ContentBlock`, but the source of an image,
 * document or file block may only be a `ref` (blocks written with a `base64` source are rejected).
 */
export const ContentBlockSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("text"), text: z.string(), opaque: ProviderOpaqueSchema.optional() }),
  z.object({
    type: z.literal("thinking"),
    text: z.string(),
    opaque: ProviderOpaqueSchema.optional(),
  }),
  z.object({
    type: z.literal("tool_call"),
    id: z.string(),
    name: z.string(),
    input: z.unknown(),
    opaque: ProviderOpaqueSchema.optional(),
  }),
  z.object({
    type: z.literal("tool_result"),
    callId: z.string(),
    content: z.string(),
    isError: z.boolean(),
  }),
  z.object({
    type: z.literal("image"),
    mediaType: z.enum(IMAGE_MEDIA_TYPES),
    source: RefMediaSourceSchema,
    name: MediaNameSchema.optional(),
    size: MediaBlockSizeSchema,
  }),
  z.object({
    type: z.literal("document"),
    mediaType: z.enum(DOCUMENT_MEDIA_TYPES),
    source: RefMediaSourceSchema,
    name: MediaNameSchema.optional(),
    size: MediaBlockSizeSchema,
    readByFileId: z.literal(true).optional(),
  }),
  z.object({
    type: z.literal("file"),
    mediaType: FileMediaTypeSchema,
    source: RefMediaSourceSchema,
    name: MediaNameSchema.optional(),
    size: MediaBlockSizeSchema,
    readByFileId: z.literal(true).optional(),
  }),
]);

type MediaBlock = Extract<ContentBlock, { type: "image" | "document" | "file" }>;
/**
 * Content block in log shape: same as plugin-sdk `ContentBlock`, except media blocks narrow
 * `source` to `ref`. It is a subtype of `ContentBlock`, so blocks read from the log can be used
 * directly as `ContentBlock` (refs are resolved during request building).
 */
export type LogContentBlock =
  | Exclude<ContentBlock, MediaBlock>
  | (MediaBlock extends infer B
      ? B extends MediaBlock
        ? Omit<B, "source"> & {
            source: Extract<MediaSource, { kind: "ref" }>;
          } & (B["type"] extends "image" ? unknown : { readByFileId?: true })
        : never
      : never);

/**
 * The state of a file a `Read` / `Write` / `Edit` saw or left (display only, but the kernel reads it
 * back from the log to decide read-before-write): the full normalized path, the file's full size and
 * the sha256 of the bytes handled (the first bytes only for a file over `Read`'s byte limit).
 */
export const FileStateViewSchema = z.object({
  path: z.string().max(4096),
  size: count,
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
});

/** The longest handoff card title (`ToolViewSchema` kind `handoff`), per language. */
export const HANDOFF_TITLE_MAX_CHARS = 200;

/** The longest secure input target name (`approval_requested.secureInput.target`), per language. */
export const SECURE_INPUT_TARGET_MAX_CHARS = 200;
/** The most field paths one secure input request lists (as `approval_decided.inputsProvided`). */
export const SECURE_INPUT_MAX_FIELDS = 32;
/** The longest handoff link (a relative web path). */
export const HANDOFF_URL_MAX_CHARS = 2000;
/** A relative web path: one leading `/`, never `//` (another host) or a backslash. */
export const HANDOFF_PATH = /^\/(?![/\\])[^\\\s]*$/;

export const ModelUsageShape = {
  inputTokens: count,
  outputTokens: count,
  cacheReadTokens: count,
  cacheWriteTokens: count,
  /** Images produced (an image generation call). */
  outputImages: count.exactOptional(),
  /**
   * Cache writes per lifetime tier (`ttl` seconds), as the provider reported them; sums to
   * `cacheWriteTokens`. Absent when the provider reported no breakdown.
   */
  cacheWriteByTtl: z.array(z.object({ ttl: count, tokens: count })).exactOptional(),
};

/**
 * How a sub-agent's run ended (`subagent_finished`, a `subagent_delivery` finish). `timed_out`:
 * stopped by the parent's sub-agents wait timeout (`run_aborted.detail`).
 */
export const SubagentFinishStatusSchema = z.enum([
  "completed",
  "max_steps",
  "max_duration",
  "budget",
  "max_output",
  "aborted",
  "timed_out",
  "failed",
]);

/** The languages a run context names (the org `locale` values). */
export const RUN_CONTEXT_LOCALES = ["zh", "en"] as const;
