import { type AgentTemplate, parseToolKey } from "@capybara-hq/plugin-sdk";
import type { KernelSchemaDb } from "../../db/kernel-schema.js";
import {
  builtinSkillIds,
  builtinSkillPlugins,
  type SkillVersionRow,
  usableSkillVersions,
} from "../../skills/usable.js";
import { CONTROL_OR_HIDDEN_RE } from "../../text.js";
import { AGENT_BUILTIN_NAMES, AGENT_TOOL, BUILTIN_TOOL_NAMES } from "../../tools/builtin-names.js";
import { builtinDisabled, type DisabledSkillRef, type DisabledToolRef } from "../definition.js";
import {
  INSTRUCTION_FILE_LIMITS,
  INSTRUCTION_FILE_NAME_RE,
  type InstructionFile,
  joinInstructionFiles,
} from "../instruction-files.js";
import { PROFILE_LIMITS, type QuickAction } from "../profile.js";
import { compareStrings } from "../templates/types.js";
import { cutUtf16, type PlanItemRecorder, type PlanItemState, type PlanOptions } from "./types.js";

/**
 * The template's instruction files as the agent accepts them (InstructionFilesSchema): valid,
 * case-insensitively unique names, at most 20, the join within the limit (files past it dropped
 * from the end; a single file too long is cut).
 */
function instructionFilesOf(
  t: AgentTemplate,
  item: (name: string, state: PlanItemState, reason?: string) => void,
  dropped: string[],
): InstructionFile[] {
  const out: InstructionFile[] = [];
  const lines: { name: string; state: PlanItemState; reason?: string }[] = [];
  const seen = new Set<string>();
  for (const f of t.instructionFiles ?? []) {
    if (!INSTRUCTION_FILE_NAME_RE.test(f.name) || CONTROL_OR_HIDDEN_RE.test(f.name)) {
      lines.push({ name: f.name, state: "unavailable", reason: "invalid_name" });
    } else if (seen.has(f.name.toLowerCase())) {
      lines.push({ name: f.name, state: "unavailable", reason: "duplicate" });
    } else if (out.length >= INSTRUCTION_FILE_LIMITS.count) {
      lines.push({ name: f.name, state: "unavailable", reason: "too_many" });
    } else {
      seen.add(f.name.toLowerCase());
      out.push({ name: f.name, content: f.content });
      lines.push({ name: f.name, state: "carried" });
    }
  }
  while (out.length > 1 && joinInstructionFiles(out).length > INSTRUCTION_FILE_LIMITS.joinedChars) {
    const gone = out.pop() as InstructionFile;
    const line = lines.find((l) => l.name === gone.name && l.state === "carried");
    if (line) Object.assign(line, { state: "unavailable", reason: "too_long" });
  }
  const only = out[0];
  if (out.length === 1 && only && only.content.length > INSTRUCTION_FILE_LIMITS.joinedChars) {
    only.content = cutUtf16(only.content, INSTRUCTION_FILE_LIMITS.joinedChars);
    dropped.push("instructionFiles.0.content");
  }
  for (const l of lines) item(l.name, l.state, l.reason);
  return out;
}

/** Resolves prompt/instruction files, description, quick actions and `maxSteps` omission. */
export function planContent(
  t: AgentTemplate,
  item: PlanItemRecorder,
  dropped: string[],
): {
  files: InstructionFile[];
  instructions: string | undefined;
  description: string;
  quickActions: QuickAction[];
} {
  // prompt, description, quick actions (cut in UTF-16 units, as the kernel schemas count)
  const files = instructionFilesOf(t, (n, s, r) => item("instruction_file", n, s, r), dropped);
  let instructions: string | undefined;
  if (files.length === 0) {
    if ((t.instructionFiles ?? []).length === 0) item("instruction_file", "AGENTS.md", "carried");
    instructions = cutUtf16(t.instructions, INSTRUCTION_FILE_LIMITS.joinedChars);
    if (instructions !== t.instructions) dropped.push("instructions");
  }
  const fullDescription = typeof t.description === "string" ? t.description : "";
  const description = cutUtf16(fullDescription, PROFILE_LIMITS.description);
  if (description !== fullDescription) dropped.push("description");
  if (description !== "") item("description", "description", "carried");
  const quickActions = (t.quickActions ?? []).slice(0, PROFILE_LIMITS.quickActions).map((q, i) => {
    const title = cutUtf16(q.title, PROFILE_LIMITS.title);
    const body = cutUtf16(q.body, PROFILE_LIMITS.body);
    if (title !== q.title) dropped.push(`quickActions.${i}.title`);
    if (body !== q.body) dropped.push(`quickActions.${i}.body`);
    item("quick_action", title, "carried");
    return { title, body };
  });
  if (t.maxSteps !== undefined) dropped.push("maxSteps");
  return { files, instructions, description, quickActions };
}

function recordAllowedTool(
  key: string,
  builtinNames: ReadonlySet<string>,
  opts: PlanOptions,
  listed: Set<string>,
  item: PlanItemRecorder,
): void {
  const parsed = parseToolKey(key);
  if (parsed?.kind === "builtin" && builtinNames.has(parsed.name)) {
    listed.add(parsed.name);
    item("tool", key, "carried");
    return;
  }
  if (parsed?.kind === "extension") {
    const ok =
      opts.enabledPlugins.has(parsed.plugin) &&
      opts.pluginTools.some((x) => x.plugin === parsed.plugin && x.name === parsed.tool);
    if (ok) item("tool", key, "carried");
    else item("tool", key, "unavailable", "plugin_unavailable");
    return;
  }
  if (parsed?.kind === "connector") {
    item("tool", key, "unavailable", "connector_key");
    return;
  }
  item("tool", key, "unavailable", "unknown_tool");
}

/**
 * Resolves tool allowlists and `disallowedTools` (tools default-on spec §3). Returns the
 * disallowed set and the mutable `disabled` array for downstream connector planning.
 */
export function planTools(
  t: AgentTemplate,
  opts: PlanOptions,
  item: PlanItemRecorder,
): { disallowed: Set<string>; disabled: DisabledToolRef[] } {
  const disallowed = new Set(t.disallowedTools ?? []);
  const disabled: DisabledToolRef[] = [];
  const builtinNames = new Set<string>(BUILTIN_TOOL_NAMES);
  const agentBuiltins = new Set<string>(AGENT_BUILTIN_NAMES);
  const offBuiltin = (name: string) => {
    if (agentBuiltins.has(name) && !builtinDisabled(disabled, name)) {
      disabled.push({ kind: "builtin", name });
    }
  };
  const offExtensionTool = (plugin: string, name: string) =>
    disabled.push({ kind: "plugin", plugin, tools: [name] });
  // a template that describes sub-agents keeps `Agent` (ruling P4-T3-5) unless it disallows it
  const sub0 = t.subagents;
  const describesSubagents =
    sub0 !== undefined &&
    ((sub0.types ?? []).length > 0 || (sub0.inline ?? []).length > 0 || sub0.general === true);
  if (t.tools !== undefined) {
    const listed = new Set<string>();
    for (const key of t.tools) {
      if (!disallowed.has(key)) recordAllowedTool(key, builtinNames, opts, listed, item);
    }
    if (describesSubagents) listed.add(AGENT_TOOL);
    // `TaskOutput` / `TaskStop` / `TaskList` follow `Bash`
    for (const name of AGENT_BUILTIN_NAMES) if (!listed.has(name)) offBuiltin(name);
  }
  for (const key of disallowed) {
    const parsed = parseToolKey(key);
    if (parsed?.kind === "builtin") offBuiltin(parsed.name);
    else if (parsed?.kind === "extension") offExtensionTool(parsed.plugin, parsed.tool);
    // a connector key is matched against the bound connectors below
  }
  return { disallowed, disabled };
}

/** A usable skill by name: `<plugin>:<name>`, or a bare name preferring the template's plugin. */
export function skillByName(
  skills: readonly SkillVersionRow[],
  ref: string,
  ownPlugin: string | null,
): SkillVersionRow | undefined {
  const i = ref.indexOf(":");
  const found =
    i < 0
      ? skills.filter((s) => s.name === ref)
      : skills.filter((s) => s.name === ref.slice(i + 1) && s.plugin === ref.slice(0, i));
  const rank = (s: SkillVersionRow) => (ownPlugin !== null && s.plugin === ownPlugin ? 0 : 1);
  return [...found].sort((a, b) => rank(a) - rank(b) || compareStrings(a.id, b.id))[0];
}

/**
 * A template's `disallowedSkills` entry as an agent's disabled skill entry (skills default-on spec
 * §6.2): `<plugin>:*` the whole plugin (skills it gains later included), `<plugin>:<name>` that
 * plugin's skill, a bare `<name>` the org's usable skill of that name without a plugin. Null when
 * the agent's save check would refuse it: it names nothing the org has, a builtin plugin
 * (`builtin.plugins`) or a builtin skill (`builtin.ids`, which cannot be turned off).
 */
function disallowedSkillRef(
  skills: readonly SkillVersionRow[],
  ref: string,
  builtin: { plugins: ReadonlySet<string>; ids: ReadonlySet<string> },
): DisabledSkillRef | null {
  const isBuiltin = (s: SkillVersionRow) =>
    builtin.ids.has(s.id) ||
    (s.platformSkillId !== undefined && builtin.ids.has(s.platformSkillId));
  const i = ref.indexOf(":");
  if (i >= 0) {
    const plugin = ref.slice(0, i);
    const name = ref.slice(i + 1);
    if (builtin.plugins.has(plugin)) return null;
    const ofPlugin = skills.filter((s) => s.plugin === plugin);
    if (name === "*") {
      return ofPlugin.length === 0 ? null : { kind: "plugin", plugin, skills: "all" };
    }
    const s = ofPlugin.find((x) => x.name === name);
    return s === undefined || isBuiltin(s) ? null : { kind: "plugin", plugin, skills: [name] };
  }
  const s = skills
    .filter((x) => x.plugin === null && x.name === ref)
    .sort((a, b) => compareStrings(a.id, b.id))[0];
  return s === undefined || isBuiltin(s) ? null : { kind: "skill", skillId: s.id };
}

/**
 * Resolves `skills` preview items and `disallowedSkills` (skills default-on spec §6.2), returning
 * the org's usable skills for inline sub-agent resolution.
 */
export async function planSkills(
  db: KernelSchemaDb,
  orgId: string,
  t: AgentTemplate,
  ownPlugin: string | null,
  item: PlanItemRecorder,
  dropped: string[],
): Promise<{ usable: SkillVersionRow[]; disabledSkills: DisabledSkillRef[] }> {
  const usable = await usableSkillVersions(db, orgId);
  for (const name of new Set(t.skills ?? [])) {
    if (skillByName(usable, name, ownPlugin)) item("skill", name, "carried");
    else item("skill", name, "unavailable", "not_found");
  }
  // `disallowedSkills` turns skills off: `<plugin>:*` the whole plugin, `<plugin>:<name>` a
  // plugin's skill, a bare `<name>` the org's skill without a plugin; an entry that names nothing
  // the org has, or a builtin plugin or skill (always on), is dropped
  const disabledSkills: DisabledSkillRef[] = [];
  const builtin =
    (t.disallowedSkills ?? []).length === 0
      ? { plugins: new Set<string>(), ids: new Set<string>() }
      : {
          plugins: await builtinSkillPlugins(db),
          ids: new Set(await builtinSkillIds(db, orgId)),
        };
  for (const ref of new Set(t.disallowedSkills ?? [])) {
    const off = disallowedSkillRef(usable, ref, builtin);
    if (off === null) {
      dropped.push(`disallowedSkills.${ref}`);
      continue;
    }
    disabledSkills.push(off);
    item("skill", ref, "carried", "disallowed");
  }
  return { usable, disabledSkills };
}
