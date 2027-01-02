import {
  parseSkillMd,
  renderSkillBody,
  SKILL_ENTRY_FILE,
  SKILL_INVOCATION_LIMITS,
  SKILLS_SANDBOX_ROOT,
  skillDigest,
  skillSandboxDir,
  ToolError,
  type ToolSpec,
} from "@capybara-hq/plugin-sdk";
import type { DeviceUnusableReason } from "../../devices/conversation-devices.js";
import { COMPUTER_UNAVAILABLE } from "../../devices/conversation-policy.js";
import { projectSkillOf } from "../../runtime/context/project-root.js";
import type { CatalogSkill } from "../../runtime/context/skills.js";
import { invocationOf } from "../../skills/catalog.js";
import { skillFileStore } from "../../skills/usable.js";
import type { BuiltinCallContext, BuiltinTool } from "../registry.js";
import {
  clip,
  display,
  inSandboxPreparation,
  sandboxBaseTimeoutMs,
  sandboxConversationOf,
  sandboxUnusableReason,
  withNotices,
  withPathLease,
} from "./sandbox/common.js";
import {
  findEntry,
  findSkillVersion,
  forkLine,
  invokedEntry,
  invokedInContext,
  invokedInstructionsText,
} from "./skill-load/catalog.js";
import {
  loadProjectSkill,
  PROJECT_DIR_DIGEST,
  type ProjectSkillFile,
  type ProjectSkillProblem,
  ProjectSkillReadError,
  readProjectSkill,
} from "./skill-load/project-skill.js";
import {
  copySkill,
  fileList,
  hasSandboxTools,
  integrityText,
  readSkillFile,
  readVerified,
  SKILLS_MARKER_DIR,
  SkillIntegrityError,
  skillMarkerPath,
  skillsMarkerDir,
} from "./skill-load/storage.js";
import type { LoadedVersion, SkillLoadDeps } from "./skill-load/types.js";

/**
 * Builtin tool `Skill` (M5 T14, ruling M17): resolves the name against the latest skills catalog
 * snapshot in the log to an id and version, and returns that version's SKILL.md body and file list
 * (the result names the version). A skill with other files is copied whole into the conversation's
 * device at `<skills root>/<name>@<digest>/` (the instance's skills root, `/skills` by default; the
 * provider writes as root, commands read only; the digest is {@link skillDigest} of the version's
 * file manifest, so versions of one skill coexist in the shared file system). Without a sandbox
 * provider only the body is given, with a note that scripts are unavailable.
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

export {
  findSkillVersion,
  PROJECT_DIR_DIGEST,
  type ProjectSkillFile,
  type ProjectSkillProblem,
  ProjectSkillReadError,
  readProjectSkill,
  readSkillFile,
  SKILLS_MARKER_DIR,
  SkillIntegrityError,
  type SkillLoadDeps,
  skillMarkerPath,
  skillsMarkerDir,
};

/** Maximum number of skill names listed in a "not in catalog" error. */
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

// Model-visible messages (English)

const NO_SKILLS_TEXT =
  "No skills are available in this conversation; do the task without a skill, or ask the user to add one to this agent.";

const notInCatalog = (name: string, skills: readonly CatalogSkill[]): string => {
  const names = skills.slice(0, MAX_LISTED_NAMES).map((s) => s.name);
  const more = skills.length > names.length ? ", …" : "";
  return `Skill "${clip(name, 80)}" is not in the skills catalog for this conversation; call Skill with one of the listed names: ${names.join(", ")}${more}.`;
};

const removedText = (name: string): string =>
  `Skill "${name}" was removed after the skills list was shown and can no longer be loaded; do the task without it, or ask the user to restore it.`;

/** Why a skill's files cannot reach the device, per {@link DeviceUnusableReason}. */
const SKILL_NO_DEVICE_CAUSE: Record<DeviceUnusableReason, string> = {
  ...COMPUTER_UNAVAILABLE,
  "provider-off":
    "This conversation's device runs on a device provider that is off in this organization or not installed",
  "provider-paused": "The platform has paused new devices",
  "no-device":
    "This conversation has no device (its owner has no default device and the organization has no default device provider)",
  none: "No device provider is on in this organization",
};

async function prepareSkillFiles(
  deps: SkillLoadDeps,
  ctx: BuiltinCallContext,
  v: LoadedVersion,
): Promise<{ skillsRoot: string; notices: string[]; filesText: string }> {
  const { name } = v.entry;
  const others = v.manifest.files.filter((f) => f.path !== SKILL_ENTRY_FILE);
  if (others.length === 0) {
    return {
      skillsRoot: SKILLS_SANDBOX_ROOT,
      notices: [],
      filesText: "This skill has no files besides its instructions.",
    };
  }
  const unusable = await sandboxUnusableReason(deps, ctx.orgId, sandboxConversationOf(ctx));
  if (unusable !== null) {
    return {
      skillsRoot: SKILLS_SANDBOX_ROOT,
      notices: [],
      filesText:
        `Skill files (for reference):\n${fileList(v.manifest.files)}\n` +
        SKILL_NO_DEVICE_CAUSE[unusable].replace(/\.$/, "") +
        ", so the skill's scripts and other files are not available; follow the instructions without running them.",
    };
  }
  if (!hasSandboxTools(ctx)) {
    // The model cannot run scripts: do not create a sandbox or copy files.
    return {
      skillsRoot: SKILLS_SANDBOX_ROOT,
      notices: [],
      filesText:
        `Skill files (for reference):\n${fileList(v.manifest.files)}\n` +
        "This agent has no sandbox tools, so the skill's scripts and other files cannot be run; " +
        "follow the instructions in the body without them.",
    };
  }
  // the skill's marker is read, compared and written: one holder at a time per skill
  const reviewed = await ctx.reviewSkillDevice?.(ctx.signal);
  const r = await inSandboxPreparation(
    deps,
    { ...ctx, ...reviewed },
    "skills",
    // directories only: a device pins each write root as a directory, so the marker's
    // own path (a file once written) is granted through the marker directory
    (roots) => [skillSandboxDir(name, v.digest, roots.skills), skillsMarkerDir(roots.skills)],
    (s) =>
      withPathLease(deps, s, skillMarkerPath(name, v.digest, s.roots.skills), s.signal, (signal) =>
        copySkill({ ...s, signal }, v).then(() => s.roots),
      ),
  );
  const skillsRoot = r.value.skills;
  const dir = `${skillSandboxDir(name, v.digest, skillsRoot)}/`;
  const filesText =
    `Skill files (copied to ${dir} in the sandbox, read-only):\n${fileList(v.manifest.files)}\n` +
    `Run scripts with an interpreter, e.g. \`sh ${dir}<script>.sh\`, \`python3 ${dir}<script>.py\` ` +
    "or `node`; the files are not executable, so `./script` does not work. Write outputs under " +
    `${r.value.workspace}, not ${skillsRoot}.`;
  return { skillsRoot, notices: r.notices, filesText };
}

/** Builtin tool `Skill` (see file header). */
export function skillLoadTool(deps: SkillLoadDeps): BuiltinTool {
  return {
    spec: SPEC,
    defaultPolicy: "allow",
    // May need to create or resume a sandbox and copy files: use the same timeout as sandbox tools.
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

      const { skillsRoot, notices, filesText } = await prepareSkillFiles(deps, ctx, v);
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
