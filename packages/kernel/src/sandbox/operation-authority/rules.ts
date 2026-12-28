import { randomUUID } from "node:crypto";
import { posix } from "node:path";
import {
  type DeviceProviderDeclarations,
  type OperationRules,
  parseOperationRules,
} from "@capybara-hq/plugin-sdk";
import { permissionCodePointCompare } from "../../conversations/events.js";
import { ApiError } from "../../errors.js";
import { baselineRules } from "../operation-rules.js";
import {
  PermissionAdmissionUnavailable,
  type PermissionAvailability,
  type PermissionAvailabilityCause,
} from "../permission-availability.js";
import type { PermissionReviewSnapshot } from "../permission-call-types.js";
import type { AppliedEnvironment } from "../permission-context-types.js";
import {
  ESCALATION_UNATTENDED_WHY,
  escalationCeilingWhy,
  escalationRuntimeWhy,
} from "../review/permission-candidate.js";
import { ruleCapRefusal } from "../rule-caps.js";
import type { SandboxUseContext } from "../use-context.js";
import type { ReadDeviceFacts, SandboxAuthorityOperation, WithheldScope } from "./types.js";

const UNPROVED_ENVIRONMENT =
  "The device's installed environment is not verified yet; it is checked when the device starts";

export const RUNTIME_CAUSE: PermissionAvailabilityCause = { kind: "runtime" };

/** Why a device with an owner works nowhere: its working root is one the machine refuses. */
export const OWNER_ROOT_REFUSED =
  "The conversation's project directory is one this computer never lets the agent write (a system, secret or protected directory); choose another project";

const VALID_OPERATIONS: ReadonlySet<string> = new Set([
  "exec",
  "readFile",
  "writeFile",
  "stat",
  "list",
  "scan",
  "backgroundStart",
]);

/**
 * PermissionFacts withholds wider, pending and unrepresentable installations. The remaining
 * instance boundary is already a subset of the target. Combining their patterns can exceed the
 * wire limit even when both represent exactly the same destinations.
 */
export function installedNetwork(
  target: PermissionReviewSnapshot["policy"]["network"],
  outer: AppliedEnvironment["outerNetwork"] | undefined,
) {
  if (!outer) return { kind: "allowlist" as const, hosts: [] };
  if (outer.kind === "host-environment" || outer.kind === "open-public") return target;
  return { kind: "allowlist" as const, hosts: outer.kind === "none" ? [] : [...outer.hosts] };
}

/** Context and admission require the same installed environment. */
export function withheldScope(input: {
  availability: PermissionAvailability;
  workingRoot: string;
  projectPath: string | null;
  applied: AppliedEnvironment | null;
}): WithheldScope | null {
  const { availability, applied } = input;
  if (availability.state === "unprobed") return { state: "unprobed", reason: availability.reason };
  if (availability.state === "unsupported")
    return {
      state: "unsupported",
      reason: availability.reason,
      cause: availability.cause ?? RUNTIME_CAUSE,
    };
  if (
    applied === null ||
    (input.projectPath === null && input.workingRoot !== applied.roots.workspace)
  )
    return { state: "unprobed", reason: UNPROVED_ENVIRONMENT };
  return null;
}

/** The write roots of owner rules as a list (an owner device's rules never name `instance`). */
export const writableOf = (rules: OperationRules): string[] =>
  rules.writeRoots === "instance" ? [] : [...rules.writeRoots];

/** An absolute, normalized posix path without a trailing `/` (except `/` itself). */
export const instanceRoots = (workingRoot: string): string[] =>
  [...new Set(["/", workingRoot])].sort(permissionCodePointCompare);

export const plainAbsolute = (p: string): boolean =>
  posix.isAbsolute(p) && posix.normalize(p) === p && (p === "/" || !p.endsWith("/"));

/**
 * The write directories admitted for an operation or recorded in a permission context: an owner
 * device's rules, an instance boundary's roots, or the working root.
 */
export function resolveWriteDirectories(
  rules: OperationRules | null,
  boundary: ReadDeviceFacts["sandbox"]["boundary"],
  workingRoot: string,
  sortOwnerRoots = false,
): string[] {
  if (rules) {
    const dirs = writableOf(rules);
    return sortOwnerRoots ? dirs.sort(permissionCodePointCompare) : dirs;
  }
  if (boundary === "instance") return instanceRoots(workingRoot);
  return [workingRoot];
}

/**
 * Why this call could not run outside the sandbox (per-call escalation): an unattended run, a
 * runtime state that withholds scope, or the device's outside-sandbox ceiling.
 */
export function resolveEscalationRefusal(input: {
  unattended: boolean;
  taskApproval: boolean;
  withheld: WithheldScope | null;
  outsideSandboxCeiling: boolean;
  sandbox: ReadDeviceFacts["sandbox"];
  description: ReadDeviceFacts["description"];
}): string | null {
  if (input.unattended && !input.taskApproval) return ESCALATION_UNATTENDED_WHY;
  if (input.withheld) return escalationRuntimeWhy(input.withheld.reason);
  if (!input.outsideSandboxCeiling) {
    return escalationCeilingWhy({
      layer: input.sandbox.layer.outsideSandbox,
      boundary: input.sandbox.boundary,
      description: input.description,
    });
  }
  return null;
}

/** The recorded context's network scope and allowlist host count (matching {@link operationRulesFor}). */
export function resolveContextNetwork(
  networkMode: ReadDeviceFacts["sandbox"]["networkMode"],
  installed: ReturnType<typeof installedNetwork>,
): {
  network: { kind: "open-public" } | { kind: "allowlist"; hosts: string[] } | { kind: "none" };
  hostsCount: number;
} {
  const kind = networkMode === "none" ? "none" : installed.kind;
  const hosts =
    kind === "allowlist" ? [...new Set(installed.hosts)].sort(permissionCodePointCompare) : [];
  if (kind === "open-public") return { network: { kind: "open-public" }, hostsCount: 0 };
  if (hosts.length > 0) return { network: { kind: "allowlist", hosts }, hostsCount: hosts.length };
  return { network: { kind: "none" }, hostsCount: 0 };
}

/** Build provider rules only from locked facts and the exact call decision. */
export function operationRulesFor(
  declarations: DeviceProviderDeclarations,
  network: { kind: "open-public" | "allowlist"; hosts: readonly string[] },
  writeRoots: readonly string[],
  privateHosts: readonly string[],
  outsideSandbox = false,
): OperationRules {
  const baseline = baselineRules(declarations, network);
  if (outsideSandbox && (!declarations.owner || !declarations.outsideSandbox))
    throw new ApiError("forbidden", "This provider cannot run outside the sandbox");
  if (!declarations.owner) return baseline;
  const hosts = declarations.privateHosts ? privateHosts : [];
  const full = ruleCapRefusal({ writeRoots, privateHosts: hosts });
  if (full !== null) throw new ApiError("forbidden", full);
  return parseOperationRules({
    ...baseline,
    writeRoots: [...new Set(writeRoots)].sort(permissionCodePointCompare),
    privateHosts: [...new Set(hosts)].sort(permissionCodePointCompare),
    ...(outsideSandbox && { outsideSandbox: true }),
  });
}

/** Assemble the admitted operation scope and provider rules from a locked review snapshot. */
export function buildOperationScope(
  ctx: SandboxUseContext,
  operation: SandboxAuthorityOperation,
  f: PermissionReviewSnapshot,
  escalated = false,
) {
  if (!VALID_OPERATIONS.has(operation))
    throw new ApiError("forbidden", "Unknown sandbox operation");
  // The recorded context withholds its scope for exactly these states (B-16).
  if (f.admissionRefusal) {
    // A device that cannot run scoped work is the typed pre-effect refusal: the model gets the
    // kernel's text for its cause, never the generic "may not have completed" one.
    if (f.availability.state === "unsupported")
      throw new PermissionAdmissionUnavailable(
        f.availability.cause ?? RUNTIME_CAUSE,
        f.admissionRefusal,
      );
    throw new ApiError("forbidden", f.admissionRefusal);
  }
  const operationId = randomUUID();
  const availability = f.availability as PermissionAvailability;
  if (availability.state !== "supported" || availability.declarations.owner !== !!f.owner)
    throw new ApiError("device.unavailable", "Device provider declarations changed");
  if (escalated && !f.outsideSandboxCeiling)
    throw new ApiError("forbidden", "Running outside the sandbox requires current consent");
  return {
    operationId,
    admitBeforeMs: Date.now() + 30000,
    deviceId: ctx.deviceId,
    rootConversationId: f.rootConversationId,
    profileRevision: f.profileRevision,
    ceilingRevision: f.authorityRevision,
    profile: f.profile,
    actor: ctx.actor,
    rules: operationRulesFor(
      availability.declarations,
      {
        kind: f.network === "open-public" ? "open-public" : "allowlist",
        hosts: f.network === "allowlist" ? f.baseHosts : [],
      },
      f.baseWriteDirectories,
      f.privateHosts ?? [],
      escalated,
    ),
  };
}
