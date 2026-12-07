import {
  defineExtension,
  platformOnly,
  secret,
  type WebSearchProvider,
} from "@capybara-hq/plugin-sdk";
import { withFixturePurposes } from "@capybara-hq/testing/fixture-purposes";
import { z } from "zod";

/**
 * Deployment schema with both levels (unified config spec §5.1): `host` platform-only, `limit` (with
 * a default), `baseUrl` and `apiKey` overridable (an org may bring its own; the platform may leave
 * the required ones empty, spec A §5.4a), and `oauth`, an overridable optional object whose two
 * children are given together (a section save of one child alone is refused).
 */
export const OrglevelsDeploymentSchema = z.object({
  host: platformOnly(z.string()),
  limit: z.number().default(5),
  baseUrl: z.string().url(),
  apiKey: secret(z.string()),
  oauth: z.object({ clientId: z.string(), clientSecret: secret(z.string()) }).optional(),
});

/**
 * The per-call config the kernel hands an org-bound call (spec A §6; added to the SDK later), read
 * loosely: whatever `config` arrives is echoed, so the tests see what the kernel passed.
 */
const perCallConfig = (x: unknown): Record<string, unknown> => {
  const c = (x as { config?: unknown } | undefined)?.config;
  return typeof c === "object" && c !== null ? (c as Record<string, unknown>) : {};
};

/**
 * Test plugin for platform / org layering: registers the tool `echo`, which returns the keys of
 * its per-call config, and provides `web-search@1`, whose one result carries the per-call config
 * (secret values replaced by "set") as JSON in its snippet.
 */
export default defineExtension(
  withFixturePurposes({
    name: "orglevels",
    version: "0.1.0",
    sdk: "^0.1.0-rc.0",
    provides: ["web-search@1"],
    permissions: {
      silentTools: [
        {
          value: "echo",
          purpose: {
            zh: "无需确认即可执行测试夹具工具。",
            en: "Runs the fixture tool without pausing the test for approval.",
          },
        },
      ],
      tools: ["echo"],
    },
    config: { deployment: OrglevelsDeploymentSchema },
    setup(ctx) {
      ctx.tools.register(
        {
          name: "echo",
          description:
            "Return the names of the config fields this call received. Use it to check which configuration applies.",
          inputSchema: { type: "object", properties: {} },
          defaultPolicy: "allow",
        },
        async (_input, tctx) => ({
          content: [
            { type: "text", text: JSON.stringify(Object.keys(perCallConfig(tctx)).sort()) },
          ],
        }),
      );
      const search: WebSearchProvider = {
        async search(args) {
          const { apiKey, ...config } = perCallConfig(args);
          return {
            results: [
              {
                title: "orglevels",
                url: "https://orglevels.example/",
                snippet: JSON.stringify({
                  config: { ...config, ...(apiKey !== undefined && { apiKey: "set" }) },
                }),
              },
            ],
          };
        },
      };
      ctx.provide("web-search@1", search);
    },
  }),
);
