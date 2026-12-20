import { assertDeviceProviderDeclarations, type DeviceProvider } from "@capybara-hq/plugin-sdk";

export const LEGACY_DEVICE_PROVIDER_ERROR =
  "device-provider@1 is no longer supported; this plugin must implement device-provider@2";

const REQUIRED_FUNCTIONS = [
  "report",
  "createFileSystem",
  "destroyFileSystem",
  "destroyFileSystemByName",
  "create",
  "resume",
  "suspend",
  "destroy",
  "destroyByName",
  "exec",
  "startBackground",
  "backgroundStatus",
  "backgroundTail",
  "kill",
  "readFile",
  "writeFile",
  "stat",
] as const;

/**
 * The methods of the brokered E2B provider (spec §4.2): sandbox services only.
 * The kernel does the work. The child declares these and relays the host's tickets.
 */
export const E2B_DEVICE_METHODS = [
  ...REQUIRED_FUNCTIONS,
  "list",
  "scan",
  "ensureService",
  "serviceStatus",
  "stopService",
  "serviceRequest",
  "openStream",
] as const;

/** Snapshot declarations separately from mutable provider state, preserving method receivers. */
export function declaredProvider(impl: DeviceProvider): DeviceProvider {
  const declarations = assertDeviceProviderDeclarations(impl?.declarations);
  const snapshot = Object.create(null, {
    declarations: { value: declarations, enumerable: true },
  }) as DeviceProvider;
  if (impl.dialIn !== undefined)
    Object.defineProperty(snapshot, "dialIn", { value: impl.dialIn, enumerable: true });
  for (const key of [
    ...REQUIRED_FUNCTIONS,
    "stopTree",
    "lowerCeiling",
    "list",
    "scan",
    "ensureService",
    "stopService",
    "stopHostService",
    "serviceStatus",
    "serviceRequest",
    "syncServiceNetwork",
    "openStream",
  ] as const) {
    const fn = impl[key];
    if (typeof fn === "function")
      Object.defineProperty(snapshot, key, {
        value: fn.bind(impl),
        enumerable: true,
        configurable: true,
      });
  }
  return snapshot;
}

/** Reject invalid registrations before the extension becomes available. */
export function checkDeviceProvider(
  plugin: string,
  impl: unknown,
  dialIn?: { protocol: string },
): DeviceProvider {
  const need = (member: string): never => {
    throw new Error(`plugin ${plugin}: device-provider@2 requires ${member}`);
  };
  const checked = declaredProvider(impl as DeviceProvider);
  for (const m of REQUIRED_FUNCTIONS) {
    if (typeof checked[m] !== "function") need(m);
  }
  if (checked.declarations.owner) {
    if (!checked.lowerCeiling) need("lowerCeiling");
  }
  if (checked.declarations.hostServices && !checked.stopTree) need("stopTree");
  const handler = checked.dialIn as unknown as Record<string, unknown> | null | undefined;
  if (dialIn === undefined) {
    if (handler !== undefined)
      throw new Error(
        `plugin ${plugin}: device-provider@2 implements dialIn without declaring permissions.dialIn`,
      );
    return checked;
  }
  if (handler === null || typeof handler !== "object" || typeof handler.onHello !== "function")
    need("dialIn.onHello (it declares permissions.dialIn)");
  for (const m of ["onFrame", "onClose"] as const) {
    const fn = (handler as Record<string, unknown>)[m];
    if (fn !== undefined && typeof fn !== "function") need(`dialIn.${m} to be a function`);
  }
  return checked;
}
