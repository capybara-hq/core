import { createHash } from "node:crypto";
import { strictRecord } from "../device-control-fields.js";
import { findMode, selectLocalAgentMode } from "../local-agent-mode.js";
import { sortedJson } from "../sorted-json.js";

export type LocalAgentKind = "claude" | "codex" | "agy" | "copilot" | "qwen" | "kimi";
export type LocalAgentMode =
  | "manual"
  | "acceptEdits"
  | "auto"
  | "plan"
  | "bypassPermissions"
  | "default"
  | "untrusted"
  | "read-only"
  | "full-access"
  | "accept-edits"
  | "yolo"
  | "allow-all"
  | "auto-edit";
export type LocalAgentTier = "read-only" | "ask" | "edits" | "auto" | "full";

export interface LocalAgentModeSpec {
  readonly id: LocalAgentMode;
  readonly tier: LocalAgentTier;
  readonly native: {
    readonly launchArgs: readonly string[];
    readonly sessionMode?: string;
    readonly settings?: Readonly<Record<string, string>>;
  };
}

export interface LocalAgentSpec {
  readonly kind: LocalAgentKind;
  readonly personDefault: string;
  readonly agentDefault?: string;
  readonly modes: readonly LocalAgentModeSpec[];
}

const specs = [
  {
    kind: "claude",
    personDefault: "manual",
    agentDefault: "bypassPermissions",
    modes: [
      { id: "manual", tier: "ask", native: { launchArgs: ["--permission-mode", "manual"] } },
      { id: "plan", tier: "read-only", native: { launchArgs: ["--permission-mode", "plan"] } },
      {
        id: "acceptEdits",
        tier: "edits",
        native: { launchArgs: ["--permission-mode", "acceptEdits"] },
      },
      { id: "auto", tier: "auto", native: { launchArgs: ["--permission-mode", "auto"] } },
      {
        id: "bypassPermissions",
        tier: "full",
        native: { launchArgs: ["--dangerously-skip-permissions"] },
      },
    ],
  },
  {
    kind: "codex",
    personDefault: "read-only",
    agentDefault: "full-access",
    modes: [
      {
        id: "read-only",
        tier: "read-only",
        native: {
          launchArgs: [],
          settings: { approvalPolicy: "on-request", sandbox: "read-only" },
        },
      },
      {
        id: "untrusted",
        tier: "ask",
        native: {
          launchArgs: [],
          settings: { approvalPolicy: "untrusted", sandbox: "workspace-write" },
        },
      },
      // Pending real-machine verification: sandboxed commands may make this tier auto.
      {
        id: "default",
        tier: "edits",
        native: {
          launchArgs: [],
          settings: { approvalPolicy: "on-request", sandbox: "workspace-write" },
        },
      },
      {
        id: "full-access",
        tier: "full",
        native: {
          launchArgs: [],
          settings: { approvalPolicy: "never", sandbox: "danger-full-access" },
        },
      },
    ],
  },
  {
    kind: "agy",
    personDefault: "default",
    agentDefault: "yolo",
    modes: [
      { id: "default", tier: "ask", native: { launchArgs: [], sessionMode: "default" } },
      { id: "plan", tier: "read-only", native: { launchArgs: [], sessionMode: "plan" } },
      {
        id: "accept-edits",
        tier: "edits",
        native: { launchArgs: [], sessionMode: "accept-edits" },
      },
      { id: "auto", tier: "auto", native: { launchArgs: [], sessionMode: "auto" } },
      { id: "yolo", tier: "full", native: { launchArgs: ["--dangerously-skip-permissions"] } },
    ],
  },
  {
    kind: "copilot",
    personDefault: "default",
    agentDefault: "allow-all",
    modes: [
      { id: "default", tier: "ask", native: { launchArgs: [], sessionMode: "agent" } },
      { id: "plan", tier: "read-only", native: { launchArgs: [], sessionMode: "plan" } },
      {
        id: "allow-all",
        tier: "full",
        native: { launchArgs: ["--allow-all"], sessionMode: "agent" },
      },
    ],
  },
  {
    kind: "qwen",
    personDefault: "default",
    agentDefault: "yolo",
    modes: [
      { id: "default", tier: "ask", native: { launchArgs: ["--approval-mode", "default"] } },
      { id: "plan", tier: "read-only", native: { launchArgs: ["--approval-mode", "plan"] } },
      { id: "auto-edit", tier: "edits", native: { launchArgs: ["--approval-mode", "auto-edit"] } },
      { id: "auto", tier: "auto", native: { launchArgs: ["--approval-mode", "auto"] } },
      { id: "yolo", tier: "full", native: { launchArgs: ["--approval-mode", "yolo"] } },
    ],
  },
  {
    kind: "kimi",
    personDefault: "default",
    agentDefault: "auto",
    modes: [
      { id: "default", tier: "ask", native: { launchArgs: [], sessionMode: "default" } },
      { id: "plan", tier: "read-only", native: { launchArgs: [], sessionMode: "plan" } },
      { id: "yolo", tier: "auto", native: { launchArgs: [], sessionMode: "yolo" } },
      { id: "auto", tier: "full", native: { launchArgs: [], sessionMode: "auto" } },
    ],
  },
] as const satisfies readonly LocalAgentSpec[];

/** A proposed launch or mode change. Only the kernel can authorize it. */
export interface TargetLaunch {
  agent: LocalAgentKind;
  mode: LocalAgentMode;
}

export interface LocalAgentModePolicy extends TargetLaunch {
  tier: LocalAgentTier;
  mayAsk: boolean;
  elevated: boolean;
  requiresGrant: boolean;
  requiresOwnerReview: boolean;
}

function explicitMode(kind: LocalAgentKind, native: LocalAgentModeSpec["native"]): boolean {
  const { settings, sessionMode, launchArgs } = native;
  switch (kind) {
    case "codex":
      return !!settings?.approvalPolicy?.trim() && !!settings.sandbox?.trim();
    case "agy":
      return !!sessionMode?.trim() || launchArgs.includes("--dangerously-skip-permissions");
    case "kimi":
    case "copilot":
      return !!sessionMode?.trim();
    case "claude":
    case "qwen": {
      if (kind === "claude" && launchArgs.includes("--dangerously-skip-permissions")) return true;
      const flag = kind === "claude" ? "--permission-mode" : "--approval-mode";
      const index = launchArgs.indexOf(flag);
      const value = launchArgs[index + 1]?.trim();
      return index >= 0 && !!value && !value.startsWith("-");
    }
  }
}

/** Validate a proposed mode table without changing the built-in policy. */
export function assertLocalAgentSpecs(table: readonly LocalAgentSpec[]): void {
  const kinds = new Set<string>();
  for (const { kind, modes, personDefault, agentDefault } of table) {
    if (kinds.has(kind) || !modes.length)
      throw new TypeError("Duplicate or empty local agent kind");
    kinds.add(kind);
    const ids = new Set<string>();
    const mappings = new Set<string>();
    for (const { id, native } of modes) {
      if (!/^[A-Za-z0-9_-]{1,128}$/.test(id) || ids.has(id))
        throw new TypeError("Invalid or duplicate local agent mode");
      ids.add(id);
      const mapping = sortedJson(native);
      if (mappings.has(mapping)) throw new TypeError("Duplicate native mode mapping");
      mappings.add(mapping);
      if (!explicitMode(kind, native)) throw new TypeError("Missing explicit native mode");
    }
    const person = modes.find((m) => m.id === personDefault);
    if (person?.tier !== "ask" && person?.tier !== "read-only")
      throw new TypeError("Invalid person default");
    const full = modes.filter((m) => m.tier === "full");
    if (agentDefault === undefined ? full.length > 0 : !full.some((m) => m.id === agentDefault))
      throw new TypeError("Invalid agent default");
  }
}

function findAgent(table: readonly LocalAgentSpec[], agent: string): LocalAgentSpec {
  const spec = table.find((s) => s.kind === agent);
  if (!spec) throw new TypeError("Unknown local agent");
  return spec;
}

function freezeTable(value: unknown): void {
  if (value && typeof value === "object") {
    for (const child of Object.values(value)) freezeTable(child);
    Object.freeze(value);
  }
}
freezeTable(specs);
assertLocalAgentSpecs(specs);

export function localAgentSpecs(): readonly LocalAgentSpec[] {
  return specs;
}

/** Shared policy for kernel and daemon. Every agent launch and turn needs a covering grant. */
export function localAgentModePolicy(
  agent: string,
  initiator: "person" | "agent",
  mode?: string,
): LocalAgentModePolicy {
  const spec = findAgent(specs, agent);
  const { id, tier } = selectLocalAgentMode(spec, initiator, mode);
  const elevated = tier === "full";
  return Object.freeze({
    agent: spec.kind,
    mode: id,
    tier,
    mayAsk: !elevated,
    elevated,
    requiresGrant: initiator === "agent",
    requiresOwnerReview: initiator === "person" && elevated,
  });
}

/** Canonical digest input for the mode and native mapping the daemon will apply. */
export function canonicalLocalAgentMode(
  kind: LocalAgentKind,
  mode: string,
  tier: LocalAgentTier,
  native: LocalAgentModeSpec["native"],
): string {
  return sortedJson({ v: 1, kind, mode, tier, native });
}

export function localAgentModeDigest(kind: string, mode: string): string {
  const spec = findAgent(specs, kind);
  const { tier, native } = findMode(spec, mode);
  return createHash("sha256")
    .update(canonicalLocalAgentMode(spec.kind, mode, tier, native))
    .digest("hex");
}

/** Validate a concrete proposal. The caller resolves defaults before requesting admission. */
export function parseTargetLaunch(value: unknown): TargetLaunch {
  const o = strictRecord(value, ["agent", "mode"], "launch");
  if (typeof o.agent !== "string" || typeof o.mode !== "string")
    throw new TypeError("launch needs agent and mode");
  const { agent, mode } = localAgentModePolicy(o.agent, "person", o.mode);
  return Object.freeze({ agent, mode });
}
