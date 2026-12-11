import { defineExtension, type WebSearchProvider } from "@capybara-hq/plugin-sdk";

/**
 * Fixture of `@capybara-hq/testing/isolation`: the smallest `web-search@1` provider, an isolatable
 * point since catalog 10. It searches nothing: for a query it answers two results, one on
 * `https://points.example/search?q=<query>` titled `<query> from process <pid>` (the process that
 * answered, so a test can tell the sandboxed child from the kernel process) and one on
 * `https://blocked.example/`, which a caller's `blockedDomains` filters out. No config, no
 * permissions.
 */
export default defineExtension({
  name: "isolation-web-search",
  version: "0.1.0",
  sdk: "^0.1.0-rc.0",
  provides: [
    {
      value: "web-search@1",
      purpose: {
        en: "Answer fixture search results so the isolated harness has a search provider to call.",
        zh: "返回测试搜索结果，使隔离测试工具有一个可调用的搜索提供者。",
      },
    },
  ],
  setup(ctx) {
    const search: WebSearchProvider = {
      async search({ query }) {
        return {
          results: [
            {
              title: `${query} from process ${process.pid}`,
              url: `https://points.example/search?q=${encodeURIComponent(query)}`,
            },
            { title: "Blocked", url: "https://blocked.example/" },
          ],
        };
      },
    };
    ctx.provide("web-search@1", search);
  },
});
