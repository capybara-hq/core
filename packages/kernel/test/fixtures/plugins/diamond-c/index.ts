import { defineExtension } from "@capybara-hq/plugin-sdk";
import { withFixturePurposes } from "@capybara-hq/testing/fixture-purposes";

/** 菱形依赖的另一边：optional counter@1，provides identity-source@1（空壳）。 */
export default defineExtension(
  withFixturePurposes({
    name: "diamond-c",
    version: "0.1.0",
    sdk: "^0.1.0-rc.0",
    provides: ["identity-source@1"],
    optional: ["counter@1"],
    setup(ctx) {
      ctx.provide("identity-source@1", {});
    },
  }),
);
