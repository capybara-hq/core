import { defineExtension, type ExtensionContext } from "@capybara-hq/plugin-sdk";

const SPEC = { name: "write", description: "Write something to the store for the conversation." };
const ROUTE = "GET /count";

function mount(c: ExtensionContext): void {
  c.http.registerRouter({ [ROUTE]: async () => Response.json({}) });
  c.tools.register(SPEC, async () => ({ content: "ok" }));
}

function deeper(ctx: ExtensionContext): void {
  void ctx.secrets.get("org", "token");
}

export default defineExtension({
  name: "perm-clean",
  version: "0.0.0",
  sdk: "^0.1.0-rc.0",
  provides: [],
  requires: ["counter@1"],
  optional: ["model-provider@2"],
  permissions: {
    secretsRawRead: [
      { name: "token", scope: "org", purpose: { en: "Read the test token.", zh: "读取测试令牌。" } },
    ],
    http: [{ method: "GET", path: "/count", access: "public" }],
    tools: ["write"],
  },
  setup(ctx) {
    const alias = ctx;
    mount(alias);
    deeper(ctx);
  },
});
