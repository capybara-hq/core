import {
  hasShellInjection,
  PLUGIN_MANIFEST_LIMITS,
  parseSkillMd,
  SKILL_ENTRY_FILE,
  skillInvocation,
} from "@capybara-hq/plugin-sdk";
import { cleanInvocationKeys } from "../../skills/invocation-keys.js";
import { invocationKeyItems } from "../commands.js";
import { asList, componentPath, decodeUtf8, isObj, showName } from "../manifest.js";
import { item, type TranslationItem } from "../report.js";
import {
  BUILTIN_AGENT_TYPES,
  CLAUDE_VARIABLES,
  type Decl,
  escapeRe,
  FILE_REF_RE,
  FILE_REFS_LISTED,
  NOT_APPLICABLE_FILES,
  OTHER_HARNESS,
  type PathLimiter,
  RESERVED_SKILL_TOPS,
  RESTRICTION_KEYS,
  ROOT_SKILL_EXCLUDE,
  type TranslateContext,
} from "./context.js";

/** The Claude Code variables used in `texts`, as one `skill_claude_variables` item, or none. */
export function claudeVariableItems(
  component: "skill" | "command",
  name: string,
  at: { path?: string },
  texts: Iterable<string>,
): TranslationItem[] {
  const seen = new Set<string>();
  for (const t of texts) for (const v of CLAUDE_VARIABLES) if (t.includes(v)) seen.add(v);
  if (seen.size === 0) return [];
  const variables = CLAUDE_VARIABLES.filter((v) => seen.has(v))
    .map((v) => (v.endsWith(".") ? `${v}*}` : v))
    .join(", ");
  return [item("skill_claude_variables", component, name, { ...at, detail: { variables } })];
}

/** The `skill_file_reference` item of a body with `@file` references (they stay text), or none. */
export function fileReferenceItems(
  component: "skill" | "command",
  name: string,
  at: { path?: string },
  body: string,
): TranslationItem[] {
  const refs: string[] = [];
  for (const m of body.matchAll(FILE_REF_RE)) {
    const ref = (m[1] as string).replace(/[.:!?]+$/, "");
    if (/[/.]/.test(ref) && !refs.includes(ref)) refs.push(ref);
  }
  if (refs.length === 0) return [];
  const listed = refs.slice(0, FILE_REFS_LISTED).map((r) => showName(r));
  if (refs.length > FILE_REFS_LISTED) listed.push("…");
  return [
    item("skill_file_reference", component, name, { ...at, detail: { files: listed.join(", ") } }),
  ];
}

export type SkillItemsCollector = (
  component: "skill" | "command",
  sn: string,
  at: { path?: string },
  fm: Readonly<Record<string, unknown>>,
  body: string,
) => TranslationItem[];

/**
 * The items of an imported skill or command beyond "imported" (phase D spec §8.1): manual-only,
 * forked (with an unknown `agent` warned), shell injections, ignored restrictions.
 */
export function createSkillItemsCollector(
  pluginName: string,
  agentNames: ReadonlySet<string>,
): SkillItemsCollector {
  return (component, sn, at, fm, body) => {
    const out: TranslationItem[] = [];
    const inv = skillInvocation(fm);
    if (!inv.model) out.push(item("skill_manual_only", component, sn, at));
    if (inv.fork) {
      const agent = inv.fork.agent ?? "general-purpose";
      out.push(item("skill_forked", component, sn, { ...at, detail: { agent } }));
      const own = agent.startsWith(`${pluginName}:`) ? agent.slice(pluginName.length + 1) : agent;
      if (!BUILTIN_AGENT_TYPES.has(agent) && !agentNames.has(own)) {
        out.push(item("skill_agent_unknown", component, sn, { ...at, detail: { agent } }));
      }
    }
    if (hasShellInjection(body)) out.push(item("skill_shell_injection", component, sn, at));
    out.push(...fileReferenceItems(component, sn, at, body));
    const fmMap = new Map<string, unknown>(Object.entries(fm));
    const restricted = RESTRICTION_KEYS.filter((k) => fmMap.get(k) !== undefined);
    if (restricted.length > 0) {
      out.push(
        item("skill_ignored_restrictions", component, sn, {
          ...at,
          detail: { keys: restricted.join(", ") },
        }),
      );
    }
    return out;
  };
}

export interface NamedMdEntry {
  name: string;
  path?: string;
  content?: string;
}

const mdFilesUnder = (ctx: TranslateContext, dir: string, recursive: boolean): string[] =>
  ctx
    .under(dir)
    .filter((p) => p.endsWith(".md") && (recursive || !p.slice(dir.length + 1).includes("/")));

function collectCommandObjectEntries(
  obj: Record<string, unknown>,
  where: string,
  limit: PathLimiter,
  named: NamedMdEntry[],
): void {
  for (const [cn, cv] of Object.entries(obj)) {
    if (!limit.take(`\0${cn}`)) continue;
    const src =
      isObj(cv) && typeof cv.source === "string"
        ? componentPath(cv.source, `${where} commands`)
        : null;
    const content = isObj(cv) && typeof cv.content === "string" ? cv.content : undefined;
    named.push({
      name: showName(cn),
      ...(src && "rel" in src && { path: src.rel }),
      ...(src === null && content !== undefined && { content }),
    });
  }
}

function collectMdListEntries(
  ctx: TranslateContext,
  key: "commands" | "agents",
  d: Decl,
  recursive: boolean,
  limit: PathLimiter,
  paths: string[],
): void {
  const list = asList(d.value);
  if (list === null || list.some((x) => typeof x !== "string")) {
    ctx.wrongType(key, `${key} must be a path or an array of paths`);
    return;
  }
  for (const raw of list) {
    const r = componentPath(raw, `${d.where} ${key}`);
    if (!limit.take("rel" in r ? r.rel : `\0${raw}`)) continue;
    if ("problem" in r) {
      ctx.wrongType(key, r.problem);
      continue;
    }
    if (ctx.files.has(r.rel)) paths.push(r.rel);
    else paths.push(...mdFilesUnder(ctx, r.rel, recursive));
  }
}

/** The declared (else default-directory) Markdown files of `commands` / `agents`. */
export function collectMdFiles(
  ctx: TranslateContext,
  key: "commands" | "agents",
  recursive: boolean,
): NamedMdEntry[] {
  const ds = ctx.decls(key);
  const limit = ctx.limiter(key);
  const paths: string[] = [];
  const named: NamedMdEntry[] = [];
  if (ds.length === 0) paths.push(...mdFilesUnder(ctx, key, recursive));
  for (const d of ds) {
    if (key === "commands" && isObj(d.value)) {
      collectCommandObjectEntries(d.value, d.where, limit, named);
      continue;
    }
    collectMdListEntries(ctx, key, d, recursive, limit, paths);
  }
  limit.done();
  for (const p of [...new Set(paths)]) {
    const base = p.startsWith(`${key}/`) ? p.slice(key.length + 1) : (p.split("/").pop() as string);
    named.push({ name: showName(base.replace(/\.md$/, "")), path: p });
  }
  return named;
}

function addSkillDirIfValid(ctx: TranslateContext, dir: string, skillDirs: string[]): void {
  if (skillDirs.includes(dir)) return;
  const rejected = (problem: string) =>
    ctx.add(
      item("skill_invalid", "skill", showName(dir.split("/").pop() as string), {
        path: dir,
        detail: { problem: `${showName(dir)} ${problem}` },
      }),
    );
  if (dir !== "") {
    if (RESERVED_SKILL_TOPS.has(dir.split("/")[0] as string)) {
      rejected("is a reserved directory");
      return;
    }
    for (const d of skillDirs) {
      if (d === "") continue;
      if (dir.startsWith(`${d}/`)) {
        rejected(`is inside the skill directory ${d}`);
        return;
      }
      if (d.startsWith(`${dir}/`)) {
        rejected(`contains the skill directory ${d}`);
        return;
      }
    }
  }
  skillDirs.push(dir);
}

function collectDeclaredSkillDirs(
  ctx: TranslateContext,
  d: Decl,
  skillLimit: PathLimiter,
  skillDirs: string[],
): void {
  const list = asList(d.value);
  if (list === null || list.some((x) => typeof x !== "string")) {
    ctx.wrongType("skills", "skills must be a path or an array of paths");
    return;
  }
  for (const raw of list) {
    const r = componentPath(raw, `${d.where} skills`, true);
    if (!skillLimit.take("rel" in r ? r.rel : `\0${raw}`)) continue;
    if ("problem" in r) {
      ctx.wrongType("skills", r.problem);
      continue;
    }
    const dir = r.rel;
    const entry = dir === "" ? SKILL_ENTRY_FILE : `${dir}/${SKILL_ENTRY_FILE}`;
    if (ctx.files.has(entry)) {
      addSkillDirIfValid(ctx, dir, skillDirs);
      continue;
    }
    const re = new RegExp(`^${dir === "" ? "" : `${escapeRe(dir)}/`}([^/]+)/SKILL\\.md$`);
    const found = ctx.keys.filter((p) => re.test(p));
    if (found.length === 0) {
      ctx.add(
        item("skill_invalid", "skill", showName(dir || "."), {
          path: dir || ".",
          detail: { problem: "no SKILL.md found" },
        }),
      );
    }
    for (const p of found) {
      addSkillDirIfValid(ctx, p.slice(0, -`/${SKILL_ENTRY_FILE}`.length), skillDirs);
    }
  }
}

/**
 * Skills: skills/<dir>/SKILL.md plus the listed directories; a root SKILL.md is one skill. A
 * directory in a reserved place, or inside / around one already taken, is an item (first wins).
 */
export function collectSkillDirs(ctx: TranslateContext): string[] {
  const skillDirs: string[] = [];
  const skillDecls = ctx.decls("skills");
  for (const p of ctx.keys) {
    const mm = /^(skills\/[^/]+)\/SKILL\.md$/.exec(p);
    if (mm) addSkillDirIfValid(ctx, mm[1] as string, skillDirs);
  }
  const skillLimit = ctx.limiter("skills");
  for (const d of skillDecls) {
    collectDeclaredSkillDirs(ctx, d, skillLimit, skillDirs);
  }
  skillLimit.done();
  if (ctx.files.has(SKILL_ENTRY_FILE) && !ctx.dirExists("skills") && skillDecls.length === 0) {
    addSkillDirIfValid(ctx, "", skillDirs);
  }
  return skillDirs;
}

function relocateRootSkill(
  ctx: TranslateContext,
  tree: Map<string, Uint8Array>,
  sn: string,
  at: { path: string },
  skillFiles: string[],
): string | undefined {
  const target = `skills/${sn}`;
  if (ctx.dirExists(target)) {
    ctx.add(
      item("skill_invalid", "skill", sn, {
        ...at,
        detail: { problem: `the root SKILL.md cannot move to ${target}: it exists` },
      }),
    );
    return undefined;
  }
  for (const p of skillFiles) {
    tree.delete(p);
    tree.set(`${target}/${p}`, ctx.files.get(p) as Uint8Array);
  }
  ctx.add(
    item("skill_root_relocated", "skill", sn, {
      path: SKILL_ENTRY_FILE,
      detail: { to: target },
    }),
  );
  return target;
}

function translateSingleSkill(
  ctx: TranslateContext,
  tree: Map<string, Uint8Array>,
  dir: string,
  imported: { name: string; dir: string }[],
  rootExcluded: (p: string) => boolean,
  skillItems: SkillItemsCollector,
): void {
  const entryPath = dir === "" ? SKILL_ENTRY_FILE : `${dir}/${SKILL_ENTRY_FILE}`;
  const label = showName(dir === "" ? SKILL_ENTRY_FILE : (dir.split("/").pop() as string));
  const at = { path: dir === "" ? SKILL_ENTRY_FILE : dir };
  const md = decodeUtf8(ctx.files.get(entryPath) as Uint8Array);
  // Invocation keys are read leniently: one the strict checks refuse is ignored with a warning,
  // as the skill imported before phase D (batch 1 review M3); the source file is kept as written.
  const parsed =
    md === undefined
      ? { errors: ["not valid UTF-8 text"] }
      : parseSkillMd(md, { invocationKeys: false });
  if ("errors" in parsed) {
    ctx.add(
      item("skill_invalid", "skill", label, {
        ...at,
        detail: { problem: parsed.errors.join("; ") },
      }),
    );
    return;
  }
  const clean = cleanInvocationKeys(parsed.frontmatter);
  const sn = parsed.name;
  const other = imported.find((s) => s.name === sn);
  if (other !== undefined) {
    ctx.add(
      item("skill_invalid", "skill", sn, {
        ...at,
        detail: { problem: `skill name ${sn} is also used by ${other.dir || SKILL_ENTRY_FILE}` },
      }),
    );
    return;
  }
  if (imported.length >= PLUGIN_MANIFEST_LIMITS.skills) {
    ctx.add(item("skill_invalid", "skill", sn, { ...at, detail: { problem: "too many skills" } }));
    return;
  }
  const skillFiles = dir === "" ? ctx.keys.filter((p) => !rootExcluded(p)) : ctx.under(dir);
  const target = dir === "" ? relocateRootSkill(ctx, tree, sn, at, skillFiles) : dir;
  if (target === undefined) return;

  imported.push({ name: sn, dir: target });
  ctx.add(item("skill_imported", "skill", sn, { path: target }));
  ctx.add(...invocationKeyItems("skill", sn, { path: target }, clean.dropped));
  ctx.add(...skillItems("skill", sn, { path: target }, clean.frontmatter, parsed.body));
  const texts = skillFiles
    .map((p) => decodeUtf8(ctx.files.get(p) as Uint8Array))
    .filter((t): t is string => t !== undefined);
  ctx.add(...claudeVariableItems("skill", sn, { path: target }, texts));
}

export function translateSkills(
  ctx: TranslateContext,
  tree: Map<string, Uint8Array>,
  skillDirs: string[],
  skillItems: SkillItemsCollector,
): { name: string; dir: string }[] {
  // What a root SKILL.md leaves where it is (see ROOT_SKILL_EXCLUDE).
  const rootExcluded = (p: string) =>
    ROOT_SKILL_EXCLUDE.test(p) ||
    [...NOT_APPLICABLE_FILES, ...OTHER_HARNESS].some((f) =>
      f.endsWith("/") ? p.startsWith(f) : p === f,
    ) ||
    skillDirs.some((d) => d !== "" && p.startsWith(`${d}/`));

  const imported: { name: string; dir: string }[] = [];
  for (const dir of skillDirs) {
    translateSingleSkill(ctx, tree, dir, imported, rootExcluded, skillItems);
  }
  return imported;
}
