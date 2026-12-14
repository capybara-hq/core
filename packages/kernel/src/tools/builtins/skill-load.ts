import { createHash } from "node:crypto";
import {
  type ObjectStore,
  parseSkillMd,
  renderSkillBody,
  SKILL_ENTRY_FILE,
  SKILL_INVOCATION_LIMITS,
  SKILLS_SANDBOX_ROOT,
  skillDigest,
  skillInvocation,
  skillSandboxDir,
  skillSandboxPath,
  ToolError,
  type ToolSpec,
  validateSandboxPathShape,
} from "@capybara-hq/plugin-sdk";
import { sql } from "kysely";
import { type AgentDefinition, normalizeStoredDefinition } from "../../agents/definition.js";
import { agentIdOf } from "../../conversations/conversation-agent.js";
import type { EventLog } from "../../conversations/event-log.js";
import type { ConversationEvent } from "../../conversations/events.js";
import type { KernelSchemaDb, SkillManifest } from "../../db/kernel-schema.js";
import type { DeviceUnusableReason } from "../../devices/conversation-devices.js";
import { ApiError } from "../../errors.js";
import {
  callableProjectSkills,
  projectSkillName,
  projectSkillOf,
} from "../../runtime/context/project-root.js";
import { type CatalogSkill, latestInvocation } from "../../runtime/context/skills.js";
import { PROJECT_SKILLS_DIR, SKILL_MD_MAX_BYTES } from "../../runtime/project/knowledge.js";
import { dispatchOfChildRun } from "../../runtime/subagents/child.js";
import { resolveSkillForkType } from "../../runtime/subagents/roster.js";
import { invocationOf, resolveSkills } from "../../skills/catalog.js";
import { PLATFORM_SOURCE, skillFileStore } from "../../skills/usable.js";
import { AGENT_TOOL, SANDBOX_TOOL_NAMES } from "../builtin-names.js";
import type { BuiltinCallContext, BuiltinResult, BuiltinTool } from "../registry.js";
import {
  clip,
  display,
  inSandboxPreparation,
  inToolSandbox,
  mapSandboxError,
  type PreparationSession,
  type SandboxSession,
  type SandboxToolDeps,
  sandboxBaseTimeoutMs,
  sandboxConversationOf,
  sandboxUnusableReason,
  withNotices,
  withPathLease,
} from "./sandbox/common.js";

/**
 * Builtin tool `Skill` (M5 T14, ruling M17): resolves the name against the latest skills catalog
 * snapshot in the log to an id and version, and returns that version's SKILL.md body and file list
 * (the result names the version). A skill with other files is copied whole into the conversation's
 * device at `<skills root>/<name>@<digest>/` (the instance's skills root, `/skills` by default; the provider writes as root, commands read only; the
 * digest is {@link skillDigest} of the version's file manifest, so versions of one skill coexist in
 * the shared file system). Without a sandbox provider only the body is given, with a note that
 * scripts are unavailable.
 *
 * - Every file read from storage is checked against the manifest's sha256; a mismatch is refused.
 * - The copy is recorded in a kernel-controlled marker, one per skill version
 *   ({@link skillMarkerPath}: `<skills root>/.capybara/<name>@<digest>.json`, commands cannot change it):
 *   `{ digest, files }`. A present marker with the same digest skips the copy.
 * - An agent without any sandbox tool creates no sandbox and copies nothing (the model could not
 *   run the scripts), and is told so.
 * - Executable bit: files the provider writes are never executable (0644). The result tells the model
 *   to run scripts with an interpreter (`sh` / `python3` / `node`).
 */

/**
 * 已复制进沙箱的技能的标记目录（内核控制：技能根目录只有提供方以 root 能写；技能名不以 `.` 开头，不会撞名）。
 * `skillsRoot`: the instance's skills root.
 */
export const skillsMarkerDir = (skillsRoot: string = SKILLS_SANDBOX_ROOT): string =>
  `${skillsRoot}/.capybara`;
/** {@link skillsMarkerDir} of an instance with the default roots. */
export const SKILLS_MARKER_DIR = skillsMarkerDir();
/** The marker file of one skill version. */
export const skillMarkerPath = (
  name: string,
  digest: string,
  skillsRoot: string = SKILLS_SANDBOX_ROOT,
): string => `${skillsMarkerDir(skillsRoot)}/${name}@${digest}.json`;
const MARKER_MAX_BYTES = 256 * 1024;
/** 结果里最多列出的文件数（其余只给数量）。 */
const MAX_LISTED_FILES = 200;
/** 「不在目录里」的错误里最多列出的技能名。 */
const MAX_LISTED_NAMES = 50;

const SPEC: ToolSpec = {
  name: "Skill",
  // Display only (the tool row; not in the fingerprint, never sent to the model).
  keyArgs: ["skill"],
  description:
    "Load a skill from the skills list: returns the skill's instructions " +
    "(its SKILL.md) and the list of its files. Call it before starting a task that matches a " +
    "skill's description, then follow the returned instructions. If the skill has scripts or other " +
    "files, they are copied read-only to <name>@<version-id>/ in the skills directory of this device; run scripts " +
    "there with an interpreter (sh, python3, node). Call it again when the skills list changes. Pass args when the task gives the skill arguments (they replace " +
    "$ARGUMENTS and $1, $2… in the instructions). Do not use it for skills that are not in the list.",
  inputSchema: {
    type: "object",
    properties: {
      skill: {
        type: "string",
        minLength: 1,
        maxLength: 64,
        description: 'The skill name exactly as listed, e.g. "pdf-report".',
      },
      args: {
        type: "string",
        maxLength: SKILL_INVOCATION_LIMITS.argumentsMaxChars,
        description: 'Optional arguments for the skill, e.g. "123 api".',
      },
    },
    required: ["skill"],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: true },
};

// ---- 模型可见文案（英文） ----

const NO_SKILLS_TEXT =
  "No skills are available in this conversation; do the task without a skill, or ask the user to add one to this agent.";
const STORAGE_UNAVAILABLE_TEXT =
  "File storage is temporarily unavailable, so the skill's files cannot be read; retry later.";

const notInCatalog = (name: string, skills: readonly CatalogSkill[]): string => {
  const names = skills.slice(0, MAX_LISTED_NAMES).map((s) => s.name);
  const more = skills.length > names.length ? ", …" : "";
  return `Skill "${clip(name, 80)}" is not in the skills catalog for this conversation; call Skill with one of the listed names: ${names.join(", ")}${more}.`;
};

const removedText = (name: string): string =>
  `Skill "${name}" was removed after the skills list was shown and can no longer be loaded; do the task without it, or ask the user to restore it.`;

/** Phase D spec §4.4: the line before a forked skill's instructions (model-visible, English). */
const forkAvailableText = (type: string): string =>
  `This skill is written to run in a sub-agent: call Agent with subagent_type "${type}" and a prompt containing these instructions and the details of the task, then use its report; do not follow the instructions yourself.`;
const FORK_UNAVAILABLE_TEXT =
  "This skill is written to run in a sub-agent, which is not available here; follow the instructions yourself.";

const integrityText = (name: string): string =>
  `Skill "${name}" failed an integrity check (its stored files do not match the uploaded package); ask an administrator to upload the skill again.`;

/** 依赖：沙箱工具的依赖，加上读技能行用的库与读快照用的日志。 */
export interface SkillLoadDeps extends SandboxToolDeps {
  db: KernelSchemaDb;
  eventLog: Pick<EventLog, "append" | "latestOfType" | "latestFileState" | "readDeliveryScope">;
}

/** A skill version's record in its marker file. */
interface MarkerEntry {
  digest: string;
  files: string[];
}

/** Parses a version's marker; a broken one counts as missing (the version is copied again). */
function parseMarker(data: Uint8Array): MarkerEntry | undefined {
  try {
    const r = JSON.parse(new TextDecoder().decode(data)) as unknown;
    if (r === null || typeof r !== "object" || Array.isArray(r)) return undefined;
    const e = r as Record<string, unknown>;
    if (typeof e.digest !== "string") return undefined;
    return {
      digest: e.digest,
      files: Array.isArray(e.files)
        ? e.files.filter((x): x is string => typeof x === "string")
        : [],
    };
  } catch {
    return undefined;
  }
}

/** 存储错误 → 给模型的说明（存储不可用可重试）；其余原样抛出。 */
function storageError(e: unknown): unknown {
  if (e instanceof ApiError && e.code === "storage.unavailable") {
    return new ToolError(STORAGE_UNAVAILABLE_TEXT);
  }
  return e;
}

/** A stored skill file is missing or does not match its manifest entry (size, sha256). */
export class SkillIntegrityError extends Error {}

/**
 * Reads one skill file and checks it against its manifest entry (size and sha256). A missing or
 * mismatching object throws {@link SkillIntegrityError}; a storage error is rethrown as is
 * (`storage.unavailable` from the store). Shared with a person's skill invocation (phase D), the
 * skill file routes and the previewers' read grant. `keepBytes`: the whole object is still read
 * and hashed, but only its first `keepBytes` bytes are kept and returned (the result is shorter
 * than `file.size` when the file is longer).
 */
export async function readSkillFile(
  store: ObjectStore,
  key: string,
  file: SkillManifest["files"][number],
  opts: { signal?: AbortSignal; keepBytes?: number } = {},
): Promise<Uint8Array> {
  const { signal, keepBytes = Number.POSITIVE_INFINITY } = opts;
  const got = await store.get(key, signal && { signal });
  if (!got) throw new SkillIntegrityError(`${key} is missing`);
  const hash = createHash("sha256");
  const chunks: Uint8Array[] = [];
  let n = 0;
  let kept = 0;
  const reader = got.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      n += value.byteLength;
      if (n > file.size) throw new SkillIntegrityError(`${key} is larger than its manifest says`);
      hash.update(value);
      if (kept < keepBytes) {
        const part =
          kept + value.byteLength > keepBytes ? value.subarray(0, keepBytes - kept) : value;
        chunks.push(part);
        kept += part.byteLength;
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  if (n !== file.size || hash.digest("hex") !== file.sha256) {
    throw new SkillIntegrityError(`${key} does not match its manifest`);
  }
  return new Uint8Array(Buffer.concat(chunks));
}

/** {@link readSkillFile} for the model: integrity and storage failures become tool errors. */
async function readVerified(
  store: ObjectStore,
  key: string,
  file: SkillManifest["files"][number],
  skill: string,
  signal: AbortSignal,
): Promise<Uint8Array> {
  try {
    return await readSkillFile(store, key, file, { signal });
  } catch (e) {
    if (e instanceof SkillIntegrityError) throw new ToolError(integrityText(skill));
    throw storageError(e);
  }
}

/** 本次加载的技能版本。 */
interface LoadedVersion {
  entry: CatalogSkill;
  manifest: SkillManifest;
  /** {@link skillDigest} of the manifest's files: names the version's directory and marker. */
  digest: string;
  /** The version's source (the marker's `prefix`); `platform:<prefix>` for a platform version. */
  prefix: string;
  /** The key prefix of the files in {@link LoadedVersion.store}. */
  keyPrefix: string;
  store: ObjectStore;
  /** 已核对过的 SKILL.md 字节（复制时不再读一遍）。 */
  entryBytes: Uint8Array;
}

/**
 * Copies the skill version whole to `<skills root>/<name>@<digest>/` (skipped when its marker matches).
 * Every file is checked against the manifest before it is written; the marker is written last, so
 * a failure midway means the next call starts over.
 */
async function copySkill(s: PreparationSession, v: LoadedVersion): Promise<void> {
  const { name } = v.entry;
  const markerPath = skillMarkerPath(name, v.digest, s.roots.skills);
  const m = await s.p.readFile(markerPath, { maxBytes: MARKER_MAX_BYTES, signal: s.signal });
  const cur = m && !m.truncated ? parseMarker(m.data) : undefined;
  if (cur?.digest === v.digest) return;
  for (const f of v.manifest.files) {
    const data =
      f.path === SKILL_ENTRY_FILE
        ? v.entryBytes
        : await readVerified(v.store, `${v.keyPrefix}${f.path}`, f, name, s.signal);
    await s.p.writeFile(skillSandboxPath(name, v.digest, f.path, s.roots.skills), data, s.signal);
  }
  const entry: MarkerEntry = { digest: v.digest, files: v.manifest.files.map((f) => f.path) };
  await s.p.writeFile(markerPath, new TextEncoder().encode(JSON.stringify(entry)), s.signal);
}

/** 本步可用的工具里是否有沙箱工具（没有时模型用不了复制进去的文件）。 */
const hasSandboxTools = (ctx: BuiltinCallContext): boolean =>
  (ctx.tools ?? []).some(
    (t) =>
      t.source.kind === "builtin" &&
      (SANDBOX_TOOL_NAMES as readonly string[]).includes(t.source.name),
  );

/** 文件清单（最多 {@link MAX_LISTED_FILES} 行）。 */
function fileList(files: SkillManifest["files"]): string {
  const shown = files.slice(0, MAX_LISTED_FILES).map((f) => `- ${f.path} (${f.size} bytes)`);
  if (files.length > shown.length) shown.push(`- … and ${files.length - shown.length} more files`);
  return shown.join("\n");
}

/**
 * 目录条目对应的内容，按条目的 `source`（对象前缀，T15）精确解析：先找该技能前缀相同的已生成版本（技能未删除；
 * 批准时草稿前缀原样成为版本前缀，版本号变了也能找到），再找本对话发起、仍待批准、前缀相同的技能改动（试用草稿：
 * 没有 `skill_versions` 行，新技能连 `skills` 行都没有）。绝不按版本号解析——被拒绝的草稿与之后别人批准的同号版本
 * 内容不同。都没有 → undefined（已移除）。
 *
 * Phase 2 (ruling D2): a `platform:<prefix>` source is a platform skill version: found by its
 * prefix for the platform skill with the entry's id, or the platform skill an org copy with that id
 * links to (ruling B2), while neither is deleted. The returned `object_prefix` keeps the
 * `platform:` form; `skillFileStore` picks the store for it.
 */
export async function findSkillVersion(
  db: KernelSchemaDb,
  ctx: Pick<BuiltinCallContext, "orgId" | "conversationId">,
  entry: Pick<CatalogSkill, "id" | "source">,
): Promise<{ manifest: SkillManifest; object_prefix: string } | undefined> {
  if (entry.source.startsWith(PLATFORM_SOURCE)) return findPlatformVersion(db, ctx.orgId, entry);
  const row = await db
    .selectFrom("skills")
    .innerJoin("skill_versions", "skill_versions.skill_id", "skills.id")
    .select(["skills.deleted_at", "skill_versions.manifest", "skill_versions.object_prefix"])
    .where("skills.id", "=", entry.id)
    .where("skills.org_id", "=", ctx.orgId)
    .where("skill_versions.object_prefix", "=", entry.source)
    .executeTakeFirst();
  if (row) return row.deleted_at === null ? row : undefined;
  const draft = await db
    .selectFrom("skill_change_requests")
    .select(["proposed_version", "object_prefix"])
    .where("org_id", "=", ctx.orgId)
    .where("requested_in_conversation", "=", ctx.conversationId)
    .where("status", "=", "pending")
    .where("kind", "=", "version")
    .where("object_prefix", "=", entry.source)
    .where(sql<string>`proposed_version ->> 'skillId'`, "=", entry.id)
    .executeTakeFirst();
  if (!draft) return undefined;
  return { manifest: draft.proposed_version.manifest, object_prefix: draft.object_prefix };
}

/** {@link findSkillVersion} for a `platform:<prefix>` source. */
async function findPlatformVersion(
  db: KernelSchemaDb,
  orgId: string,
  entry: Pick<CatalogSkill, "id" | "source">,
): Promise<{ manifest: SkillManifest; object_prefix: string } | undefined> {
  const row = await db
    .selectFrom("platform_skill_versions as v")
    .innerJoin("platform_skills as p", "p.id", "v.skill_id")
    .select(["v.manifest"])
    .where("v.object_prefix", "=", entry.source.slice(PLATFORM_SOURCE.length))
    .where("p.deleted_at", "is", null)
    // a platform skill disabled on the deployment is not loaded, even from an older snapshot
    .where("p.disabled", "=", false)
    .where((eb) =>
      eb.or([
        eb("p.id", "=", entry.id),
        eb(
          "p.id",
          "in",
          eb
            .selectFrom("skills")
            .select("platform_skill_id")
            .where("id", "=", entry.id)
            .where("org_id", "=", orgId)
            .where("deleted_at", "is", null)
            .where("platform_skill_id", "is not", null),
        ),
      ]),
    )
    .executeTakeFirst();
  return row && { manifest: row.manifest, object_prefix: entry.source };
}

/** A Claude Code style qualified name `<plugin>:<skill>` (phase B, spec §9.3). */
const QUALIFIED_NAME_RE = /^([a-z0-9][a-z0-9-]{0,63}):(.+)$/;

/**
 * The catalog entry for `name`: the skill with exactly that name; else, for `<plugin>:<skill>`,
 * the skill named `<skill>` whose `plugin` (recorded in the snapshot) is `<plugin>`.
 */
function findEntry(skills: readonly CatalogSkill[], name: string): CatalogSkill | undefined {
  const exact = skills.find((s) => s.name === name);
  if (exact) return exact;
  const m = QUALIFIED_NAME_RE.exec(name);
  if (!m) return undefined;
  return skills.find((s) => s.name === m[2] && s.plugin !== undefined && s.plugin === m[1]);
}

/** The definition of the agent version this run uses; undefined without a run. */
async function runAgent(
  db: KernelSchemaDb,
  ctx: BuiltinCallContext,
): Promise<{ agentId: string; definition: AgentDefinition } | undefined> {
  if (ctx.runId === undefined) return undefined;
  const row = await db
    .selectFrom("runs")
    .innerJoin("conversations", "conversations.id", "runs.conversation_id")
    .innerJoin("agent_versions", (j) =>
      j
        .onRef("agent_versions.agent_id", "=", "conversations.agent_id")
        .onRef("agent_versions.version", "=", "runs.agent_version"),
    )
    .select(["conversations.agent_id", "agent_versions.definition"])
    .where("runs.id", "=", ctx.runId)
    .where("conversations.org_id", "=", ctx.orgId)
    .executeTakeFirst();
  return row
    ? { agentId: agentIdOf(row), definition: normalizeStoredDefinition(row.definition) }
    : undefined;
}

/**
 * Where an invoked skill's effectiveness is checked: the conversation, agent and agent version of
 * the person's invocation. In a sub-agent's run (a fork's child: its task message carries the
 * record the kernel wrote at dispatch) that is the PARENT: its conversation, its agent and the
 * parent run's agent version, so an org-agent child or a trial draft of the parent conversation
 * resolves as the parent did (final review I1). Undefined without a run.
 */
async function invocationScope(
  db: KernelSchemaDb,
  ctx: BuiltinCallContext,
): Promise<{ agentId: string; definition: AgentDefinition; conversationId: string } | undefined> {
  if (ctx.runId === undefined) return undefined;
  const dispatch = await dispatchOfChildRun(db, ctx.runId);
  if (!dispatch) {
    const agent = await runAgent(db, ctx);
    return agent && { ...agent, conversationId: ctx.conversationId };
  }
  const row = await db
    .selectFrom("runs")
    .innerJoin("conversations", "conversations.id", "runs.conversation_id")
    .innerJoin("agent_versions", (j) =>
      j
        .onRef("agent_versions.agent_id", "=", "conversations.agent_id")
        .onRef("agent_versions.version", "=", "runs.agent_version"),
    )
    .select(["conversations.agent_id", "agent_versions.definition"])
    .where("runs.id", "=", dispatch.parentRunId)
    .where("conversations.id", "=", dispatch.parentConversationId)
    .where("conversations.org_id", "=", ctx.orgId)
    .executeTakeFirst();
  return row
    ? {
        agentId: agentIdOf(row),
        definition: normalizeStoredDefinition(row.definition),
        conversationId: dispatch.parentConversationId,
      }
    : undefined;
}

/**
 * Phase D spec §4.4: a name that is not in the snapshot may be a skill a person invoked in this
 * conversation (a manual-only one never is in the catalog). Resolved from the latest
 * `user_message.skill` with that name, then checked against the effective skills of the
 * invocation's scope now ({@link invocationScope}: the parent's for a fork's sub-agent): the same
 * id and name must still be one (deleted, deselected or replaced by another skill of the same
 * name → `removed`). `conversationId` is the scope's (a trial draft is found there). Undefined
 * when nobody invoked it here (A4: the caller says "not in the catalog").
 */
async function invokedEntry(
  db: KernelSchemaDb,
  ctx: BuiltinCallContext,
  name: string,
): Promise<{ entry: CatalogSkill; conversationId: string } | "removed" | undefined> {
  // only the `skill` field: a message's content holds the rendered skill (up to 200k characters)
  // org-filter: ctx.conversationId is the running tool call's conversation in ctx.orgId
  const rows = await db
    .selectFrom("conversation_events")
    .select(["seq", sql<unknown>`payload -> 'skill'`.as("skill")])
    .where("conversation_id", "=", ctx.conversationId)
    .where("type", "=", "user_message")
    .where(sql<boolean>`payload -> 'skill' IS NOT NULL`)
    .orderBy("seq")
    .execute();
  const invoked = latestInvocation(
    rows.map(
      (r) => ({ type: "user_message", seq: Number(r.seq), payload: { skill: r.skill } }) as never,
    ) as ConversationEvent[],
    name,
  );
  if (!invoked) return undefined;
  const scope = await invocationScope(db, ctx);
  if (!scope) return "removed";
  const effective = await resolveSkills(db, {
    orgId: ctx.orgId,
    agentId: scope.agentId,
    agent: scope.definition,
    conversationId: scope.conversationId,
  });
  if (!effective.some((r) => r.skill.id === invoked.id && r.skill.name === invoked.name)) {
    return "removed";
  }
  return {
    entry: {
      id: invoked.id,
      name: invoked.name,
      description: "",
      version: invoked.version,
      source: invoked.source,
      ...(invoked.plugin !== undefined && { plugin: invoked.plugin }),
    },
    conversationId: scope.conversationId,
  };
}

/**
 * Whether the caller's context already holds this version's instructions from an inline
 * invocation (#904): a `user_message` of the caller's log whose `skill` record is this id, source
 * and version in `inline` mode (a person's `/name`, or a template skill at a sub-agent's start),
 * with the same arguments (absent `args` count as the same), that the latest compaction summary
 * does not cover or re-renders as an opening message. `Skill` then copies the files and names
 * their directory without repeating the instructions. Read from the log, so a replay agrees.
 */
// org-filter: conversationId is the running Skill tool call's conversation in its org scope
async function invokedInContext(
  db: KernelSchemaDb,
  conversationId: string,
  entry: CatalogSkill,
  args: string | undefined,
): Promise<boolean> {
  // only the `skill` field: a message's content holds the rendered skill (up to 200k characters)
  const rows = await db
    .selectFrom("conversation_events")
    .select(["seq", sql<unknown>`payload -> 'skill'`.as("skill")])
    .where("conversation_id", "=", conversationId)
    .where("type", "=", "user_message")
    .where(sql<boolean>`payload -> 'skill' IS NOT NULL`)
    .execute();
  const seqs = rows.flatMap((r) => {
    const k = r.skill as {
      id: string;
      source: string;
      version: number;
      mode: string;
      arguments: string;
    };
    const same =
      k.mode === "inline" &&
      k.id === entry.id &&
      k.source === entry.source &&
      k.version === entry.version &&
      (args === undefined || args.trim() === k.arguments);
    return same ? [Number(r.seq)] : [];
  });
  if (seqs.length === 0) return false;
  const summary = await db
    .selectFrom("conversation_events")
    .select(sql<unknown>`payload`.as("payload"))
    .where("conversation_id", "=", conversationId)
    .where("type", "=", "compaction_summary")
    .orderBy("seq", "desc")
    .limit(1)
    .executeTakeFirst();
  if (!summary) return true;
  const { coversUpToSeq, openingSeqs = [] } = summary.payload as {
    coversUpToSeq: number;
    openingSeqs?: number[];
  };
  return seqs.some((seq) => seq > coversUpToSeq || openingSeqs.includes(seq));
}

/** The `Skill` line in place of instructions an inline invocation already gave (#904). */
const invokedInstructionsText = (name: string, dir: string): string =>
  `Its instructions are in the invocation of "${name}" above and are not repeated here; in them, \${CLAUDE_SKILL_DIR} is ${dir}.`;

/**
 * The line before a forked skill's instructions (spec §4.4): run it through `Agent` when this step
 * offers the tool and the skill's type is in the agent's roster, else follow it yourself.
 */
async function forkLine(
  db: KernelSchemaDb,
  ctx: BuiltinCallContext,
  fork: { agent?: string },
  plugin: string | undefined,
): Promise<string> {
  const hasAgent = (ctx.tools ?? []).some(
    (t) => t.source.kind === "builtin" && t.source.name === AGENT_TOOL,
  );
  if (!hasAgent) return FORK_UNAVAILABLE_TEXT;
  const agent = await runAgent(db, ctx);
  if (!agent) return FORK_UNAVAILABLE_TEXT;
  const type = await resolveSkillForkType(db, ctx.orgId, agent.definition, fork.agent, plugin);
  return type.inRoster ? forkAvailableText(type.agentType) : FORK_UNAVAILABLE_TEXT;
}

// ---- project skills (project root spec §4.5) ----

/** Stands in for the skills root while a project skill renders, then becomes its directory. */
const PROJECT_DIR_SENTINEL = "\u0000project-skill-root";
/** A digest of the right shape for the renderer; only inside the sentinel directory. */
export const PROJECT_DIR_DIGEST = "000000000000";

const NO_PROJECT_TEXT = (asked: string): string =>
  `Skill "${clip(asked, 80)}" is a project skill, but this conversation has no project; call Skill with a name from the skills list instead.`;

const projectUnavailableText = (asked: string, message: string): string =>
  `Skill "${clip(asked, 80)}" cannot be loaded: the project is not available this run. ${message} Call Skill only with names from the skills list, or do the task without the project's skills.`;

const notInProject = (asked: string, project: string, names: readonly string[]): string => {
  const shown = names.slice(0, MAX_LISTED_NAMES);
  const more = names.length > shown.length ? ", …" : "";
  return `Skill "${clip(asked, 80)}" is not one of the skills of the project "${project}"; call Skill with one of the project's skills (${shown.length === 0 ? "it lists none" : `${shown.join(", ")}${more}`}).`;
};

const projectBadPathText = (asked: string, path: string, why: string): string =>
  `Skill "${asked}" cannot be loaded: the project's recorded root makes its SKILL.md path ${clip(path, 300)}, which is not a clean absolute path (${why}), so nothing was read. Ask the user to check the project's location on the device, or do the task without the skill.`;

const projectFileGoneText = (asked: string, path: string): string =>
  `Skill "${asked}" cannot be loaded: ${path} is no longer on the device. Check the project's .agents/skills directory with Glob or Read, or do the task without the skill.`;

const projectReadFailedText = (asked: string, path: string, why: string): string =>
  `Skill "${asked}" cannot be loaded: reading ${path} on the device failed (${clip(why, 300)}). Retry once; if it fails again, do the task without the skill.`;

const projectParseText = (asked: string, path: string, why: string): string =>
  `Skill "${asked}" cannot be loaded: ${path} is not a valid SKILL.md (${clip(why, 300)}). Ask the user to fix it, or do the task without the skill.`;

/** Why a project skill's SKILL.md could not be used (each caller phrases it for its reader). */
export type ProjectSkillProblem =
  /** The path built from the recorded root fails the shape checks (`why`: which). */
  | { kind: "bad_path"; path: string; why: string }
  | { kind: "gone"; path: string }
  | { kind: "read_failed"; path: string; why: string }
  | { kind: "invalid"; path: string; why: string };

/** {@link readProjectSkill}'s refusal: the problem, for the model's or the person's text. */
export class ProjectSkillReadError extends Error {
  constructor(readonly problem: ProjectSkillProblem) {
    super(`project skill ${problem.kind}: ${problem.path}`);
  }
}

/** A project skill's SKILL.md as read on the device. */
export interface ProjectSkillFile {
  /** The skill's directory on the device (`${CLAUDE_SKILL_DIR}`). */
  dir: string;
  /** Its SKILL.md. */
  path: string;
  /** The body after the frontmatter, trimmed. */
  body: string;
  invocation: ReturnType<typeof skillInvocation>;
  /** The file was cut at {@link SKILL_MD_MAX_BYTES}. */
  truncated: boolean;
}

/**
 * Reads `<root>/.agents/skills/<name>/SKILL.md` in `s` (its path shape checked as `Read` checks
 * one, `validateSandboxPathShape`) and parses it; its name must be its directory's. A problem with
 * the file or its path throws {@link ProjectSkillReadError}; the sandbox's own failures (offline,
 * lost files, a read outside the scope the device admits, ...) and an abort are rethrown as they
 * are.
 */
export async function readProjectSkill(
  s: SandboxSession,
  root: string,
  bare: string,
  signal: AbortSignal = s.signal,
): Promise<ProjectSkillFile> {
  const dir = `${root}/${PROJECT_SKILLS_DIR}/${bare}`;
  const path = `${dir}/${SKILL_ENTRY_FILE}`;
  // only a path whose shape fails (from the recorded root) is refused here; what the device may
  // read is the provider's rule, refused by the read itself
  const shape = validateSandboxPathShape(path);
  if (shape.length > 0) {
    throw new ProjectSkillReadError({ kind: "bad_path", path, why: shape.join("; ") });
  }
  let read: Awaited<ReturnType<SandboxSession["p"]["readFile"]>>;
  try {
    read = await s.p.readFile(s.h, path, { maxBytes: SKILL_MD_MAX_BYTES, signal: s.signal });
  } catch (e) {
    if (mapSandboxError(e, undefined) !== e || signal.aborted || s.signal.aborted) throw e;
    throw new ProjectSkillReadError({
      kind: "read_failed",
      path,
      why: e instanceof Error ? e.message : String(e),
    });
  }
  if (read === null) throw new ProjectSkillReadError({ kind: "gone", path });
  let parsed: ReturnType<typeof parseSkillMd>;
  try {
    parsed = parseSkillMd(new TextDecoder("utf-8", { fatal: true }).decode(read.data), {
      invocationKeys: false,
    });
  } catch {
    throw new ProjectSkillReadError({ kind: "invalid", path, why: "it is not UTF-8 text" });
  }
  if ("errors" in parsed) {
    throw new ProjectSkillReadError({ kind: "invalid", path, why: parsed.errors.join("; ") });
  }
  if (parsed.name !== bare) {
    throw new ProjectSkillReadError({
      kind: "invalid",
      path,
      why: `its name "${clip(parsed.name, 80)}" is not its directory's`,
    });
  }
  return {
    dir,
    path,
    body: parsed.body.trim(),
    invocation: skillInvocation(parsed.frontmatter),
    truncated: read.truncated,
  };
}

/** The model's text for a {@link ProjectSkillProblem} of `Skill`. */
function projectProblemText(asked: string, p: ProjectSkillProblem): string {
  switch (p.kind) {
    case "bad_path":
      return projectBadPathText(asked, p.path, p.why);
    case "gone":
      return projectFileGoneText(asked, p.path);
    case "read_failed":
      return projectReadFailedText(asked, p.path, p.why);
    case "invalid":
      return projectParseText(asked, p.path, p.why);
  }
}

/**
 * `Skill` for `project:<name>`: resolved from the latest `project_root` of the calling
 * conversation (a sub-agent's is the copy of its root's its run start recorded), then
 * `<root>/.agents/skills/<name>/SKILL.md` is read through the conversation's device
 * ({@link readProjectSkill}) and its body rendered (args, `${CLAUDE_SKILL_DIR}` = the skill's
 * directory on the device). Nothing is copied: the skill's other files are already in the project.
 * The result is an ordinary tool result in the log, so a replay renders it as recorded and never
 * reads the device.
 */
async function loadProjectSkill(
  deps: SkillLoadDeps,
  ctx: BuiltinCallContext,
  asked: string,
  bare: string,
  args: string | undefined,
): Promise<BuiltinResult> {
  // the caller's own log: a sub-agent's run start copied its root's snapshot there, so what the
  // child was shown is what it can load (the working root still follows the root conversation)
  const latest = await deps.eventLog.latestOfType(ctx.conversationId, "project_root");
  if (latest?.type !== "project_root") throw new ToolError(NO_PROJECT_TEXT(asked));
  const project = latest.payload;
  if (project.unavailable !== undefined) {
    throw new ToolError(projectUnavailableText(asked, project.unavailable.message));
  }
  const skills = callableProjectSkills(project);
  if (!skills.some((s) => s.name === bare)) {
    throw new ToolError(
      notInProject(
        asked,
        project.project,
        skills.map((s) => projectSkillName(s.name)),
      ),
    );
  }
  const reviewed = await ctx.reviewSkillDevice?.(ctx.signal);
  const r = await inToolSandbox(deps, { ...ctx, ...reviewed }, async (s) => {
    try {
      return await readProjectSkill(s, project.root, bare, ctx.signal);
    } catch (e) {
      if (e instanceof ProjectSkillReadError) {
        throw new ToolError(projectProblemText(asked, e.problem));
      }
      throw e;
    }
  });
  const file = r.value;
  let instructions: string;
  try {
    instructions = renderSkillBody(
      file.body,
      file.invocation,
      args ?? "",
      bare,
      PROJECT_DIR_DIGEST,
      PROJECT_DIR_SENTINEL,
    ).replaceAll(skillSandboxDir(bare, PROJECT_DIR_DIGEST, PROJECT_DIR_SENTINEL), file.dir);
  } catch (e) {
    if (!(e instanceof RangeError)) throw e;
    throw new ToolError(
      `Skill "${asked}" cannot be rendered: ${e.message}; check the args against the skill's placeholders and retry with shorter args.`,
    );
  }
  const text = [
    `Loaded project skill "${asked}" from ${file.path}${file.truncated ? " (cut at 1 MiB)" : ""}.`,
    `Its other files, if any, are in ${file.dir}/ on the device; use them there.`,
    `<skill name="${asked}">\n${instructions}\n</skill>`,
  ].join("\n\n");
  return {
    content: [{ type: "text", text: withNotices(r.notices, text) }],
    display: display(`加载项目技能 ${asked}`, `Loaded project skill ${asked}`),
  };
}

/** Why a skill's files cannot reach the device, per {@link DeviceUnusableReason}. */
const SKILL_NO_DEVICE_CAUSE: Record<DeviceUnusableReason, string> = {
  "provider-off":
    "This conversation's device runs on a device provider that is off in this organization or not installed",
  "provider-paused": "The platform has paused new devices",
  "no-device":
    "This conversation has no device (its owner has no default device and the organization has no default device provider)",
  none: "No device provider is on in this organization",
};

/** 内置工具 `Skill`（见文件头）。 */
export function skillLoadTool(deps: SkillLoadDeps): BuiltinTool {
  return {
    spec: SPEC,
    defaultPolicy: "allow",
    // 可能要创建 / 恢复沙箱并复制文件：与沙箱工具同一时限
    timeoutMs: () => sandboxBaseTimeoutMs(deps.config.get()),
    async run(input, ctx: BuiltinCallContext) {
      const { skill: asked, args } = input as { skill: string; args?: string };
      // project root spec §4.5: the prefix is the project's, never a plugin's qualified name
      const bare = projectSkillOf(asked);
      if (bare !== undefined) return loadProjectSkill(deps, ctx, asked, bare, args);
      const snap = await deps.eventLog.latestOfType(ctx.conversationId, "skills_catalog");
      const skills = snap?.payload.skills ?? [];
      let entry = findEntry(skills, asked);
      // a trial draft is looked up in the conversation where the skill resolved
      let draftConversation = ctx.conversationId;
      if (!entry) {
        // phase D: a skill a person invoked here (manual-only skills are never in the catalog)
        const invoked = await invokedEntry(deps.db, ctx, asked);
        if (invoked === "removed") throw new ToolError(removedText(asked));
        if (invoked) {
          entry = invoked.entry;
          draftConversation = invoked.conversationId;
        }
      }
      if (!entry && skills.length === 0) throw new ToolError(NO_SKILLS_TEXT);
      if (!entry) throw new ToolError(notInCatalog(asked, skills));
      const name = entry.name;

      const row = await findSkillVersion(
        deps.db,
        { orgId: ctx.orgId, conversationId: draftConversation },
        entry,
      );
      if (!row) throw new ToolError(removedText(name));
      const manifest = row.manifest;
      // the marker records the source (`platform:` included); keys use the store's own prefix
      const prefix = row.object_prefix;
      const { store, prefix: keyPrefix } = skillFileStore(deps.storage, ctx.orgId, prefix);

      const md = manifest.files.find((f) => f.path === SKILL_ENTRY_FILE);
      if (!md) throw new ToolError(integrityText(name));
      const mdBytes = await readVerified(store, `${keyPrefix}${md.path}`, md, name, ctx.signal);
      const digest = skillDigest(manifest.files);
      const v: LoadedVersion = {
        entry,
        manifest,
        digest,
        prefix,
        keyPrefix,
        store,
        entryBytes: mdBytes,
      };
      let parsed: ReturnType<typeof parseSkillMd>;
      try {
        parsed = parseSkillMd(new TextDecoder("utf-8", { fatal: true }).decode(mdBytes), {
          invocationKeys: false,
        });
      } catch {
        throw new ToolError(integrityText(name));
      }
      if ("errors" in parsed) throw new ToolError(integrityText(name));

      // the skills root of the instance the files were copied to (the default without a copy)
      let skillsRoot = SKILLS_SANDBOX_ROOT;
      const others = manifest.files.filter((f) => f.path !== SKILL_ENTRY_FILE);
      let notices: string[] = [];
      let filesText: string;
      const unusable =
        others.length === 0
          ? null
          : await sandboxUnusableReason(deps, ctx.orgId, sandboxConversationOf(ctx));
      if (others.length === 0) {
        filesText = "This skill has no files besides its instructions.";
      } else if (unusable !== null) {
        filesText =
          `Skill files (for reference):\n${fileList(manifest.files)}\n` +
          SKILL_NO_DEVICE_CAUSE[unusable] +
          ", so the skill's scripts and other files are not available; follow the instructions without running them.";
      } else if (!hasSandboxTools(ctx)) {
        // 模型跑不了脚本：不为它创建沙箱、不复制
        filesText =
          `Skill files (for reference):\n${fileList(manifest.files)}\n` +
          "This agent has no sandbox tools, so the skill's scripts and other files cannot be run; " +
          "follow the instructions in the body without them.";
      } else {
        // the skill's marker is read, compared and written: one holder at a time per skill
        const reviewed = await ctx.reviewSkillDevice?.(ctx.signal);
        const r = await inSandboxPreparation(
          deps,
          { ...ctx, ...reviewed },
          "skills",
          // directories only: a device pins each write root as a directory, so the marker's
          // own path (a file once written) is granted through the marker directory
          (roots) => [skillSandboxDir(name, digest, roots.skills), skillsMarkerDir(roots.skills)],
          (s) =>
            withPathLease(
              deps,
              s,
              skillMarkerPath(name, digest, s.roots.skills),
              s.signal,
              (signal) => copySkill({ ...s, signal }, v).then(() => s.roots),
            ),
        );
        notices = r.notices;
        skillsRoot = r.value.skills;
        const dir = `${skillSandboxDir(name, digest, skillsRoot)}/`;
        filesText =
          `Skill files (copied to ${dir} in the sandbox, read-only):\n${fileList(manifest.files)}\n` +
          `Run scripts with an interpreter, e.g. \`sh ${dir}<script>.sh\`, \`python3 ${dir}<script>.py\` ` +
          "or `node`; the files are not executable, so `./script` does not work. Write outputs under " +
          `${r.value.workspace}, not ${skillsRoot}.`;
      }
      const invocation = invocationOf(manifest);
      const fork = invocation.fork;
      if (await invokedInContext(deps.db, ctx.conversationId, entry, args)) {
        const text = [
          `Loaded skill "${name}" (version ${entry.version}).`,
          filesText,
          invokedInstructionsText(name, skillSandboxDir(name, digest, skillsRoot)),
        ].join("\n\n");
        return {
          content: [{ type: "text", text: withNotices(notices, text) }],
          display: display(
            `加载技能 ${name}（版本 ${entry.version}）`,
            `Loaded skill ${name} (version ${entry.version})`,
          ),
        };
      }
      let instructions: string;
      try {
        instructions = renderSkillBody(
          parsed.body.trim(),
          invocation,
          args ?? "",
          name,
          digest,
          skillsRoot,
        );
      } catch (e) {
        if (!(e instanceof RangeError)) throw e;
        throw new ToolError(
          `Skill "${name}" cannot be rendered: ${e.message}; check the args against the skill's placeholders and retry with shorter args.`,
        );
      }
      const text = [
        ...(fork ? [await forkLine(deps.db, ctx, fork, entry.plugin)] : []),
        `Loaded skill "${name}" (version ${entry.version}).`,
        filesText,
        `<skill name="${name}" version="${entry.version}">\n${instructions}\n</skill>`,
      ].join("\n\n");
      return {
        content: [{ type: "text", text: withNotices(notices, text) }],
        display: display(
          `加载技能 ${name}（版本 ${entry.version}）`,
          `Loaded skill ${name} (version ${entry.version})`,
        ),
      };
    },
  };
}
