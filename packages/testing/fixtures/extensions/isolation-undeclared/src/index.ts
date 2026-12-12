import { defineExtension } from "@capybara-hq/plugin-sdk";
import { probe } from "./probe.js";

const purpose = {
  en: "Answer fixture requests so tests can prove undeclared capabilities are refused.",
  zh: "响应测试请求，使测试可以证明未声明的能力会被拒绝。",
};

/**
 * Fixture of `@capybara-hq/testing` (#1519): it declares no `kv`, `lock`, `bus` or `queue`, and
 * calls each through an org member route, `GET /probe/<capability>`, answering what the kernel
 * did (see `probe.ts`). Loaded in process by the kernel's tests, and isolated (under the test
 * seam's `httpRoutesFixture`) by `isolation-points.container.test.ts`.
 */
export default defineExtension({
  name: "isolation-undeclared",
  version: "0.1.0",
  sdk: "^0.1.0-rc.0",
  provides: [],
  permissions: {
    http: [
      { method: "GET", path: "/probe/kv", access: "member", purpose },
      { method: "GET", path: "/probe/lock", access: "member", purpose },
      { method: "GET", path: "/probe/bus", access: "member", purpose },
      { method: "GET", path: "/probe/queue", access: "member", purpose },
    ],
  },
  setup(ctx) {
    ctx.http.registerRouter({
      "GET /probe/kv": async () => Response.json(await probe(ctx, "kv")),
      "GET /probe/lock": async () => Response.json(await probe(ctx, "lock")),
      "GET /probe/bus": async () => Response.json(await probe(ctx, "bus")),
      "GET /probe/queue": async () => Response.json(await probe(ctx, "queue")),
    });
  },
});
