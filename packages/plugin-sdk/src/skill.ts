/**
 * Pure parsing and validation functions for skills (Agent Skills format): used when the kernel
 * uploads a skill package and when an agent proposes a skill change.
 *
 * Format sources (verified 2026-10-21):
 * - Agent Skills specification https://agentskills.io/specification : `name` is required, 1–64
 *   characters, only lowercase letters, digits and
 *   hyphens, must not start or end with a hyphen, no consecutive hyphens, and must match its
 * directory name; `description` is required, 1–1024 characters;
 *   optional `license`, `compatibility` (1–500 characters), `metadata`, `allowed-tools`.
 * - Anthropic docs https://platform.claude.com/docs/en/agents-and-tools/agent-skills/overview :
 *   `name` and `description` must not contain XML tags (there are also reserved words "anthropic" /
 * "claude", which are Anthropic's own platform rules and
 *   are not adopted here).
 *
 * Choices: the description goes into the model's system prompt, so XML tags are refused as Anthropic
 * does (no forged prompt structure). Keys outside the specification are allowed and ignored, so
 * existing packages upload unchanged, except Claude Code's invocation keys
 * (`disable-model-invocation`, `user-invocable`, `context`, `agent`, `argument-hint`, `arguments`),
 * whose types are checked because the kernel uses them (`skillInvocation`, phase D). Matching the
 * directory name is not enforced: an uploaded zip's outer directory often has another name (GitHub's
 * `repo-main/`); the skill's name is always the frontmatter `name`, and its sandbox directory is
 * `/skills/<name>@<digest>/` ({@link skillSandboxDir}, {@link skillDigest}).
 */
import { createHash } from "node:crypto";
import { validateSandboxPath } from "./device-provider.js";
import { readFrontmatter } from "./frontmatter.js";
import { hasControlChars } from "./model.js";
import { argumentHintText, SKILL_ARGUMENT_NAME_RE } from "./skill-keys.js";

/** Limits of a skill package. */
export const SKILL_LIMITS = {
  nameMaxChars: 64,
  descriptionMaxChars: 1024,
  compatibilityMaxChars: 500,
  /** Upper bound of a single file after extraction (bytes). */
  fileBytes: 10 * 1024 * 1024,
  /** Upper bound of the total of all files after extraction (bytes). */
  totalBytes: 50 * 1024 * 1024,
  /** Upper bound on the number of files. */
  maxFiles: 1000,
  /** Upper bound on the length of a relative path inside the package (characters). */
  pathMaxChars: 512,
  /**
   * Upper bound on the length of the frontmatter (between the two `---` lines) in characters; above
   * it no YAML parsing is done.
   */
  frontmatterMaxChars: 64 * 1024,
} as const;

/** Limits of the invocation keys of a SKILL.md (see `SkillInvocation`). */
export const SKILL_INVOCATION_LIMITS = {
  /** `argument-hint`, in characters. */
  argumentHintMaxChars: 200,
  /** Names in `arguments`. */
  argumentNames: 20,
  /** The argument string of one invocation, in characters (after trimming). */
  argumentsMaxChars: 10_000,
  /**
   * The rendered body of one invocation (substitutions and the `ARGUMENTS:` line), in UTF-16 code
   * units: placeholders copy the arguments again for every occurrence, so this bounds the output.
   */
  renderedMaxChars: 200_000,
} as const;

/** The skill entry file (package root, case-sensitive). */
export const SKILL_ENTRY_FILE = "SKILL.md";

/**
 * The sandbox root for skills: each skill version is copied (read-only to commands) to
 * `/skills/<name>@<digest>/` ({@link skillSandboxDir}).
 */
export const SKILLS_SANDBOX_ROOT = "/skills";

const NAME_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const XML_TAG_RE = /<\/?[A-Za-z][^<>]*>/;
const DRIVE_RE = /^[A-Za-z]:/;

/** Whether it is a valid skill name (see the specification at the top of the file). */
export function isSkillName(s: unknown): s is string {
  return typeof s === "string" && s.length <= SKILL_LIMITS.nameMaxChars && NAME_RE.test(s);
}

/**
 * The digest of a skill version's file manifest: the first 12 hex digits of the sha256 of its
 * files sorted by path (JavaScript string order), one `${path} ${size} ${sha256}\n` line each. Two
 * versions with the same files get the same digest, so their sandbox directories coincide; any
 * other change gives a different directory, so two versions of one skill never overwrite each
 * other in a shared file system.
 */
export function skillDigest(files: { path: string; size: number; sha256: string }[]): string {
  const lines = [...files]
    .sort((a, b) => {
      if (a.path < b.path) return -1;
      return a.path > b.path ? 1 : 0;
    })
    .map((f) => `${f.path} ${f.size} ${f.sha256}\n`)
    .join("");
  return createHash("sha256").update(lines).digest("hex").slice(0, 12);
}

/**
 * A skill version's directory in the sandbox: `<root>/<name>@<digest>` ({@link skillDigest});
 * `root` is the instance's skills root (`SandboxRoots.skills`, default `/skills`).
 */
export function skillSandboxDir(name: string, digest: string, root = SKILLS_SANDBOX_ROOT): string {
  return `${root}/${name}@${digest}`;
}

/** A skill file's path in the sandbox: `<root>/<name>@<digest>/<path>` ({@link skillSandboxDir}). */
export function skillSandboxPath(
  name: string,
  digest: string,
  path: string,
  root = SKILLS_SANDBOX_ROOT,
): string {
  return `${skillSandboxDir(name, digest, root)}/${path}`;
}

/** The result of a successful {@link parseSkillMd}. */
export interface ParsedSkillMd {
  name: string;
  /** Trimmed of leading and trailing whitespace. */
  description: string;
  /** The Markdown body after the frontmatter. */
  body: string;
  /**
   * The parsed YAML frontmatter mapping: every key, values unchanged (e.g. Claude Code's
   * `disable-model-invocation`, `context`, `allowed-tools`), for readers that translate them.
   */
  frontmatter: Readonly<Record<string, unknown>>;
}

/** Options of {@link parseSkillMd}. */
export interface ParseSkillMdOptions {
  /**
   * false: do not check the types of the invocation keys (`disable-model-invocation`, `context`,
   * ...). For readers of a SKILL.md stored before those checks existed, which must keep loading;
   * `skillInvocation` ignores values of the wrong type. Default true.
   */
  invocationKeys?: boolean;
}

const chars = (s: string) => [...s].length;

/**
 * Parses SKILL.md: it starts with YAML frontmatter wrapped in `---` lines, followed by the body.
 * Tolerates BOM and CRLF (CRLF in the body becomes LF).
 * Returns name / description / body, or all problems (in English, directly showable to a model or
 * an admin).
 */
export function parseSkillMd(
  text: string,
  options: ParseSkillMdOptions = {},
): ParsedSkillMd | { errors: string[] } {
  const read = readFrontmatter(text, "SKILL.md", SKILL_LIMITS.frontmatterMaxChars);
  if ("errors" in read) return read;
  const { frontmatter: fm, body } = read;
  const errors: string[] = [];

  const name = fm.name;
  if (name === undefined || name === null) errors.push("name is required");
  else if (typeof name !== "string") errors.push("name must be a string");
  else if (!isSkillName(name)) {
    errors.push(
      "name must be 1-64 lowercase letters, digits and single hyphens, not starting or ending with a hyphen",
    );
  }

  const rawDesc = fm.description;
  let description = "";
  if (rawDesc === undefined || rawDesc === null) errors.push("description is required");
  else if (typeof rawDesc !== "string") errors.push("description must be a string");
  else {
    description = rawDesc.trim();
    if (description === "") errors.push("description must not be empty");
    else if (chars(description) > SKILL_LIMITS.descriptionMaxChars) {
      errors.push(`description must be at most ${SKILL_LIMITS.descriptionMaxChars} characters`);
    } else if (XML_TAG_RE.test(description)) {
      errors.push("description must not contain XML tags");
    }
  }

  const compat = fm.compatibility;
  if (
    compat !== undefined &&
    (typeof compat !== "string" ||
      compat.length === 0 ||
      chars(compat) > SKILL_LIMITS.compatibilityMaxChars)
  ) {
    errors.push(
      `compatibility must be a string of 1-${SKILL_LIMITS.compatibilityMaxChars} characters`,
    );
  }

  if (options.invocationKeys !== false) errors.push(...invocationKeyErrors(fm));

  if (errors.length > 0) return { errors };
  return { name: name as string, description, body, frontmatter: fm };
}

const AGENT_MAX_CHARS = 130;

/** The type errors of the invocation keys (`disable-model-invocation`, `context`, ...). */
function invocationKeyErrors(fm: Readonly<Record<string, unknown>>): string[] {
  const errors: string[] = [];
  const dmi = fm["disable-model-invocation"];
  if (dmi !== undefined && typeof dmi !== "boolean") {
    errors.push("disable-model-invocation must be a boolean");
  }
  const ui = fm["user-invocable"];
  if (ui !== undefined && typeof ui !== "boolean") errors.push("user-invocable must be a boolean");
  if (fm.context !== undefined && fm.context !== "fork") errors.push('context must be "fork"');
  const agent = fm.agent;
  if (
    agent !== undefined &&
    (typeof agent !== "string" || agent === "" || chars(agent) > AGENT_MAX_CHARS)
  ) {
    errors.push(`agent must be a string of 1-${AGENT_MAX_CHARS} characters`);
  }
  const hint = fm["argument-hint"];
  if (hint !== undefined) {
    const text = argumentHintText(hint);
    if (text === undefined || chars(text) > SKILL_INVOCATION_LIMITS.argumentHintMaxChars) {
      errors.push(
        `argument-hint must be a string of at most ${SKILL_INVOCATION_LIMITS.argumentHintMaxChars} characters`,
      );
    }
  }
  const names = fm.arguments;
  if (
    names !== undefined &&
    (!Array.isArray(names) ||
      names.length > SKILL_INVOCATION_LIMITS.argumentNames ||
      !names.every((n) => typeof n === "string" && SKILL_ARGUMENT_NAME_RE.test(n)))
  ) {
    errors.push(
      `arguments must be a list of at most ${SKILL_INVOCATION_LIMITS.argumentNames} names`,
    );
  }
  if (dmi === true && ui === false) {
    errors.push(
      "a skill with disable-model-invocation: true and user-invocable: false cannot be used",
    );
  }
  return errors;
}

/** A path for humans to read: JSON-escaped when it contains control characters. */
const show = (p: string) => (hasControlChars(p) || p === "" ? JSON.stringify(p) : p);

/** The problem of a single relative path (the first one), null when valid. */
function pathProblem(p: unknown): string | null {
  if (typeof p !== "string" || p === "") return "path must be a non-empty string";
  if (chars(p) > SKILL_LIMITS.pathMaxChars) {
    return `path must be at most ${SKILL_LIMITS.pathMaxChars} characters`;
  }
  if (hasControlChars(p)) return "path must not contain control characters";
  if (p.includes("\\")) return "path must not contain backslashes";
  if (p.startsWith("/")) return "path must be relative";
  if (DRIVE_RE.test(p)) return "path must not start with a drive letter";
  if (p.endsWith("/")) return "path must name a file, not a directory";
  for (const seg of p.split("/")) {
    if (seg === "") return "path must not contain empty segments";
    if (seg === "." || seg === "..") return "path must not contain '.' or '..' segments";
  }
  // Then check again against the sandbox path rules (percent-encoded `..` etc.)
  const errs = validateSandboxPath(skillSandboxPath("skill", "000000000000", p));
  return errs[0] ?? null;
}

/**
 * Validates a skill package's file list (paths relative to the package root, files only, no
 * directory entries):
 * the root must have `SKILL.md`; single file ≤ {@link SKILL_LIMITS.fileBytes}; total ≤ {@link
 * SKILL_LIMITS.totalBytes};
 * file count ≤ {@link SKILL_LIMITS.maxFiles}; paths must not escape (absolute paths, `..`,
 * backslashes, drive letters, control characters), must not repeat
 * (differing only in case also counts as repeating: they would overwrite each other on
 * case-insensitive file systems), and a file must not share a name with a directory. Returns the
 * list of problems; an empty array means valid.
 */
export function validateSkillPackage(files: { path: string; size: number }[]): string[] {
  if (files.length > SKILL_LIMITS.maxFiles) {
    return [`package has more than ${SKILL_LIMITS.maxFiles} files`];
  }
  const errors: string[] = [];
  if (!files.some((f) => f.path === SKILL_ENTRY_FILE)) {
    errors.push(`${SKILL_ENTRY_FILE} is required at the root`);
  }
  const exact = new Set<string>();
  const folded = new Set<string>();
  const fileKeys = new Set<string>();
  const dirKeys = new Set<string>();
  let total = 0;
  for (const f of files) {
    const p = f.path;
    const problem = pathProblem(p);
    if (problem) {
      errors.push(`${show(String(p))}: ${problem}`);
      continue;
    }
    if (!Number.isSafeInteger(f.size) || f.size < 0) {
      errors.push(`${show(p)}: size must be a non-negative integer`);
      continue;
    }
    if (f.size > SKILL_LIMITS.fileBytes) {
      errors.push(`${show(p)}: file is larger than ${SKILL_LIMITS.fileBytes} bytes`);
    }
    total += f.size;
    const key = p.normalize("NFC").toLowerCase();
    if (exact.has(p)) {
      errors.push(`${show(p)}: duplicate path`);
      continue;
    }
    exact.add(p);
    if (folded.has(key)) {
      errors.push(`${show(p)}: duplicate path (paths differ only in letter case)`);
      continue;
    }
    folded.add(key);
    const segs = key.split("/");
    const parents = segs.slice(0, -1).map((_, i) => segs.slice(0, i + 1).join("/"));
    if (dirKeys.has(key) || parents.some((d) => fileKeys.has(d))) {
      errors.push(`${show(p)}: a file and a directory have the same path`);
      continue;
    }
    fileKeys.add(key);
    for (const d of parents) dirKeys.add(d);
  }
  if (total > SKILL_LIMITS.totalBytes) {
    errors.push(`package is larger than ${SKILL_LIMITS.totalBytes} bytes in total`);
  }
  return errors;
}
