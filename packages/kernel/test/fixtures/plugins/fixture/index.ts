import { defineExtension } from "@capybara-hq/plugin-sdk";
import { withFixturePurposes } from "@capybara-hq/testing/fixture-purposes";
import { z } from "zod";

export default defineExtension(
  withFixturePurposes({
    name: "fixture",
    version: "0.1.0",
    sdk: "^0.1.0-rc.0",
    provides: ["counter@1"],
    config: { deployment: z.object({ greeting: z.string().default("hi") }) },
    migrations: { path: "./migrations", tables: ["items"] },
    permissions: { http: [{ method: "GET", path: "/hello", access: "public" }] },
    async setup(ctx) {
      await ctx.db.insertInto("items").values({ label: "seed" }).execute();
      ctx.http.registerRouter({ "GET /hello": async () => new Response("hello") });
      ctx.provide("counter@1", { kind: "fixture", config: ctx.config });
    },
  }),
);
