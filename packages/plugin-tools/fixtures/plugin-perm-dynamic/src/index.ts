import { defineExtension } from "@capybara-hq/plugin-sdk";

declare const paths: string[];
declare const names: string[];

export default defineExtension({
  name: "perm-dynamic",
  version: "0.0.0",
  sdk: "^0.1.0-rc.0",
  provides: [],
  setup(ctx) {
    for (const p of paths) ctx.http.registerRouter({ [`GET ${p}`]: async () => Response.json({}) }); // FLAG
    ctx.tools.register({ name: names[0] as string, description: "x" }, async () => ({ content: "" })); // FLAG
    ctx.tools.register({ name: names[0] as string, description: "x" }, async () => ({ content: "" })); // FLAG
    // capybara:allow-dynamic-permission the path list is fixed by the deployment
    for (const p of paths) ctx.http.registerRouter({ [`GET ${p}`]: async () => Response.json({}) });
    ctx.tools.register({ name: names[1] as string, description: "x" }, async () => ({ content: "" })); // capybara:allow-dynamic-permission names come from a vetted list
    ctx.tools.register({ name: names[2] as string, description: "x" }, async () => ({ content: "" })); // capybara:allow-dynamic-permission
  },
});
