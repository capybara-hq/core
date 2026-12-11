import { defineExtension, type ExtensionContext } from "@capybara-hq/plugin-sdk";

function mount(c: ExtensionContext): void {
  c.http.registerRouter({ "DELETE /helper": async () => Response.json({}) }); // FLAG
}

export default defineExtension({
  name: "perm-http",
  version: "0.0.0",
  sdk: "^0.1.0-rc.0",
  provides: [],
  permissions: { http: [{ method: "GET", path: "/ok", access: "public" }] },
  setup(ctx) {
    ctx.http.registerRouter({ "GET /ok": async () => Response.json({}) });
    ctx.http.registerRouter({ "POST /ok": async () => Response.json({}) }); // FLAG
    ctx.http.registerRouter({ "GET /other": async () => Response.json({}) }); // FLAG
    mount(ctx);
  },
});
