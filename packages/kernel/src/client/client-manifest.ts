import {
  resolveUiSlots,
  type UiContribution,
  type UiSlotSpec,
  validateUiContributions,
} from "@capybara-hq/plugin-sdk";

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
