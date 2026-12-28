// Creating an agent from a template (plugin scope phase 4, rulings P4-3…P4-6, P4-8): what a
// template carries into a new agent, resolved against the org's state at preview and again at
// create. Pure resolution over read snapshots: the database reads go through `db`, the replica's
// extension state and the model lookups through `opts`; nothing is written here.
import { createHash } from "node:crypto";
import type { KernelSchemaDb } from "../db/kernel-schema.js";
import { canonicalJson } from "../tools/canonical-json.js";
import {
  AgentDefinitionSchema,
  canonicalDisabledSkills,
  canonicalDisabledTools,
} from "./definition.js";
import { planConnectors } from "./from-template/connectors.js";
import { planContent, planSkills, planTools } from "./from-template/content-tools-skills.js";
import { planModel } from "./from-template/model.js";
import { planSubagents, planToolPoliciesAndInlineTools } from "./from-template/subagents.js";
import type {
  PlanItem,
  PlanItemKind,
  PlanItemState,
  PlannedDefinition,
  PlanOptions,
  TemplatePlan,
} from "./from-template/types.js";
import { joinInstructionFiles } from "./instruction-files.js";
import { ProfileInputSchema } from "./profile.js";
import type { TemplateRow } from "./templates.js";

export {
  cutUtf16,
  type ModelSource,
  type PlanItem,
  type PlanItemKind,
  type PlanItemState,
  type PlannedDefinition,
  type PlannedModel,
  type PlanOptions,
  pendingKeyOf,
  type TemplatePlan,
} from "./from-template/types.js";

/**
 * Resolves what `row`'s template carries into a new agent of `orgId` (P4-4, P4-5, P4-6). Never
 * throws for the org's state: what does not resolve is listed and left out, and text is cut to
 * the kernel's limits; the result is checked against the agent and profile schemas.
 */
export async function planFromTemplate(
  db: KernelSchemaDb,
  orgId: string,
  row: TemplateRow,
  opts: PlanOptions,
): Promise<TemplatePlan> {
  const t = row.template;
  const items: PlanItem[] = [];
  const dropped: string[] = [];
  const item = (kind: PlanItemKind, name: string, state: PlanItemState, reason?: string) =>
    items.push({ kind, name, state, ...(reason !== undefined && { reason }) });

  const { files, instructions, description, quickActions } = planContent(t, item, dropped);
  const { disallowed, disabled } = planTools(t, opts, item);
  const { usable, disabledSkills } = await planSkills(db, orgId, t, row.plugin, item, dropped);
  const { pendingConnectors, slugs, connectorPolicies } = await planConnectors(
    db,
    orgId,
    row,
    t,
    disallowed,
    disabled,
    item,
    dropped,
  );
  const subagents = await planSubagents(db, orgId, row, t, usable, disabled, items, item, dropped);
  const toolPolicies = planToolPoliciesAndInlineTools(
    t,
    opts,
    disabled,
    slugs,
    connectorPolicies,
    subagents,
    dropped,
  );

  const definition: PlannedDefinition = {
    name: row.name.slice(0, 80),
    avatarUrl: null,
    ...(instructions === undefined ? { instructionFiles: files } : { instructions }),
    fallback: null,
    fallbackParams: {},
    disabledTools: canonicalDisabledTools(disabled),
    toolPolicies,
    disabledSkills: canonicalDisabledSkills(disabledSkills),
    ...(subagents !== undefined && { subagents }),
    ...(pendingConnectors.length > 0 && { pendingConnectors }),
  };
  const profile = { description, quickActions };
  const { auto, model } = await planModel(t, opts, dropped);

  // the result fits the kernel's schemas; a residue here is a bug in the cutting above
  const check = AgentDefinitionSchema.safeParse({
    ...definition,
    instructions: definition.instructions ?? joinInstructionFiles(files),
    model: model?.ref ?? { provider: "none", model: "none" },
    modelParams: model?.params ?? {},
  });
  const checkProfile = ProfileInputSchema.safeParse(profile);
  if (!check.success || !checkProfile.success) {
    const issues = [...(check.error?.issues ?? []), ...(checkProfile.error?.issues ?? [])];
    throw new Error(
      `template ${row.id} v${row.version} planned outside the agent schema: ${issues
        .map((x) => `${x.path.join(".")}: ${x.message}`)
        .join("; ")}`,
    );
  }

  const baseHash = createHash("sha256")
    .update(
      canonicalJson({
        templateId: row.id,
        version: row.version,
        definition,
        profile,
        items,
        dropped: dropped.filter((d) => d !== "effort"),
      }),
    )
    .digest("hex");
  const modelHash = createHash("sha256")
    .update(canonicalJson(auto === null ? null : { ref: auto.ref, params: auto.params }))
    .digest("hex")
    .slice(0, 16);
  return {
    definition,
    profile,
    model,
    auto,
    items,
    dropped,
    baseHash,
    modelHash,
    hash: `${baseHash}.${modelHash}`,
  };
}
