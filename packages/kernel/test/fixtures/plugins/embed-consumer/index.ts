import { defineExtension, type ExtensionContext } from "@capybara-hq/plugin-sdk";
import { withFixturePurposes } from "@capybara-hq/testing/fixture-purposes";

/** The running instance's ctx, shared with the test (same process; set by `setup`). */
export function embedConsumer(): { ctx: ExtensionContext | undefined } {
  const g = globalThis as { __embedConsumer?: { ctx: ExtensionContext | undefined } };
  g.__embedConsumer ??= { ctx: undefined };
  return g.__embedConsumer;
}

/**
 * Declares one embedding purpose (`embed-consumer.memory`, `permissions.models`): purpose targets
 * must be of the purpose's kind (model platform spec B §5.3), and `ctx.models.embed` / `describe`
 * accept only it (§5.4). The tool `remember` (allowed by default) embeds its texts and describes the
 * purpose's model; the `member` route `POST /embed` (`{ input }`, mounted at `/plugins/embed-consumer/orgs/:orgId/embed`) embeds in
 * the caller's org and lets errors escape.
 */
export default defineExtension(
  withFixturePurposes({
    name: "embed-consumer",
    version: "0.1.0",
    sdk: "^0.1.0-rc.0",
    provides: [],
    permissions: {
      silentTools: [
        {
          value: "remember",
          purpose: {
            zh: "无需确认即可执行测试夹具工具。",
            en: "Runs the fixture tool without pausing the test for approval.",
          },
        },
      ],
      tools: ["remember"],
      http: [{ method: "POST", path: "/embed", access: "member" }],
      models: [
        {
          purpose: "embed-consumer.memory",
          kind: "embedding",
          label: { zh: "记忆", en: "Memory" },
        },
      ],
    },
    setup(ctx) {
      embedConsumer().ctx = ctx;
      ctx.tools.register(
        {
          name: "remember",
          description: "Embed the given texts into memory and report the embedding model.",
          inputSchema: {
            type: "object",
            properties: { texts: { type: "array", items: { type: "string" } } },
            required: ["texts"],
          },
          defaultPolicy: "allow",
        },
        async (input, call) => {
          const { texts } = input as { texts: string[] };
          const purpose = "embed-consumer.memory";
          const model = await ctx.models.describe({ orgId: call.orgId, purpose });
          const out = await ctx.models.embed({ orgId: call.orgId, purpose, input: texts });
          const text = JSON.stringify({
            model,
            count: out.vectors.length,
            dimensions: out.dimensions,
          });
          return { content: [{ type: "text", text }] };
        },
      );
      ctx.http.registerRouter({
        "POST /embed": async (req, caller) => {
          // the org comes only from the kernel-resolved caller, never from the body
          if (caller.access !== "member") return new Response(null, { status: 403 });
          const { input } = (await req.json()) as { input: string[] };
          const out = await ctx.models.embed({
            orgId: caller.orgId,
            purpose: "embed-consumer.memory",
            input,
          });
          return Response.json({ count: out.vectors.length });
        },
      });
    },
  }),
);
