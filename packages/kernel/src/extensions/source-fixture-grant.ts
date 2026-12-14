import type { ExtensionManifest } from "@capybara-hq/plugin-sdk";
import {
  KERNEL_FIXTURE_TRUST,
  KERNEL_SOURCE_FIXTURE_GRANT,
  type KernelFixtureTrust,
} from "../lifecycle/tokens.js";

type Pin = NonNullable<KernelFixtureTrust[typeof KERNEL_SOURCE_FIXTURE_GRANT]>;
const matched = Symbol("matched source fixture");
export function sourceGrantPin(manifest: ExtensionManifest): Pin | undefined {
  return (manifest as ExtensionManifest & { [matched]?: Pin })[matched];
}

/** Only the source loader calls this. Never modify the module shared by other app instances. */
export function pinSourceFixture(
  options: KernelFixtureTrust,
  entry: { manifest: ExtensionManifest; url: string; isolated?: unknown },
  source: "config" | "install",
): ExtensionManifest {
  const { manifest, url } = entry;
  if (
    source !== "config" ||
    entry.isolated ||
    !Object.hasOwn(options, KERNEL_FIXTURE_TRUST) ||
    options[KERNEL_FIXTURE_TRUST] !== true ||
    !Object.hasOwn(options, KERNEL_SOURCE_FIXTURE_GRANT)
  )
    return manifest;
  const pin = options[KERNEL_SOURCE_FIXTURE_GRANT];
  if (
    !pin?.plugin ||
    pin.plugin !== manifest.name ||
    !pin.version ||
    pin.version !== manifest.version ||
    !url.startsWith("file:") ||
    pin.entryUrl !== url ||
    typeof pin.setup !== "function" ||
    pin.setup !== manifest.setup
  )
    return manifest;
  const copy = Object.create(
    Object.getPrototypeOf(manifest),
    Object.getOwnPropertyDescriptors(manifest),
  );
  return Object.defineProperty(copy, matched, { value: pin });
}

/** Never allow a subset, duplicate or superset, even though a fixture can use only fake secrets. */
export function matchesSourceGrant(
  options: KernelFixtureTrust | undefined,
  pin: Pin | undefined,
  keys: string[],
) {
  if (
    !pin ||
    !options ||
    options[KERNEL_FIXTURE_TRUST] !== true ||
    options[KERNEL_SOURCE_FIXTURE_GRANT] !== pin ||
    !keys.length ||
    !Array.isArray(pin.expectedKeys)
  )
    return false;
  const expected = new Set(pin.expectedKeys);
  return (
    expected.size === pin.expectedKeys.length &&
    keys.length === expected.size &&
    new Set(keys).size === keys.length &&
    keys.every((key) => expected.has(key))
  );
}
