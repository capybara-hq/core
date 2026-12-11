import { defineExtension } from "@capybara-hq/plugin-sdk";

/**
 * Test fake: the provider side of a dependency pair. Provides `counter@1` (an object with
 * `ping()` returning `pong from fake-dep-provider`) and the route `GET /ping` with the same text.
 * `fake-dep-requirer` requires the point and lists this plugin as a plugin dependency.
 */
export default defineExtension({
  name: "fake-dep-provider",
  version: "0.1.0",
  sdk: "^0.1.0-rc.0",
  provides: [
    {
      value: "counter@1",
      purpose: {
        en: "Supply a test counter for dependency ordering checks.",
        zh: "提供测试计数器以检查依赖加载顺序。",
      },
    },
  ],
  permissions: {
    http: [
      {
        value: { method: "GET", path: "/ping", access: "public" },
        purpose: {
          en: "Expose a public ping route to verify the provider loaded.",
          zh: "公开探测路由以确认提供方已加载。",
        },
      },
    ],
  },
  setup(ctx) {
    const pong = "pong from fake-dep-provider";
    ctx.provide("counter@1", { ping: () => pong });
    ctx.http.registerRouter({ "GET /ping": async () => new Response(pong) });
  },
});
