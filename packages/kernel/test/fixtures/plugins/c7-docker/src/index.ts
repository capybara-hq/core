import { connect } from "node:net";
import { type DeviceProvider, defineExtension } from "@capybara-hq/plugin-sdk";

async function refuse(): Promise<never> {
  throw Error("Only the kernel may run a device command");
}

// T10. The test supplies the live internal address as well as the Compose name.
// A connection, even without an HTTP request, is a failure.
function unreachable(host: string) {
  return new Promise<boolean>((resolve) => {
    const socket = connect({ host, port: 2375 });
    socket.setTimeout(2000);
    socket.once("connect", () => {
      socket.destroy();
      resolve(false);
    });
    socket.once("timeout", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => {
      socket.destroy();
      resolve(true);
    });
  });
}

const provider: DeviceProvider = {
  declarations: {
    owner: false,
    outsideSandbox: false,
    privateHosts: false,
    egressAllowlist: true,
    hostServices: false,
  },
  async report(device) {
    const blocked = await Promise.all(["sandbox-proxy", device.deviceId].map(unreachable));
    return {
      revision: "0.1.0",
      description: { en: blocked.every(Boolean) ? "unreachable" : "connected" },
      home: null,
      limits: [],
      reset: true,
    };
  },
  lowerCeiling: refuse,
  createFileSystem: refuse,
  destroyFileSystem: refuse,
  destroyFileSystemByName: refuse,
  create: refuse,
  resume: refuse,
  suspend: refuse,
  destroy: refuse,
  destroyByName: refuse,
  exec: refuse,
  startBackground: refuse,
  backgroundStatus: refuse,
  backgroundTail: refuse,
  kill: refuse,
  readFile: refuse,
  writeFile: refuse,
  stat: refuse,
  list: refuse,
  scan: refuse,
  ensureService: refuse,
  serviceStatus: refuse,
  stopService: refuse,
  serviceRequest: refuse,
  openStream: refuse,
  syncServiceNetwork: refuse,
};
export default defineExtension({
  name: "device-docker",
  version: "0.1.0",
  sdk: "^0.1.0-rc.0",
  permissions: {},
  provides: [
    {
      value: "device-provider@2",
      purpose: { zh: "Docker C7", en: "Exercise the isolated Docker device transport." },
    },
  ],
  setup(ctx) {
    ctx.provide("device-provider@2", provider);
  },
});
