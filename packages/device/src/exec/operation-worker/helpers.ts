import type { ExecResult } from "@capybara-hq/plugin-sdk";
import { consentFilePath } from "../../consent/consent-store.js";
import type { OverlayReport } from "../linux-overlay.js";

/** Coalesce an active owned cancellation; a failed attempt never becomes a cached outcome. */
export function createCancellationAttempt(
  attempt: (graceMs: number) => Promise<void>,
): (graceMs: number) => Promise<void> {
  let pending: Promise<void> | undefined;
  return (graceMs) => {
    if (!pending)
      pending = attempt(graceMs).finally(() => {
        pending = undefined;
      });
    return pending;
  };
}

/**
 * The Mach service names a device service may register and look up besides the base profile's
 * (core#843): exactly the one kind the full Chromium build (Playwright's Chrome for Testing,
 * bundle id `com.google.chrome.for.testing`) needs to start,
 * `com.google.chrome.for.testing.MachPortRendezvousServer.<pid>`: the browser process registers
 * it, its helper processes (renderer, GPU, network) look it up to receive their task ports. The
 * pid is only known at run time, hence a prefix ending in the kind's own dot. The server accepts
 * only children the browser launched itself (it checks the client's audit token), so looking up
 * another browser's server reaches nothing.
 *
 * Deliberately not granted: `com.google.chrome.for.testing.apps.<hash>`, a profile's app-shim /
 * second-launch listener. The browser starts without it (its check-in failing is not fatal), and
 * its lookup would let a confined service reach a Chrome for Testing the person runs outside the
 * device (one that opens URLs on request, outside the device's network rules). Nothing broader
 * either: no other Chromium or Google name, no `*`, and only for device service launches
 * (`MacWorkerRequest.service`, built only by the service launcher), never an agent command. A
 * registration is only a name in the per-user bootstrap namespace; it grants no file or network
 * reach, so the service's confinement is otherwise the base profile's.
 */
export const MAC_SERVICE_CHROMIUM_MACH_NAMES: readonly string[] = Object.freeze([
  "com.google.chrome.for.testing.MachPortRendezvousServer.*",
]);

/** The Mach rules a device service launch adds to its network config ({@link MAC_SERVICE_CHROMIUM_MACH_NAMES}). */
export function macServiceMachRules(network: { allowMachLookup?: unknown }): {
  allowMachLookup: string[];
  allowMachRegister: string[];
} {
  const lookup = Array.isArray(network.allowMachLookup)
    ? (network.allowMachLookup as string[])
    : [];
  return {
    allowMachLookup: [...lookup, ...MAC_SERVICE_CHROMIUM_MACH_NAMES],
    allowMachRegister: [...MAC_SERVICE_CHROMIUM_MACH_NAMES],
  };
}

/** The environment of an escalated call: the device program's, minus every `CAPYBARA_` variable. */
export function escalatedEnvironment(
  env: NodeJS.ProcessEnv,
  own: Record<string, string> | undefined,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env))
    if (value !== undefined && !/^CAPYBARA_/i.test(key)) out[key] = value;
  return { ...out, ...own };
}

/** The JVM proxy agent the sandbox runtime points sandboxed JVMs at, inside its package. */
export const JAVA_PROXY_AGENT_JAR = "vendor/java-proxy-agent/srt-proxy-agent.jar";

/**
 * What the worker rechecks right before an outside-sandbox command executes: the binding of the
 * consent it was admitted under, and the consent file of the connection's current login
 * generation that must still carry it.
 */
export function outsideWithdrawal(stateDir: string, binding: string) {
  return { binding, file: consentFilePath(stateDir) };
}

/** The exec result's merge fields from an overlay's report (absent ones left out). */
export function mergeFields(r: OverlayReport | undefined): Partial<ExecResult> {
  if (!r) return {};
  return {
    ...(r.droppedCount ? { dropped: r.dropped, droppedCount: r.droppedCount } : {}),
    ...(r.conflictCount ? { conflicts: r.conflicts, conflictCount: r.conflictCount } : {}),
    ...(r.mergeError ? { mergeError: r.mergeError } : {}),
  };
}
