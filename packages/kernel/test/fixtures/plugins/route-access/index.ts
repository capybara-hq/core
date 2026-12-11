import { defineExtension } from "@capybara-hq/plugin-sdk";
import { withFixturePurposes } from "@capybara-hq/testing/fixture-purposes";
import { z } from "zod";

/** Every handler call, in order (single-replica tests in the same process). */
export const routeAccessCalls = (): string[] => {
  const g = globalThis as { __routeAccessCalls?: string[] };
  g.__routeAccessCalls ??= [];
  return g.__routeAccessCalls;
};

/**
 * Test plugin for extension route access: one route per access level. Every handler records
 * `METHOD path` in `routeAccessCalls()` and answers
 * `{ caller, auth, cookie }` (the caller the kernel resolved, and the `authorization` / `cookie`
 * headers the handler received). `baseUrl` is a required overridable field the platform leaves
 * empty, so an org needs its own copy before the extension is called for it.
 * - `GET /ping`, `POST /hook`: public (`/hook` declares a route limit of 3 per minute);
 * - `GET /ui/page`: public, the embed contribution `page` (org page);
 * - `GET /ui/data`, `POST /ui/data`: embed, for the surface `page`;
 * - `GET /ui/panel`: public, the embed contribution `panel` (a conversation panel), and
 *   `GET /ui/panel-data`: embed for the surface `panel` only (plan task 3.2c);
 * - `GET /items`, `POST /items`: member (mounted at `/plugins/route-access/orgs/:orgId/items`);
 * - `GET /settings`: admin.
 */
export default defineExtension(
  withFixturePurposes({
    name: "route-access",
    version: "0.1.0",
    sdk: "^0.1.0-rc.0",
    provides: [],
    ui: [
      {
        id: "page",
        title: { zh: "页面", en: "Page" },
        slot: "org.page",
        kind: "embed",
        path: "/ui/page",
      },
      {
        id: "panel",
        title: { zh: "面板", en: "Panel" },
        slot: "conversation.panel",
        kind: "embed",
        path: "/ui/panel",
      },
    ],
    permissions: {
      http: [
        { method: "GET", path: "/ping", access: "public" },
        { method: "POST", path: "/hook", access: "public", limits: { perMinute: 3 } },
        { method: "GET", path: "/ui/page", access: "public" },
        { method: "GET", path: "/ui/data", access: "embed", surfaces: ["page"] },
        { method: "POST", path: "/ui/data", access: "embed", surfaces: ["page"] },
        { method: "GET", path: "/ui/panel", access: "public" },
        { method: "GET", path: "/ui/panel-data", access: "embed", surfaces: ["panel"] },
        { method: "GET", path: "/items", access: "member" },
        { method: "POST", path: "/items", access: "member" },
        { method: "GET", path: "/settings", access: "admin" },
      ],
      ui: { embeds: ["page", "panel"] },
    },
    config: {
      deployment: z.object({ baseUrl: z.string() }),
    },
    setup(ctx) {
      const routes = [
        ["GET", "/ping"],
        ["POST", "/hook"],
        ["GET", "/ui/page"],
        ["GET", "/ui/data"],
        ["POST", "/ui/data"],
        ["GET", "/ui/panel"],
        ["GET", "/ui/panel-data"],
        ["GET", "/items"],
        ["POST", "/items"],
        ["GET", "/settings"],
      ] as const;
      for (const [method, path] of routes) {
        ctx.http.registerRouter({
          [`${method} ${path}`]: async (req, caller) => {
            routeAccessCalls().push(`${method} ${path}`);
            return Response.json({
              caller,
              auth: req.headers.get("authorization"),
              cookie: req.headers.get("cookie"),
            });
          },
        });
      }
    },
  }),
);
