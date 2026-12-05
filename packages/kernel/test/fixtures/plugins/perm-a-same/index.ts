import { defineExtension } from "@capybara-hq/plugin-sdk";
import { withFixturePurposes } from "@capybara-hq/testing/fixture-purposes";

/** 权限快照测试：perm-a 升级到 0.1.1，权限与 0.1.0 完全相同。 */
export default defineExtension(
  withFixturePurposes({
    name: "perm-a",
    version: "0.1.1",
    sdk: "^0.1.0-rc.0",
    provides: ["counter@1"],
    migrations: { path: "../perm-a/migrations", tables: ["perm_items"] },
    permissions: { network: ["a.example.com"] },
    setup(ctx) {
      ctx.provide("counter@1", { v: "0.1.1" });
    },
  }),
);
