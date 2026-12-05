import { defineExtension } from "@capybara-hq/plugin-sdk";
import { withFixturePurposes } from "@capybara-hq/testing/fixture-purposes";

/** 权限快照测试：perm-a 0.1.0（提供 counter@1，声明一个域名，带一张表）。 */
export default defineExtension(
  withFixturePurposes({
    name: "perm-a",
    version: "0.1.0",
    sdk: "^0.1.0-rc.0",
    provides: ["counter@1"],
    migrations: { path: "./migrations", tables: ["perm_items"] },
    permissions: { network: ["a.example.com"] },
    setup(ctx) {
      ctx.provide("counter@1", { v: "0.1.0" });
    },
  }),
);
