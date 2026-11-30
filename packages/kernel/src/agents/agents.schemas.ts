import { hasControlChars, MEDIA_NAME_MAX_CHARS } from "@capybara-hq/plugin-sdk";
import { z } from "zod";
import {
  AGENT_AVATAR_CONTENT_TYPES,
  AGENT_AVATAR_MAX_BYTES,
} from "../conversations/attachments.service.js";
import type { RouteSchemas } from "../platform/route-schemas.js";
import { AGENT_VISIBILITIES } from "./agents.service.js";
import { AgentDefinitionSchema, ModelRef } from "./definition.js";
import { PresetAvatarSchema, ProfileInputSchema } from "./profile.js";

export const AgentMemberIds = z.array(z.string().min(1).max(100)).max(1000);

/**
 * `instructions` has no default in a request: with `instructionFiles` the kernel derives it, and a
 * new agent given neither gets the `AGENTS.md` starter (`deriveInstructions`).
 */
const RequestInstructions = z.string().max(100_000).optional();
/**
 * Fields a request may not carry (tools default-on spec §2): the old enabled list, and a
 * sub-agent's key filter (written only at dispatch).
 */
const RequestOnly = {
  tools: z
    .undefined({
      error:
        "tools is not a definition field: an agent has every tool unless disabledTools turns it off",
    })
    .optional(),
  subagentTools: z
    .undefined({ error: "subagentTools is set only on a sub-agent's definition at dispatch" })
    .optional(),
};
/** Pending connectors come only from a template (ruling P4-6): a create request's are dropped. */
export const AgentCreateDefinition = AgentDefinitionSchema.omit({ pendingConnectors: true }).extend(
  { instructions: RequestInstructions, ...RequestOnly },
);
const UpdateDefinition = AgentDefinitionSchema.extend({
  instructions: RequestInstructions,
  ...RequestOnly,
});

export const AgentCreateBody = z
  .object({
    definition: AgentCreateDefinition,
    visibility: z.enum(AGENT_VISIBILITIES),
    memberIds: AgentMemberIds.optional(),
    /** Without an avatar the agent gets a random preset. */
    profile: ProfileInputSchema.optional(),
  })
  .strict();
export const AgentUpdateBody = z
  .object({
    definition: UpdateDefinition.optional(),
    visibility: z.enum(AGENT_VISIBILITIES).optional(),
    memberIds: AgentMemberIds.optional(),
    /**
     * Optimistic concurrency: the `currentVersion` the editor read. Given and different from the
     * current version (someone saved since) -> 409 `agent.version_conflict`, nothing overwritten.
     * Absent: not checked (older clients).
     */
    expectedVersion: z.number().int().positive().optional(),
  })
  .strict();

/**
 * `PATCH …/profile`: the display data (avatar, quick actions). The description is part of the
 * agent's definition (run context spec §3.5), saved with `PATCH :agentId`.
 */
export const AgentProfileBody = ProfileInputSchema.omit({ description: true })
  .extend({
    /** The `profile.updatedAt` the client read; a different one → 409 `agent.profile_conflict`. */
    expectedUpdatedAt: z.string().min(1).max(40),
  })
  .strict();

/** `POST …/avatar/uploads`: registers an avatar image upload (a presigned form). */
export const AgentAvatarUploadBody = z
  .object({
    name: z
      .string()
      .min(1)
      .max(MEDIA_NAME_MAX_CHARS)
      .refine((s) => !hasControlChars(s), "name must not contain control characters"),
    contentType: z.enum(AGENT_AVATAR_CONTENT_TYPES),
    size: z.number().int().min(1).max(AGENT_AVATAR_MAX_BYTES),
  })
  .strict();

const TemplateId = z.string().min(1).max(100);
export const AgentFromTemplatePreviewBody = z.object({ templateId: TemplateId }).strict();
export const AgentFromTemplateBody = z
  .object({
    templateId: TemplateId,
    name: z.string().min(1).max(80),
    /** Default `private`; anything else needs `agents.manage` (ruling P4-3). */
    visibility: z.enum(AGENT_VISIBILITIES).optional(),
    /** The accounts of a `members` agent. */
    members: AgentMemberIds.optional(),
    /** The person's choice; absent = the template's model resolution (P4-4). */
    model: ModelRef.strict().optional(),
    /** A preset avatar; absent = a random one. */
    avatar: PresetAvatarSchema.optional(),
    /** The preview's `previewHash`; another one → 409 `agent.template_preview_stale`. */
    previewHash: z.string().regex(/^[0-9a-f]{64}\.[0-9a-f]{16}$/),
  })
  .strict();

/** `:agentId` as the routes take it (`@Param`). */
export const AgentPathParams = z.object({ agentId: z.string().min(1) });

/** `:agentId` and `:key` of a pending connector's bind route. */
export const PendingConnectorParams = z.object({
  agentId: z.string().min(1),
  key: z.string().min(1),
});
export const PendingConnectorBindBody = z
  .object({ connectorId: z.string().min(1).max(100) })
  .strict();

export const AGENT_ROUTES: readonly RouteSchemas[] = [
  { route: "GET /api/v1/orgs/:orgId/agents" },
  { route: "GET /api/v1/orgs/:orgId/agents/:agentId", params: AgentPathParams },
  { route: "POST /api/v1/orgs/:orgId/agents", body: AgentCreateBody },
  {
    route: "PATCH /api/v1/orgs/:orgId/agents/:agentId",
    params: AgentPathParams,
    body: AgentUpdateBody,
  },
  {
    route: "PATCH /api/v1/orgs/:orgId/agents/:agentId/profile",
    params: AgentPathParams,
    body: AgentProfileBody,
  },
  {
    route: "POST /api/v1/orgs/:orgId/agents/:agentId/avatar/uploads",
    params: AgentPathParams,
    body: AgentAvatarUploadBody,
  },
  {
    route: "POST /api/v1/orgs/:orgId/agents/from-template/preview",
    body: AgentFromTemplatePreviewBody,
  },
  { route: "POST /api/v1/orgs/:orgId/agents/from-template", body: AgentFromTemplateBody },
  { route: "DELETE /api/v1/orgs/:orgId/agents/:agentId", params: AgentPathParams },
  { route: "GET /api/v1/orgs/:orgId/agents/:agentId/versions", params: AgentPathParams },
  {
    route: "POST /api/v1/orgs/:orgId/agents/:agentId/pending-connectors/:key/bind",
    params: PendingConnectorParams,
    body: PendingConnectorBindBody,
  },
  {
    route: "POST /api/v1/orgs/:orgId/agents/:agentId/pending-connectors/request",
    params: AgentPathParams,
  },
  {
    route: "GET /api/v1/orgs/:orgId/agents/:agentId/pending-connectors/request",
    params: AgentPathParams,
  },
  { route: "GET /api/v1/orgs/:orgId/readiness" },
  { route: "POST /api/v1/orgs/:orgId/readiness/dismiss" },
];
