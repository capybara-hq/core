import { z } from "zod";
import type { RouteSchemas } from "../platform/route-schemas.js";
import { CONTROL_OR_HIDDEN_RE } from "../text.js";
import { CONVERSATION_TITLE_MAX_CHARS } from "./conversations.service.js";
import { TARGET_KEY_RE } from "./external/external.schemas.js";
import { FILES_PAGE_MAX } from "./files.js";

/**
 * The download routes' answer form: `as=url` answers `{ url }` (the presigned location the 302
 * would send, never cached) so a page can hand a cookie-free URL to the system browser (a native
 * shell's `openExternal@1`). Shared by the attachment and the artifact download routes and the
 * skill file content route (there a presigned attachment URL of that file's object).
 */
export const DOWNLOAD_AS = z.enum(["url"]);

/** Shared by the list and groups queries: title search, run activity and the archived list. */
const searchFields = {
  entry: z.enum(["bot", "direct", "target"]).optional(),
  q: z.string().min(1).max(100).optional(),
  state: z.enum(["running", "waiting"]).optional(),
  archived: z.enum(["1"]).optional(),
};

export const LocationKey = z
  .string()
  .length(64)
  .regex(/^[0-9a-f]+$/);

export const LocationReference = z.strictObject({
  locationKey: LocationKey,
  conversationId: z.string().min(1).max(100),
});

export const GroupsQuery = z.object({
  perGroup: z.coerce.number().int().min(1).max(20).default(5),
  limit: z.coerce.number().int().min(1).max(50).default(20),
  after: z
    .string()
    .regex(/^[a-f0-9]{64}\.-?\d{1,19}$/)
    .optional(),
  ...searchFields,
});

export const ListQuery = z.object({
  after: z.string().min(1).max(100).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  locationKey: LocationKey.optional(),
  deviceId: z.string().min(1).max(100).optional(),
  agentId: z.string().min(1).max(100).optional(),
  /** Only external conversations with this target, as <extension>/<targetKey>. */
  target: z
    .string()
    .max(164)
    .regex(
      new RegExp(`^[^/]{1,100}/${TARGET_KEY_RE.source.slice(1, -1)}$`),
      "target must be <extension>/<targetKey>",
    )
    .optional(),
  /**
   * `true`: the first page (no `after`) also returns `total`, the count of every match. Absent or
   * `false`: no count is selected (the count costs O(matches); a polled list never asks for it).
   */
  withTotal: z.enum(["true", "false"]).optional(),
  withFacets: z.enum(["true", "false"]).optional(),
  ...searchFields,
});

/** A list query's `target` (`<extension>/<targetKey>`, already checked) as its parts. */
export function targetRefOf(target: string): { extension: string; targetKey: string } {
  const at = target.lastIndexOf("/");
  return { extension: target.slice(0, at), targetKey: target.slice(at + 1) };
}

export const EventsQuery = z
  .object({
    after: z.coerce.number().int().min(0).optional(),
    /** The page before this seq, or the log's last page (`end`); exclusive with `after`. */
    before: z.union([z.literal("end"), z.coerce.number().int().min(1)]).optional(),
    limit: z.coerce.number().int().min(1).max(500).default(500),
  })
  .refine((q) => q.after === undefined || q.before === undefined, {
    message: "after and before are exclusive",
    path: ["before"],
  });

/**
 * A rename: 1–120 characters counted in code points after trimming, with no control or format
 * (bidi, zero-width) characters, the same rule generated and tool titles follow.
 */
export const PatchBody = z
  .object({
    title: z
      .string()
      .max(CONVERSATION_TITLE_MAX_CHARS * 2 + 100)
      .trim()
      .refine((t) => t.length > 0, "title must not be empty")
      .refine(
        (t) => Array.from(t).length <= CONVERSATION_TITLE_MAX_CHARS,
        `title must be at most ${CONVERSATION_TITLE_MAX_CHARS} characters`,
      )
      .refine(
        (t) => !CONTROL_OR_HIDDEN_RE.test(t),
        "title must not contain control or format characters",
      )
      .optional(),
    /** true archives (hidden from the default lists), false unarchives. */
    archived: z.boolean().optional(),
  })
  .strict()
  .refine(
    (b) => b.title !== undefined || b.archived !== undefined,
    "title or archived is required",
  );

export const IdParams = z.object({ id: z.string().min(1).max(100) });

/**
 * `POST …/compact` (context compaction spec §4.7): the optional client request id only makes a
 * transport retry identifiable; the compact run already queued/running is the idempotency key.
 * Every field is optional, so a request with no body at all is accepted like `{}`.
 */
export const CompactBody = z
  .object({ clientRequestId: z.string().min(1).max(200).optional() })
  .strict()
  .default({});

export const SubagentsQuery = z.object({
  /** The previous page's last sub-agent id (`next`). */
  after: z.string().min(1).max(100).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});

export const FilesQuery = z.object({
  after: z.string().min(1).max(100).optional(),
  limit: z.coerce.number().int().min(1).max(FILES_PAGE_MAX).default(50),
});

/** The conversation routes a Platform operation mirrors (spec §14, conversations). */
export const CONVERSATION_ROUTES: readonly RouteSchemas[] = [
  { route: "GET /api/v1/orgs/:orgId/conversations", query: ListQuery },
  { route: "GET /api/v1/orgs/:orgId/conversations/:id", params: IdParams },
  {
    route: "GET /api/v1/orgs/:orgId/conversations/:id/events",
    params: IdParams,
    query: EventsQuery,
  },
  { route: "PATCH /api/v1/orgs/:orgId/conversations/:id", params: IdParams, body: PatchBody },
  { route: "DELETE /api/v1/orgs/:orgId/conversations/:id", params: IdParams },
  {
    route: "GET /api/v1/orgs/:orgId/conversations/:id/subagents",
    params: IdParams,
    query: SubagentsQuery,
  },
  { route: "GET /api/v1/orgs/:orgId/conversations/:id/agent-tree", params: IdParams },
  { route: "GET /api/v1/orgs/:orgId/conversations/:id/usage", params: IdParams },
  { route: "GET /api/v1/orgs/:orgId/conversations/:id/files", params: IdParams, query: FilesQuery },
  { route: "GET /api/v1/orgs/:orgId/conversations/:id/device", params: IdParams },
  { route: "POST /api/v1/orgs/:orgId/conversations/:id/abort", params: IdParams },
  {
    route: "POST /api/v1/orgs/:orgId/conversations/:id/compact",
    params: IdParams,
    body: CompactBody,
  },
];
