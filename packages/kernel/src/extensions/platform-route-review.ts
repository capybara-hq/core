import { publicEndpointInputs } from "../config/extension-files.js";
import type { KernelConfig } from "../config/schema.js";
import type { KernelSchemaDb } from "../db/kernel-schema.js";
import { modelRoute, reviewedOrigins } from "../net/platform-routes.js";
import { storedDeploymentConfig } from "../net/private-endpoint-preflight.js";
import { mergeDeploymentConfig } from "./deployment-config-store.js";

/** Re-read public deployment fields at prepare and confirm using the host's file precedence. */
export async function readPlatformReview(
  plugin: string,
  config: KernelConfig,
  db: () => KernelSchemaDb,
) {
  const route = modelRoute(plugin);
  const endpoints = () => config.net.privateEndpoints;
  if (!route || !endpoints()?.[route.alias]?.plugins.includes(plugin))
    return reviewedOrigins(plugin, endpoints);
  const stored = await storedDeploymentConfig(db(), plugin);
  const fields = mergeDeploymentConfig(
    stored ?? {},
    publicEndpointInputs(config.extensionConfig, plugin),
    [route.field],
  );
  return reviewedOrigins(plugin, endpoints, fields);
}
