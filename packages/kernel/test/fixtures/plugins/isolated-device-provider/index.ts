import type { DeviceProvider, ExtensionManifest } from "@capybara-hq/plugin-sdk";

// This is the only module staged in the child. No engine fixture, credentials or expected bodies.
const refused = async (): Promise<never> => {
  throw new Error("Unexpected device operation");
};
let checkConfig: () => void;
const provider: DeviceProvider = {
  declarations: {
    owner: true,
    outsideSandbox: true,
    privateHosts: true,
    egressAllowlist: false,
    hostServices: false,
  },
  async report(device, signal) {
    checkConfig();
    if (this !== provider || signal.aborted) throw new Error("Lost receiver");
    return {
      revision: device.deviceId === "invalid-report" ? "" : String(process.pid),
      description: { en: device.deviceId },
      home: null,
      limits: [],
      reset: true,
    };
  },
  async lowerCeiling(_device, lower, signal) {
    checkConfig();
    if (this !== provider || signal.aborted) throw new Error("Lost receiver");
    return {
      epoch: lower.epoch,
      revision: lower.revision,
      outsideSandbox: false,
      hostServices: false,
    };
  },
  dialIn: {
    async onHello(deviceId, body, signal, info) {
      checkConfig();
      if (
        !deviceId ||
        !info?.connectionId ||
        signal.aborted ||
        !body ||
        typeof body !== "object" ||
        "program" in body
      )
        throw Error("Invalid hello");
      return { ok: true };
    },
    async onFrame(_id, frame) {
      if (!frame || typeof frame !== "object" || !("type" in frame || "op" in frame))
        throw Error("Invalid event");
    },
    async onClose() {},
  },
  createFileSystem: refused,
  destroyFileSystem: refused,
  destroyFileSystemByName: refused,
  create: refused,
  resume: refused,
  suspend: refused,
  destroy: refused,
  destroyByName: refused,
  exec: refused,
  startBackground: refused,
  backgroundStatus: refused,
  backgroundTail: refused,
  kill: refused,
  readFile: refused,
  writeFile: refused,
  stat: refused,
  // Optional service methods the host routes through the broker; the rest stay absent.
  stopTree: refused,
  ensureService: refused,
  serviceStatus: refused,
  stopService: refused,
  serviceRequest: refused,
  syncServiceNetwork: refused,
  openStream: refused,
};
export default {
  name: "device-local",
  version: "1.0.0",
  sdk: "*",
  provides: ["device-provider@2"],
  permissions: { dialIn: { protocol: "capybara-device/10" } },
  setup(ctx) {
    checkConfig = () => {
      if (Object.keys(ctx.config ?? {}).length) throw Error("Unexpected configuration");
    };
    checkConfig();
    ctx.provide("device-provider@2", provider);
  },
} satisfies ExtensionManifest;
