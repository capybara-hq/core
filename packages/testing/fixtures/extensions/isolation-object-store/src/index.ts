import {
  type BrokeredObjectStore,
  defineExtension,
  OBJECT_STORE_EXTENSION_POINT,
  platformOnly,
  secret,
} from "@capybara-hq/plugin-sdk";
import { z } from "zod";

/** Platform-only (object-store@1 is infrastructure, unified config spec §5.3). */
const DeploymentConfig = platformOnly(
  z.object({
    endpoint: z
      .string()
      .url()
      .optional()
      .meta({
        purpose: {
          en: "Select the test bucket, region, endpoint and addressing mode.",
          zh: "选择测试存储桶、区域、端点和寻址模式。",
        },
      }),
    publicEndpoint: z
      .string()
      .url()
      .optional()
      .meta({
        purpose: {
          en: "Select the browser endpoint for signed instructions.",
          zh: "选择签名指令的浏览器端点。",
        },
      }),
    region: z
      .string()
      .min(1)
      .meta({
        purpose: {
          en: "Select the test bucket, region, endpoint and addressing mode.",
          zh: "选择测试存储桶、区域、端点和寻址模式。",
        },
      }),
    bucket: z
      .string()
      .min(1)
      .meta({
        purpose: {
          en: "Select the test bucket, region, endpoint and addressing mode.",
          zh: "选择测试存储桶、区域、端点和寻址模式。",
        },
      }),
    accessKeyId: secret(z.string().min(1)).meta({
      purpose: {
        en: "Authenticate requests to the test object storage backend.",
        zh: "验证发往测试对象存储后端的请求。",
      },
    }),
    secretAccessKey: secret(z.string().min(1)).meta({
      purpose: {
        en: "Authenticate requests to the test object storage backend.",
        zh: "验证发往测试对象存储后端的请求。",
      },
    }),
    forcePathStyle: z
      .boolean()
      .default(true)
      .meta({
        purpose: {
          en: "Select the test bucket, region, endpoint and addressing mode.",
          zh: "选择测试存储桶、区域、端点和寻址模式。",
        },
      }),
  }),
);

export default defineExtension({
  name: "isolation-object-store",
  version: "0.1.0",
  sdk: "^0.1.0-rc.0",
  provides: [
    {
      value: OBJECT_STORE_EXTENSION_POINT,
      purpose: {
        en: "Exercise object storage operations against a configured test backend.",
        zh: "使用配置的测试后端验证对象存储操作。",
      },
    },
  ],
  permissions: {
    network: [
      {
        value: "storage.isolation.test",
        purpose: { en: "Reach the test storage backend.", zh: "访问测试存储后端。" },
      },
    ],
  },
  config: { deployment: DeploymentConfig },
  setup(ctx) {
    const provider: BrokeredObjectStore = {
      transport: "s3",
      async execute(operation, next) {
        z.strictObject({}).parse(ctx.config);
        if (operation.method === "head" && operation.key === "deployment/crash") process.exit(1);
        if (operation.method === "deletePrefix") {
          for (;;) {
            const progress = await next("listForDeletion");
            if (progress.done) return progress.instruction;
            await next("deletePage");
          }
        }
        if (operation.method === "put" && operation.size === undefined) {
          await next("beginMultipart");
          for (;;) {
            const uploaded = await next("uploadPart");
            if (uploaded.done) throw new Error("Early completion");
            if (!uploaded.count) break;
          }
          const complete = await next("completeMultipart");
          if (!complete.done) throw new Error("Incomplete");
          return complete.instruction;
        }
        const result = await next(operation.method);
        if (!result.done) throw new Error("Expected a terminal");
        return result.instruction;
      },
      async uri(full) {
        const { bucket } = z.strictObject({ bucket: z.string() }).parse(ctx.config);
        return `s3://${bucket}/${full}`;
      },
    };
    ctx.provide(OBJECT_STORE_EXTENSION_POINT, provider);
  },
});
