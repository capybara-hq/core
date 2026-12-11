import {
  type BrokeredPushProvider,
  defineExtension,
  PUSH_PROVIDER_EXTENSION_POINT,
  PUSH_TOKEN_PLACEHOLDER,
  type PushDeliveryEndpoint,
  platformOnly,
  secret,
} from "@capybara-hq/plugin-sdk";
import { z } from "zod";

/**
 * Fixture of `@capybara-hq/testing/isolation`: the smallest brokered push provider
 * (`push-provider@1`, admitted isolated with the harness's `pushProviderFixture`). Two reviewed
 * endpoints on port 443, both `POST /send/<device token>` with the bearer credential from the
 * secret deployment field `credential`: `deliver` on `https://push.isolation.test` (a test maps
 * that origin to its HTTPS fake's random port with the net seam) and `unmapped` on
 * `https://unmapped.isolation.test` (never mapped), used for a message whose title or body contains
 * `unmapped`. A 200 answer is `delivered`, anything else a transient failure. The plugin never sees
 * the device token or the credential: the kernel's push broker places them.
 */

const endpoint = (id: string, host: string): PushDeliveryEndpoint => ({
  id,
  origin: `https://${host}`,
  method: "POST",
  path: `/send/${PUSH_TOKEN_PLACEHOLDER}`,
  token: { kind: "path-segment" },
  credential: { scheme: "bearer", field: "credential" },
  purpose: {
    en: "Send a fixture notification to the test push service.",
    zh: "向测试推送服务发送测试通知。",
  },
});

// capybara:allow-module-state a read-only constant list
const ENDPOINTS = [
  endpoint("deliver", "push.isolation.test"),
  endpoint("unmapped", "unmapped.isolation.test"),
];

const DeploymentConfig = platformOnly(
  z.object({
    apps: z
      .array(z.string().min(1))
      .default(["com.example.app"])
      .meta({
        purpose: {
          en: "Read the fixture push application IDs.",
          zh: "读取测试推送应用 ID。",
        },
      }),
    credential: secret(z.string())
      .optional()
      .meta({
        purpose: {
          en: "Authenticate fixture deliveries to the test push service.",
          zh: "向测试推送服务验证测试投递。",
        },
      }),
  }),
);

const brokered: BrokeredPushProvider = {
  apps: ({ publicConfig }) => (publicConfig.apps as string[] | undefined) ?? [],
  template: ({ message }) => {
    const unmapped = message.title.includes("unmapped") || message.body.includes("unmapped");
    const target = (unmapped ? ENDPOINTS[1] : ENDPOINTS[0]) as PushDeliveryEndpoint;
    return {
      endpointId: target.id,
      origin: target.origin,
      method: "POST",
      path: target.path,
      headers: [["content-type", "application/json"]],
      body: { title: message.title },
    };
  },
  classify: ({ registration, response }) =>
    response.status === 200
      ? { registrationId: registration.id, status: "delivered" }
      : {
          registrationId: registration.id,
          status: "failed",
          kind: "transient",
          message: `HTTP ${response.status}`,
        },
};

export default defineExtension({
  name: "isolation-push",
  version: "0.1.0",
  sdk: "^0.1.0-rc.0",
  provides: [
    {
      value: PUSH_PROVIDER_EXTENSION_POINT,
      purpose: {
        en: "Deliver fixture notifications through the kernel's push broker.",
        zh: "通过内核的推送代理投递测试通知。",
      },
    },
  ],
  permissions: { pushDelivery: ENDPOINTS },
  config: { deployment: DeploymentConfig },
  setup(ctx) {
    ctx.provide(PUSH_PROVIDER_EXTENSION_POINT, {
      apps: () => DeploymentConfig.parse(ctx.config).apps,
      async send() {
        throw new Error("isolation-push delivers through the push broker only");
      },
      brokered,
    });
  },
});
