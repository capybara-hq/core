import { defineExtension } from "@capybara-hq/plugin-sdk";

export default defineExtension({
  name: "isolation-load-legacy-counter",
  version: "0.1.0",
  sdk: "^0.1.0-rc.0",
  provides: [
    {
      value: "counter@1",
      purpose: {
        en: "Provide a custom counter method for the placement test.",
        zh: "为运行环境测试提供自定义计数方法。",
      },
    },
  ],
  setup(ctx) {
    ctx.provide("counter@1", { get: async () => 17 });
  },
});
