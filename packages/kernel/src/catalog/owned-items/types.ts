import { createHash } from "node:crypto";
import { ApiError } from "../../errors.js";
import type { ComponentKind } from "../component-state.js";

/**
 * What deleting an owned plugin does (P3-19): `removed` when no other org uses it, else
 * `transferred` to the platform; `orgs` the other orgs using it (their names were disclosed by
 * `item_shared` notices already), `agents` the owner's agents that lose it. Confirmed with
 * `previewHash`.
 */
export interface OwnedDeletePreview {
  outcome: "removed" | "transferred";
  orgs: { id: string; name: string }[];
  agents: { id: string; name: string }[];
  previewHash: string;
}

/** Why an owned item leaves its owner (the `ownership_transferred` notice's `reason`). */
export type OwnerLeaveReason = "owner_deleted" | "org_deleted";

/** What deleting an org skill does (`GET orgs/:orgId/skills/:id/delete-preview`, pre-flight F19). */
export type OwnedSkillDeletePreview = Omit<OwnedDeletePreview, "previewHash">;

/** An org's own skill or agent template row, as its owner acts on it (ruling P3-6). */
export interface OwnedComponentRow {
  id: string;
  name: string;
  /** The platform row it was promoted to (ruling P3-3), or null. */
  link: string | null;
}

export interface OwnedRow {
  id: string;
  name: string;
  owner_org_id: string | null;
  shareable: boolean;
  scope: "all" | "optional" | "named";
}

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const COMPONENT_TABLES = [
  "platform_skills",
  "platform_agent_templates",
  "platform_connector_templates",
  "platform_themes",
] as const;

export const TABLE_OF: Record<ComponentKind, (typeof COMPONENT_TABLES)[number]> = {
  skill: "platform_skills",
  agent_template: "platform_agent_templates",
  connector_template: "platform_connector_templates",
  theme: "platform_themes",
};

export const notFound = (): ApiError =>
  new ApiError("catalog.item_not_found", "Catalog item not found");

export const previewStale = (): ApiError =>
  new ApiError(
    "catalog.preview_stale",
    "What deleting this plugin does has changed since the preview; preview it again and confirm the new hash",
  );

export const skillNotFound = (): ApiError => new ApiError("skill.not_found", "Skill not found");

export const componentNotFound = (): ApiError =>
  new ApiError("component.not_found", "Component not found");

/** The hash of a delete preview: sha256 over its outcome and sorted ids. */
export function previewHashOf(p: Omit<OwnedDeletePreview, "previewHash">): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        outcome: p.outcome,
        orgs: p.orgs.map((o) => o.id).sort(),
        agents: p.agents.map((a) => a.id).sort(),
      }),
    )
    .digest("hex");
}
