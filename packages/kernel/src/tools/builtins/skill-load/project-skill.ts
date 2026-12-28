import {
  parseSkillMd,
  renderSkillBody,
  SKILL_ENTRY_FILE,
  skillInvocation,
  skillSandboxDir,
  ToolError,
  validateSandboxPathShape,
} from "@capybara-hq/plugin-sdk";
import { callableProjectSkills, projectSkillName } from "../../../runtime/context/project-root.js";
import { PROJECT_SKILLS_DIR, SKILL_MD_MAX_BYTES } from "../../../runtime/project/knowledge.js";
import type { BuiltinCallContext, BuiltinResult } from "../../registry.js";
import {
  clip,
  display,
  inToolSandbox,
  mapSandboxError,
  type SandboxSession,
  withNotices,
} from "../sandbox/common.js";
import type { SkillLoadDeps } from "./types.js";

/** Maximum number of skill names listed in a "not in project" error. */
const MAX_LISTED_NAMES = 50;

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
export async function loadProjectSkill(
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
