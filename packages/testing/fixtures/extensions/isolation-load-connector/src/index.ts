import { defineExtension, ToolError, type ToolSpec } from "@capybara-hq/plugin-sdk";
import { z } from "zod";

/**
 * Load fixture for the isolation-load harness: the I/O shape of a connector call. Tool `lookup`
 * reads a cached value from `ctx.kv`, counts the key in its own table through `ctx.db` (the
 * per-lane PostgreSQL gate when isolated), calls tool `lookup` of a `startFakeMcpServer` with one
 * JSON-RPC `tools/call` through `ctx.net`, and caches the answer in `ctx.kv`. It returns the
 * timings as JSON text: `startedAt`, `finishedAt` (wall-clock milliseconds), `hits` (the key's
 * count in this org) and `cached` (a cached value was present). Both arms run this same code.
 */

const Input = z.object({
  url: z.string().min(1).max(512),
  key: z.string().min(1).max(128),
  spans: z.boolean().optional(),
  diagnosticId: z.string().max(80).optional(),
});

const LOOKUP: ToolSpec = {
  name: "lookup",
  description: "Look a key up on a fake MCP server, with a cache and a counter. Test fixture only.",
  inputSchema: {
    type: "object",
    properties: {
      url: { type: "string", maxLength: 512, description: "The fake MCP endpoint." },
      key: { type: "string", maxLength: 128, description: "The key to look up." },
    },
    required: ["url", "key"],
    additionalProperties: false,
  },
};

const McpAnswer = z.object({
  result: z.object({ content: z.array(z.object({ type: z.string(), text: z.string() })) }),
});

const now = () => performance.timeOrigin + performance.now();

export default defineExtension({
  name: "isolation-load-connector",
  version: "0.1.0",
  sdk: "^0.1.0-rc.0",
  provides: [],
  migrations: {
    path: "../migrations",
    tables: [
      {
        value: "lookups",
        purpose: {
          en: "Count lookups by key and org to measure database work under load.",
          zh: "按键和组织统计查找次数，以测量负载下的数据库开销。",
        },
      },
    ],
  },
  permissions: {
    kv: {
      purpose: {
        en: "Cache connector lookup results for one minute to exercise cache hits in the isolation load test.",
        zh: "缓存连接器查询结果一分钟，以在隔离负载测试中验证缓存命中。",
      },
    },
    tools: [
      {
        value: "lookup",
        purpose: {
          en: "Look up a key on the fake MCP server and measure cached connector calls.",
          zh: "在模拟 MCP 服务器上查找键，并测量带缓存的连接器调用。",
        },
      },
    ],
  },
  setup(ctx) {
    ctx.tools.register(LOOKUP, async (input, call) => {
      const startedAt = now();
      const parsed = Input.safeParse(input);
      if (!parsed.success) throw new ToolError("Pass { url, key }.");
      const { url, key, diagnosticId } = parsed.data;
      const mark = () => (diagnosticId === undefined ? 0 : performance.now());
      const getAt = mark();
      const cached = await ctx.kv.get(`lookup:${key}`);
      const sqlAt = mark();
      let connectedAt = sqlAt;
      const select = (db: typeof ctx.db) =>
        db
          .selectFrom("lookups")
          .select("hits")
          .where("org_id", "=", call.orgId)
          .where("key", "=", key)
          .executeTakeFirst();
      // Borrow only for the same first query. The upsert still acquires separately.
      const row = (await (parsed.data.spans && diagnosticId
        ? ctx.db.connection().execute((db) => {
            connectedAt = mark();
            return select(db);
          })
        : select(ctx.db))) as { hits: number } | undefined;
      const selectedAt = parsed.data.spans ? mark() : 0;
      const hits = (row?.hits ?? 0) + 1;
      await ctx.db
        .insertInto("lookups")
        .values({ org_id: call.orgId, key, hits })
        .onConflict((conflict) => conflict.columns(["org_id", "key"]).doUpdateSet({ hits }))
        .execute();
      const upstreamAt = mark();
      const response = await ctx.net.fetch(url, {
        method: "POST",
        headers: {
          accept: "application/json, text/event-stream",
          "content-type": "application/json",
          "mcp-protocol-version": "2025-06-18",
          ...(diagnosticId && { "x-capybara-load-call": diagnosticId }),
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "lookup", arguments: { key } },
        }),
        signal: call.signal,
      });
      if (!response.ok)
        throw new ToolError(
          `The fake MCP server answered HTTP ${response.status}; check its URL and retry.`,
        );
      const answer = McpAnswer.safeParse(await response.json());
      const upstreamEndedAt = mark();
      const text = answer.success ? answer.data.result.content[0]?.text : undefined;
      if (text === undefined)
        throw new ToolError(
          "The fake MCP server returned no text; check its lookup tool and retry.",
        );
      const setAt = mark();
      await ctx.kv.set(`lookup:${key}`, text, { ttlSeconds: 60 });
      const setEndedAt = mark();
      const finishedAt = now();
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              startedAt,
              finishedAt,
              hits,
              cached: cached !== null,
              ...(diagnosticId && {
                connectorTiming: {
                  ...(parsed.data.spans && {
                    cacheHit: cached !== null,
                    acquireMs: connectedAt - sqlAt,
                    firstSqlMs: selectedAt - connectedAt,
                    upsertMs: upstreamAt - selectedAt,
                    getMs: sqlAt - getAt,
                    setMs: setEndedAt - setAt,
                  }),
                  kvMs: sqlAt - getAt + setEndedAt - setAt,
                  sqlMs: upstreamAt - sqlAt,
                  upstreamMs: upstreamEndedAt - upstreamAt,
                },
              }),
            }),
          },
        ],
      };
    });
  },
});
