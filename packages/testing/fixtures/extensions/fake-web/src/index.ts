import { defineExtension } from "@capybara-hq/plugin-sdk";
import { FakeWebConfig, makeFakeWeb } from "./web.js";

export { type FakeWebCall, FakeWebConfig, fakeWebProbe, makeFakeWeb } from "./web.js";

/**
 * Test fake: a scripted web provider (`web-search@1` and `web-fetch@1`; see `makeFakeWeb` for the
 * scripts). Deployment config `{ token }` (a required, org-overridable secret the platform may
 * leave empty); `configured()` is true iff the token is set and not `unconfigured`.
 * `fake-web-2` is the same with its own name, for the org default provider.
 */
export default defineExtension({
  name: "fake-web",
  version: "0.1.0",
  sdk: "^0.1.0-rc.0",
  provides: [
    {
      covers: ["web-search@1", "web-fetch@1"],
      purpose: {
        en: "Return scripted search and web-fetch responses for provider tests.",
        zh: "为提供方测试返回脚本化的搜索与网页抓取响应。",
      },
    },
  ],
  config: { deployment: FakeWebConfig },
  setup(ctx) {
    const { search, fetch } = makeFakeWeb("fake-web");
    ctx.provide("web-search@1", search);
    ctx.provide("web-fetch@1", fetch);
  },
});
