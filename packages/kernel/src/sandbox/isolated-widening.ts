import {
  type DeviceProviderDeclarations,
  type OperationRules,
  type SandboxLimits,
  SandboxScopeDeniedError,
} from "@capybara-hq/plugin-sdk";
import type { DeviceLimits } from "./modes.js";
import { providerLimits } from "./modes.js";
import { baselineRules } from "./operation-rules.js";

/**
 * D2's resolution (5.3a gate G2a, wiring design "The 5.3a marking"). The PostgreSQL authority can
 * change after a capture's last read, so work admitted just before a withdrawal can still reach
 * the machine. An isolated revision therefore never sends work that widens device access:
 *
 * - (a) an exec or background start that would run outside the sandbox (`rules.outsideSandbox`);
 * - (b) a one-time approval (`authoritySource: "once"`), which grants past the standing grant;
 * - (c') a create wider, on any axis, than the device's authority recomputed for this call by
 *   {@link SandboxService.deviceLimits} (the same reads the lease path uses for `want`).
 *
 * Each is refused before any capture, with no frame. Ordinary in-sandbox work under the applied
 * limits keeps the same last-read race as in process. Widening stays in process until the device
 * protocol enforces an authority generation at the effect boundary.
 */
export const ISOLATED_WIDENING_MESSAGE =
  "This request widens device access, which isolated device providers cannot do yet. Ask the device's owner to run it with approval in the Capybara app, or run it inside the sandbox under the device's current limits.";

/** Reads the device's authority for a create (`SandboxService.deviceLimits`, never a copy). */
export type DeviceLimitsReader = (device: {
  orgId: string;
  deviceId: string;
}) => Promise<DeviceLimits>;

function widening(): never {
  throw new SandboxScopeDeniedError(ISOLATED_WIDENING_MESSAGE);
}

const CREATE_FIELDS = new Set([
  "name",
  "image",
  "limits",
  "rules",
  "fileSystem",
  "fence",
  "signal",
]);
const LIMIT_FIELDS = ["cpu", "memoryMb", "diskMb", "maxCommandSeconds"] as const;
const RULE_FIELDS = new Set(["writeRoots", "privateHosts", "publicNetwork", "outsideSandbox"]);

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const strings = (v: unknown): v is string[] =>
  Array.isArray(v) && v.every((s) => typeof s === "string");
const within = (got: readonly string[], allowed: readonly string[]) =>
  got.every((s) => allowed.includes(s));

/** (a) and (b): an exec or background start's own rules and approval. */
export function assertExecNotWidening(req: unknown): void {
  if (!isRecord(req) || !isRecord(req.rules)) widening();
  if (req.rules.outsideSandbox !== undefined) widening();
  if (req.authoritySource !== undefined && req.authoritySource !== "auto") widening();
}

/** Whether `limits` is a structural subset of `reference` (exactly its four numbers, none more). */
function limitsWithin(limits: unknown, reference: SandboxLimits): boolean {
  if (!isRecord(limits)) return false;
  const keys = Object.keys(limits);
  if (
    keys.length !== LIMIT_FIELDS.length ||
    !keys.every((k) => (LIMIT_FIELDS as readonly string[]).includes(k))
  )
    return false;
  return LIMIT_FIELDS.every((k) => {
    const v = limits[k];
    return typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= reference[k];
  });
}

/** Whether `rules` is a structural subset of `reference` on every axis. */
function rulesWithin(rules: unknown, reference: OperationRules): boolean {
  if (!isRecord(rules) || !Object.keys(rules).every((k) => RULE_FIELDS.has(k))) return false;
  if (rules.outsideSandbox !== undefined) return false;
  const { writeRoots, privateHosts, publicNetwork } = rules;
  // write roots: the instance's own, or only roots the baseline allows
  if (reference.writeRoots === "instance") {
    if (writeRoots !== "instance") return false;
  } else if (!strings(writeRoots) || !within(writeRoots, reference.writeRoots)) return false;
  if (!strings(privateHosts) || !within(privateHosts, reference.privateHosts)) return false;
  if (publicNetwork === "open") return reference.publicNetwork === "open";
  if (!isRecord(publicNetwork) || Object.keys(publicNetwork).join() !== "allowlist") return false;
  const hosts = publicNetwork.allowlist;
  if (!strings(hosts)) return false;
  // an allowlist is narrower than open, and within a reference allowlist only by its hosts
  return reference.publicNetwork === "open" || within(hosts, reference.publicNetwork.allowlist);
}

/**
 * (c'): a create's limits and rules within the device's current authority. `read` is the shared
 * {@link DeviceLimitsReader}; a read failure refuses.
 */
export async function assertCreateNotWidening(
  args: unknown,
  device: { orgId: string; deviceId: string },
  declarations: DeviceProviderDeclarations,
  read: DeviceLimitsReader | undefined,
): Promise<void> {
  if (!isRecord(args) || !Object.keys(args).every((k) => CREATE_FIELDS.has(k)) || !read) widening();
  let reference: { limits: SandboxLimits; rules: OperationRules };
  try {
    const want = await read(device);
    reference = { limits: providerLimits(want), rules: baselineRules(declarations, want.network) };
  } catch {
    return widening();
  }
  if (!limitsWithin(args.limits, reference.limits) || !rulesWithin(args.rules, reference.rules))
    widening();
}
