import {
  type Channel,
  type Connector,
  credentialOrigin,
  defineExtension,
  type WebFetchProvider,
} from "@capybara-hq/plugin-sdk";
import { z } from "zod";

const purpose = {
  en: "Exercise the isolated deployment in a disposable cluster.",
  zh: "在临时集群验证隔离部署。",
};
const nonceSchema = z.object({ nonce: z.string() });
const connectionSchema = nonceSchema.extend({ orgId: z.string() });
const policy = { value: "tool.preExecute", purpose } as const;
export default defineExtension({
  name: "h3-probe",
  version: "0.1.0",
  sdk: "^0.1.0-rc.0",
  provides: [{ covers: ["channel@1", "connector@1", "web-fetch@1"], purpose }],
  channelConnectionSchema: connectionSchema,
  migrations: { path: "../migrations", tables: [{ value: "receipts", purpose }] },
  permissions: {
    network: [{ value: "example.com", purpose }],
    hooks: [policy],
    policyHooks: [policy],
  },
  setup(ctx) {
    ctx.hooks.on(
      "tool.preExecute",
      ({ toolKey, input }) => {
        if (toolKey === "WebFetch" && (input as { prompt?: string }).prompt === "h3-deny")
          return { deny: "h3-denied" };
      },
      { mode: "policy" },
    );
    const channel: Channel = {
      connectionSchema,
      features: { cards: false, threads: false, edit: false },
      async verify({ config }) {
        const { nonce } = connectionSchema.parse(config);
        return { botUserId: `verified-${nonce}`, botName: "Probe", tenantId: nonce };
      },
      async connect({ signal, config, onEvent }) {
        // An unbound group sender gets a reply directing them to a DM, without a bind token.
        const { nonce } = connectionSchema.parse(config);
        await onEvent({
          type: "message",
          messageId: nonce,
          text: "Hello",
          mentionsBot: true,
          target: { chatType: "group", chatId: nonce },
          sender: { tenantId: nonce, externalId: "probe" },
        });
        if (!signal.aborted)
          await new Promise<void>((resolve) =>
            signal.addEventListener("abort", () => resolve(), { once: true }),
          );
      },
      async send({ config, target, message }) {
        const { nonce, orgId } = connectionSchema.parse(config);
        if (target.chatId !== nonce || !message.text?.trim())
          throw Error("Unexpected channel reply");
        await ctx.db
          .insertInto("receipts")
          .values({ org_id: orgId, nonce: `reply-${nonce}` })
          .onConflict((c) => c.columns(["org_id", "nonce"]).doNothing())
          .execute();
        return { messageId: `reply-${nonce}` };
      },
      async update() {
        throw Error("Editing is disabled");
      },
    };
    ctx.provide("channel@1", channel);
    const connector: Connector = {
      kind: "h3probe",
      endpointSchema: z.object({ url: credentialOrigin(z.url()), nonce: z.string() }),
      async open({ endpoint, orgId }) {
        const { nonce } = nonceSchema.parse(endpoint);
        return {
          async listTools() {
            return [
              {
                name: "lookup",
                description: "Write and read a deployment receipt.",
                inputSchema: { type: "object", properties: {}, additionalProperties: false },
              },
            ];
          },
          async callTool(name) {
            if (name !== "lookup") throw Error("Unknown tool");
            await ctx.db
              .insertInto("receipts")
              .values({ org_id: orgId, nonce })
              .onConflict((c) => c.columns(["org_id", "nonce"]).doNothing())
              .execute();
            const row = await ctx.db
              .selectFrom("receipts")
              .select("nonce")
              .where("org_id", "=", orgId)
              .where("nonce", "=", nonce)
              .executeTakeFirstOrThrow();
            return { content: [{ type: "text", text: `stored-${row.nonce}` }] };
          },
          async close() {},
        };
      },
    };
    ctx.provide("connector@1", connector);
    // Script a cross-host redirect so WebFetch returns the destination without an extraction model.
    const reader: WebFetchProvider = {
      async fetch({ url, signal, orgId }) {
        const nonce = new URL(url).pathname.slice(1);
        const response = await ctx.net.fetch(
          "https://example.com/",
          { signal, redirect: "manual" },
          { orgId },
        );
        const markdown = await response.text();
        if (!response.ok || !markdown.includes("Example Domain"))
          throw Error("Unexpected probe page");
        return { finalUrl: `https://example.com/${nonce}`, markdown };
      },
    };
    ctx.provide("web-fetch@1", reader);
  },
});
