import { defineExtension } from "@capybara-hq/plugin-sdk";

const purpose = { en: "Exercise isolated policy decisions.", zh: "测试隔离策略决策。" };
export default defineExtension({
  name: "isolation-policy",
  version: "0.1.0",
  sdk: "^0.1.0-rc.0",
  provides: [],
  permissions: {
    hooks: [
      { value: "tool.preExecute", purpose },
      { value: "model.request", purpose },
    ],
    policyHooks: [
      { value: "tool.preExecute", purpose },
      { value: "model.request", purpose },
    ],
  },
  setup(ctx) {
    ctx.hooks.on("model.request", () => undefined, { mode: "policy" });
    ctx.hooks.on(
      "tool.preExecute",
      ({ input }) => {
        const { action, data } = input as { action?: string; data?: string };
        if (action === "exit") process.exit(1);
        if (action === "malformed") return { deny: 42 } as never;
        if (action === "deny") return { deny: `process-${process.pid}-${data?.length}` };
      },
      { mode: "policy" },
    );
  },
});
