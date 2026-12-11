import { type ContextProvider, defineExtension } from "@capybara-hq/plugin-sdk";

/**
 * Fixture of `@capybara-hq/testing/isolation`: the smallest `context@1` provider, an isolatable
 * point since catalog 10. Its context text names the agent and the run it was asked for and the
 * process that answered (`context for <agentName> in <runId> from process <pid>`), so a test can
 * tell an answer from the sandboxed child from one the kernel process would give. No permissions.
 */
export default defineExtension({
  name: "isolation-context",
  version: "0.1.0",
  sdk: "^0.1.0-rc.0",
  provides: [
    {
      value: "context@1",
      purpose: {
        en: "Add one line of fixture context so the isolated harness has a provider to call.",
        zh: "添加一行测试上下文，使隔离测试工具有一个可调用的提供者。",
      },
    },
  ],
  setup(ctx) {
    const provider: ContextProvider = {
      async provide(req) {
        return { text: `context for ${req.agentName} in ${req.runId} from process ${process.pid}` };
      },
    };
    ctx.provide("context@1", provider);
  },
});
