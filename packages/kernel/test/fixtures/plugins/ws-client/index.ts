import { defineExtension, type ExtensionContext } from "@capybara-hq/plugin-sdk";

/** Test observation point (single-replica tests in the same process): the latest ctx and setups. */
export const wsClient = (): { ctx?: ExtensionContext; setups: number } => {
  const g = globalThis as { __wsClient?: { ctx?: ExtensionContext; setups: number } };
  g.__wsClient ??= { setups: 0 };
  return g.__wsClient;
};

/**
 * Test plugin for brokered egress upgrades (plan task 3.1c): an in-process extension whose test
 * opens `ctx.net.websocket` through the ctx its setup records.
 */
export default defineExtension({
  name: "ws-client",
  version: "0.1.0",
  sdk: "^0.1.0-rc.0",
  provides: [],
  setup(ctx) {
    const state = wsClient();
    state.ctx = ctx;
    state.setups++;
  },
});
