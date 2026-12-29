import { randomUUID } from "node:crypto";
import { Inject, Injectable } from "@nestjs/common";
import {
  AttachmentsService,
  type CreatedAttachment,
  SKILL_PACKAGE_CONTENT_TYPE,
  skillFilesPrefix,
} from "../conversations/attachments.service.js";
import { EventLog } from "../conversations/event-log.js";
import type { SkillManifest } from "../db/kernel-schema.js";
import { assertCustomAllowed } from "../identity/settings.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { KERNEL_LOGGER } from "../infra/tokens.js";
import type { HintPublisher } from "../invalidation/audiences.js";
import { InvalidationHints } from "../invalidation/invalidation-hints.js";
import type { KernelLogger } from "../log.js";
import { OrgLock } from "../orgs/org-lock.js";
import { StorageService } from "../storage/storage.service.js";
import {
  checkOwner,
  deleteSkillPrefix,
  isOrgAdmin,
  putSkillFiles,
} from "./agent-skills/helpers.js";
import {
  appendAppliedCatalogIn,
  appliesToOrgSkill,
  claimOrgSkillIn,
  registerSkillIn,
} from "./agent-skills/register.js";
import { deleteAgentSkillIn, shareAgentSkillIn } from "./agent-skills/share-delete.js";
import type {
  AgentSkillActor,
  AgentSkillsDeps,
  RegisterOutcome,
  ShareOutcome,
} from "./agent-skills/types.js";
import { invocationOf } from "./catalog.js";
import type { CancelledDrafts } from "./conversation-catalog.js";
import {
  readSkillPackage,
  type SkillPackageFile,
  type SkillPackageInput,
  skillManifest,
} from "./package.js";
import { SkillsService } from "./skills.service.js";

export {
  assertBelowAgentSkillCap,
  assertShareableName,
  createAgentSkillVersion,
  isOrgAdmin,
  keyShareOrg,
  shareSkillIn,
} from "./agent-skills/helpers.js";
export {
  AGENT_SKILLS_MAX,
  type AgentSkillActor,
  type RegisterOutcome,
  type ShareOutcome,
} from "./agent-skills/types.js";

/**
 * An agent's own skills (`scope = agent`): only the agent's current owner (read live) registers
 * a zip package as one of them, deletes one or shares one with the org; anyone else gets 403
 * `forbidden` (404 `agent.not_found` when the agent is not visible to them).
 *
 * `register` reads the zip with the one package reader (`readSkillPackage`), writes the files under
 * a fresh `skills/<id>/` prefix before the transaction, then in one transaction (lock order org ->
 * agent -> conversation -> skill rows -> request rows) creates the skill or its next version,
 * audits, and appends a `skills_catalog` snapshot to `conversationId` when given so the same run
 * can `Skill` it at its next step. On failure the prefix is deleted. A package named like a shared
 * org skill the actor maintains (and the agent has no own skill of that name) is a new version of
 * that org skill instead (spec §5.5): an org admin's applies at once, anyone else's becomes a
 * version proposal an org admin decides, tried only in the proposing conversation.
 *
 * `share` (spec §5.4) turns an agent skill into an org skill at once when the owner is an org
 * admin, else records a share request for the org admins. All state is in PG and object storage.
 */
@Injectable()
export class AgentSkillsService {
  private readonly deps: AgentSkillsDeps;

  constructor(
    @Inject(KernelDb) private readonly db: KernelDb,
    @Inject(StorageService) private readonly storage: StorageService,
    @Inject(EventLog) private readonly eventLog: EventLog,
    @Inject(KERNEL_LOGGER) private readonly log: KernelLogger,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    /** An org admin maintainer's version of a shared skill is an org skill version. */
    @Inject(SkillsService) private readonly skills: SkillsService,
    @Inject(AttachmentsService) private readonly attachments: AttachmentsService,
    @Inject(OrgLock) orgLock: OrgLock,
    /** A new change request publishes `inbox` to the org's admins after the commit. */
    @Inject(InvalidationHints) hints: HintPublisher,
  ) {
    this.deps = {
      db,
      storage,
      eventLog,
      log,
      skills,
      attachments,
      orgLock,
      hints,
      catalogDeps: { db, log, eventLog, hints },
    };
  }

  /**
   * Registers a skill package upload onto an agent (presigned, `application/zip`, <= 50 MB): only
   * the agent's current owner (403 `forbidden`, 404 `agent.not_found` when not visible). Agent
   * skills are not governed by the deployment's `customSkills` setting, so it is not checked.
   */
  async createAgentUpload(
    orgId: string,
    accountId: string,
    agentId: string,
    input: { name: string; size: number },
  ): Promise<CreatedAttachment> {
    await this.assertOwner(orgId, agentId, accountId);
    return this.attachments.create(
      orgId,
      accountId,
      { name: input.name, contentType: SKILL_PACKAGE_CONTENT_TYPE, size: input.size },
      "skill-package",
    );
  }

  /**
   * Registers an uploaded package as one of the agent's own skills ({@link register}): the owner
   * is checked before the upload is read (a non-owner learns nothing about it), the zip is read
   * from the uploader's own upload (`attachment.not_found` otherwise) and the upload is consumed
   * in the register transaction (of concurrent requests for it only one registers).
   */
  async registerAgentUpload(
    orgId: string,
    accountId: string,
    agentId: string,
    uploadId: string,
    actorTokenId?: string,
  ): Promise<RegisterOutcome> {
    await this.assertOwner(orgId, agentId, accountId);
    const zip = await this.attachments.readSkillPackage(orgId, accountId, uploadId);
    return this.register(
      { orgId, agentId, accountId, ...(actorTokenId !== undefined && { actorTokenId }) },
      zip,
      { inTransaction: () => this.attachments.consumeSkillPackage(orgId, accountId, uploadId) },
    );
  }

  /**
   * Registers a zip package as one of the agent's own skills, or as a new version of a shared org
   * skill the actor maintains (see the class comment). `opts.inTransaction` runs in the register
   * transaction after the agent row lock, before the skill rows (e.g. consuming the upload the zip
   * came from, so a concurrent retry of the same upload registers nothing).
   *
   * A version proposal refuses with 409 `skill.proposal_pending_elsewhere` while another
   * conversation (or another agent of the maintainer) has a pending proposal of that skill; one
   * pending from the same conversation is superseded (cancelled, its draft deleted). Versions of a
   * shared skill (proposed or applied) are refused while `customSkills` is denied. A new own skill
   * named like an org skill the agent uses (not maintained by the actor) -> 409
   * `skill.name_exists`. A new version of an own skill cancels its pending share request.
   */
  async register(
    actor: AgentSkillActor,
    zip: Uint8Array,
    opts: { inTransaction?: () => Promise<void> } = {},
  ): Promise<RegisterOutcome> {
    const pkg = await readSkillPackage(zip);
    // Refuse early (re-checked under the lock) so a non-owner writes nothing to storage
    await this.assertOwner(actor.orgId, actor.agentId, actor.accountId);
    this.storage.assertAvailable();
    if (await appliesToOrgSkill(this.db, actor, pkg.name)) {
      // A shared skill is an org skill: refused while custom org skills are denied
      await assertCustomAllowed(this.db.db, "customSkills");
      const claimed = await this.claimIn(actor, pkg.name, opts.inTransaction);
      if (claimed !== null) {
        for (const [conv, seq] of claimed.seqs) await this.eventLog.notify(conv, seq);
        for (const p of claimed.prefixes) {
          await deleteSkillPrefix(this.storage, this.log, actor.orgId, p);
        }
        return this.applyOrgVersion(actor, pkg);
      }
      // no longer the maintainer's (or the agent got an own skill of the name): register below
    }
    const prefix = skillFilesPrefix(randomUUID());
    let committed: { outcome: RegisterOutcome; toSeq: number | null; superseded: string[] };
    try {
      await putSkillFiles(this.storage, actor.orgId, prefix, pkg.files);
      committed = await this.registerIn(actor, pkg, skillManifest(pkg), prefix, opts.inTransaction);
    } catch (e) {
      await deleteSkillPrefix(this.storage, this.log, actor.orgId, prefix);
      throw e;
    }
    if (committed.toSeq !== null && actor.conversationId !== undefined) {
      await this.eventLog.notify(actor.conversationId, committed.toSeq);
    }
    for (const p of committed.superseded) {
      await deleteSkillPrefix(this.storage, this.log, actor.orgId, p);
    }
    return committed.outcome;
  }

  /**
   * Shares one of the agent's own skills with the org (only the agent's current owner; the
   * deployment's `customSkills` must allow it, else 403 `catalog.custom_disabled`). The org may
   * not already have a skill of that name (409 `skill.name_exists`).
   * - An org admin owner: in one transaction the skill becomes an org skill (`scope = org`,
   *   `agent_id` cleared, `origin_agent_id` = the agent, `maintainer_account_id` = the actor);
   *   audit `skill.shared`. Its id, versions and files stay, and the agent keeps resolving it.
   * - Anyone else: a share request for the org admins (`kind = 'share'`, the current version, no
   *   new files: its prefix is the version's and never deleted); a pending one -> 409
   *   `skill.share_pending`. Audit `skill.share_requested`.
   */
  async share(actor: AgentSkillActor, skillId: string): Promise<ShareOutcome> {
    await this.assertOwner(actor.orgId, actor.agentId, actor.accountId);
    await assertCustomAllowed(this.db.db, "customSkills");
    const admin = await isOrgAdmin(this.db.db, actor.orgId, actor.accountId);
    return this.shareIn(actor, skillId, admin);
  }

  /**
   * Soft-deletes one of the agent's own skills (only the agent's current owner; others 403
   * `forbidden`): missing / already deleted / not this agent's -> `skill.not_found`. A pending
   * request of the same name is cancelled with it (a version draft: a reverting snapshot in the
   * requesting conversation, its draft deleted after the commit; a share request keeps its
   * files). Audits `skill.deleted`. Every conversation drops it at its next run start; the name
   * can then be registered again as a new skill.
   */
  async deleteAgentSkill(
    orgId: string,
    agentId: string,
    skillId: string,
    accountId: string,
    actorTokenId?: string,
    auditDetail?: Record<string, unknown>,
  ): Promise<void> {
    const cancelled = await this.deleteAgentSkillIn(
      orgId,
      agentId,
      skillId,
      accountId,
      actorTokenId,
      auditDetail,
    );
    for (const [conv, seq] of cancelled.seqs) await this.eventLog.notify(conv, seq);
    for (const p of cancelled.prefixes) {
      await deleteSkillPrefix(this.storage, this.log, orgId, p);
    }
  }

  /**
   * The owner check without a lock (operation prechecks, and before storage writes): a live agent
   * of the org whose current owner is `accountId`; visible but not owned -> 403 `forbidden`, not
   * visible -> 404 `agent.not_found`.
   */
  async assertOwner(orgId: string, agentId: string, accountId: string): Promise<void> {
    await checkOwner(this.db, orgId, agentId, accountId, false);
  }

  /**
   * Whether the account maintains a live shared org skill and is an org admin, read live: then a
   * registration may apply a version to an org skill at once (the Platform operation's
   * confirmation class is `org` for it, before the package name is known).
   */
  async mayApplyOrgVersions(orgId: string, accountId: string): Promise<boolean> {
    const maintained = await this.db
      .selectFrom("skills")
      .select("id")
      .where("org_id", "=", orgId)
      .where("scope", "=", "org")
      .where("maintainer_account_id", "=", accountId)
      .where("deleted_at", "is", null)
      .executeTakeFirst();
    return maintained !== undefined && (await isOrgAdmin(this.db.db, orgId, accountId));
  }

  /**
   * An org admin maintainer's new version of a shared skill: written as an org skill version
   * (`SkillsService.createVersionFromFiles`, which re-checks `skills.manage` under the org row
   * lock and handles a skill the org promoted), then the registering conversation's catalog gets
   * it at once. {@link claimIn} ran first.
   */
  private async applyOrgVersion(
    actor: AgentSkillActor,
    pkg: SkillPackageInput,
  ): Promise<RegisterOutcome> {
    const out = await this.skills.createVersionFromFiles(actor.orgId, actor.accountId, pkg, {
      ...(actor.actorTokenId !== undefined && { actorTokenId: actor.actorTokenId }),
      auditDetail: {
        agentId: actor.agentId,
        ...(actor.conversationId !== undefined && { conversationId: actor.conversationId }),
        ...actor.auditDetail,
      },
    });
    const forModel = invocationOf(skillManifest(pkg)).model;
    if (actor.conversationId !== undefined) {
      const toSeq = await this.appendAppliedIn(actor, actor.conversationId, out, pkg, forModel);
      if (toSeq !== null) await this.eventLog.notify(actor.conversationId, toSeq);
    }
    return {
      kind: "version",
      skillId: out.skill.id,
      name: pkg.name,
      version: out.version,
      created: out.created,
      manualOnly: !forModel,
    };
  }

  @Transactional()
  private claimIn(
    actor: AgentSkillActor,
    name: string,
    inTransaction: (() => Promise<void>) | undefined,
  ): Promise<CancelledDrafts | null> {
    return claimOrgSkillIn(this.deps, actor, name, inTransaction);
  }

  @Transactional()
  private appendAppliedIn(
    actor: AgentSkillActor,
    conversationId: string,
    out: { skill: { id: string }; version: number },
    pkg: SkillPackageInput,
    forModel: boolean,
  ): Promise<number | null> {
    return appendAppliedCatalogIn(this.deps, actor, conversationId, out, pkg, forModel);
  }

  @Transactional()
  private registerIn(
    actor: AgentSkillActor,
    pkg: { name: string; description: string; files: SkillPackageFile[] },
    manifest: SkillManifest,
    prefix: string,
    inTransaction: (() => Promise<void>) | undefined,
  ): Promise<{ outcome: RegisterOutcome; toSeq: number | null; superseded: string[] }> {
    return registerSkillIn(this.deps, actor, pkg, manifest, prefix, inTransaction);
  }

  @Transactional()
  private shareIn(actor: AgentSkillActor, skillId: string, admin: boolean): Promise<ShareOutcome> {
    return shareAgentSkillIn(this.deps, actor, skillId, admin);
  }

  @Transactional()
  private deleteAgentSkillIn(
    orgId: string,
    agentId: string,
    skillId: string,
    accountId: string,
    actorTokenId: string | undefined,
    auditDetail?: Record<string, unknown>,
  ): Promise<CancelledDrafts> {
    return deleteAgentSkillIn(
      this.deps,
      orgId,
      agentId,
      skillId,
      accountId,
      actorTokenId,
      auditDetail,
    );
  }
}
