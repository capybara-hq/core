import { Inject, Injectable } from "@nestjs/common";
import { type OwnerVersion, PlatformComponents } from "../catalog/platform-components.js";
import {
  AttachmentsService,
  type CreatedAttachment,
} from "../conversations/attachments.service.js";
import { EventLog } from "../conversations/event-log.js";
import type { SkillManifest } from "../db/kernel-schema.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { KERNEL_LOGGER } from "../infra/tokens.js";
import type { HintPublisher } from "../invalidation/audiences.js";
import { InvalidationHints } from "../invalidation/invalidation-hints.js";
import type { KernelLogger } from "../log.js";
import { OrgLock } from "../orgs/org-lock.js";
import { StorageService } from "../storage/storage.service.js";
import type { ConversationCatalogDeps } from "./conversation-catalog.js";
import type { SkillPackageInput } from "./package.js";
import * as deletionOps from "./service/deletion.js";
import type { SkillsHost } from "./service/host.js";
import * as readOps from "./service/reads.js";
import type {
  CreateVersionFromFilesOptions,
  CreateVersionInOptions,
  ResolvedSkill,
  SkillDetail,
  SkillSummary,
  UploadedSkill,
} from "./service/types.js";
import * as versionOps from "./service/versions.js";

export { type SkillPackageInput, skillManifest } from "./package.js";
export { skillConflictError, skillConflictLine, skillConflicts } from "./service/conflicts.js";
export { assertDisabledSkills } from "./service/disabled.js";
export {
  type ResolvedSkill,
  type ResolvedSkillVersion,
  SKILL_BODY_MAX_BYTES,
  type SkillConflict,
  type SkillDetail,
  type SkillSource,
  type SkillSummary,
  type SkillVersionView,
  type UploadedSkill,
} from "./service/types.js";

/**
 * Org skill library (M5 T13): uploading org skills (new skills or new versions), listing, reading
 * details, and soft deletion. Bytes live in object storage at
 * `kernel/<orgId>/skills/<uploadId>/<path>` and metadata in Postgres; stateless across replicas.
 */
@Injectable()
export class SkillsService {
  constructor(
    @Inject(KernelDb) private readonly db: KernelDb,
    @Inject(StorageService) private readonly storage: StorageService,
    @Inject(AttachmentsService) private readonly attachments: AttachmentsService,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(OrgLock) private readonly orgLock: OrgLock,
    /** The owner's new versions of a skill it promoted go to the platform row (ruling P3-4). */
    @Inject(PlatformComponents) private readonly platform: PlatformComponents,
    @Inject(EventLog) private readonly eventLog: EventLog,
    @Inject(KERNEL_LOGGER) private readonly log: KernelLogger,
    @Inject(InvalidationHints) private readonly hints: HintPublisher,
  ) {
    this.catalogDeps = { db, log, eventLog, hints };
  }

  private readonly catalogDeps: ConversationCatalogDeps;

  /** Live adapter for submodules; resolves `db` lazily and routes calls through `this`. */
  private host(): SkillsHost {
    const self = this;
    return {
      get db() {
        return self.db.db;
      },
      get storage() {
        return self.storage;
      },
      get attachments() {
        return self.attachments;
      },
      get orgLock() {
        return self.orgLock;
      },
      get platform() {
        return self.platform;
      },
      get eventLog() {
        return self.eventLog;
      },
      get log() {
        return self.log;
      },
      get hints() {
        return self.hints;
      },
      get catalogDeps() {
        return self.catalogDeps;
      },
      createUploadedVersionIn: (...a) => self.createUploadedVersionIn(...a),
      createVersionIn: (...a) => self.createVersionIn(...a),
      softDeleteTx: (...a) => self.softDeleteTx(...a),
      deleteOrgSkillIn: (...a) => self.deleteOrgSkillIn(...a),
      listForAgent: (...a) => self.listForAgent(...a),
      detail: (...a) => self.detail(...a),
      resolve: (...a) => self.resolve(...a),
    };
  }

  /**
   * Registers a skill package upload (presigned POST, `application/zip`, <= 50MB); authorization
   * is enforced by the route's `skills.manage` action.
   */
  async createUpload(
    orgId: string,
    accountId: string,
    input: { name: string; size: number },
  ): Promise<CreatedAttachment> {
    return versionOps.createSkillUpload(this.host(), orgId, accountId, input);
  }

  /**
   * Creates a skill or adds a new version from an uploaded skill package:
   * 1. Reads the uploaded zip (uploader only; finalizes if needed) and validates it
   *    (`skill.invalid_package`);
   * 2. Writes files to `skills/<uploadId>/` (keys depend only on upload id and entry path so
   *    retries are idempotent);
   * 3. In one transaction: locks the org row and re-checks `skills.manage`, consumes the upload
   *    (of concurrent requests for the same upload only one succeeds), increments `current_version`
   *    if a live org skill with the same name exists or creates a new one, and writes the version
   *    and audit entry.
   * Failures before step 3 leave no visible version; written files are cleaned up after upload
   * expiry when unreferenced. Retries of an upload that already produced a version return it
   * directly for the same org and actor.
   */
  async upload(
    orgId: string,
    actorAccountId: string,
    uploadId: string,
    actorTokenId?: string,
    shareable?: boolean,
    /** Merged into the audit detail (a write made through the Platform tool: `via`, ...). */
    auditDetail?: Record<string, unknown>,
  ): Promise<UploadedSkill> {
    return versionOps.uploadSkill(
      this.host(),
      orgId,
      actorAccountId,
      uploadId,
      actorTokenId,
      shareable,
      auditDetail,
    );
  }

  /**
   * The transaction of {@link upload}: under the org row lock (re-checking `skills.manage`), the
   * custom-skill policy is re-checked and the upload consumed (of concurrent requests for the same
   * upload only one succeeds), then the version is written in the same transaction
   * ({@link createVersionIn} joins it).
   */
  @Transactional()
  private async createUploadedVersionIn(
    orgId: string,
    actorAccountId: string,
    uploadId: string,
    pkg: SkillPackageInput,
    prefix: string,
    actorTokenId: string | undefined,
    shareable: boolean | undefined,
    owner: OwnerVersion | undefined,
    auditDetail: Record<string, unknown> | undefined,
  ): Promise<UploadedSkill> {
    return versionOps.createUploadedVersionIn(
      this.host(),
      orgId,
      actorAccountId,
      uploadId,
      pkg,
      prefix,
      actorTokenId,
      shareable,
      owner,
      auditDetail,
    );
  }

  /**
   * Creates an org skill or adds a new version from validated package files (shared by uploads
   * and catalog installs):
   * 1. Writes files to `kernel/<orgId>/<prefix>` (default `skills/<newId>/`), or the platform
   *    next-version prefix for a promoted skill;
   * 2. In one transaction: locks the org row and re-checks `skills.manage` (and catalog item
   *    installability for catalog installs), increments `current_version` or inserts a new skill,
   *    records provenance, writes the version row, and audits `skill.created` /
   *    `skill.version_created`.
   */
  async createVersionFromFiles(
    orgId: string,
    /** null: the kernel itself (the plugin scope sync installing a plugin), no role check. */
    actorAccountId: string | null,
    pkg: SkillPackageInput,
    opts: CreateVersionFromFilesOptions = {},
  ): Promise<UploadedSkill> {
    return versionOps.createVersionFromFiles(this.host(), orgId, actorAccountId, pkg, opts);
  }

  /**
   * For a new version whose files are already in `kernel/<orgId>/` (a proposed version's draft):
   * when the org skill of that name is one the org promoted, writes the files as the platform
   * row's next version (never inside a transaction) and returns it for
   * `createVersionFromFiles({ stored: { owner } })`; else nothing is written.
   */
  async prepareStoredVersion(
    orgId: string,
    pkg: SkillPackageInput,
  ): Promise<OwnerVersion | undefined> {
    return versionOps.prepareStoredVersion(this.host(), orgId, pkg);
  }

  /** Deletes a platform version {@link prepareStoredVersion} wrote that was not used. */
  async discardStoredVersion(owner: OwnerVersion): Promise<void> {
    return versionOps.discardStoredVersion(this.host(), owner);
  }

  /** The transaction of {@link createVersionFromFiles}. */
  @Transactional()
  private async createVersionIn(
    orgId: string,
    actorAccountId: string | null,
    pkg: { name: string; description: string },
    manifest: SkillManifest,
    prefix: string,
    opts: CreateVersionInOptions,
  ): Promise<UploadedSkill> {
    return versionOps.createVersionIn(
      this.host(),
      orgId,
      actorAccountId,
      pkg,
      manifest,
      prefix,
      opts,
    );
  }

  /**
   * In the caller's transaction (`mandatory`: the caller holds the org row lock), reverts the
   * version a plugin install added to an existing skill: only while `version` is still current,
   * back to the previous version, deleting this version's row (returns false when a newer version
   * exists); the skill's description and catalog source revert too. Audit `skill.version_reverted`.
   */
  @Transactional({ propagation: "mandatory" })
  async revertVersionIn(
    orgId: string,
    skillId: string,
    version: number,
    actorAccountId: string | null,
    reason: string,
  ): Promise<boolean> {
    return versionOps.revertVersionIn(this.host(), orgId, skillId, version, actorAccountId, reason);
  }

  /**
   * In the caller's transaction (`mandatory`: the caller holds the org row lock), soft-deletes an
   * org skill (plugin install rollback and uninstall). Audit `skill.deleted` with the reason.
   * Returns false when it is already deleted or missing.
   */
  @Transactional({ propagation: "mandatory" })
  async softDeleteIn(
    orgId: string,
    skillId: string,
    actorAccountId: string | null,
    reason: string,
  ): Promise<boolean> {
    return deletionOps.softDeleteIn(this.host(), orgId, skillId, actorAccountId, reason);
  }

  /**
   * The org skill library, sorted by name: the org's live `scope=org` skills except copies linked
   * to a platform skill without a pin, and the platform skills on in the org (phase 2,
   * `usableSkills`; `origin` tells them apart), each with the ids of those copies (`linkedIds`);
   * every item carries `builtin`: true for a platform skill of a builtin plugin or the org's pinned
   * copy of one (every agent has it, none can turn it off).
   */
  async list(orgId: string): Promise<SkillSummary[]> {
    return readOps.listSkills(this.host(), orgId);
  }

  /**
   * The agent's skills as the agent page lists them, by name: {@link listForAgent} (`shared:
   * false`) plus `sharePending`, true while a share request of the skill waits for an org admin,
   * and the org skills the agent shared (`origin_agent_id`; `scope: 'org'`, `shared: true`, same
   * id as before sharing): the agent keeps them without selecting them.
   */
  async listOwnForAgent(
    orgId: string,
    agentId: string,
  ): Promise<(SkillSummary & { sharePending: boolean; shared: boolean })[]> {
    return readOps.listOwnSkillsForAgent(this.host(), orgId, agentId);
  }

  /** Live agent-scoped skills automatically active for the agent (`scope=agent`), sorted by name. */
  async listForAgent(orgId: string, agentId: string): Promise<SkillSummary[]> {
    return readOps.listSkillsForAgent(this.host(), orgId, agentId);
  }

  /**
   * Org skill detail with versions and file manifests; missing, deleted, or non-org skills throw
   * `skill.not_found`. An org copy linked to a platform skill without a pin (ruling B2) serves the
   * platform skill's content under its own id, so its detail is the platform skill's (its id,
   * versions and body; 404 while that skill is off in the org); a pinned copy keeps its own
   * (Task 10).
   */
  async get(orgId: string, skillId: string): Promise<SkillDetail & { agentsOff: number }> {
    return readOps.getSkill(this.host(), orgId, skillId);
  }

  /** The skill's detail without `agentsOff` (no agents scan; for names and checks). */
  async detail(orgId: string, skillId: string): Promise<SkillDetail> {
    return readOps.getSkillDetail(this.host(), orgId, skillId);
  }

  /**
   * The skill the org sees under `skillId`, the visibility rule of `GET /skills/:id` (and of the
   * skill's file routes): the org's own skill with its versions; an org copy linked to a platform
   * skill without a pin (ruling B2) is the platform skill (its id, versions; `skill.not_found`
   * while that skill is off in the org), except the org's own skill it promoted (ruling P3-3),
   * which keeps its id and summary over the platform row's versions while it serves its stored
   * version, and the platform's newer version under its id otherwise (ruling P3-4); any other id
   * is a platform skill on in the org, else `skill.not_found`. Versions newest first, each with
   * its snapshot `source` (`platform:<prefix>` for a platform version; see `skillFileStore`).
   */
  async resolve(orgId: string, skillId: string): Promise<ResolvedSkill> {
    return readOps.resolveSkill(this.host(), orgId, skillId);
  }

  /**
   * Soft-deletes an org skill (`skills.manage`, re-checked under the org row lock). The name may
   * then be re-uploaded as a new skill; agent definitions referencing it are rejected on save
   * (runtime ignores deleted skills per T14). Missing or already deleted -> `skill.not_found`.
   */
  async softDelete(
    orgId: string,
    skillId: string,
    actorAccountId: string,
    actorTokenId?: string,
  ): Promise<void> {
    return deletionOps.softDelete(this.host(), orgId, skillId, actorAccountId, actorTokenId);
  }

  /** The transaction of {@link softDelete}. */
  @Transactional()
  private async softDeleteTx(
    orgId: string,
    skillId: string,
    actorAccountId: string,
    actorTokenId: string | undefined,
  ): Promise<void> {
    return deletionOps.softDeleteTx(this.host(), orgId, skillId, actorAccountId, actorTokenId);
  }

  /**
   * In the caller's transaction (`mandatory`: the caller holds the org row lock and checked
   * `skills.manage`), soft-deletes an org-scope skill of the org: what {@link softDelete} writes
   * (audit `skill.deleted`); missing or deleted -> `skill.not_found`. Its pending version
   * proposals are cancelled in the same transaction (trials reverted; drafts deleted and events
   * published after the commit). The owner delete of a promoted skill (`OwnedItems.deleteSkill`)
   * calls it after its platform row was dealt with.
   */
  @Transactional({ propagation: "mandatory" })
  async deleteOrgSkillIn(
    orgId: string,
    skillId: string,
    actorAccountId: string,
    actorTokenId: string | undefined,
    auditDetail?: Record<string, unknown>,
  ): Promise<void> {
    return deletionOps.deleteOrgSkillIn(
      this.host(),
      orgId,
      skillId,
      actorAccountId,
      actorTokenId,
      auditDetail,
    );
  }
}
