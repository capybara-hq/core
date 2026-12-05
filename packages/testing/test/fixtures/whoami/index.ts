import { defineExtension } from "@capybara-hq/plugin-sdk";
import { withFixturePurposes } from "../../../src/fixture-purposes.js";

/** 返回当前进程 pid，用来证明请求确实交替落在不同进程。 */
export default defineExtension(
  withFixturePurposes({
    name: "whoami",
    version: "0.1.0",
    sdk: "^0.1.0-rc.0",
    provides: [],
    permissions: { http: [{ method: "GET", path: "/pid", access: "public" }] },
    setup(ctx) {
      ctx.http.route("GET", "/pid", async () => Response.json({ pid: process.pid }));
    },
  }),
);
