import { setPath } from "./fields.js";
import type { KernelConfig } from "./schema.js";

// A CLI can receive resolved config without the original environment. Keep the paths
// on the startup record, outside the plugin data and the serialized configuration.
const filePathsKey = Symbol("extensionFilePaths");
type Extensions = KernelConfig["extensionConfig"] & { [filePathsKey]?: readonly string[] };

export function rememberExtensionFiles(config: KernelConfig, paths: readonly string[]): void {
  if (paths.length) {
    Object.defineProperty(config.extensionConfig, filePathsKey, { value: Object.freeze(paths) });
  }
}

export function resolvedExtensionFiles(config: Extensions): readonly string[] | undefined {
  return config[filePathsKey];
}

/** Endpoint checks can log origins and run DNS lookups before the extension's schema
 * is known. Never treat a file input as public, even when the path is misconfigured. */
export function publicEndpointInputs(config: Extensions, plugin: string): Record<string, unknown> {
  const value = (config[plugin] ?? {}) as Record<string, unknown>;
  const paths = resolvedExtensionFiles(config)?.filter((p) => p.startsWith(plugin + "."));
  if (!paths?.length) return value;
  const copy = structuredClone(value);
  for (const path of paths) setPath(copy, path.slice(plugin.length + 1), undefined);
  return copy;
}
