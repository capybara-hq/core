import { defineExtension } from "@capybara-hq/plugin-sdk";
import { withFixturePurposes } from "@capybara-hq/testing/fixture-purposes";

export default defineExtension(
  withFixturePurposes({
    name: "subscriber",
    version: "0.1.0",
    sdk: "^0.1.0-rc.0",
    provides: [],
    permissions: { kv: true, bus: true },
    async setup(ctx) {
      await ctx.bus.subscribe("t", async (payload) => {
        await ctx.kv.set("got", JSON.stringify(payload), { ttlSeconds: 60 });
      });
    },
  }),
);
