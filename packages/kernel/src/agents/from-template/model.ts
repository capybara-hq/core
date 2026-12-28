import {
  type AgentTemplate,
  type AgentTemplateTier,
  type ModelParameter,
  validateParams,
} from "@capybara-hq/plugin-sdk";
import type { ModelParams, ModelRef } from "../definition.js";
import type { PlannedModel, PlanOptions } from "./types.js";

/** `provider/model` -> a model ref; null when malformed. */
function parseModelRef(s: string): ModelRef | null {
  const i = s.indexOf("/");
  if (i <= 0 || i === s.length - 1) return null;
  return { provider: s.slice(0, i), model: s.slice(i + 1) };
}

type Choice = PlannedModel & { decl: ModelParameter[] };

/** P4-4: `modelRef` when usable, else the tier's purpose, else the org's default chat model. */
async function autoModel(t: AgentTemplate, opts: PlanOptions): Promise<Choice | null> {
  const fromRef = t.modelRef === undefined ? null : parseModelRef(t.modelRef);
  if (fromRef !== null) {
    const decl = await opts.resolveModel(fromRef);
    if (decl !== null) return { ref: fromRef, params: {}, source: "modelRef", decl };
  }
  const tier: AgentTemplateTier = t.model ?? "inherit";
  if (tier !== "inherit") {
    const target = await opts.purpose(`subagent_${tier}`);
    if (target !== null) {
      const decl = await opts.resolveModel(target.model);
      if (decl !== null) {
        return { ref: target.model, params: { ...target.params }, source: "tier", decl };
      }
    }
  }
  const def = await opts.defaultModel();
  if (def === null) return null;
  const decl = await opts.resolveModel(def);
  return decl === null ? null : { ref: def, params: {}, source: "default", decl };
}

/** A template `effort` on a choice: the model parameter when declared and valid (P4-4). */
function withEffort(c: Choice | null, effort: AgentTemplate["effort"]): PlannedModel | null {
  if (c === null) return null;
  const params: ModelParams = { ...c.params };
  if (effort !== undefined) {
    const decl = c.decl.find((p) => p.standard === "effort");
    if (decl !== undefined && validateParams([decl], { [decl.key]: effort }).ok) {
      params[decl.key] = effort;
    }
  }
  return { ref: c.ref, params, source: c.source };
}

/**
 * Resolves the automatic model choice and the effective model (P4-4), recording `effort` in
 * `dropped` when the chosen model does not accept it.
 */
export async function planModel(
  t: AgentTemplate,
  opts: PlanOptions,
  dropped: string[],
): Promise<{ auto: PlannedModel | null; model: PlannedModel | null }> {
  const autoChoice = await autoModel(t, opts);
  const auto = withEffort(autoChoice, t.effort);
  let model = auto;
  if (
    opts.model !== undefined &&
    (auto === null ||
      auto.ref.provider !== opts.model.provider ||
      auto.ref.model !== opts.model.model)
  ) {
    const decl = (await opts.resolveModel(opts.model)) ?? [];
    model = withEffort({ ref: opts.model, params: {}, source: "chosen", decl }, t.effort);
  }
  // a standard knob's key is its name (`effort`)
  if (t.effort !== undefined && model?.params.effort !== t.effort) dropped.push("effort");
  return { auto, model };
}
