import {
  type PluginClientSection,
  resolveUiSlots,
  type UiContribution,
  type UiSlotSpec,
  validateClientSection,
  validateUiContributions,
} from "@capybara-hq/plugin-sdk";

/** A catalog client has only declarative files and no extension or executable browser entry. */
export function standaloneClientOf(manifest: unknown): PluginClientSection | undefined {
  if (
    !isObj(manifest) ||
    manifest.extension !== undefined ||
    !isObj(manifest.client) ||
    manifest.client.entry !== undefined ||
    validateClientSection(manifest.client).length !== 0
  ) {
    return undefined;
  }
  return manifest.client as unknown as PluginClientSection;
}

/** The component the manifest of a stored extension section declares, with its resolved slot. */
interface ManifestComponent {
  id: string;
  slot: UiSlotSpec;
}

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * The `component` contributions of a stored extension section (`extension_packages.section`), each
 * with the catalog slot it resolves to (`resolveUiSlots`: an unknown slot or version is left out,
 * as the host drops it). The section was validated when the package was imported; an invalid one
 * (an old format) yields none.
 */
export function componentsOf(section: unknown): ManifestComponent[] {
  const manifest = isObj(section) ? section.manifest : undefined;
  if (!isObj(manifest) || !Array.isArray(manifest.ui)) return [];
  if (validateUiContributions(manifest.ui, manifest.permissions).length > 0) return [];
  return resolveUiSlots(manifest.ui as UiContribution[])
    .resolved.filter((r) => r.contribution.kind === "component")
    .map((r) => ({ id: r.contribution.id, slot: r.slot }));
}
