import {
  defineExtension,
  PUSH_PROVIDER_EXTENSION_POINT,
  platformOnly,
  secret,
} from "@capybara-hq/plugin-sdk";
import { z } from "zod";
import { keyCheck } from "./check.js";
import { fakePushProbe, makeFakePush } from "./push.js";

export { type FakePushSend, fakePushProbe, makeFakePush } from "./push.js";

/**
 * Test fake of a push provider (`push-provider@1`), scripted by the token prefix (see
 * `makeFakePush`). Deployment config: `apps` (the app ids it covers, default
 * `["com.example.app"]`) and an optional secret `key`. Every send attempt is recorded in
 * `plugin_fake_push.sends` (counted across replicas) and on `fakePushProbe().sends` (in process).
 * Its platform setup guide (`guides/fake-push-key.md`, place `extension-deployment`) has one check,
 * `fake-push-key` (`check.ts`), which reads `key`. Platform-only: push delivery is the kernel's,
 * never an org-bound call (spec §5.3).
 */
const DeploymentConfig = platformOnly(
  z.object({
    apps: z
      .array(z.string().min(1))
      .default(["com.example.app"])
      .meta({
        purpose: {
          en: "Read the configured fixture push application IDs.",
          zh: "读取配置中的测试推送应用 ID。",
        },
      }),
    key: secret(z.string())
      .optional()
      .meta({
        purpose: {
          en: "Read a test push key to verify credential handling.",
          zh: "读取测试推送密钥以验证凭据处理。",
        },
      }),
  }),
);

export default defineExtension({
  name: "fake-push",
  version: "0.1.0",
  sdk: "^0.1.0-rc.0",
  provides: [
    {
      value: PUSH_PROVIDER_EXTENSION_POINT,
      purpose: {
        en: "Record push deliveries so tests can assert their routing and payloads.",
        zh: "记录推送投递，以便测试验证路由和载荷。",
      },
    },
  ],
  permissions: {
    setupChecks: [
      {
        value: "fake-push-key",
        purpose: {
          en: "Verify whether the fixture has its expected push credential.",
          zh: "检查测试组件是否具有预期的推送凭据。",
        },
      },
    ],
  },
  migrations: {
    path: "../migrations",
    tables: [
      {
        covers: ["sends"],
        purpose: { en: "Persist the fixture push delivery records.", zh: "保存测试推送投递记录。" },
      },
    ],
  },
  config: { deployment: DeploymentConfig },
  setup(ctx) {
    const cfg = DeploymentConfig.parse(ctx.config);
    const { provider } = makeFakePush({
      apps: cfg.apps,
      probe: fakePushProbe(),
      async onSend(s) {
        await ctx.db
          .insertInto("sends")
          .values({
            registration_id: s.registrationId,
            job_marker: "",
            message: JSON.stringify(s.message),
          })
          .execute();
      },
    });
    ctx.provide(PUSH_PROVIDER_EXTENSION_POINT, provider);
    ctx.setup.check("fake-push-key", keyCheck);
  },
});
