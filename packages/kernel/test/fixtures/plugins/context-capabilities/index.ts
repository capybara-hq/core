import { defineExtension, extensionDefinitionOf } from "@capybara-hq/plugin-sdk";
import context from "../../../../../testing/fixtures/extensions/fake-context/src/index.js";

const base = extensionDefinitionOf(context);

export default defineExtension({
  ...base,
  provides: [
    ...base.provides,
    {
      value: "web-search@1",
      purpose: {
        en: "Exercise an independent capability in context availability tests.",
        zh: "为上下文启用状态测试提供独立能力。",
      },
    },
  ],
  async setup(ctx) {
    await base.setup(ctx);
    ctx.provide("web-search@1", {
      async search() {
        return {
          results: [{ url: "https://example.com/context-fixture", title: "Still serving" }],
        };
      },
    });
  },
});
