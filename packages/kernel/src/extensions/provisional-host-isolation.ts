import type { KernelConfig } from "../config/schema.js";
import type { HostIsolation } from "./execution-realm.js";

/**
 * The host's isolation state for permission review, provisional (extension permission model plan
 * task 1.3a): `available` when `extensionHost.isolation` is configured, `not_configured`
 * otherwise. It never reports `failing`: the supervisor's preflight and readiness are plan task
 * 1.4j's isolation status projection, which replaces this function. Until then a review on a
 * host whose configured supervisor fails shows the revision as isolated, and admission keeps
 * failing it closed as today.
 */
export function provisionalHostIsolation(
  config: Pick<KernelConfig, "extensionHost">,
): HostIsolation {
  return config.extensionHost.isolation ? "available" : "not_configured";
}
