import { defineExtension, type WebFetchProvider, WebProviderError } from "@capybara-hq/plugin-sdk";

/** More hops than the kernel's bound per fetch, so a redirect loop reaches the bound first. */
const MAX_HOPS = 20;

/**
 * Fixture of `@capybara-hq/testing/isolation`: a `web-fetch@1` provider (plan task 3.2e; isolated
 * only under the test seam's `webFetchFixture` until the point is marked). It fetches the URL
 * through `ctx.net` itself, following up to 20 redirects by hand (`redirect: "manual"`, each hop
 * its own brokered request), and answers the final body as the page's markdown, titled `page from
 * process <pid>`. A refused hop or a status other than 2xx is an `unavailable` provider error. It
 * may reach `fetch.isolation.test` only.
 */
export default defineExtension({
  name: "isolation-web-fetch",
  version: "0.1.0",
  sdk: "^0.1.0-rc.0",
  provides: [
    {
      value: "web-fetch@1",
      purpose: {
        en: "Fetch fixture pages so the isolated harness has a fetch provider to call.",
        zh: "抓取测试页面，使隔离测试工具有一个可调用的抓取提供者。",
      },
    },
  ],
  permissions: {
    network: [
      {
        value: "fetch.isolation.test",
        purpose: {
          en: "Fetch the test pages and follow their redirects.",
          zh: "抓取测试页面并跟随其重定向。",
        },
      },
    ],
  },
  setup(ctx) {
    const provider: WebFetchProvider = {
      async fetch({ url, signal }) {
        let current = url;
        for (let hop = 0; hop < MAX_HOPS; hop++) {
          const response = await ctx.net.fetch(current, { redirect: "manual", signal });
          const location = response.headers.get("location");
          if (response.status >= 300 && response.status < 400 && location) {
            await response.body?.cancel();
            current = new URL(location, current).href;
            continue;
          }
          if (!response.ok) {
            throw new WebProviderError(`The page answered ${response.status}`, {
              kind: "unavailable",
            });
          }
          return {
            finalUrl: current,
            title: `page from process ${process.pid}`,
            markdown: await response.text(),
            contentType: "text/markdown",
          };
        }
        throw new WebProviderError("Too many redirects", { kind: "unavailable" });
      },
    };
    ctx.provide("web-fetch@1", provider);
  },
});
