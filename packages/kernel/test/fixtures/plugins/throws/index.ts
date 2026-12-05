import { defineExtension } from "@capybara-hq/plugin-sdk";
import { withFixturePurposes } from "@capybara-hq/testing/fixture-purposes";

export default defineExtension(
  withFixturePurposes({
    name: "thrower",
    version: "0.1.0",
    sdk: "^0.1.0-rc.0",
    provides: [],
    setup() {
      throw new Error("boom");
    },
  }),
);
