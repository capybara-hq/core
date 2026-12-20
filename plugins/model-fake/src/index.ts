import * as sdk from "@capybara-hq/plugin-sdk";
import {
  type ConfigUiHints,
  defineExtension,
  MODEL_PROVIDER_EXTENSION_POINT_V2,
  type ModelCacheInfo,
  ModelError,
} from "@capybara-hq/plugin-sdk";
import { z } from "zod";
import { createFakeProvider } from "./script.js";

/**
 * Form labels (zod meta `ui`, extension config forms spec §3). Written as plain meta rather than
 * the SDK's `ui()` so the bundle imports nothing an older host SDK lacks.
 */
const label = (zh: string, en: string): { ui: ConfigUiHints } => ({ ui: { label: { zh, en } } });

/** Deployment config: the available models (default: one, fake-1). */
const DeploymentConfig = z.object({
  models: z
    .array(
      z
        .object({
          id: z.string().min(1).meta(label("模型 ID", "Model ID")),
          contextWindow: z
            .number()
            .int()
            .positive()
            .optional()
            .meta(label("上下文窗口", "Context window")),
          streamIdleTimeoutMs: z
            .number()
            .int()
            .positive()
            .optional()
            .meta(label("流空闲超时（毫秒）", "Stream idle timeout (ms)")),
          /** Declares image / document input support (default false). */
          vision: z.boolean().optional().meta(label("图片输入", "Image input")),
          documents: z.boolean().optional().meta(label("文档输入", "Document input")),
          kind: z
            .enum([
              "chat",
              "embedding",
              "rerank",
              "image_generation",
              "video_generation",
              "speech_to_text",
              "text_to_speech",
            ])
            .optional()
            .meta(label("类型", "Kind")),
          publisher: z.string().optional().meta(label("发布者", "Publisher")),
          dimensions: z
            .array(z.number().int().positive())
            .optional()
            .meta(label("向量维度", "Embedding dimensions")),
          maxBatch: z
            .number()
            .int()
            .positive()
            .optional()
            .meta(label("单次最大输入数", "Max inputs per call")),
          maxImages: z
            .number()
            .int()
            .positive()
            .optional()
            .meta(label("单次最大出图数", "Max images per call")),
          maxReferenceImages: z
            .number()
            .int()
            .min(0)
            .optional()
            .meta(label("最大参考图数", "Max reference images")),
          noCache: z.boolean().optional().meta(label("禁用提示缓存", "Disable prompt cache")),
          cache: z
            .object({
              mechanism: z
                .enum(["explicit", "implicit", "none"])
                .meta(label("缓存机制", "Cache mechanism")),
              ttlOptions: z
                .array(z.number().int().positive())
                .meta(label("可选有效期（秒）", "TTL options (seconds)")),
              defaultTtl: z
                .number()
                .int()
                .positive()
                .optional()
                .meta(label("默认有效期（秒）", "Default TTL (seconds)")),
              ttlIsMinimum: z.boolean().meta(label("有效期为最短时长", "TTL is a minimum")),
              refreshOnHit: z.boolean().meta(label("命中时刷新有效期", "Refresh TTL on hit")),
              ttlClock: z
                .enum(["request_start", "unknown"])
                .meta(label("有效期起算时间", "TTL start time")),
              minTokens: z
                .number()
                .int()
                .positive()
                .optional()
                .meta(label("最少词元数", "Minimum tokens")),
              guaranteed: z.boolean().meta(label("保证缓存命中", "Guaranteed cache hit")),
            })
            .superRefine((cache, ctx) => {
              // an older host SDK has no validateModelCache: skip the check there
              const validate: unknown =
                "validateModelCache" in sdk ? sdk.validateModelCache : undefined;
              if (typeof validate !== "function") return;
              const message = (validate as typeof sdk.validateModelCache)(cache as ModelCacheInfo);
              if (message !== null) ctx.addIssue({ code: "custom", message });
            })
            .optional()
            .meta(label("提示缓存", "Prompt cache")),
          imageSizes: z
            .array(
              z.object({
                width: z.number().int().positive().meta(label("宽（像素）", "Width (px)")),
                height: z.number().int().positive().meta(label("高（像素）", "Height (px)")),
              }),
            )
            .min(1)
            .optional()
            .meta(label("出图尺寸", "Image sizes")),
        })
        .refine((model) => !model.noCache || model.cache === undefined, {
          path: ["cache"],
          message: "Omit cache when noCache is true",
        }),
    )
    .optional()
    .meta(label("模型", "Models"))
    .meta({
      purpose: {
        en: "Read the configured list of fake models to expose.",
        zh: "读取要公开的模拟模型配置列表。",
      },
    }),
});

/**
 * A deterministic scripted model provider for runtime tests, e2e and keyless demos.
 * The last user message's English prefix command decides the behavior (echo / media / slow /
 * slowfail / stall / fail / tool / slowtool / long).
 * Image generation models (kind image_generation) follow the prompt's first word: refuse (a
 * refusal) / stall (waits for the abort) / fail <kind> / short (one image too few) / url (returns
 * a URL); otherwise n distinct 1×1 PNGs.
 * Provides model-provider@2: declares three effort levels and `model-fake.style` (`shout` upper-
 * cases the reply).
 * No in-process state: cache hit records live in ctx.kv (TTL `cacheTtl` or the declared default,
 * else 300 seconds; a hit re-sets the record when the model declares `refreshOnHit`).
 */
export default defineExtension({
  name: "model-fake",
  version: "0.1.0-rc.143",
  sdk: "^0.1.0-rc.0",
  provides: [
    {
      value: MODEL_PROVIDER_EXTENSION_POINT_V2,
      purpose: {
        en: "Serve deterministic model responses for tests and demos without vendor credentials.",
        zh: "为测试和演示提供确定性的模型响应，无需供应商凭据。",
      },
    },
  ],
  permissions: {
    kv: {
      purpose: {
        en: "Store expiring simulated prompt-cache entries so test and demo calls can report cache hits across replicas.",
        zh: "保存会过期的模拟提示词缓存条目，让测试和演示调用能跨副本报告缓存命中。",
      },
    },
  },
  config: { deployment: DeploymentConfig },
  setup(ctx) {
    const { models } = DeploymentConfig.parse(ctx.config ?? {});
    ctx.provide(
      MODEL_PROVIDER_EXTENSION_POINT_V2,
      createFakeProvider({
        kv: ctx.kv,
        ...(models !== undefined ? { models } : {}),
        modelsOf: (config) => {
          const parsed = DeploymentConfig.safeParse(config ?? {});
          if (!parsed.success) {
            throw new ModelError(
              "invalid_request",
              `Invalid model-fake config: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`,
            );
          }
          return parsed.data.models;
        },
      }),
    );
  },
});
