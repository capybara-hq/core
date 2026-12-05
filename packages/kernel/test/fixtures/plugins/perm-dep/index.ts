import { defineExtension } from "@capybara-hq/plugin-sdk";
import { withFixturePurposes } from "@capybara-hq/testing/fixture-purposes";

/** 权限快照测试：必需依赖 counter@1（只由 perm-a 提供）。 */
export default defineExtension(
  withFixturePurposes({
    name: "perm-dep",
    version: "0.1.0",
    sdk: "^0.1.0-rc.0",
    provides: [],
    requires: ["counter@1"],
    setup() {},
  }),
);
