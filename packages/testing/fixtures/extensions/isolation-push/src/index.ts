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
 * (`push-provider@1`, admitted isolated with the harness's `pushProviderFixture`). One reviewed
 * endpoint, `deliver`: `POST https://push.isolation.test/send/<device token>` (port 443) with the
 * bearer credential from the secret deployment field `credential`; a test maps that origin to its
 * HTTPS fake's random port with the net seam. For a message whose title or body contains
 * `undeclared`, the template names `https://undeclared.isolation.test` instead, an origin no
 * endpoint declares (its host is in `permissions.network`, which the isolated broker also requires
 * of `push.isolation.test`): the kernel's push broker refuses it, even when a test maps it to the
 * fake. A
 * 200 answer is `delivered`, anything else a transient failure. The plugin never sees the device
 * token or the credential: the kernel's push broker places them.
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

// capybara:allow-module-state a read-only constant
const DELIVER = endpoint("deliver", "push.isolation.test");

/** The origin of a message containing `undeclared`: in no endpoint, so the broker refuses it. */
const UNDECLARED_ORIGIN = "https://undeclared.isolation.test";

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
    const undeclared = message.title.includes("undeclared") || message.body.includes("undeclared");
    return {
      endpointId: DELIVER.id,
      origin: undeclared ? UNDECLARED_ORIGIN : DELIVER.origin,
      method: "POST",
      path: DELIVER.path,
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
  permissions: {
    pushDelivery: [DELIVER],
    // the isolated push broker sends only to hosts the revision declares here as well; the
    // undeclared origin's host is declared too, so only its missing endpoint gets it refused
    network: [
      {
        value: "push.isolation.test",
        purpose: {
          en: "Send fixture notifications to the test push service.",
          zh: "向测试推送服务发送测试通知。",
        },
      },
      {
        value: "undeclared.isolation.test",
        purpose: {
          en: "Reach the host of the origin no push endpoint declares (refused by the broker).",
          zh: "访问没有推送端点声明的来源所在主机（会被推送代理拒绝）。",
        },
      },
    ],
  },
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
