import { defineExtension } from "@capybara-hq/plugin-sdk";
import { withFixturePurposes } from "@capybara-hq/testing/fixture-purposes";

export default defineExtension(
  withFixturePurposes({
    name: "cap-consumer",
    version: "0.1.0",
    sdk: "^0.1.0-rc.0",
    provides: ["counter@1"],
    requires: ["channel@1"],
    optional: ["directory@1"],
    setup(ctx) {
      ctx.provide("counter@1", { count: () => 0 });
    },
  }),
);
