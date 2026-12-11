import { defineExtension } from "@capybara-hq/plugin-sdk";

// 故意的反例：计数放进程内存，多副本下各实例各数各的。
const counts = new Map<string, number>(); // capybara:allow-module-state 故意的反例，用于证明双副本工具能发现进程内状态

export default defineExtension({
  name: "leaky-counter",
  version: "0.1.0",
  sdk: "^0.1.0-rc.0",
  provides: [],
  permissions: {
    http: [
      {
        method: "POST",
        path: "/inc",
        access: "public",
        purpose: {
          en: "Test fixture: serves the route `POST /inc`",
          zh: "测试夹具：提供路由 `POST /inc`",
        },
      },
      {
        method: "GET",
        path: "/count",
        access: "public",
        purpose: {
          en: "Test fixture: serves the route `GET /count`",
          zh: "测试夹具：提供路由 `GET /count`",
        },
      },
    ],
  },
  setup(ctx) {
    ctx.http.registerRouter({
      "POST /inc": async () => {
        const next = (counts.get("n") ?? 0) + 1;
        counts.set("n", next);
        return Response.json({ count: next });
      },
    });
    ctx.http.registerRouter({
      "GET /count": async () => Response.json({ count: counts.get("n") ?? 0 }),
    });
  },
});
