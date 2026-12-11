/**
 * The injection token of `DevicePrivateHosts` for modules that must not import its module graph
 * (the approvals service sits on an import cycle with the sandbox writers it pulls in).
 */
export const DEVICE_PRIVATE_HOSTS = Symbol("DevicePrivateHosts");
