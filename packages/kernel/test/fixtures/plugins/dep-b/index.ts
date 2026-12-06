import { defineExtension } from "@capybara-hq/plugin-sdk";
import { withFixturePurposes } from "@capybara-hq/testing/fixture-purposes";

/** 依赖 dep-a 提供的 counter@1：拓扑序中排在 dep-a 之后。 */
export default defineExtension(
  withFixturePurposes({
    name: "dep-b",
    version: "0.1.0",
    sdk: "^0.1.0-rc.0",
    provides: [],
    requires: ["counter@1"],
    setup() {},
  }),
);
