/**
 * The token the extension host finds `DeviceAccessService` by at the time of use (`ModuleRef`):
 * a symbol in a file of its own, so the host never imports the service's module graph (which
 * imports the host back).
 */
export const DEVICE_ACCESS_BACKEND = Symbol("DEVICE_ACCESS_BACKEND");

/**
 * The token the extension host finds `ServiceEvents` by at the time of use (`ctx.devices.
 * serviceEvent`), for the same reason: its module imports the extensions module.
 */
export const SERVICE_EVENTS_BACKEND = Symbol("SERVICE_EVENTS_BACKEND");
