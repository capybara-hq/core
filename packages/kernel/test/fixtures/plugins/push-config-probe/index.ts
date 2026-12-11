import {
  type BrokeredPushProvider,
  defineExtension,
  PUSH_PROVIDER_EXTENSION_POINT,
  PUSH_TOKEN_PLACEHOLDER,
  platformOnly,
  secret,
} from "@capybara-hq/plugin-sdk";
import { withFixturePurposes } from "@capybara-hq/testing/fixture-purposes";
import { z } from "zod";

/**
 * An in-process push provider with a brokered implementation and a reviewed push endpoint, plus
 * an org tool `config` that echoes the config its call carries and its `ctx.config`: what the
 * kernel hands the extension, which must never hold the endpoint's credential. It is also an
 * `identity-source@1`: the config its `authorizeUrl` receives is kept for the test.
 */
export const pushConfigProbe = (): { authorizeConfig?: unknown } => {
  const g = globalThis as { __pushConfigProbe?: { authorizeConfig?: unknown } };
  g.__pushConfigProbe ??= {};
  return g.__pushConfigProbe;
};

const Config = platformOnly(
  z.object({
    apps: z.array(z.string()).default(["com.example.app"]),
    credential: secret(z.string()).optional(),
    label: z.string().default("probe"),
    // the identity source's own secret: not on any push path, so it stays visible
    clientSecret: secret(z.string()).optional(),
  }),
);

export default defineExtension(
  withFixturePurposes({
    name: "push-config-probe",
    version: "0.1.0",
    sdk: "^0.1.0-rc.0",
    provides: [PUSH_PROVIDER_EXTENSION_POINT, "identity-source@1"],
    permissions: {
      network: ["push.example.com"],
      pushDelivery: [
        {
          id: "deliver",
          origin: "https://push.example.com",
          method: "POST",
          path: `/send/${PUSH_TOKEN_PLACEHOLDER}`,
          token: { kind: "path-segment" },
          credential: { scheme: "bearer", field: "credential" },
          purpose: { en: "Send to the device", zh: "投递到设备" },
        },
      ],
      silentTools: [
        {
          value: "config",
          purpose: {
            en: "Runs the fixture tool without pausing the test for approval.",
            zh: "无需确认即可执行测试夹具工具。",
          },
        },
      ],
      tools: ["config"],
    },
    config: { deployment: Config },
    setup(ctx) {
      ctx.tools.register(
        {
          name: "config",
          description: "Echo the config of this call and the extension's ctx.config.",
          inputSchema: { type: "object" },
          defaultPolicy: "allow",
        },
        async (_input, call) => ({
          content: [{ type: "text", text: JSON.stringify({ call: call.config, ctx: ctx.config }) }],
        }),
      );
      ctx.provide("identity-source@1", {
        label: { en: "Probe", zh: "探针" },
        authorizeUrl({ config }: { config: unknown }) {
          pushConfigProbe().authorizeConfig = structuredClone(config);
          return "https://idp.example/authorize";
        },
        async callback() {
          throw new Error("not used");
        },
      } as never);
      ctx.provide(PUSH_PROVIDER_EXTENSION_POINT, {
        apps: () => ["com.example.app"],
        send: async () => {
          throw new Error("the trusted send is not used");
        },
        brokered: {
          apps: (args: Parameters<BrokeredPushProvider["apps"]>[0]) =>
            (args.publicConfig.apps as string[] | undefined) ?? [],
          template: () => ({
            endpointId: "deliver",
            origin: "https://push.example.com",
            method: "POST",
            path: `/send/${PUSH_TOKEN_PLACEHOLDER}`,
            body: {},
          }),
          classify: (args: Parameters<BrokeredPushProvider["classify"]>[0]) => ({
            registrationId: args.registration.id,
            status: "delivered",
          }),
        },
      });
    },
  }),
);
