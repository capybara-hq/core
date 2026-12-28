import type { Owner } from "../../catalog/ownership.js";
import type { OwnerVersion } from "../../catalog/platform-components.js";
import type { SkillManifest, SourceFormat } from "../../db/kernel-schema.js";

/** Where an org skill came from (spec §9.2): the org's own, or a catalog plugin at a version. */
export type SkillSource = { kind: "org" } | { kind: "plugin"; name: string; version: string };

/** An org skill that a plugin install would overwrite. */
export interface SkillConflict {
  skill: string;
  source: SkillSource;
}

/** Summary item returned in skill lists. */
export interface SkillSummary {
  id: string;
  scope: "org" | "agent";
  agentId: string | null;
  name: string;
  description: string;
  currentVersion: number;
  createdBy: string | null;
  createdAt: Date;
  updatedAt: Date;
  /** The catalog item name the skill came from; null for the org's own (uploaded or written). */
  plugin: string | null;
  /** The format of the plugin the current version came from. */
  sourceFormat: SourceFormat;
  /** Phase D: the current version is manual-only (not in the model's catalog). */
  manual: boolean;
  /** Phase D: the current version runs as a sub-agent when a person invokes it. */
  fork: boolean;
  /**
   * Phase 2: `platform` for a platform skill (deployment-owned, on in the org; not deletable or
   * versioned by the org), `org` for the org's own.
   */
  origin: "org" | "platform";
  /**
   * A platform skill's owner (ruling P3-1): the platform, or the org whose upload it came from
   * (absent on the org's own skills).
   */
  owner?: Owner;
  /**
   * The org's own skill is marked shareable by its org (plugin scope phase 3, ruling P3-6); false
   * for platform skills and agents' skills.
   */
  shareable: boolean;
  /**
   * Phase 2, in the library list only: a platform skill's unpinned org copies linked to it (ruling
   * B2). They resolve to this skill under their own ids, so an agent that selects one of them
   * selects this skill.
   */
  linkedIds?: string[];
  /**
   * In the library list only (true or false on every item there, absent elsewhere): a platform
   * skill of a builtin plugin (`platformBuiltin`: builtin and platform-owned) or the org's pinned
   * copy of one. Every agent has it and none can turn it off (skills default-on spec §3).
   */
  builtin?: boolean;
}

/** One version of a skill, including its file manifest. */
export interface SkillVersionView {
  version: number;
  files: SkillManifest["files"];
  description: string;
  createdBy: string | null;
  createdAt: Date;
}

/** Skill detail with versions ordered newest first. */
export interface SkillDetail extends SkillSummary {
  versions: SkillVersionView[];
  /**
   * Body of the current version's SKILL.md (frontmatter stripped; displayed as plain text in the
   * web UI). Null if larger than {@link SKILL_BODY_MAX_BYTES}, unreadable (missing object or
   * storage unavailable), or not valid UTF-8.
   */
  body: string | null;
}

/** A stored version of a skill as `SkillsService.resolve` returns it. */
export interface ResolvedSkillVersion {
  version: number;
  manifest: SkillManifest;
  created_by: string | null;
  created_at: Date;
  /** The version's snapshot `source`: `platform:<prefix>` for a platform version (`skillFileStore`). */
  object_prefix: string;
}

/** A skill as the org sees it under an id (the rule of `GET /skills/:id`); versions newest first. */
export interface ResolvedSkill {
  summary: SkillSummary;
  versions: ResolvedSkillVersion[];
}

/** Maximum byte size read for SKILL.md body in skill detail. */
export const SKILL_BODY_MAX_BYTES = 1024 * 1024;

/** Result of `POST /skills`: `created` is true for a new skill, or false for a new version. */
export interface UploadedSkill {
  skill: SkillSummary;
  version: number;
  created: boolean;
}

/** Options for `SkillsService.createVersionFromFiles`. */
export interface CreateVersionFromFilesOptions {
  prefix?: string;
  actorTokenId?: string;
  /** Merged into the audit event's detail. */
  auditDetail?: Record<string, unknown>;
  /** The owner shares a new skill with other orgs (default false). */
  shareable?: boolean;
  /** Catalog provenance; `approvedBy` is the item whose policy approves it (default `itemId`). */
  catalog?: {
    itemId: string;
    version: string;
    approvedBy?: string;
    /** The catalog version's source format (default capybara). */
    format?: SourceFormat;
  };
  /**
   * The files are already stored (no storage I/O here, so it may join a transaction): at
   * `prefix` in `kernel/<orgId>/`, or, for a skill the org promoted, the platform version
   * `prepareStoredVersion` wrote. The caller discards that one when this fails.
   */
  stored?: { owner?: OwnerVersion };
}

/** Internal transaction options for creating a skill version, including a prepared owner version. */
export interface CreateVersionInOptions extends CreateVersionFromFilesOptions {
  /** The platform version prepared for a skill the org promoted. */
  owner?: OwnerVersion;
}
