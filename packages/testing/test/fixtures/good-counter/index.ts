import { defineExtension } from "@capybara-hq/plugin-sdk";

/** 正例：计数放 ctx.kv（Redis），任一副本都读到同一个值。 */
export default defineExtension({
  name: "good-counter",
  version: "0.1.0",
  sdk: "^0.1.0-rc.0",
  provides: [],
  permissions: {
    kv: {
      purpose: {
        en: "Test fixture: keeps its state in ctx.kv",
        zh: "测试夹具：在 ctx.kv 中保存状态",
      },
    },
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
      "POST /inc": async () =>
        Response.json({ count: await ctx.kv.incr("n", { ttlSeconds: 3600 }) }),
    });
    ctx.http.registerRouter({
      "GET /count": async () => {
        const v = await ctx.kv.get("n");
        return Response.json({ count: v === null ? 0 : Number(v) });
      },
    });
  },
});
