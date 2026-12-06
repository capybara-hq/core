import { defineExtension, platformOnly } from "@capybara-hq/plugin-sdk";
import { withFixturePurposes } from "@capybara-hq/testing/fixture-purposes";
import { z } from "zod";

/** 延后加载链的中间一环：requires counter@1（只由安装记录提供）、provides counter@2；部署配置 port 必填。 */
export default defineExtension(
  withFixturePurposes({
    name: "chain-mid",
    version: "0.1.0",
    sdk: "^0.1.0-rc.0",
    requires: ["counter@1"],
    provides: ["counter@2"],
    config: { deployment: z.object({ port: platformOnly(z.number()) }) },
    setup(ctx) {
      ctx.provide("counter@2", { mid: true });
    },
  }),
);
