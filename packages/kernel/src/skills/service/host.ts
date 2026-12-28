import type { OwnerVersion, PlatformComponents } from "../../catalog/platform-components.js";
import type { AttachmentsService } from "../../conversations/attachments.service.js";
import type { EventLog } from "../../conversations/event-log.js";
import type { KernelSchemaDb, SkillManifest } from "../../db/kernel-schema.js";
import type { HintPublisher } from "../../invalidation/audiences.js";
import type { KernelLogger } from "../../log.js";
import type { OrgLock } from "../../orgs/org-lock.js";
import type { StorageService } from "../../storage/storage.service.js";
import type { ConversationCatalogDeps } from "../conversation-catalog.js";
import type { SkillPackageInput } from "../package.js";
import type {
  CreateVersionInOptions,
  ResolvedSkill,
  SkillDetail,
  SkillSummary,
  UploadedSkill,
} from "./types.js";

/**
 * Live adapter exposing `SkillsService` dependencies and cross-module methods to submodules.
 * The `db` getter resolves dynamically against the active transaction context, and cross-method
 * calls route through `this` on the service instance so `@Transactional` boundaries and `vi.spyOn`
 * test seams stay intact.
 */
export interface SkillsHost {
  readonly db: KernelSchemaDb;
  readonly storage: StorageService;
  readonly attachments: AttachmentsService;
  readonly orgLock: OrgLock;
  readonly platform: PlatformComponents;
  readonly eventLog: EventLog;
  readonly log: KernelLogger;
  readonly hints: HintPublisher;
  readonly catalogDeps: ConversationCatalogDeps;

  createUploadedVersionIn(
    orgId: string,
    actorAccountId: string,
    uploadId: string,
    pkg: SkillPackageInput,
    prefix: string,
    actorTokenId: string | undefined,
    shareable: boolean | undefined,
    owner: OwnerVersion | undefined,
    auditDetail: Record<string, unknown> | undefined,
  ): Promise<UploadedSkill>;
  createVersionIn(
    orgId: string,
    actorAccountId: string | null,
    pkg: { name: string; description: string },
    manifest: SkillManifest,
    prefix: string,
    opts: CreateVersionInOptions,
  ): Promise<UploadedSkill>;
  softDeleteTx(
    orgId: string,
    skillId: string,
    actorAccountId: string,
    actorTokenId: string | undefined,
  ): Promise<void>;
  deleteOrgSkillIn(
    orgId: string,
    skillId: string,
    actorAccountId: string,
    actorTokenId: string | undefined,
    auditDetail?: Record<string, unknown>,
  ): Promise<void>;
  listForAgent(orgId: string, agentId: string): Promise<SkillSummary[]>;
  detail(orgId: string, skillId: string): Promise<SkillDetail>;
  resolve(orgId: string, skillId: string): Promise<ResolvedSkill>;
}
