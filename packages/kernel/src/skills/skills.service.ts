import { randomUUID } from "node:crypto";
import { parseSkillMd, SKILL_ENTRY_FILE } from "@capybara-hq/plugin-sdk";
import { Inject, Injectable } from "@nestjs/common";
import { sql } from "kysely";
import { type DisabledSkillRef, skillDisabled } from "../agents/definition.js";
import { offeredNamed } from "../catalog/component-state.js";
import { type Owner, PLATFORM_OWNER } from "../catalog/ownership.js";
import { type OwnerVersion, PlatformComponents } from "../catalog/platform-components.js";
import { assertItemInstallable } from "../catalog/request-rules.js";
import {
  AttachmentsService,
  type CreatedAttachment,
  SKILL_PACKAGE_CONTENT_TYPE,
  skillFilesPrefix,
} from "../conversations/attachments.service.js";
import { EventLog } from "../conversations/event-log.js";
import type { KernelSchemaDb, SkillManifest, SourceFormat } from "../db/kernel-schema.js";
import { ApiError } from "../errors.js";
import { audit } from "../identity/audit.js";
import { assertCustomAllowed } from "../identity/settings.js";
import { notifySharedUpdate } from "../inbox/org-notices.js";
import { afterCommit } from "../infra/database/after-commit.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { KERNEL_LOGGER } from "../infra/tokens.js";
import type { HintPublisher } from "../invalidation/audiences.js";
import { InvalidationHints } from "../invalidation/invalidation-hints.js";
import type { KernelLogger } from "../log.js";
import { OrgLock } from "../orgs/org-lock.js";
import { StorageService } from "../storage/storage.service.js";
import { invocationOf } from "./catalog.js";
import {
  type CancelledDrafts,
  type ConversationCatalogDeps,
  cancelRequestIn,
} from "./conversation-catalog.js";
import {
  readSkillPackage,
  type SkillPackageFile,
  type SkillPackageInput,
  skillManifest,
} from "./package.js";
import {
  agentOwnSkillIds,
  builtinSkillIds,
  builtinSkillPlugins,
  linkedCopyIds,
  PLATFORM_SOURCE,
  platformSkillsOn,
  platformSource,
  skillFileStore,
  skillIdsOf,
  skillVersionsById,
  usableSkills,
} from "./usable.js";

/** Where an org skill came from (spec §9.2): the org's own, or a catalog plugin at a version. */
export type SkillSource = { kind: "org" } | { kind: "plugin"; name: string; version: string };

/** An org skill that a plugin install would overwrite. */
export interface SkillConflict {
  skill: string;
  source: SkillSource;
}

/**
 * The skills named in `skillNames` an org would see twice if catalog item `itemId` brought its
 * skills (spec §9.2, Decision 8; rule 10 of the plugin scope spec): the org's own usable skills
 * (`catalog_item_id` null: uploaded or written by an agent; unlinked, or pinned copies of another
 * plugin's platform skill), org skills of other catalog items, and other plugins' platform skills
 * on in the org. A skill of the same item (an org copy of it, linked or not) is not a conflict;
 * an unpinned copy of another plugin's platform skill counts through that platform skill. In the
 * order of `skillNames`.
 */
export async function skillConflicts(
  db: KernelSchemaDb,
  orgId: string,
  itemId: string,
  skillNames: readonly string[],
): Promise<SkillConflict[]> {
  if (skillNames.length === 0) return [];
  const rows = await db
    .selectFrom("skills as s")
    .leftJoin("catalog_items as i", "i.id", "s.catalog_item_id")
    .leftJoin("platform_skills as p", "p.id", "s.platform_skill_id")
    .select([
      "s.name",
      "s.catalog_item_id",
      "s.catalog_version",
      "i.name as item_name",
      "p.catalog_item_id as platform_item_id",
      "p.plugin_name as platform_plugin",
    ])
    .where("s.org_id", "=", orgId)
    .where("s.scope", "=", "org")
    .where("s.deleted_at", "is", null)
    .where("s.name", "in", [...skillNames])
    .where((eb) =>
      eb.or([eb("s.platform_skill_id", "is", null), eb("s.pinned_version", "is not", null)]),
    )
    .where((eb) =>
      eb.or([eb("s.catalog_item_id", "is", null), eb("s.catalog_item_id", "<>", itemId)]),
    )
    .where((eb) =>
      eb.or([eb("p.catalog_item_id", "is", null), eb("p.catalog_item_id", "<>", itemId)]),
    )
    .execute();
  const byName = new Map<string, SkillSource>();
  for (const r of rows) {
    byName.set(
      r.name,
      r.catalog_item_id !== null
        ? {
            kind: "plugin",
            name: r.item_name ?? r.catalog_item_id,
            version: r.catalog_version ?? "",
          }
        : r.platform_plugin !== null
          ? { kind: "plugin", name: r.platform_plugin, version: "" }
          : { kind: "org" },
    );
  }
  const platform = await db
    .selectFrom("platform_skills as p")
    .innerJoin("platform_skill_versions as v", (j) =>
      j.onRef("v.skill_id", "=", "p.id").onRef("v.version", "=", "p.current_version"),
    )
    .select(["p.id", "p.name", "p.plugin_name", "v.catalog_version"])
    .where("p.deleted_at", "is", null)
    .where("p.name", "in", [...skillNames])
    .where((eb) =>
      eb.or([eb("p.catalog_item_id", "is", null), eb("p.catalog_item_id", "<>", itemId)]),
    )
    .execute();
  const on = await platformSkillsOn(
    db,
    orgId,
    platform.map((p) => p.id),
  );
  for (const p of platform) {
    if (!on.has(p.id) || byName.has(p.name)) continue;
    byName.set(
      p.name,
      p.plugin_name !== null
        ? { kind: "plugin", name: p.plugin_name, version: p.catalog_version ?? "" }
        : { kind: "plugin", name: "platform", version: "" },
    );
  }
  const out: SkillConflict[] = [];
  for (const name of new Set(skillNames)) {
    const source = byName.get(name);
    if (source) out.push({ skill: name, source });
  }
  return out;
}

/**
 * 409 `plugin.skill_conflict` for a new org skill named like platform skills offered to the org
 * (rule 10): one detail per platform skill, its plugin as the source.
 */
function platformNameTaken(name: string, offered: readonly { plugin: string | null }[]): ApiError {
  const sources = offered.map((p) => ({
    skill: name,
    source: { kind: "plugin" as const, name: p.plugin ?? "platform", version: "" },
  }));
  const by = sources.map((s) => `plugin "${s.source.name}"`).join(", ");
  return new ApiError(
    "plugin.skill_conflict",
    `Skill "${name}" is offered to this organization by ${by}; skill names are unique in an organization. Rename your skill and upload it again.`,
    sources,
  );
}

/** One line of the conflict message (spec §9.2). */
export function skillConflictLine(c: SkillConflict): string {
  const source =
    c.source.kind === "org"
      ? "the org's own skill"
      : `plugin "${c.source.name}" ${c.source.version}`.trimEnd();
  return `Skill "${c.skill}" already exists in this org (source: ${source}). Remove or rename it, then install again.`;
}

/** 409 `plugin.skill_conflict`: one message line and one detail per conflicting skill. */
export function skillConflictError(conflicts: readonly SkillConflict[]): ApiError {
  return new ApiError(
    "plugin.skill_conflict",
    conflicts.map(skillConflictLine).join("\n"),
    conflicts.map((c) => ({ skill: c.skill, source: c.source })),
  );
}

/** 写技能文件时的并发数。 */
const PUT_CONCURRENCY = 4;

/** 技能列表项。 */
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
   * The org's own skill is marked 可共享 by its org (plugin scope phase 3, ruling P3-6); false for
   * platform skills and agents' skills.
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

/** 技能的一个版本（含文件清单）。 */
export interface SkillVersionView {
  version: number;
  files: SkillManifest["files"];
  description: string;
  createdBy: string | null;
  createdAt: Date;
}

/** 技能详情：各版本新的在前。 */
export interface SkillDetail extends SkillSummary {
  versions: SkillVersionView[];
  /**
   * 当前版本 SKILL.md 的正文（去掉 frontmatter；网页按纯文本显示）。超过 {@link SKILL_BODY_MAX_BYTES}、
   * 读不到（对象缺失、存储不可用）或不是 UTF-8 时为 null。
   */
  body: string | null;
}

/** A stored version of a skill as {@link SkillsService.resolve} returns it. */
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

/** 详情里读取 SKILL.md 正文的上限。 */
export const SKILL_BODY_MAX_BYTES = 1024 * 1024;

/** `POST /skills` 的结果：`created` 为 true 表示新技能，否则是已有技能的新版本。 */
export interface UploadedSkill {
  skill: SkillSummary;
  version: number;
  created: boolean;
}

const notFound = () => new ApiError("skill.not_found", "Skill not found");

/**
 * Checks `disabledSkills` of an agent definition in the caller's transaction (skills default-on
 * spec §4); throws 400 `validation_failed` with one detail per problem at `disabledSkills.<i>`:
 * - a plugin entry must name a plugin with at least one skill usable in the org, and each name must
 *   be a skill of it;
 * - a skill entry must name a usable org skill without a plugin;
 * - a builtin plugin, a builtin skill, the agent's own skill or an org skill it shared cannot be
 *   turned off.
 * What the current version already turns off (`kept`) is not checked again: a whole entry, or the
 * names a plugin entry kept, so a plugin switched off or uninstalled later never blocks other edits.
 */
export async function assertDisabledSkills(
  db: KernelSchemaDb,
  a: {
    orgId: string;
    /** Null when creating. */
    agentId: string | null;
    disabled: readonly DisabledSkillRef[];
    kept?: readonly DisabledSkillRef[];
  },
): Promise<void> {
  const kept = a.kept ?? [];
  const keptPlugin = new Map<string, "all" | Set<string>>();
  const keptIds = new Set<string>();
  for (const r of kept) {
    if (r.kind === "skill") keptIds.add(r.skillId);
    else keptPlugin.set(r.plugin, r.skills === "all" ? "all" : new Set(r.skills));
  }
  const toCheck: { i: number; r: DisabledSkillRef; names?: string[] }[] = [];
  a.disabled.forEach((r, i) => {
    if (r.kind === "skill") {
      if (!keptIds.has(r.skillId)) toCheck.push({ i, r });
      return;
    }
    const k = keptPlugin.get(r.plugin);
    if (k === "all") return;
    if (k === undefined) {
      toCheck.push({ i, r });
      return;
    }
    // the plugin was turned off before: only the names added now are checked
    if (r.skills === "all") return;
    const added = r.skills.filter((n) => !k.has(n));
    if (added.length > 0) toCheck.push({ i, r, names: added });
  });
  if (toCheck.length === 0) return;
  const usable = await usableSkills(db, a.orgId);
  const linked = await linkedCopyIds(
    db,
    a.orgId,
    usable.flatMap((u) => (u.origin === "platform" ? [u.id] : [])),
  );
  const builtinPlugins = await builtinSkillPlugins(db);
  const builtinIds = new Set(await builtinSkillIds(db, a.orgId));
  const { own, shared } =
    a.agentId === null
      ? { own: [], shared: [] }
      : await agentOwnSkillIds(db, { orgId: a.orgId, agentId: a.agentId });
  const fixedIds = new Set([...own, ...shared]);
  const details: { path: string; message: string }[] = [];
  for (const { i, r, names } of toCheck) {
    const path = `disabledSkills.${i}`;
    if (r.kind === "skill") {
      if (fixedIds.has(r.skillId)) {
        details.push({
          path,
          message: `Skill ${r.skillId} is this agent's own and cannot be turned off`,
        });
        continue;
      }
      const skill = usable.find((u) => skillIdsOf(u, linked).includes(r.skillId));
      if (skill === undefined || skill.plugin !== null) {
        details.push({
          path,
          message: `Skill ${r.skillId} is not a skill of this organization without a plugin`,
        });
      }
      continue;
    }
    if (builtinPlugins.has(r.plugin)) {
      details.push({
        path,
        message: `The skills of built-in plugin "${r.plugin}" cannot be turned off`,
      });
      continue;
    }
    const ofPlugin = usable.filter((u) => u.plugin === r.plugin);
    if (ofPlugin.length === 0) {
      details.push({ path, message: `Plugin "${r.plugin}" has no skills in this organization` });
      continue;
    }
    if (r.skills === "all") continue;
    for (const name of names ?? r.skills) {
      const skill = ofPlugin.find((u) => u.name === name);
      if (skill === undefined) {
        details.push({ path, message: `Plugin "${r.plugin}" has no skill "${name}"` });
      } else if (
        builtinIds.has(skill.id) ||
        (skill.platformSkillId !== undefined && builtinIds.has(skill.platformSkillId))
      ) {
        details.push({ path, message: `Built-in skill "${name}" cannot be turned off` });
      } else if (fixedIds.has(skill.id)) {
        details.push({
          path,
          message: `Skill "${name}" was shared by this agent and cannot be turned off`,
        });
      }
    }
  }
  if (details.length > 0) {
    throw new ApiError("validation_failed", "Invalid skill references", details);
  }
}

interface SummaryRow {
  id: string;
  scope: "org" | "agent";
  agent_id: string | null;
  name: string;
  description: string;
  current_version: number;
  created_by: string | null;
  created_at: Date;
  updated_at: Date;
  item_name: string | null;
  source_format: SourceFormat | null;
  manifest: SkillManifest | null;
  shareable: boolean;
}

const summary = (r: SummaryRow): SkillSummary => {
  const inv = r.manifest ? invocationOf(r.manifest) : { model: true, user: true };
  return {
    id: r.id,
    scope: r.scope,
    agentId: r.agent_id,
    name: r.name,
    description: r.description,
    currentVersion: r.current_version,
    createdBy: r.created_by,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    plugin: r.item_name,
    sourceFormat: r.source_format ?? "capybara",
    manual: inv.model === false,
    fork: inv.fork !== undefined,
    origin: "org",
    shareable: r.scope === "org" && r.shareable,
  };
};

/** Platform skills with the columns of {@link summary} (phase 2). */
const platformSummaryQuery = (db: KernelSchemaDb) =>
  db
    .selectFrom("platform_skills as p")
    .leftJoin("platform_skill_versions as v", (j) =>
      j.onRef("v.skill_id", "=", "p.id").onRef("v.version", "=", "p.current_version"),
    )
    .leftJoin("orgs as owner", "owner.id", "p.owner_org_id")
    .select([
      "p.id",
      "p.name",
      "p.description",
      "p.current_version",
      "p.created_at",
      "p.updated_at",
      "p.plugin_name",
      "p.owner_org_id",
      "owner.name as owner_name",
      "v.source_format",
      "v.manifest",
    ])
    .where("p.deleted_at", "is", null);

const platformSummary = (
  r: Awaited<ReturnType<ReturnType<typeof platformSummaryQuery>["executeTakeFirstOrThrow"]>>,
): SkillSummary => ({
  ...summary({
    id: r.id,
    scope: "org",
    agent_id: null,
    name: r.name,
    description: r.description,
    current_version: r.current_version,
    created_by: null,
    created_at: r.created_at,
    updated_at: r.updated_at,
    item_name: r.plugin_name,
    source_format: r.source_format,
    manifest: r.manifest,
    shareable: false,
  }),
  origin: "platform",
  owner:
    r.owner_org_id === null
      ? PLATFORM_OWNER
      : { kind: "org", orgId: r.owner_org_id, name: r.owner_name ?? r.owner_org_id },
});

/**
 * Skills with their summary columns: the catalog item name (provenance) and the current version's
 * source format and manifest.
 */
// org-filter: a builder only; every caller adds the org filter or narrows to the id of a skill it
// read or wrote in its org just before
const summaryQuery = (db: KernelSchemaDb) =>
  db
    .selectFrom("skills as s")
    .leftJoin("catalog_items as i", "i.id", "s.catalog_item_id")
    .leftJoin("skill_versions as v", (j) =>
      j.onRef("v.skill_id", "=", "s.id").onRef("v.version", "=", "s.current_version"),
    )
    .select([
      "s.id",
      "s.scope",
      "s.agent_id",
      "s.name",
      "s.description",
      "s.current_version",
      "s.created_by",
      "s.created_at",
      "s.updated_at",
      "i.name as item_name",
      "v.source_format",
      "v.manifest",
      "s.shareable",
    ]);

/**
 * 技能库（M5 T13）：组织技能的上传（新技能或新版本）、列表、详情与软删除。
 * 字节在对象存储 `kernel/<orgId>/skills/<uploadId>/<path>`，元数据在 PG；无进程内状态，可多副本共用。
 */
export { type SkillPackageInput, skillManifest } from "./package.js";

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

  /**
   * Writes a package's files where its version will live: for a new version of a skill the org
   * promoted (ruling P3-3: a live org skill of the name linked without a pin to a platform skill
   * the org owns), the platform row's next version prefix in `deployment/` (ruling P3-4); else
   * `kernel/<orgId>/<prefix>`. Returns the platform version prepared, if any. Never inside a
   * transaction; the transaction checks that the skill is still promoted (and still at that
   * version).
   */
  private async putVersionFiles(
    orgId: string,
    pkg: SkillPackageInput,
    prefix: string,
    catalog: boolean,
  ): Promise<OwnerVersion | undefined> {
    const promoted = catalog ? undefined : await promotedSkillNamed(this.db.db, orgId, pkg.name);
    if (promoted !== undefined) return this.platform.prepareOwnerVersion(promoted, pkg.files);
    await this.putFiles(orgId, prefix, pkg.files);
    return undefined;
  }

  /**
   * The summary of the org's skill `copyId` it promoted to `platformId`, as it serves now: the
   * platform row's current version (ruling P3-4) under the org row's id, still the org's own.
   */
  private async promotedSummary(copyId: string, platformId: string): Promise<SkillSummary> {
    const own = await summaryQuery(this.db.db).where("s.id", "=", copyId).executeTakeFirstOrThrow();
    const p = await platformSummaryQuery(this.db.db)
      .where("p.id", "=", platformId)
      .executeTakeFirst();
    if (!p) return summary(own);
    return {
      ...platformSummary(p),
      id: copyId,
      origin: "org",
      plugin: own.item_name,
      createdBy: own.created_by,
      createdAt: own.created_at,
      shareable: own.shareable,
    };
  }

  /** 登记一个技能包上传（预签名 POST，`application/zip`，≤ 50MB）；角色由路由的 `skills.manage` 把关。 */
  async createUpload(
    orgId: string,
    accountId: string,
    input: { name: string; size: number },
  ): Promise<CreatedAttachment> {
    // 部署设置 customSkills 为 deny：组织只能从平台目录安装技能（C22）
    await assertCustomAllowed(this.db.db, "customSkills");
    return this.attachments.create(
      orgId,
      accountId,
      { name: input.name, contentType: SKILL_PACKAGE_CONTENT_TYPE, size: input.size },
      "skill-package",
    );
  }

  /**
   * 用一个技能包上传创建技能或新增版本：
   * 1. 取上传的 zip（只有上传者；未 finalize 的先 finalize），解包校验（`skill.invalid_package`）；
   * 2. 把文件写到 `skills/<uploadId>/`（键只取决于上传 id 与包内路径：重试幂等）；
   * 3. 一个事务里：锁组织行并复核 `skills.manage`，把上传标记为已用掉（并发的同一上传只有一个成功），
   *    同名未删除的组织技能存在则 `current_version + 1`，否则新建（组织行锁串行化，版本号不会重复），写版本与审计。
   * 第 3 步之前中断不会留下可见的版本；已写的文件由清理任务在上传过期后删除（未被任何版本引用时）。
   * 同一上传已经产生过版本（上次提交了、响应丢了而重试）→ 直接返回那个版本（同组织、同一发起人）。
   */
  async upload(
    orgId: string,
    actorAccountId: string,
    uploadId: string,
    actorTokenId?: string,
    shareable?: boolean,
    /** Merged into the audit detail (a write made through the Platform tool: `via`, …). */
    auditDetail?: Record<string, unknown>,
  ): Promise<UploadedSkill> {
    this.storage.assertAvailable();
    const prefix = skillFilesPrefix(uploadId);
    // 重试（上次已提交、响应丢了）：同一上传已产生的版本直接返回，不再要求上传仍可用
    const done = await this.db
      .selectFrom("skill_versions")
      .innerJoin("skills", "skills.id", "skill_versions.skill_id")
      .select(["skills.id", "skill_versions.version"])
      .where("skill_versions.object_prefix", "=", prefix)
      .where("skills.org_id", "=", orgId)
      .where("skill_versions.created_by", "=", actorAccountId)
      .where("skills.deleted_at", "is", null)
      .executeTakeFirst();
    if (done) {
      const row = await summaryQuery(this.db.db)
        .where("s.id", "=", done.id)
        .executeTakeFirstOrThrow();
      return { skill: summary(row), version: done.version, created: done.version === 1 };
    }
    // 自建被禁止时先拒绝（事务里再复核一次）
    await assertCustomAllowed(this.db.db, "customSkills");
    const zip = await this.attachments.readSkillPackage(orgId, actorAccountId, uploadId);
    const pkg = await readSkillPackage(zip);
    // A skill the org promoted gets its version on the platform row (ruling P3-4). Its retry after
    // a lost response is not recognized above (the lookup is by the org prefix): the consumed
    // upload is refused and the owner sees the version in the library (accepted, review M6)
    const owner = await this.putVersionFiles(orgId, pkg, prefix, false);
    try {
      return await this.createUploadedVersionIn(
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
    } catch (e) {
      if (owner !== undefined) await this.platform.discardPrefix(owner.prefix);
      throw e;
    }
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
    await this.orgLock.lockAndAuthorize(orgId, actorAccountId, "skills.manage");
    await assertCustomAllowed(this.db.db, "customSkills");
    await this.attachments.consumeSkillPackage(orgId, actorAccountId, uploadId);
    return this.createVersionIn(orgId, actorAccountId, pkg, skillManifest(pkg), prefix, {
      prefix,
      ...(actorTokenId !== undefined && { actorTokenId }),
      ...(shareable !== undefined && { shareable }),
      ...(owner !== undefined && { owner }),
      ...(auditDetail !== undefined && { auditDetail }),
    });
  }

  /**
   * 用一组已校验的技能文件创建组织技能或给同名技能新增版本（上传与平台目录安装共用）：
   * 1. 把文件写到 `kernel/<orgId>/<prefix>`（缺省 `skills/<新 id>/`）；
   * 2. 一个事务里：锁组织行并复核 `skills.manage`（目录安装：按条目策略复核），
   *    同名未删除的组织技能存在则 `current_version + 1`，否则新建；技能与版本都记下 `directory` 来源（没有则清空：
   *    自定义上传盖在目录技能上就不再算目录安装），写版本与审计
   *    （`skill.created` / `skill.version_created`，目录安装时 detail 带 directory）。
   */
  async createVersionFromFiles(
    orgId: string,
    /** null: the kernel itself (the plugin scope sync installing a plugin), no role check. */
    actorAccountId: string | null,
    pkg: SkillPackageInput,
    opts: {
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
       * {@link prepareStoredVersion} wrote. The caller discards that one when this fails.
       */
      stored?: { owner?: OwnerVersion };
    } = {},
  ): Promise<UploadedSkill> {
    this.storage.assertAvailable();
    const prefix = opts.prefix ?? skillFilesPrefix(randomUUID());
    if (opts.stored !== undefined) {
      const { stored, ...rest } = opts;
      return this.createVersionIn(orgId, actorAccountId, pkg, skillManifest(pkg), prefix, {
        ...rest,
        ...(stored.owner !== undefined && { owner: stored.owner }),
      });
    }
    const owner = await this.putVersionFiles(orgId, pkg, prefix, opts.catalog !== undefined);
    try {
      return await this.createVersionIn(orgId, actorAccountId, pkg, skillManifest(pkg), prefix, {
        ...opts,
        ...(owner !== undefined && { owner }),
      });
    } catch (e) {
      // the loser of two owner versions racing for one number: its objects go (ruling P3-45)
      if (owner !== undefined) await this.platform.discardPrefix(owner.prefix);
      throw e;
    }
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
    const promoted = await promotedSkillNamed(this.db.db, orgId, pkg.name);
    return promoted === undefined
      ? undefined
      : this.platform.prepareOwnerVersion(promoted, pkg.files);
  }

  /** Deletes a platform version {@link prepareStoredVersion} wrote that was not used. */
  async discardStoredVersion(owner: OwnerVersion): Promise<void> {
    await this.platform.discardPrefix(owner.prefix);
  }

  /** Writes a skill package's files to `kernel/<orgId>/<prefix>` (a few at a time). */
  private async putFiles(orgId: string, prefix: string, files: SkillPackageFile[]): Promise<void> {
    const store = this.storage.kernel(orgId);
    const queue = [...files];
    await Promise.all(
      Array.from({ length: Math.min(PUT_CONCURRENCY, queue.length) }, async () => {
        for (let f = queue.shift(); f; f = queue.shift()) {
          await store.put(`${prefix}${f.path}`, f.data, {
            contentType: "application/octet-stream",
            size: f.size,
          });
        }
      }),
    );
  }

  /** The transaction of {@link createVersionFromFiles}. */
  @Transactional()
  private async createVersionIn(
    orgId: string,
    actorAccountId: string | null,
    pkg: { name: string; description: string },
    manifest: SkillManifest,
    prefix: string,
    opts: Parameters<SkillsService["createVersionFromFiles"]>[3] & {
      /** The platform version {@link putVersionFiles} prepared (a skill the org promoted). */
      owner?: OwnerVersion;
    },
  ): Promise<UploadedSkill> {
    await this.orgLock.lockFor(orgId, actorAccountId, "skills.manage");
    if (opts.catalog) {
      const c = opts.catalog;
      await assertItemInstallable(this.db.db, orgId, c.itemId, c.approvedBy ?? c.itemId);
    }
    const existing = await this.db
      .selectFrom("skills")
      .select(["id", "current_version", "catalog_item_id", "platform_skill_id"])
      .where("org_id", "=", orgId)
      .where("scope", "=", "org")
      .where("name", "=", pkg.name)
      .where("deleted_at", "is", null)
      .forUpdate()
      .executeTakeFirst();
    // The org's own skill it promoted (ruling P3-3): its new version goes to the platform row and
    // reaches every org using it (ruling P3-4); the files were written there before this
    // transaction, for the platform version current then
    const promoted =
      existing && !opts.catalog
        ? await promotedSkillNamed(this.db.db, orgId, pkg.name, existing.id)
        : undefined;
    if (promoted !== undefined || opts.owner !== undefined) {
      if (existing === undefined || promoted === undefined || opts.owner?.platformId !== promoted) {
        throw new ApiError(
          "component.version_stale",
          "The skill changed while this version was uploaded; upload it again",
        );
      }
      const version = await this.platform.addOwnerVersionIn(opts.owner, manifest, actorAccountId);
      await audit(this.db.db, {
        actorAccountId,
        ...(opts.actorTokenId !== undefined && { actorTokenId: opts.actorTokenId }),
        orgId,
        action: "skill.version_created",
        target: existing.id,
        detail: {
          name: pkg.name,
          version,
          files: manifest.files.length,
          platformId: promoted,
          ...opts.auditDetail,
        },
      });
      await notifySharedUpdate(
        this.db.db,
        this.hints,
        { kind: "skill", id: promoted },
        { name: pkg.name, from: String(version - 1), to: String(version) },
      );
      return {
        skill: await this.promotedSummary(existing.id, promoted),
        version,
        created: false,
      };
    }
    // A catalog install never overwrites a skill of other provenance (spec §9.2; planning checks
    // it first, this closes the race with a skill created since)
    if (existing && opts.catalog && existing.catalog_item_id !== opts.catalog.itemId) {
      const conflicts = await skillConflicts(this.db.db, orgId, opts.catalog.itemId, [pkg.name]);
      if (conflicts.length > 0) throw skillConflictError(conflicts);
    }
    // Rule 10 (plugin scope phase 2, ruling P2-3): a new org skill may not take the name of a
    // platform skill offered to the org (on, or one an org admin could switch on)
    if (!existing && !opts.catalog) {
      const offered = await offeredNamed(this.db.db, orgId, "skill", pkg.name);
      if (offered.length > 0) throw platformNameTaken(pkg.name, offered);
    }
    const id = existing?.id ?? randomUUID();
    const version = (existing?.current_version ?? 0) + 1;
    // An org's own version of a copy linked to a platform skill pins the copy to it (ruling P2-4):
    // the org's change takes effect, and shows as individually updated later
    const pin =
      existing && existing.platform_skill_id !== null && !opts.catalog
        ? { pinned_version: version }
        : {};
    // 来源跟着最新版本走：目录安装记条目与版本，自定义上传清掉（内容已不是目录里的那份）
    const provenance = {
      catalog_item_id: opts.catalog?.itemId ?? null,
      catalog_version: opts.catalog?.version ?? null,
    };
    if (existing) {
      await this.db
        .updateTable("skills")
        .set({
          current_version: version,
          description: pkg.description,
          ...provenance,
          ...pin,
          updated_at: sql`now()`,
        })
        .where("id", "=", id)
        .where("org_id", "=", orgId)
        .execute();
    } else {
      await this.db
        .insertInto("skills")
        .values({
          id,
          org_id: orgId,
          scope: "org",
          agent_id: null,
          name: pkg.name,
          description: pkg.description,
          current_version: 1,
          created_by: actorAccountId,
          ...(opts.shareable !== undefined && { shareable: opts.shareable }),
          ...provenance,
        })
        .execute();
    }
    await this.db
      .insertInto("skill_versions")
      .values({
        skill_id: id,
        version,
        manifest: JSON.stringify(manifest),
        object_prefix: prefix,
        created_by: actorAccountId,
        ...provenance,
        source_format: opts.catalog?.format ?? "capybara",
      })
      .execute();
    await audit(this.db.db, {
      actorAccountId,
      ...(opts.actorTokenId !== undefined && { actorTokenId: opts.actorTokenId }),
      orgId,
      action: existing ? "skill.version_created" : "skill.created",
      target: id,
      detail: {
        name: pkg.name,
        version,
        files: manifest.files.length,
        ...(opts.catalog && { catalog: opts.catalog }),
        ...opts.auditDetail,
      },
    });
    const row = await summaryQuery(this.db.db).where("s.id", "=", id).executeTakeFirstOrThrow();
    return { skill: summary(row), version, created: !existing };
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
    const row = await this.db
      .selectFrom("skills")
      .select(["current_version", "name"])
      .where("id", "=", skillId)
      .where("org_id", "=", orgId)
      .where("deleted_at", "is", null)
      .forUpdate()
      .executeTakeFirst();
    if (!row || row.current_version !== version || version <= 1) return false;
    const prev = await this.db
      .selectFrom("skill_versions")
      .select(["manifest", "catalog_item_id", "catalog_version"])
      .where("skill_id", "=", skillId)
      .where("version", "=", version - 1)
      .executeTakeFirst();
    await this.db
      .updateTable("skills")
      .set({
        current_version: version - 1,
        ...(prev && {
          description: prev.manifest.description,
          catalog_item_id: prev.catalog_item_id,
          catalog_version: prev.catalog_version,
        }),
        updated_at: sql`now()`,
      })
      .where("id", "=", skillId)
      .where("org_id", "=", orgId)
      .execute();
    await this.db
      .deleteFrom("skill_versions")
      .where("skill_id", "=", skillId)
      .where("version", "=", version)
      .execute();
    await audit(this.db.db, {
      actorAccountId,
      orgId,
      action: "skill.version_reverted",
      target: skillId,
      detail: { name: row.name, version, reason },
    });
    return true;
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
    const r = await this.db
      .updateTable("skills")
      .set({ deleted_at: sql`now()`, updated_at: sql`now()` })
      .where("id", "=", skillId)
      .where("org_id", "=", orgId)
      .where("scope", "=", "org")
      .where("deleted_at", "is", null)
      .returning(["name"])
      .executeTakeFirst();
    if (!r) return false;
    await audit(this.db.db, {
      actorAccountId,
      orgId,
      action: "skill.deleted",
      target: skillId,
      detail: { name: r.name, reason },
    });
    return true;
  }

  /**
   * The org skill library, sorted by name: the org's live `scope=org` skills except copies linked
   * to a platform skill without a pin, and the platform skills on in the org (phase 2,
   * `usableSkills`; `origin` tells them apart), each with the ids of those copies (`linkedIds`);
   * every item carries `builtin`: true for a platform skill of a builtin plugin or the org's pinned
   * copy of one (every agent has it, none can turn it off).
   */
  async list(orgId: string): Promise<SkillSummary[]> {
    const usable = await usableSkills(this.db.db, orgId);
    const orgIds = usable.filter((u) => u.origin === "org").map((u) => u.id);
    const platformIds = usable.filter((u) => u.origin === "platform").map((u) => u.id);
    // the org's own skills it promoted serving a newer platform version (ruling P3-4)
    const promotedTo = new Map(
      usable.flatMap((u) =>
        u.origin === "org" &&
        u.platformSkillId !== undefined &&
        u.source.startsWith(PLATFORM_SOURCE)
          ? [[u.id, u.platformSkillId] as const]
          : [],
      ),
    );
    // builtin plugins' skills (and the org's pinned copies of them): every agent has them
    const builtin = new Set(await builtinSkillIds(this.db.db, orgId));
    const own =
      orgIds.length === 0
        ? []
        : await Promise.all(
            (
              await summaryQuery(this.db.db).where("s.id", "in", orgIds).orderBy("s.name").execute()
            ).map(async (r): Promise<SkillSummary> => {
              const to = promotedTo.get(r.id);
              const s = to === undefined ? summary(r) : await this.promotedSummary(r.id, to);
              return { ...s, builtin: builtin.has(r.id) };
            }),
          );
    if (platformIds.length === 0) return own;
    const links = await this.db
      .selectFrom("skills")
      .select(["id", "platform_skill_id"])
      .where("org_id", "=", orgId)
      .where("scope", "=", "org")
      .where("deleted_at", "is", null)
      .where("pinned_version", "is", null)
      .where("platform_skill_id", "in", platformIds)
      .orderBy("id")
      .execute();
    const linked = new Map<string, string[]>();
    for (const l of links) {
      const k = l.platform_skill_id as string;
      linked.set(k, [...(linked.get(k) ?? []), l.id]);
    }
    const platform = (
      await platformSummaryQuery(this.db.db).where("p.id", "in", platformIds).execute()
    ).map((r) => ({
      ...platformSummary(r),
      linkedIds: linked.get(r.id) ?? [],
      builtin: builtin.has(r.id),
    }));
    return [...own, ...platform].sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : a.id < b.id ? -1 : 1,
    );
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
    const [skills, shared] = await Promise.all([
      this.listForAgent(orgId, agentId),
      summaryQuery(this.db.db)
        .where("s.org_id", "=", orgId)
        .where("s.scope", "=", "org")
        .where("s.origin_agent_id", "=", agentId)
        .where("s.deleted_at", "is", null)
        .execute(),
    ]);
    const pending =
      skills.length === 0
        ? []
        : await this.db
            .selectFrom("skill_change_requests")
            .select("skill_id")
            .where("org_id", "=", orgId)
            .where("kind", "=", "share")
            .where("status", "=", "pending")
            .where(
              "skill_id",
              "in",
              skills.map((s) => s.id),
            )
            .execute();
    const ids = new Set(pending.map((r) => r.skill_id));
    return [
      ...skills.map((s) => ({ ...s, sharePending: ids.has(s.id), shared: false })),
      ...shared.map((r) => ({ ...summary(r), sharePending: false, shared: true })),
    ].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.id < b.id ? -1 : 1));
  }

  /** 对该 agent 自动生效的技能（`scope=agent`、未删除），按名字排序。 */
  async listForAgent(orgId: string, agentId: string): Promise<SkillSummary[]> {
    const rows = await summaryQuery(this.db.db)
      .where("s.org_id", "=", orgId)
      .where("s.scope", "=", "agent")
      .where("s.agent_id", "=", agentId)
      .where("s.deleted_at", "is", null)
      .orderBy("s.name")
      .execute();
    return rows.map(summary);
  }

  /**
   * 组织技能详情：各版本与文件清单。不存在 / 已删除 / 不是组织技能 → `skill.not_found`。
   * An org copy linked to a platform skill without a pin (ruling B2) serves the platform skill's
   * content under its own id, so its detail is the platform skill's (its id, versions and body;
   * 404 while that skill is off in the org); a pinned copy keeps its own (Task 10).
   */
  async get(orgId: string, skillId: string): Promise<SkillDetail & { agentsOff: number }> {
    const detail = await this.detail(orgId, skillId);
    return { ...detail, agentsOff: await this.agentsOff(orgId, detail) };
  }

  /**
   * How many of the org's live agents turn the skill off in their current version (skills
   * default-on spec §10: 「N 个智能体关闭了它」): matched by the rule of `agentSkills` against the
   * skill as the org's usable set holds it. A builtin skill, one not usable in the org and an org
   * skill for the agent that shared it count 0.
   */
  private async agentsOff(orgId: string, skill: SkillDetail): Promise<number> {
    const db = this.db.db;
    const usable = await usableSkills(db, orgId);
    const linked = await linkedCopyIds(
      db,
      orgId,
      usable.flatMap((u) => (u.origin === "platform" ? [u.id] : [])),
    );
    const u = usable.find((x) => skillIdsOf(x, linked).includes(skill.id));
    if (u === undefined) return 0;
    const ids = skillIdsOf(u, linked);
    if (
      u.plugin !== null &&
      u.origin === "platform" &&
      (await builtinSkillPlugins(db)).has(u.plugin)
    )
      return 0;
    const builtinIds = new Set(await builtinSkillIds(db, orgId));
    if (ids.some((id) => builtinIds.has(id))) return 0;
    const rows = await db
      .selectFrom("agents")
      .innerJoin("agent_versions", (j) =>
        j
          .onRef("agent_versions.agent_id", "=", "agents.id")
          .onRef("agent_versions.version", "=", "agents.current_version"),
      )
      .select([
        "agents.id",
        sql<unknown>`agent_versions.definition->'disabledSkills'`.as("disabled_skills"),
      ])
      .where("agents.org_id", "=", orgId)
      .where("agents.deleted_at", "is", null)
      .where(
        sql<boolean>`jsonb_array_length(coalesce(agent_versions.definition->'disabledSkills', '[]'::jsonb)) > 0`,
      )
      .execute();
    if (rows.length === 0) return 0;
    // the agent that shared an org skill always has it
    const sharedBy = await db
      .selectFrom("skills")
      .select("origin_agent_id")
      .where("org_id", "=", orgId)
      .where("scope", "=", "org")
      .where("deleted_at", "is", null)
      .where("id", "in", ids)
      .where("origin_agent_id", "is not", null)
      .execute();
    const sharers = new Set(sharedBy.map((r) => r.origin_agent_id as string));
    return rows.filter(
      (r) =>
        !sharers.has(r.id) &&
        Array.isArray(r.disabled_skills) &&
        skillDisabled(r.disabled_skills as DisabledSkillRef[], {
          plugin: u.plugin,
          name: u.name,
          ids,
        }),
    ).length;
  }

  /** The skill's detail without `agentsOff` (no agents scan; for names and checks). */
  async detail(orgId: string, skillId: string): Promise<SkillDetail> {
    const { summary: s, versions } = await this.resolve(orgId, skillId);
    const current = versions.find((v) => v.version === s.currentVersion);
    return {
      ...s,
      body: current ? await this.readBody(orgId, current) : null,
      versions: versions.map((v) => ({
        version: v.version,
        description: v.manifest.description,
        files: v.manifest.files,
        createdBy: v.created_by,
        createdAt: v.created_at,
      })),
    };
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
    const link = await this.db
      .selectFrom("skills")
      .select("platform_skill_id")
      .where("id", "=", skillId)
      .where("org_id", "=", orgId)
      .where("scope", "=", "org")
      .where("deleted_at", "is", null)
      .where("platform_skill_id", "is not", null)
      .where("pinned_version", "is", null)
      .executeTakeFirst();
    if (link?.platform_skill_id) {
      // the org's own skill it promoted is its own (ruling P3-3): its stored version while that is
      // the platform's current one, else the platform's newer version under its id (ruling P3-4)
      const served = (await skillVersionsById(this.db.db, orgId, [skillId])).get(skillId);
      if (served?.origin !== "org") return this.resolvePlatform(orgId, link.platform_skill_id);
      if (served.source.startsWith(PLATFORM_SOURCE)) {
        const platform = await this.resolvePlatform(orgId, link.platform_skill_id);
        return {
          ...platform,
          summary: await this.promotedSummary(skillId, link.platform_skill_id),
        };
      }
    }
    const row = await summaryQuery(this.db.db)
      .where("s.id", "=", skillId)
      .where("s.org_id", "=", orgId)
      .where("s.scope", "=", "org")
      .where("s.deleted_at", "is", null)
      .executeTakeFirst();
    if (!row) return this.resolvePlatform(orgId, skillId);
    const versions = await this.db
      .selectFrom("skill_versions")
      .select(["version", "manifest", "created_by", "created_at", "object_prefix"])
      .where("skill_id", "=", skillId)
      .orderBy("version", "desc")
      .execute();
    return { summary: summary(row), versions };
  }

  /**
   * A platform skill as {@link resolve} sees it (phase 2): only while it is on in the org, else
   * `skill.not_found`. Its versions are the platform skill's, sources in the `platform:` form.
   */
  private async resolvePlatform(orgId: string, skillId: string): Promise<ResolvedSkill> {
    const usable = (await skillVersionsById(this.db.db, orgId, [skillId])).get(skillId);
    if (usable?.origin !== "platform" || usable.platformSkillId !== skillId) throw notFound();
    const row = await platformSummaryQuery(this.db.db)
      .where("p.id", "=", skillId)
      .executeTakeFirst();
    if (!row) throw notFound();
    const versions = await this.db
      .selectFrom("platform_skill_versions")
      .select(["version", "manifest", "created_by", "created_at", "object_prefix"])
      .where("skill_id", "=", skillId)
      .orderBy("version", "desc")
      .execute();
    return {
      summary: platformSummary(row),
      versions: versions.map((v) => ({ ...v, object_prefix: platformSource(v.object_prefix) })),
    };
  }

  /** 读某版本 SKILL.md 的正文（见 {@link SkillDetail.body}）；任何读取问题都返回 null，不让详情失败。 */
  private async readBody(
    orgId: string,
    v: { manifest: SkillManifest; object_prefix: string },
  ): Promise<string | null> {
    const entry = v.manifest.files.find((f) => f.path === SKILL_ENTRY_FILE);
    if (!entry || entry.size > SKILL_BODY_MAX_BYTES) return null;
    try {
      const { store, prefix } = skillFileStore(this.storage, orgId, v.object_prefix);
      const got = await store.get(`${prefix}${SKILL_ENTRY_FILE}`);
      if (!got) return null;
      const text = new TextDecoder("utf-8", { fatal: true }).decode(
        await new Response(got.body).arrayBuffer(),
      );
      const parsed = parseSkillMd(text, { invocationKeys: false });
      return "errors" in parsed ? text : parsed.body;
    } catch {
      return null;
    }
  }

  /**
   * 软删除组织技能（`skills.manage`，在组织行锁内复核）。之后同名可重新上传为新技能；引用它的 agent 定义
   * 保存时会被拒绝（运行时由 T14 忽略已删除的技能）。不存在 / 已删除 → `skill.not_found`。
   */
  async softDelete(
    orgId: string,
    skillId: string,
    actorAccountId: string,
    actorTokenId?: string,
  ): Promise<void> {
    await this.softDeleteTx(orgId, skillId, actorAccountId, actorTokenId);
  }

  /** The transaction of {@link softDelete}. */
  @Transactional()
  private async softDeleteTx(
    orgId: string,
    skillId: string,
    actorAccountId: string,
    actorTokenId: string | undefined,
  ): Promise<void> {
    await this.orgLock.lockAndAuthorize(orgId, actorAccountId, "skills.manage");
    await this.deleteOrgSkillIn(orgId, skillId, actorAccountId, actorTokenId);
  }

  /**
   * In the caller's transaction (`mandatory`: the caller holds the org row lock and checked
   * `skills.manage`), soft-deletes an org-scope skill of the org: what {@link softDelete} writes
   * (audit `skill.deleted`); missing or deleted -> `skill.not_found`. Its pending version
   * proposals are cancelled in the same transaction (trials reverted; drafts deleted and events
   * published after the commit). The owner delete of a
   * promoted skill (`OwnedItems.deleteSkill`) calls it after its platform row was dealt with.
   */
  @Transactional({ propagation: "mandatory" })
  async deleteOrgSkillIn(
    orgId: string,
    skillId: string,
    actorAccountId: string,
    actorTokenId: string | undefined,
    auditDetail?: Record<string, unknown>,
  ): Promise<void> {
    const r = await this.db
      .updateTable("skills")
      .set({ deleted_at: sql`now()`, updated_at: sql`now()` })
      .where("id", "=", skillId)
      .where("org_id", "=", orgId)
      .where("scope", "=", "org")
      .where("deleted_at", "is", null)
      .returning(["name"])
      .executeTakeFirst();
    if (!r) throw notFound();
    // its pending version proposals go with it: cancelled, their trials reverted; after the
    // commit the events are published and the drafts deleted (a share request has no draft)
    const pending = await this.db
      .selectFrom("skill_change_requests")
      .selectAll()
      .where("org_id", "=", orgId)
      .where("skill_id", "=", skillId)
      .where("kind", "=", "version")
      .where("status", "=", "pending")
      .orderBy("created_at")
      .forUpdate()
      .execute();
    const cancelled: CancelledDrafts = { prefixes: [], seqs: [] };
    for (const p of pending) {
      await cancelRequestIn(this.catalogDeps, p, cancelled, {
        actorAccountId,
        ...(actorTokenId !== undefined && { actorTokenId }),
        reason: "skill_deleted",
      });
    }
    await audit(this.db.db, {
      actorAccountId,
      ...(actorTokenId !== undefined && { actorTokenId }),
      orgId,
      action: "skill.deleted",
      target: skillId,
      detail: { name: r.name, ...auditDetail },
    });
    if (pending.length > 0) {
      afterCommit(async () => {
        for (const [conv, seq] of cancelled.seqs) await this.eventLog.notify(conv, seq);
        for (const prefix of cancelled.prefixes) {
          try {
            await this.storage.kernel(orgId).deletePrefix(prefix);
          } catch (err) {
            this.log.warn("skill draft cleanup failed", { orgId, prefix, err });
          }
        }
      });
    }
  }
}

/**
 * The platform skill the org's live org skill `name` was promoted to (ruling P3-3: linked without
 * a pin to a live platform skill the org owns), else undefined. `id`: only that skill.
 */
async function promotedSkillNamed(
  db: KernelSchemaDb,
  orgId: string,
  name: string,
  id?: string,
): Promise<string | undefined> {
  let q = db
    .selectFrom("skills as s")
    .innerJoin("platform_skills as p", "p.id", "s.platform_skill_id")
    .select("p.id")
    .where("s.org_id", "=", orgId)
    .where("s.scope", "=", "org")
    .where("s.name", "=", name)
    .where("s.deleted_at", "is", null)
    .where("s.pinned_version", "is", null)
    .where("p.owner_org_id", "=", orgId)
    .where("p.deleted_at", "is", null);
  if (id !== undefined) q = q.where("s.id", "=", id);
  return (await q.executeTakeFirst())?.id;
}
