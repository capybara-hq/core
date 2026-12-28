/**
 * Agent templates (`agents/<name>.md` in a plugin; sub-agents spec §16.1): Markdown with YAML
 * frontmatter, the body being the instructions. A template is a type an agent with the builtin
 * `Agent` tool can dispatch as a sub-agent (`<plugin>:<name>` in its roster). Used by the kernel,
 * the packer and `capybara-plugin check`.
 */
import { readFrontmatter } from "./frontmatter.js";
import { isSkillName } from "./skill.js";

/** The model tier of a template: a kernel purpose, never a model id (spec §5.4). */
export type AgentTemplateTier = "inherit" | "fast" | "standard" | "capable";

/** A parsed agent template. Optional fields are absent when the frontmatter omits them. */
export interface AgentTemplate {
  /** `^[a-z0-9][a-z0-9-]{0,63}$`; the type name is `<plugin>:<name>`. */
  name: string;
  /** When to use it (trimmed, at most 4096 characters). */
  description: string;
  /** The body after the frontmatter, unchanged. */
  instructions: string;
  /** Tool keys allowed (an allowlist); omitted = the parent's tools. */
  tools?: string[];
  /** Tool keys removed. */
  disallowedTools?: string[];
  /** Tightened policies by tool key. */
  toolPolicies?: Record<string, "ask" | "deny">;
  /** Default `inherit`. */
  model?: AgentTemplateTier;
  effort?: "low" | "medium" | "high" | "xhigh" | "max";
  /** Step limit (the kernel caps it at `runtime.maxSteps`). */
  maxSteps?: number;
  /** Skill names the sub-agent is told to load with `Skill` before it starts (Claude Code's field). */
  skills?: string[];
  /**
   * Skills turned off for the agent (every skill on in the org is on otherwise):
   * `<plugin>:<name>`, `<plugin>:*` (the whole plugin, skills it gains later included) or a bare
   * `<name>` (an org skill without a plugin).
   */
  disallowedSkills?: string[];
  /** Connectors the agent needs: a connector template of the plugin, or a described need. */
  connectors?: AgentTemplateConnector[];
  /** The sub-agents the agent gets in its roster. */
  subagents?: AgentTemplateSubagents;
  /** `provider/model`: the concrete model an org template was saved with. */
  modelRef?: string;
  /** The agent profile's quick actions (same shape and limits). */
  quickActions?: AgentTemplateQuickAction[];
  /** The agent's instruction files. */
  instructionFiles?: AgentTemplateInstructionFile[];
}

/** A quick action of the agent profile. */
export interface AgentTemplateQuickAction {
  title: string;
  body: string;
}

/** An instruction file of the agent. */
export interface AgentTemplateInstructionFile {
  name: string;
  content: string;
}

/**
 * A connector entry of a template: a connector template id (`<id>` or `<plugin>:<id>`) or a need.
 * `policies` tighten the connector's tools by tool name (`ask` / `deny`), applied once it is bound.
 */
export type AgentTemplateConnector =
  | { template: string; tools?: string[]; policies?: Record<string, "ask" | "deny"> }
  | {
      needs: {
        protocol: "mcp" | "openapi";
        endpoint: string;
        tools: string[];
        label: string;
      };
      policies?: Record<string, "ask" | "deny">;
    };

/** A sub-agent type described inside a template. */
export interface AgentTemplateInlineSubagent {
  name: string;
  description: string;
  instructions: string;
  /** Tool keys allowed (an allowlist; `[]` = no tools); absent = all of the agent's tools. */
  tools?: string[];
  /** Skill names. */
  skills: string[];
  model: AgentTemplateTier;
}

export interface AgentTemplateSubagents {
  general?: boolean;
  /** Template types as the roster writes them (`<plugin>:<name>` or `<name>`). */
  types?: string[];
  inline?: AgentTemplateInlineSubagent[];
}

/** Limits of agent templates. */
export const AGENT_TEMPLATE_LIMITS = {
  /** Characters of the body (instructions). */
  bodyChars: 100_000,
  descriptionChars: 4096,
  /** Templates in one plugin. */
  perPlugin: 64,
  /** Skills the sub-agent loads first. */
  skills: 3,
  /** Entries of `tools` and of `disallowedTools`. */
  tools: 200,
  /** Entries of `disallowedSkills`. */
  disallowedSkills: 64,
  /** Entries of `connectors`. */
  connectors: 16,
  /** `subagents.types` plus `subagents.inline`. */
  subagentTypes: 16,
  /** Characters of one inline sub-agent's instructions. */
  inlineInstructionsChars: 100_000,
  /** Tools named by a connector entry (its `tools`, and the keys of its `policies`). */
  connectorTools: 200,
  /** Quick actions, as the agent profile limits them. */
  quickActions: 9,
  quickActionTitleChars: 40,
  quickActionBodyChars: 20_000,
  /** Instruction files and their joined size, as the agent limits them. */
  instructionFiles: 20,
  instructionFilesChars: 100_000,
} as const;

/** One frontmatter key of an agent template, for documentation (served to agents by `Platform`). */
export interface AgentTemplateField {
  name: string;
  type: string;
  required: boolean;
  /** What it does, with its limit. */
  description: string;
}

/** The frontmatter keys `parseAgentTemplate` reads (the body is the instructions). */
export const AGENT_TEMPLATE_FIELDS: readonly AgentTemplateField[] = [
  {
    name: "name",
    type: "string",
    required: true,
    description: "`^[a-z0-9][a-z0-9-]{0,63}$`; the type name is `<plugin>:<name>`.",
  },
  {
    name: "description",
    type: "string",
    required: true,
    description: "When to use it; at most 4096 characters.",
  },
  {
    name: "tools",
    type: "array of tool keys",
    required: false,
    description: "Allowlist (at most 200); omitted = the parent's tools, `[]` = none.",
  },
  {
    name: "disallowedTools",
    type: "array of tool keys",
    required: false,
    description: "Tool keys removed (at most 200).",
  },
  {
    name: "toolPolicies",
    type: "object",
    required: false,
    description: "Tool key to `ask` or `deny`; can only tighten.",
  },
  {
    name: "model",
    type: "`inherit` \\| `fast` \\| `standard` \\| `capable`",
    required: false,
    description: "A purpose tier, never a model id; default `inherit`.",
  },
  {
    name: "effort",
    type: "`low` \\| `medium` \\| `high` \\| `xhigh` \\| `max`",
    required: false,
    description: "Reasoning effort.",
  },
  {
    name: "maxSteps",
    type: "integer",
    required: false,
    description: "Step limit; the kernel caps it.",
  },
  {
    name: "skills",
    type: "array of skill names",
    required: false,
    description: "At most 3; the sub-agent is told to load them with `Skill` before it starts.",
  },
  {
    name: "disallowedSkills",
    type: "array of skill references",
    required: false,
    description:
      "At most 64 skills turned off (all others on in the org are on): `<plugin>:<name>`, `<plugin>:*` (the whole plugin, later skills included) or a bare `<name>` (an org skill without a plugin).",
  },
  {
    name: "connectors",
    type: "array of objects",
    required: false,
    description:
      "At most 16: `{ template, tools?, policies? }` for a connector template (`<id>` or `<plugin>:<id>`), or `{ needs: { protocol, endpoint, tools, label }, policies? }` for a described need.",
  },
  {
    name: "subagents",
    type: "object",
    required: false,
    description:
      "`{ general?, types?, inline? }`: the sub-agents in its roster (at most 16 types plus inline).",
  },
  {
    name: "modelRef",
    type: "string",
    required: false,
    description: "`provider/model`; set on org templates saved from an agent.",
  },
  {
    name: "quickActions",
    type: "array of objects",
    required: false,
    description: "At most 9 `{ title, body }` shortcuts.",
  },
  {
    name: "instructionFiles",
    type: "array of objects",
    required: false,
    description: "At most 20 `{ name, content }` files.",
  },
];

/** The name rule of a template (the catalog item name rule). */
export const AGENT_TEMPLATE_NAME_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;

const TIERS: readonly AgentTemplateTier[] = ["inherit", "fast", "standard", "capable"];
const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
/** Room for sub-agents described inline (up to 16 x 100 000 characters of instructions, P4-1). */
const FRONTMATTER_MAX_CHARS = 2 * 1024 * 1024;
/** The kernel's tool key rule (model-visible keys): no dots, no whitespace, at most 64 chars. */
const TOOL_KEY_RE = /^[a-zA-Z0-9_-]{1,64}$/;

const distinct = (v: readonly unknown[]) => new Set(v).size === v.length;
const NAME_REF_RE = /^[a-z0-9][a-z0-9-]{0,63}(:[a-z0-9][a-z0-9-]{0,63})?$/;
const MODEL_REF_RE = /^[^/\s]+\/\S+$/;
const PLUGIN_REF_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;

/**
 * A `disallowedSkills` entry: `<plugin>:<name>`, `<plugin>:*` (the whole plugin) or a bare skill
 * `<name>` (an org skill without a plugin).
 */
export function isDisallowedSkillRef(v: unknown): v is string {
  if (typeof v !== "string") return false;
  const i = v.indexOf(":");
  if (i < 0) return isSkillName(v);
  const plugin = v.slice(0, i);
  const name = v.slice(i + 1);
  return PLUGIN_REF_RE.test(plugin) && (name === "*" || isSkillName(name));
}
/** The name rule of an instruction file (the agent's rule, mirrored). */
export const AGENT_TEMPLATE_INSTRUCTION_FILE_NAME_RE = /^[^/\\]{1,64}\.md$/;

const chars = (s: string) => [...s].length;
const isToolKey = (v: unknown): v is string => typeof v === "string" && TOOL_KEY_RE.test(v);
const toolList = (v: unknown): v is string[] =>
  Array.isArray(v) &&
  v.length <= AGENT_TEMPLATE_LIMITS.tools &&
  v.every(isToolKey) &&
  new Set(v).size === v.length;
const toolListRule = `a list of at most ${AGENT_TEMPLATE_LIMITS.tools} distinct tool keys (letters, digits, _ and -, up to 64 characters)`;

function readRequiredFields(
  fm: Record<string, unknown>,
  body: string,
  errors: string[],
): AgentTemplate {
  const L = AGENT_TEMPLATE_LIMITS;
  const name = fm.name;
  if (name === undefined || name === null) errors.push("name is required");
  else if (typeof name !== "string" || !AGENT_TEMPLATE_NAME_RE.test(name)) {
    errors.push("name must match ^[a-z0-9][a-z0-9-]{0,63}$");
  }

  let description = "";
  if (fm.description === undefined || fm.description === null) {
    errors.push("description is required");
  } else if (typeof fm.description !== "string" || fm.description.trim() === "") {
    errors.push("description must be a non-empty string");
  } else {
    description = fm.description.trim();
    if (chars(description) > L.descriptionChars) {
      errors.push(`description must be at most ${L.descriptionChars} characters`);
    }
  }

  if (chars(body) > L.bodyChars) {
    errors.push(`the body (instructions) must be at most ${L.bodyChars} characters`);
  }

  return { name: name as string, description, instructions: body };
}

function isValidToolPolicies(p: unknown): p is Record<string, "ask" | "deny"> {
  return (
    p !== null &&
    typeof p === "object" &&
    !Array.isArray(p) &&
    Object.keys(p).length <= AGENT_TEMPLATE_LIMITS.tools &&
    Object.entries(p).every(([k, v]) => isToolKey(k) && (v === "ask" || v === "deny"))
  );
}

function applyToolAndModelFields(
  fm: Record<string, unknown>,
  out: AgentTemplate,
  errors: string[],
): void {
  if (fm.tools !== undefined) {
    if (toolList(fm.tools)) out.tools = fm.tools;
    else errors.push(`tools must be ${toolListRule}`);
  }
  if (fm.disallowedTools !== undefined) {
    if (toolList(fm.disallowedTools)) out.disallowedTools = fm.disallowedTools;
    else errors.push(`disallowedTools must be ${toolListRule}`);
  }
  if (fm.toolPolicies !== undefined) {
    if (isValidToolPolicies(fm.toolPolicies)) out.toolPolicies = { ...fm.toolPolicies };
    else errors.push("toolPolicies must map tool keys to ask or deny");
  }
  if (fm.model !== undefined) {
    if (TIERS.includes(fm.model as AgentTemplateTier)) out.model = fm.model as AgentTemplateTier;
    else errors.push(`model must be one of ${TIERS.join(", ")}`);
  }
  if (fm.effort !== undefined) {
    if ((EFFORTS as readonly unknown[]).includes(fm.effort)) {
      out.effort = fm.effort as (typeof EFFORTS)[number];
    } else errors.push(`effort must be one of ${EFFORTS.join(", ")}`);
  }
  if (fm.maxSteps !== undefined) {
    if (Number.isInteger(fm.maxSteps) && (fm.maxSteps as number) >= 1) {
      out.maxSteps = fm.maxSteps as number;
    } else errors.push("maxSteps must be an integer of at least 1");
  }
}

function applySkillAndRefFields(
  fm: Record<string, unknown>,
  out: AgentTemplate,
  errors: string[],
): void {
  const L = AGENT_TEMPLATE_LIMITS;
  if (fm.skills !== undefined) {
    const s = fm.skills;
    if (Array.isArray(s) && s.length <= L.skills && s.every(isSkillName) && distinct(s))
      out.skills = s;
    else errors.push(`skills must list at most ${L.skills} skill names`);
  }
  if (fm.disallowedSkills !== undefined) {
    const s = fm.disallowedSkills;
    if (
      Array.isArray(s) &&
      s.length <= L.disallowedSkills &&
      s.every(isDisallowedSkillRef) &&
      distinct(s)
    ) {
      out.disallowedSkills = s;
    } else {
      errors.push(
        `disallowedSkills must list at most ${L.disallowedSkills} distinct entries, each <plugin>:<name>, <plugin>:* or <name>`,
      );
    }
  }
  if (fm.modelRef !== undefined) {
    if (
      typeof fm.modelRef === "string" &&
      fm.modelRef.length <= 200 &&
      MODEL_REF_RE.test(fm.modelRef)
    ) {
      out.modelRef = fm.modelRef;
    } else errors.push("modelRef must be <provider>/<model>");
  }
}

/**
 * Parses an agent template file. Returns the template, or every problem found (English, for the
 * plugin author or an admin). Keys the format does not define are ignored. Never throws.
 */
export function parseAgentTemplate(
  text: string,
): { template: AgentTemplate } | { errors: string[] } {
  const read = readFrontmatter(text, "an agent template", FRONTMATTER_MAX_CHARS);
  if ("errors" in read) return read;
  const { frontmatter: fm, body } = read;
  const errors: string[] = [];

  const out = readRequiredFields(fm, body, errors);
  applyToolAndModelFields(fm, out, errors);
  applySkillAndRefFields(fm, out, errors);

  if (fm.connectors !== undefined) {
    const c = readConnectors(fm.connectors, errors);
    if (c) out.connectors = c;
  }
  if (fm.subagents !== undefined) {
    const s = readSubagents(fm.subagents, errors);
    if (s) out.subagents = s;
  }
  if (fm.quickActions !== undefined) {
    const q = readQuickActions(fm.quickActions, errors);
    if (q) out.quickActions = q;
  }
  if (fm.instructionFiles !== undefined) {
    const f = readInstructionFiles(fm.instructionFiles, errors);
    if (f) out.instructionFiles = f;
  }

  if (errors.length > 0) return { errors };
  return { template: out };
}

const isObj = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v);
const isStr = (v: unknown, max: number): v is string =>
  typeof v === "string" && v.trim() !== "" && chars(v) <= max;
const strList = (v: unknown, max: number, itemMax: number): v is string[] =>
  Array.isArray(v) && v.length <= max && v.every((x) => isStr(x, itemMax));

const connectorPolicies = (v: unknown): v is Record<string, "ask" | "deny"> =>
  isObj(v) &&
  Object.keys(v).length <= AGENT_TEMPLATE_LIMITS.connectorTools &&
  Object.entries(v).every(([k, p]) => isStr(k, 128) && (p === "ask" || p === "deny"));
const connectorPoliciesRule = `must map at most ${AGENT_TEMPLATE_LIMITS.connectorTools} tool names to ask or deny`;

function readTemplateConnector(
  e: Record<string, unknown>,
  at: string,
  errors: string[],
): AgentTemplateConnector | undefined {
  const L = AGENT_TEMPLATE_LIMITS;
  if (typeof e.template !== "string" || !NAME_REF_RE.test(e.template)) {
    errors.push(`${at}.template must be a connector template id (<id> or <plugin>:<id>)`);
    return undefined;
  }
  if (e.tools !== undefined && !strList(e.tools, L.connectorTools, 128)) {
    errors.push(`${at}.tools must list at most ${L.connectorTools} tool names`);
    return undefined;
  }
  if (e.policies !== undefined && !connectorPolicies(e.policies)) {
    errors.push(`${at}.policies ${connectorPoliciesRule}`);
    return undefined;
  }
  return {
    template: e.template,
    ...(e.tools !== undefined && { tools: e.tools as string[] }),
    ...(e.policies !== undefined && {
      policies: { ...(e.policies as Record<string, "ask" | "deny">) },
    }),
  };
}

function readNeedsConnector(
  e: Record<string, unknown>,
  at: string,
  errors: string[],
): AgentTemplateConnector | undefined {
  const L = AGENT_TEMPLATE_LIMITS;
  const n = e.needs;
  if (!isObj(n)) {
    errors.push(`${at}.needs must be an object`);
    return undefined;
  }
  if (n.protocol !== "mcp" && n.protocol !== "openapi") {
    errors.push(`${at}.needs.protocol must be mcp or openapi`);
    return undefined;
  }
  if (!isStr(n.endpoint, 2048)) {
    errors.push(`${at}.needs.endpoint must be a non-empty string of at most 2048 characters`);
    return undefined;
  }
  if (!strList(n.tools, L.connectorTools, 128)) {
    errors.push(`${at}.needs.tools must list at most ${L.connectorTools} tool names`);
    return undefined;
  }
  if (!isStr(n.label, 80)) {
    errors.push(`${at}.needs.label must be a non-empty string of at most 80 characters`);
    return undefined;
  }
  if (e.policies !== undefined && !connectorPolicies(e.policies)) {
    errors.push(`${at}.policies ${connectorPoliciesRule}`);
    return undefined;
  }
  return {
    needs: {
      protocol: n.protocol,
      endpoint: n.endpoint,
      tools: n.tools as string[],
      label: n.label,
    },
    ...(e.policies !== undefined && {
      policies: { ...(e.policies as Record<string, "ask" | "deny">) },
    }),
  };
}

function readConnectors(v: unknown, errors: string[]): AgentTemplateConnector[] | undefined {
  const L = AGENT_TEMPLATE_LIMITS;
  if (!Array.isArray(v) || v.length > L.connectors) {
    errors.push(`connectors must be a list of at most ${L.connectors} entries`);
    return undefined;
  }
  const out: AgentTemplateConnector[] = [];
  let ok = true;
  v.forEach((e, i) => {
    const at = `connectors[${i}]`;
    if (!isObj(e)) {
      errors.push(`${at} must be { template } or { needs }`);
      ok = false;
      return;
    }
    let parsed: AgentTemplateConnector | undefined;
    if ("template" in e) parsed = readTemplateConnector(e, at, errors);
    else if ("needs" in e) parsed = readNeedsConnector(e, at, errors);
    else errors.push(`${at} must have template or needs`);
    if (parsed) out.push(parsed);
    else ok = false;
  });
  return ok ? out : undefined;
}

function readInlineSubagent(
  e: unknown,
  i: number,
  errors: string[],
): AgentTemplateInlineSubagent | undefined {
  const L = AGENT_TEMPLATE_LIMITS;
  const at = `subagents.inline[${i}]`;
  if (!isObj(e)) {
    errors.push(`${at} must be an object`);
    return undefined;
  }
  const before = errors.length;
  if (typeof e.name !== "string" || !AGENT_TEMPLATE_NAME_RE.test(e.name)) {
    errors.push(`${at}.name must match ^[a-z0-9][a-z0-9-]{0,63}$`);
  }
  if (!isStr(e.description, L.descriptionChars)) {
    errors.push(
      `${at}.description must be a non-empty string of at most ${L.descriptionChars} characters`,
    );
  }
  if (
    typeof e.instructions !== "string" ||
    e.instructions.trim() === "" ||
    chars(e.instructions) > L.inlineInstructionsChars
  ) {
    errors.push(
      `${at}.instructions must be a non-empty string of at most ${L.inlineInstructionsChars} characters`,
    );
  }
  if (e.tools !== undefined && !toolList(e.tools)) {
    errors.push(`${at}.tools must be ${toolListRule}`);
  }
  if (
    !(
      Array.isArray(e.skills) &&
      e.skills.length <= L.skills &&
      e.skills.every(isSkillName) &&
      distinct(e.skills)
    )
  ) {
    errors.push(`${at}.skills must list at most ${L.skills} skill names`);
  }
  if (!TIERS.includes(e.model as AgentTemplateTier)) {
    errors.push(`${at}.model must be one of ${TIERS.join(", ")}`);
  }
  return errors.length === before ? (e as unknown as AgentTemplateInlineSubagent) : undefined;
}

function readSubagents(v: unknown, errors: string[]): AgentTemplateSubagents | undefined {
  const L = AGENT_TEMPLATE_LIMITS;
  if (!isObj(v)) {
    errors.push("subagents must be an object");
    return undefined;
  }
  const out: AgentTemplateSubagents = {};
  const n0 = errors.length;
  if (v.general !== undefined) {
    if (typeof v.general === "boolean") out.general = v.general;
    else errors.push("subagents.general must be true or false");
  }
  if (v.types !== undefined) {
    if (
      Array.isArray(v.types) &&
      v.types.every((t) => typeof t === "string" && NAME_REF_RE.test(t)) &&
      distinct(v.types)
    ) {
      out.types = v.types as string[];
    } else errors.push("subagents.types must list sub-agent type names");
  }
  if (v.inline !== undefined) {
    if (!Array.isArray(v.inline)) errors.push("subagents.inline must be a list");
    else {
      const inline: AgentTemplateInlineSubagent[] = [];
      v.inline.forEach((e, i) => {
        const parsed = readInlineSubagent(e, i, errors);
        if (parsed) inline.push(parsed);
      });
      out.inline = inline;
    }
  }
  if ((out.types?.length ?? 0) + (out.inline?.length ?? 0) > L.subagentTypes) {
    errors.push(`subagents.types and subagents.inline together must be at most ${L.subagentTypes}`);
  }
  return errors.length === n0 ? out : undefined;
}

function readQuickActions(v: unknown, errors: string[]): AgentTemplateQuickAction[] | undefined {
  const L = AGENT_TEMPLATE_LIMITS;
  if (!Array.isArray(v) || v.length > L.quickActions) {
    errors.push(`quickActions must be a list of at most ${L.quickActions} entries`);
    return undefined;
  }
  const n0 = errors.length;
  const out: AgentTemplateQuickAction[] = [];
  v.forEach((e, i) => {
    if (
      isObj(e) &&
      isStr(e.title, L.quickActionTitleChars) &&
      isStr(e.body, L.quickActionBodyChars)
    ) {
      out.push({ title: e.title, body: e.body });
    } else {
      errors.push(
        `quickActions[${i}] must have a title (at most ${L.quickActionTitleChars} characters) and a body (at most ${L.quickActionBodyChars})`,
      );
    }
  });
  return errors.length === n0 ? out : undefined;
}

function readInstructionFiles(
  v: unknown,
  errors: string[],
): AgentTemplateInstructionFile[] | undefined {
  const L = AGENT_TEMPLATE_LIMITS;
  if (!Array.isArray(v) || v.length > L.instructionFiles) {
    errors.push(`instructionFiles must be a list of at most ${L.instructionFiles} entries`);
    return undefined;
  }
  const n0 = errors.length;
  const out: AgentTemplateInstructionFile[] = [];
  let total = 0;
  v.forEach((e, i) => {
    if (
      isObj(e) &&
      typeof e.name === "string" &&
      AGENT_TEMPLATE_INSTRUCTION_FILE_NAME_RE.test(e.name) &&
      typeof e.content === "string"
    ) {
      total += chars(e.content);
      out.push({ name: e.name, content: e.content });
    } else {
      errors.push(`instructionFiles[${i}] must have a name (<name>.md) and a content string`);
    }
  });
  if (errors.length === n0 && total > L.instructionFilesChars) {
    errors.push(`instructionFiles must total at most ${L.instructionFilesChars} characters`);
  }
  return errors.length === n0 ? out : undefined;
}
