import type { AdminExtension } from "./admin-extensions";
import type { CatalogItem } from "./catalog";

type ExtensionSources = Pick<AdminExtension, "sourceItemIds" | "canonicalItemId">;

/** The live package links come from the extension, including for an extension with several sources. */
export function extensionSourceIds(extension: ExtensionSources): readonly string[] {
  return extension.sourceItemIds ?? (extension.canonicalItemId ? [extension.canonicalItemId] : []);
}

/** Resolve only the source IDs whose names were absent from the first catalog page. */
export function missingExtensionSources(
  extensions: readonly ExtensionSources[],
  catalogItems: readonly Pick<CatalogItem, "id">[],
): string[] {
  const known = new Set(catalogItems.map(({ id }) => id));
  return [...new Set(extensions.flatMap(extensionSourceIds))].filter((id) => !known.has(id));
}
