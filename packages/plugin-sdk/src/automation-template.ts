/**
 * Automation templates (`automations/<name>.json` in a plugin; plugin automation templates spec
 * §4.1): when to wake which of the plugin's agent templates. A member activates a template for
 * themselves; installing the plugin creates nothing. Used by the kernel, the packer and
 * `capybara-plugin check`.
 */
import { createHash } from "node:crypto";
import { z } from "zod";
import type { LocalizedText } from "./tool.js";

/** One clause of an event trigger's filter (the automation filter shape). */
export interface AutomationTemplateFilterClause {
  fact: string;
  op: "eq" | "in" | "contains";
  value: string | number | boolean | string[];
}

/** When the automation fires: this plugin's events (source implied) or a 5-field cron. */
export type AutomationTemplateTrigger =
  | { kind: "event"; types: string[]; filter: AutomationTemplateFilterClause[] }
  | { kind: "cron"; expr: string };

/** A tool the automation is granted: this plugin's extension tool, or a bundled connector template's. */
export interface AutomationTemplateGrant {
  toolKey: string;
  /** The connector template id the tool comes from; absent = the plugin's extension. */
  connector?: string;
}

/** A parsed automation template. Optional fields are absent when the file omits them. */
export interface AutomationTemplate {
  /** `^[a-z0-9][a-z0-9-]{0,63}$`; the type name is `<plugin>:<name>`. */
  name: string;
  title: LocalizedText;
  description: LocalizedText;
  /** An agent template bundled in the same plugin. */
  agent: string;
  prompt: string;
  trigger: AutomationTemplateTrigger;
  /** `subject` needs an event trigger. */
  mode: "new" | "subject";
  grants: AutomationTemplateGrant[];
  /** What a question in an unattended run does; absent = the org's default. */
  unattendedAsk?: "fail" | "wait";
  /** Overrides the org's coalescing window, 1 to 86400 seconds (bounded by the deployment cap). */
  coalesceSeconds?: number;
}

/** Limits of automation templates. */
export const AUTOMATION_TEMPLATE_LIMITS = {
  /** Templates in one plugin. */
  perPlugin: 32,
  /** Characters of the prompt (the automation prompt bound). */
  promptChars: 20_000,
  titleChars: 200,
  descriptionChars: 2000,
  /** Grants of one template (the automation grant bound). */
  grants: 50,
  /** Event types of one trigger. */
  types: 64,
  /** Filter clauses of one trigger. */
  filterClauses: 20,
} as const;

export const AUTOMATION_TEMPLATE_NAME_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;

const L = AUTOMATION_TEMPLATE_LIMITS;
const Localized = (max: number) =>
  z.union([
    z.string().trim().min(1).max(max),
    z
      .object({ en: z.string().trim().min(1).max(max), zh: z.string().trim().min(1).max(max) })
      .strict(),
  ]);
const FilterClause = z
  .object({
    fact: z.string().trim().min(1).max(100),
    op: z.enum(["eq", "in", "contains"]),
    value: z.union([
      z.string().max(500),
      z.number(),
      z.boolean(),
      z.array(z.string().max(500)).max(100),
    ]),
  })
  .strict();
const Trigger = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("event"),
      types: z.array(z.string().trim().min(1).max(100)).min(1).max(L.types),
      filter: z.array(FilterClause).max(L.filterClauses).default([]),
    })
    .strict(),
  z.object({ kind: z.literal("cron"), expr: z.string().trim().min(1).max(200) }).strict(),
]);
const Grant = z
  .object({
    toolKey: z.string().trim().min(1).max(270),
    connector: z.string().trim().min(1).max(64).optional(),
  })
  .strict();
const Template = z
  .object({
    name: z
      .string()
      .regex(AUTOMATION_TEMPLATE_NAME_RE, "name must match ^[a-z0-9][a-z0-9-]{0,63}$"),
    title: Localized(L.titleChars),
    description: Localized(L.descriptionChars),
    agent: z.string().regex(AUTOMATION_TEMPLATE_NAME_RE, "agent must name an agent template"),
    prompt: z.string().trim().min(1).max(L.promptChars),
    trigger: Trigger,
    mode: z.enum(["new", "subject"]),
    grants: z.array(Grant).max(L.grants).default([]),
    unattendedAsk: z.enum(["fail", "wait"]).optional(),
    coalesceSeconds: z.number().int().min(1).max(86_400).optional(),
  })
  .strict();

const issuePath = (path: PropertyKey[]) => (path.length ? `${path.map(String).join(".")}: ` : "");

/**
 * Parses an automation template file (JSON). Returns the template, or every problem found
 * (English, for the plugin author or an admin). Cross-references to the rest of the plugin are
 * checked by {@link crossCheckAutomationTemplates}. Never throws.
 */
export function parseAutomationTemplate(
  text: string,
): { template: AutomationTemplate } | { errors: string[] } {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { errors: ["an automation template must be a JSON object"] };
  }
  const r = Template.safeParse(raw);
  if (!r.success) return { errors: r.error.issues.map((i) => `${issuePath(i.path)}${i.message}`) };
  const t = r.data as AutomationTemplate;
  const errors: string[] = [];
  if (t.mode === "subject" && t.trigger.kind !== "event")
    errors.push("mode subject needs an event trigger");
  if (t.grants.some((g) => g.toolKey.startsWith("network:")))
    errors.push("grants cannot name network hosts");
  if (new Set(t.grants.map((g) => `${g.connector ?? ""}/${g.toolKey}`)).size !== t.grants.length) {
    errors.push("grants must be distinct");
  }
  return errors.length ? { errors } : { template: t };
}

function canonical(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(canonical);
  if (v !== null && typeof v === "object") {
    return Object.fromEntries(
      Object.keys(v as object)
        .sort()
        .map((k) => [k, canonical((v as Record<string, unknown>)[k])]),
    );
  }
  return v;
}

/** `sha256-<hex>` of the template's canonical JSON: what upgrades compare. */
export function automationTemplateHash(t: AutomationTemplate): string {
  return `sha256-${createHash("sha256")
    .update(JSON.stringify(canonical(t)))
    .digest("hex")}`;
}

/** What the rest of the plugin offers, for {@link crossCheckAutomationTemplates}. */
export interface AutomationTemplateContext {
  /** Agent template names bundled in the plugin. */
  agentNames: ReadonlySet<string>;
  /** `permissions.triggers.emit` types. */
  emitTypes: ReadonlySet<string>;
  /** Connector template ids bundled in the plugin. */
  connectorTemplateIds: ReadonlySet<string>;
  /** Tool keys of the plugin's extension; absent = not known here (not checked). */
  ownToolKeys?: ReadonlySet<string>;
}

function checkTemplateGrants(
  grants: readonly AutomationTemplateGrant[],
  at: string,
  ctx: AutomationTemplateContext,
  errors: string[],
): void {
  for (const g of grants) {
    if (g.connector !== undefined) {
      if (!ctx.connectorTemplateIds.has(g.connector)) {
        errors.push(`${at}: connector ${g.connector} is not a connector template of this plugin`);
      }
    } else if (ctx.ownToolKeys && !ctx.ownToolKeys.has(g.toolKey)) {
      errors.push(`${at}: tool ${g.toolKey} is not a tool of this plugin`);
    }
  }
}

function checkTemplateEvents(
  trigger: AutomationTemplateTrigger,
  at: string,
  ctx: AutomationTemplateContext,
  errors: string[],
): void {
  if (trigger.kind !== "event") return;
  for (const type of trigger.types) {
    if (!ctx.emitTypes.has(type)) {
      errors.push(`${at}: event type ${type} is not declared in permissions.triggers.emit`);
    }
  }
}

/**
 * Checks templates against the rest of their plugin (spec §4.1): the agent is bundled, event types
 * are declared in `permissions.triggers.emit`, grants name only this plugin's tools, at most
 * {@link AUTOMATION_TEMPLATE_LIMITS.perPlugin} templates, distinct names. Returns problems (English).
 */
export function crossCheckAutomationTemplates(
  templates: readonly AutomationTemplate[],
  ctx: AutomationTemplateContext,
): string[] {
  const errors: string[] = [];
  if (templates.length > L.perPlugin) {
    errors.push(`a plugin may bundle at most ${L.perPlugin} automation templates`);
  }
  const seen = new Set<string>();
  for (const t of templates) {
    const at = `automation template ${t.name}`;
    if (seen.has(t.name)) errors.push(`${at}: duplicate name`);
    seen.add(t.name);
    if (!ctx.agentNames.has(t.agent))
      errors.push(`${at}: agent ${t.agent} is not an agent template of this plugin`);
    checkTemplateEvents(t.trigger, at, ctx, errors);
    checkTemplateGrants(t.grants, at, ctx, errors);
  }
  return errors;
}
