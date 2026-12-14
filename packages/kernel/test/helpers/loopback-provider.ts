import type { DeviceProviders } from "../../src/sandbox/providers.js";
import { createFakeSandbox } from "../fixtures/plugins/device-fake/index.js";

export const LOOPBACK_PROVIDER = "@loopback-test";
export function registerLoopbackProvider(providers: DeviceProviders, root: string) {
  providers.register({
    plugin: LOOPBACK_PROVIDER,
    version: "test",
    impl: {
      ...createFakeSandbox(root),
      declarations: {
        owner: true,
        outsideSandbox: true,
        egressAllowlist: false,
        privateHosts: true,
        hostServices: true,
      },
    },
  });
}
