import type { ToolAnnotations, ToolSpec } from "@capybara-hq/plugin-sdk";

/** The default inferred for a tool that has no explicit policy. */
export function policyFromAnnotations(annotations: ToolAnnotations | undefined): "allow" | "ask" {
  return annotations?.readOnlyHint === true ? "allow" : "ask";
}

/** The reviewed default shared by execution and the organization tool views. */
export function extensionToolPolicies(
  spec: ToolSpec,
  silent: (name: string) => boolean,
): { requested: "allow" | "ask"; effective: "allow" | "ask" } {
  const requested = spec.defaultPolicy ?? policyFromAnnotations(spec.annotations);
  return { requested, effective: requested === "allow" && silent(spec.name) ? "allow" : "ask" };
}
