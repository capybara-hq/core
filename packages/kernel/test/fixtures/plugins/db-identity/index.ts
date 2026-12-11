import { type ContextProvider, defineExtension } from "@capybara-hq/plugin-sdk";
import { withFixturePurposes } from "@capybara-hq/testing/fixture-purposes";
import { sql } from "kysely";

export default defineExtension(
  withFixturePurposes({
    name: "db-identity",
    version: "0.1.0",
    sdk: "^0.1.0-rc.0",
    provides: ["context@1"],
    permissions: {
      silentTools: [
        {
          value: "scope_probe",
          purpose: {
            zh: "无需确认即可执行测试夹具工具。",
            en: "Runs the fixture tool without pausing the test for approval.",
          },
        },
      ],
      queue: true,
      outbox: true,
      http: [{ method: "GET", path: "/scope", access: "member" }],
      tools: ["scope_probe"],
      hooks: ["run.lifecycle"],
    },
    migrations: { path: "./migrations", tables: ["session_info", "tenant_values", "observations"] },
    async setup(ctx) {
      const visible = () =>
        ctx.db.selectFrom("tenant_values").selectAll().orderBy("label").execute();
      const observe = async (boundary: string) => {
        const rows = await visible();
        const {
          rows: [scope],
        } = await sql<{ kind: string; org: string }>`
        select current_setting('capybara.scope', true) as kind,
          current_setting('capybara.org_id', true) as org`.execute(ctx.db);
        if (
          rows.length &&
          (scope?.kind !== "org" || rows.some((row) => row.org_id !== scope.org))
        ) {
          throw new Error(`Invalid scope in ${boundary}: ${scope?.kind}`);
        }
        for (const row of rows) {
          await ctx.db
            .insertInto("observations")
            .values({ org_id: row.org_id, boundary, label: row.label })
            .onConflict((oc) => oc.columns(["org_id", "boundary"]).doNothing())
            .execute();
        }
        return rows.map((row) => row.label).join(",");
      };
      ctx.http.registerRouter({ "GET /scope": async () => Response.json(await observe("route")) });
      ctx.queue.define<{ orgId: string }>("scope-probe", async () => {
        await observe("queue");
      });
      ctx.queue.define<{ orgId: string }>("durable-scope-probe", async () => {
        await observe("durable-queue");
      });
      ctx.hooks.on(
        "run.lifecycle",
        async () => {
          await observe("event");
        },
        { mode: "observe" },
      );
      ctx.provide("context@1", {
        async provide() {
          return { text: await observe("context") };
        },
      } satisfies ContextProvider);
      ctx.tools.register(
        {
          name: "scope_probe",
          description: "Record which organization rows are visible. Test fixture only.",
          inputSchema: { type: "object", properties: {}, additionalProperties: false },
          defaultPolicy: "allow",
        },
        async (_input, call) => {
          const text = await observe("tool");
          await ctx.queue.add("scope-probe", { orgId: "untrusted-payload-org" });
          if (!call.idempotencyKey) throw new Error("Expected a keyed tool call");
          const idempotencyKey = call.idempotencyKey;
          await ctx.db.transaction().execute((tx) =>
            ctx.outbox.add(
              {
                kind: "queue",
                orgId: call.orgId,
                queue: "durable-scope-probe",
                data: { orgId: "untrusted-payload-org" },
              },
              { tx, idempotencyKey },
            ),
          );
          return { content: [{ type: "text", text }] };
        },
      );
      const failure = await sql`select 1 from session_info where kind = 'fail-setup'`.execute(
        ctx.db,
      );
      if (failure.rows.length) throw new Error("Requested setup failure");

      for (const probe of [
        sql`select * from capybara.orgs`,
        sql`select capybara.rls_admits('org')`,
        sql`select nextval('capybara.org_tool_policy_row_revision_seq')`,
        sql`select * from capybara._migrations`,
        sql`select * from public.operator_private`,
      ]) {
        try {
          await probe.execute(ctx.db);
        } catch (error) {
          if ((error as { code?: string }).code === "42501") continue;
          throw error;
        }
        throw new Error("The extension runtime could access a protected object");
      }
      await sql`insert into session_info (kind, login, path, scope)
      select 'runtime', current_user, current_schema(), current_setting('capybara.scope', true)`.execute(
        ctx.db,
      );
    },
  }),
);
