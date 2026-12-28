import { z } from "zod";
import { PurposeParams } from "../../admin/admin.schemas.js";
import { ApiError } from "../../errors.js";
import type { ExtensionDisplayNames } from "../../extensions/display-name.js";
import type { ExtensionRegistry } from "../../extensions/registry.js";
import type { SettingsService } from "../../identity/settings.js";
import { ModelDisabledPatch, ModelProviderParams } from "../../models/enablement.controller.js";
import type { ModelEnablement } from "../../models/enablement.js";
import { MODEL_PRICE_PUT, type PricesService } from "../../models/prices.js";
import { purposeTargetOf } from "../../models/purposes.controller.js";
import {
  type ModelPurposesService,
  PURPOSE_PUT,
  withDeclaredByNames,
} from "../../models/purposes.js";
import type { ProviderRegistry } from "../../runtime/providers.js";
import { defineOperation, type PlatformOperation } from "../operation.js";
import { precheckBy, viaAgent } from "./errors.js";
import { Cursor, pageOf, startOf } from "./paging.js";
import { localized, named } from "./summary.js";

const PAGE = 50;

const ProviderId = ModelProviderParams.shape.provider.describe(
  "The model provider (models.platform-list), e.g. the plugin name of its extension.",
);

/** `provider/model` of a purpose target, or null. */
const refOf = (t: { model: { provider: string; model: string } } | null) =>
  t === null ? null : `${t.model.provider}/${t.model.model}`;

function assertProvider(extensionRegistry: ExtensionRegistry, provider: string): void {
  if (!extensionRegistry.list("model-provider").some((e) => e.plugin === provider)) {
    throw new ApiError("model.provider_not_found", `Model provider ${provider} is not installed`);
  }
}

export interface AdminModelOpsDeps {
  settings: SettingsService;
  providers: ProviderRegistry;
  displayNames: ExtensionDisplayNames;
  extensionRegistry: ExtensionRegistry;
  enablement: ModelEnablement;
  prices: PricesService;
  purposes: ModelPurposesService;
}

/** Platform-level model catalog, price table and purpose default operations (super admin). */
export function buildAdminModelOperations(deps: AdminModelOpsDeps): PlatformOperation[] {
  return [
    defineOperation({
      id: "models.platform-list",
      description:
        "The platform's model catalog (super admin). Without provider: one row per model provider with its state (ok, error with the reason, org_configured: each org configures it; check that org's status with models.catalog), available: false if the platform administrator paused it, its plugin and how many models it lists and how many the platform disabled. With provider: that provider's models, one row each (id, name, kind, disabled), paged by 50 (pass the returned next as params.cursor).",
      input: z.object({ provider: ProviderId.optional(), cursor: Cursor.optional() }).strict(),
      example: {},
      authz: { superAdmin: true },
      mirrors: ["GET /api/v1/admin/models"],
      extras: ["provider", "cursor"],
      confirm: "read",
      errors: [
        {
          code: "model.provider_not_found",
          next: "Pick a provider from models.platform-list.",
        },
      ],
      run: async (input) => {
        const providers = await deps.providers.listWithStatus();
        if (input.provider === undefined) {
          const names = await deps.displayNames.many(providers.map((p) => p.plugin));
          return {
            items: providers.map((p) => ({
              id: p.provider,
              name: localized(names.get(p.plugin), p.plugin).en,
              state: p.status,
              ...(p.available === false && { available: false }),
              ...(p.error !== undefined && { reason: p.error }),
              plugin: p.plugin,
              models: p.models.length,
              disabled: p.models.filter((m) => m.disabled === true).length,
            })),
          };
        }
        const p = providers.find((x) => x.provider === input.provider);
        if (!p) {
          throw new ApiError(
            "model.provider_not_found",
            `Model provider ${input.provider} is not installed`,
          );
        }
        return pageOf(
          p.models.map((m) => ({
            id: m.id,
            name: m.displayName ?? m.id,
            kind: m.kind,
            disabled: m.disabled === true,
          })),
          startOf(input.cursor),
          PAGE,
        );
      },
    }),
    defineOperation({
      id: "models.set-platform-disabled",
      description:
        "Disable or enable models of one provider for the whole platform (super admin): disable and enable list model ids (models.platform-list with provider); ids in neither keep their state. A disabled model is invisible to every org. The result lists the agents and purposes, across orgs, that point at a newly disabled model (the disable is not refused for them).",
      input: z
        .object({
          provider: ProviderId,
          disable: ModelDisabledPatch.shape.disable,
          enable: ModelDisabledPatch.shape.enable,
        })
        .strict()
        .refine((i) => i.disable.length > 0 || i.enable.length > 0, {
          message: "give disable or enable",
        }),
      example: { provider: "model-fake", disable: ["fake-1"], enable: [] },
      authz: { superAdmin: true },
      mirrors: ["PATCH /api/v1/admin/models/:provider/disabled"],
      confirm: "platform",
      errors: [
        {
          code: "model.provider_not_found",
          next: "Pick a provider from models.platform-list.",
        },
        {
          code: "validation_failed",
          next: "Fix the lists as the message says (an id in both is refused).",
        },
      ],
      precheck: async (i) => {
        const r = await precheckBy(async () => assertProvider(deps.extensionRegistry, i.provider));
        if (!r.ok) return r;
        const disable = new Set(i.disable);
        const both = i.enable.filter((m) => disable.has(m));
        return both.length === 0
          ? { ok: true }
          : {
              ok: false,
              code: "validation_failed",
              message: `Both disabled and enabled: ${both.slice(0, 5).join(", ")}`,
            };
      },
      summary: (i) => {
        const list = (ids: string[]) =>
          ids.slice(0, 5).map(named).join(", ") + (ids.length > 5 ? ` (+${ids.length - 5})` : "");
        const zh = [
          i.disable.length > 0 && `停用 ${list(i.disable)}`,
          i.enable.length > 0 && `启用 ${list(i.enable)}`,
        ].filter((p): p is string => typeof p === "string");
        const en = [
          i.disable.length > 0 && `disable ${list(i.disable)}`,
          i.enable.length > 0 && `enable ${list(i.enable)}`,
        ].filter((p): p is string => typeof p === "string");
        return {
          zh: `在全平台${zh.join("，")}（供应商 ${named(i.provider)}）`,
          en: `Platform-wide, ${en.join(" and ")} (provider ${named(i.provider)})`,
        };
      },
      run: (input, ctx) =>
        deps.enablement.setPlatform(
          input.provider,
          { disable: input.disable, enable: input.enable },
          {
            accountId: ctx.actorAccountId,
            auditDetail: viaAgent("models.set-platform-disabled", ctx),
          },
        ),
    }),
    defineOperation({
      id: "models.prices",
      description:
        "The model price table (super admin): price per million tokens for input, output, cache read and cache write (including configured TTL tiers), by provider and model, in the deployment's currency. Pages by 50: pass the returned next as params.cursor.",
      input: z.object({ cursor: Cursor.optional() }).strict(),
      example: {},
      authz: { superAdmin: true },
      mirrors: ["GET /api/v1/admin/model-prices"],
      extras: ["cursor"],
      confirm: "read",
      run: async (input) => {
        const [prices, s] = await Promise.all([deps.prices.list(), deps.settings.get()]);
        return { currency: s.priceCurrency, ...pageOf(prices, startOf(input.cursor), PAGE) };
      },
    }),
    defineOperation({
      id: "models.set-price",
      description:
        "Set the price of one model per million tokens (super admin): provider, model, inputPerMTok, outputPerMTok, cacheReadPerMTok and cacheWritePerMTok (null to use the input price). Optional cacheWritePerMTokByTtl maps TTL seconds to prices; omit to keep saved tiers, or pass {} to clear them. Or pass provider, model and price: null to remove its price. Prices only estimate costs in the deployment's currency.",
      input: MODEL_PRICE_PUT,
      example: {
        provider: "model-fake",
        model: "fake-1",
        inputPerMTok: 3,
        outputPerMTok: 15,
        cacheReadPerMTok: null,
        cacheWritePerMTok: null,
      },
      authz: { superAdmin: true },
      mirrors: ["PUT /api/v1/admin/model-prices"],
      confirm: "platform",
      errors: [{ code: "validation_failed", next: "Fix the prices as the message says." }],
      summary: (i) => {
        const m = `${named(i.provider)}/${named(i.model)}`;
        return "price" in i
          ? { zh: `删除模型 ${m} 的价格`, en: `Remove the price of model ${m}` }
          : {
              zh: `设置模型 ${m} 的价格（每百万 token）：输入 ${i.inputPerMTok}，输出 ${i.outputPerMTok}`,
              en: `Set the price of model ${m} per million tokens: input ${i.inputPerMTok}, output ${i.outputPerMTok}`,
            };
      },
      run: async (input, ctx) => {
        await deps.prices.put(
          input,
          ctx.actorAccountId,
          undefined,
          viaAgent("models.set-price", ctx),
        );
        const [prices, s] = await Promise.all([deps.prices.list(), deps.settings.get()]);
        const price = prices.find((p) => p.provider === input.provider && p.model === input.model);
        return { price: price ?? null, currency: s.priceCurrency };
      },
    }),
    defineOperation({
      id: "models.platform-purposes",
      description:
        "The model purposes (super admin): what the kernel and extensions use a model for (title generation, summaries, embeddings, …), one row each with its kind (chat or embedding), who declares it, and the platform's default model (provider/model, null when none). Orgs may override a purpose on their own page.",
      input: z.object({}).strict(),
      example: {},
      authz: { superAdmin: true },
      mirrors: ["GET /api/v1/admin/model-purposes"],
      confirm: "read",
      run: async () => {
        const list = await withDeclaredByNames(await deps.purposes.list(), deps.displayNames);
        return {
          items: list.map((p) => ({
            id: p.purpose,
            name: p.label.en,
            state: p.default === null ? "unconfigured" : "configured",
            kind: p.kind,
            declaredBy: p.declaredBy,
            default: refOf(p.default),
          })),
        };
      },
    }),
    defineOperation({
      id: "models.set-platform-purpose",
      description:
        "Set the platform's default model of a purpose (super admin), or clear it with target: null. target is {model: {provider, model}, params?}; the model must be a platform model of the purpose's kind (models.platform-purposes, models.platform-list) and params must fit its declared parameters.",
      input: z
        .object({ purpose: PurposeParams.shape.purpose, target: PURPOSE_PUT.shape.target })
        .strict(),
      example: {
        purpose: "title",
        target: { model: { provider: "model-fake", model: "fake-1" } },
      },
      authz: { superAdmin: true },
      mirrors: ["PUT /api/v1/admin/model-purposes/:purpose"],
      confirm: "platform",
      errors: [
        {
          code: "model.purpose_unknown",
          next: "Pick a purpose from models.platform-purposes.",
        },
        {
          code: "validation_failed",
          next: "Pick a model of the purpose's kind from models.platform-list, with params it declares.",
        },
      ],
      precheck: (i) =>
        precheckBy(() =>
          deps.purposes.validate(null, i.purpose, purposeTargetOf({ target: i.target })),
        ),
      summary: (i) => {
        const target = refOf(i.target);
        return target === null
          ? {
              zh: `清除用途「${named(i.purpose)}」的平台默认模型`,
              en: `Clear the platform default model of purpose "${named(i.purpose)}"`,
            }
          : {
              zh: `把用途「${named(i.purpose)}」的平台默认模型设为 ${named(target)}`,
              en: `Set the platform default model of purpose "${named(i.purpose)}" to ${named(target)}`,
            };
      },
      run: async (input, ctx) => {
        const view = await deps.purposes.setDefault(
          input.purpose,
          purposeTargetOf({ target: input.target }),
          ctx.actorAccountId,
          undefined,
          viaAgent("models.set-platform-purpose", ctx),
        );
        return {
          purpose: {
            id: view.purpose,
            kind: view.kind,
            default: refOf(view.default),
            params: view.default?.params ?? null,
          },
        };
      },
    }),
  ];
}
