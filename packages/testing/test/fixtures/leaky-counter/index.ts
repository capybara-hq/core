import { defineExtension } from "@capybara-hq/plugin-sdk";
import { withFixturePurposes } from "../../../src/fixture-purposes.js";

// 故意的反例：计数放进程内存，多副本下各实例各数各的。
const counts = new Map<string, number>(); // capybara:allow-module-state 故意的反例，用于证明双副本工具能发现进程内状态

export default defineExtension(
  withFixturePurposes({
    name: "leaky-counter",
    version: "0.1.0",
    sdk: "^0.1.0-rc.0",
    provides: [],
    permissions: {
      http: [
        { method: "POST", path: "/inc", access: "public" },
        { method: "GET", path: "/count", access: "public" },
      ],
    },
    setup(ctx) {
      ctx.http.route("POST", "/inc", async () => {
        const next = (counts.get("n") ?? 0) + 1;
        counts.set("n", next);
        return Response.json({ count: next });
      });
      ctx.http.route("GET", "/count", async () => Response.json({ count: counts.get("n") ?? 0 }));
    },
  }),
);
