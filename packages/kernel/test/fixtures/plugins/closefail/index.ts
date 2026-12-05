import { defineExtension } from "@capybara-hq/plugin-sdk";
import { withFixturePurposes } from "@capybara-hq/testing/fixture-purposes";

/** setup 抛错；host.test 让它的 ctx.close() 也失败，验证宿主记 warn。 */
export default defineExtension(
  withFixturePurposes({
    name: "closefail",
    version: "0.1.0",
    sdk: "^0.1.0-rc.0",
    provides: [],
    setup() {
      throw new Error("setup boom");
    },
  }),
);
