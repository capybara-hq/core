import { defineExtension } from "@capybara-hq/plugin-sdk";
import { withFixturePurposes } from "@capybara-hq/testing/fixture-purposes";

/** 权限快照测试：perm-a 升级到 0.3.0，不再声明域名（权限变少）。 */
export default defineExtension(
  withFixturePurposes({
    name: "perm-a",
    version: "0.3.0",
    sdk: "^0.1.0-rc.0",
    provides: ["counter@1"],
    migrations: { path: "../perm-a/migrations", tables: ["perm_items"] },
    setup(ctx) {
      ctx.provide("counter@1", { v: "0.3.0" });
    },
  }),
);
