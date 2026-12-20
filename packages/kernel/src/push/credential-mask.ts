import {
  type ExtensionManifest,
  extensionPointRefs,
  PUSH_PROVIDER_EXTENSION_POINT,
  pushCredentialFields,
} from "@capybara-hq/plugin-sdk";
import { configFields } from "../config/fields.js";

/**
 * The deployment config paths an in-process push provider must not read: the secret fields its
 * reviewed push endpoints (`permissions.pushDelivery`) take their credentials from, a field counted
 * secret when either the endpoint's credential or the config schema marks it so. Empty for a
 * revision that provides no `push-provider@1` or declares no push endpoint.
 *
 * The kernel's push broker reads these fields itself; the plugin gets their presence through
 * `brokered.apps` (`pushAppsRequest`), as an isolated revision does.
 */
export function pushCredentialPaths(
  manifest: Pick<ExtensionManifest, "provides" | "permissions" | "config">,
): string[] {
  const endpoints = manifest.permissions?.pushDelivery ?? [];
  // the declaration may name the point in object form ({ value, purpose } or { covers })
  if (
    endpoints.length === 0 ||
    !extensionPointRefs(manifest.provides).includes(PUSH_PROVIDER_EXTENSION_POINT)
  ) {
    return [];
  }
  const schema = manifest.config?.deployment;
  const secretInSchema = new Set(
    schema === undefined
      ? []
      : configFields(schema)
          .filter((f) => f.meta?.secret === true)
          .map((f) => f.path),
  );
  const paths = new Set<string>();
  for (const endpoint of endpoints) {
    for (const { path, secret } of pushCredentialFields(endpoint.credential)) {
      if (secret || secretInSchema.has(path)) paths.add(path);
    }
  }
  return [...paths];
}

/**
 * The deployment config paths an extension instance never sees: {@link pushCredentialPaths} for an
 * in-process instance; none for an isolated one (its child only gets the public projection).
 */
export function hiddenConfigPaths(
  manifest: Pick<ExtensionManifest, "provides" | "permissions" | "config">,
  inProcess: boolean,
): string[] {
  if (manifest.permissions?.arkDiscovery)
    return ["management", ...(inProcess ? pushCredentialPaths(manifest) : [])];
  return inProcess ? pushCredentialPaths(manifest) : [];
}

/** A copy of `config` without `paths` (dotted); `config` itself when there is nothing to remove. */
export function withoutPaths(config: unknown, paths: readonly string[]): unknown {
  if (paths.length === 0 || typeof config !== "object" || config === null) return config;
  const copy = structuredClone(config) as Record<string, unknown>;
  for (const path of paths) {
    const segments = path.split(".");
    let node: unknown = copy;
    for (const segment of segments.slice(0, -1)) {
      node =
        typeof node === "object" && node !== null
          ? (node as Record<string, unknown>)[segment]
          : undefined;
    }
    if (typeof node === "object" && node !== null) {
      delete (node as Record<string, unknown>)[segments.at(-1) as string];
    }
  }
  return copy;
}
