import { defineExtension } from "@capybara-hq/plugin-sdk";

/** 返回当前进程 pid，用来证明请求确实交替落在不同进程。 */
export default defineExtension({
  name: "whoami",
  version: "0.1.0",
  sdk: "^0.1.0-rc.0",
  provides: [],
  permissions: {
    http: [
      {
        method: "GET",
        path: "/pid",
        access: "public",
        purpose: {
          en: "Test fixture: serves the route `GET /pid`",
          zh: "测试夹具：提供路由 `GET /pid`",
        },
      },
    ],
  },
  setup(ctx) {
    ctx.http.registerRouter({ "GET /pid": async () => Response.json({ pid: process.pid }) });
  },
});
