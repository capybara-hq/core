import { defineExtension } from "@capybara-hq/plugin-sdk";
import { withFixturePurposes } from "@capybara-hq/testing/fixture-purposes";

/** 测试用：requires channel@2。 */
export default defineExtension(
  withFixturePurposes({
    name: "cap-consumer-v2",
    version: "0.1.0",
    sdk: "^0.1.0-rc.0",
    provides: [],
    requires: ["channel@2"],
    setup() {},
  }),
);
