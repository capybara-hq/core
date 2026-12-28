import { fileURLToPath } from "node:url";
import type { ModelRequest } from "@capybara-hq/plugin-sdk";
import { startTestPostgres, startTestRedis, type TestContainer } from "@capybara-hq/testing";
import { Redis } from "ioredis";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { type KernelSchemaDb, kernelDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import { ApiError } from "../../src/errors.js";
import { EffectiveConfigs } from "../../src/extensions/effective-config.js";
import type { HookOutcome } from "../../src/extensions/hooks.js";
import { ExtensionRegistry } from "../../src/extensions/registry.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { ModelBudgetAdmission } from "../../src/models/budget-admission.js";
import { ModelEnablement } from "../../src/models/enablement.js";
import {
  KERNEL_PURPOSES,
  ModelPurposesService,
  PurposeAttemptError,
  type PurposeView,
  withDeclaredByNames,
} from "../../src/models/purposes.js";
import { estimateTokens } from "../../src/runtime/context/tokens.js";
import { ProviderListError, ProviderRegistry } from "../../src/runtime/providers.js";
import { StorageService } from "../../src/storage/storage.service.js";
import { ToolRegistry } from "../../src/tools/registry.js";
import { evalModelState, resetEvalModel } from "../fixtures/plugins/model-eval/index.js";
import { truncateTables } from "../helpers/db.js";
import { accountsFor } from "../helpers/identity.js";
import { testMembers } from "../helpers/members.js";
import { MODEL_FAKE } from "../helpers/model-plugins.js";
import {
  createOrgWithProviders,
  PW,
  type Req,
  runConfig,
  session,
  startKernel,
  type TestKernel,
} from "../helpers/runs.js";

/**
 * 模型用途映射（T6 / C9）：内核用途 `eval` 与插件 `permissions.models` 声明的用途；部署默认（超级管理员）+
 * 组织覆盖（组织管理员，`org.models.manage`）；`effective` 先取组织覆盖、再取部署默认；未映射 → 409。
 */

const MODEL_EVAL = fileURLToPath(
  new URL("../fixtures/plugins/model-eval/index.ts", import.meta.url),
);
const EMBED_CONSUMER = fileURLToPath(
  new URL("../fixtures/plugins/embed-consumer/index.ts", import.meta.url),
);

let pgc: TestContainer;
let rd: TestContainer;
let raw: ReturnType<typeof createDb>;
let db: KernelSchemaDb;
let k: TestKernel;
let redis: Redis;

beforeAll(async () => {
  [pgc, rd] = await Promise.all([startTestPostgres(), startTestRedis()]);
  raw = createDb(pgc.url, 3);
  db = kernelDb(raw);
  redis = new Redis(rd.url);
  k = await startKernel(
    runConfig(
      { pg: pgc.url, redis: rd.url },
      {
        roles: ["api"],
        extensions: [MODEL_FAKE, MODEL_EVAL, EMBED_CONSUMER],
        extensionConfig: {
          "model-fake": {
            models: [
              { id: "fake-1" },
              { id: "fake-vision", vision: true },
              { id: "fake-embed", kind: "embedding", dimensions: [4] },
              { id: "fake-image", kind: "image_generation" },
              { id: "fake-image-1", kind: "image_generation", maxImages: 1, maxReferenceImages: 0 },
              { id: "fake-image-3", kind: "image_generation", maxImages: 3 },
            ],
          },
        },
      },
    ),
  );
});
afterAll(async () => {
  await k?.close();
  redis?.disconnect();
  await raw?.destroy();
  await Promise.all([pgc?.stop(), rd?.stop()]);
});

let ent: Req;
let owner: Req;
let admin: Req;
let alice: Req;
let entId: string;
let adminId: string;
let orgId: string;

beforeEach(async () => {
  await truncateTables(
    raw,
    "capybara.model_disabled, capybara.model_purpose_mappings, capybara.audit_events, capybara.memberships, capybara.orgs, capybara.deployment_settings, capybara.sessions, capybara.local_passwords, capybara.identities, capybara.accounts",
  );
  // the disabled lists are cached in Redis (evicted only by writes)
  const cached = await redis.keys("cache:capk:model-disabled:*");
  if (cached.length > 0) await redis.del(...cached);
  resetEvalModel();
  const accounts = accountsFor(db);
  entId = (
    await accounts.createLocal({
      login: "ent",
      password: PW,
      displayName: "E",
      superAdmin: true,
    })
  ).id;
  const mk = async (login: string) =>
    (await accounts.createLocal({ login, password: PW, displayName: login })).id;
  const ownerId = await mk("owner");
  adminId = await mk("admin");
  const aliceId = await mk("alice");
  ent = await session(k, "ent");
  owner = await session(k, "owner");
  orgId = await createOrgWithProviders(k, owner);
  await testMembers(db).add(orgId, adminId, "admin", ownerId);
  await testMembers(db).add(orgId, aliceId, "member", ownerId);
  admin = await session(k, "admin");
  alice = await session(k, "alice");
});

const errCode = (res: { json(): unknown }) =>
  (res.json() as { error?: { code?: string } }).error?.code;

const J = { model: { provider: "model-eval", model: "eval-j" }, params: {} };
const E1 = {
  model: { provider: "model-eval", model: "eval-1" },
  params: { "model-eval.level": 2 },
};

const adminUrl = (p?: string) =>
  `/api/v1/admin/model-purposes${p === undefined ? "" : `/${encodeURIComponent(p)}`}`;
const orgUrl = (p?: string) =>
  `/api/v1/orgs/${orgId}/model-purposes${p === undefined ? "" : `/${encodeURIComponent(p)}`}`;

async function list(req: Req, url: string): Promise<PurposeView[]> {
  const res = await req({ method: "GET", url });
  expect(res.statusCode, res.body).toBe(200);
  return (res.json() as { purposes: PurposeView[] }).purposes;
}

async function put(req: Req, url: string, target: unknown): Promise<PurposeView> {
  const res = await req({ method: "PUT", url, payload: { target } });
  expect(res.statusCode, res.body).toBe(200);
  return (res.json() as { purpose: PurposeView }).purpose;
}

const find = (views: PurposeView[], purpose: string) => views.find((v) => v.purpose === purpose);

// Direct service calls enter the same org scope as their HTTP or worker callers.
const resolvePurpose = (orgId: string, purpose: string) =>
  withOrgScope(orgId, () => k.app.get(ModelPurposesService).resolve(orgId, purpose));

const purposeAvailability = (orgId: string) =>
  withOrgScope(orgId, () => k.app.get(ModelPurposesService).availability(orgId));

function chatForOrg(...args: Parameters<ModelPurposesService["chat"]>) {
  return withOrgScope(args[0], () => k.app.get(ModelPurposesService).chat(...args));
}

const KERNEL = [
  "eval",
  "loop_check",
  "title",
  "review",
  "web_fetch",
  "compaction",
  "subagent_fast",
  "subagent_standard",
  "subagent_capable",
  "image",
  "vision",
];

describe("purpose list", () => {
  it("lists localized descriptions for kernel and plugin purposes, with null when omitted", async () => {
    expect(KERNEL_PURPOSES).toMatchObject([
      { purpose: "eval", kind: "chat", label: { zh: "评测评委", en: "Eval judge" } },
      { purpose: "loop_check", kind: "chat", label: { zh: "循环检测", en: "Loop detection" } },
      { purpose: "title", kind: "chat", label: { zh: "会话标题", en: "Conversation titles" } },
      { purpose: "review", kind: "chat", label: { zh: "命令审查", en: "Command review" } },
      { purpose: "web_fetch", kind: "chat", label: { zh: "网页提取", en: "Web page extraction" } },
      { purpose: "compaction", kind: "chat", label: { zh: "摘要压缩", en: "Compaction" } },
      {
        purpose: "subagent_fast",
        kind: "chat",
        label: { zh: "子智能体：快速", en: "Sub-agent: fast" },
      },
      {
        purpose: "subagent_standard",
        kind: "chat",
        label: { zh: "子智能体：标准", en: "Sub-agent: standard" },
      },
      {
        purpose: "subagent_capable",
        kind: "chat",
        label: { zh: "子智能体：最强", en: "Sub-agent: capable" },
      },
      {
        purpose: "image",
        kind: "image_generation",
        label: { zh: "图片生成", en: "Image generation" },
      },
      {
        purpose: "vision",
        kind: "chat",
        requires: { vision: true },
        label: { zh: "识图", en: "Vision" },
      },
    ]);
    const views = await list(ent, adminUrl());
    expect(views.map((v) => v.purpose)).toEqual([
      ...KERNEL,
      "model-eval.summarize",
      "embed-consumer.memory",
    ]);
    expect(find(views, "eval")).toEqual({
      purpose: "eval",
      kind: "chat",
      label: { zh: "评测评委", en: "Eval judge" },
      description: KERNEL_PURPOSES.find((p) => p.purpose === "eval")?.description,
      declaredBy: "kernel",
      declaredByName: null,
      default: null,
      override: null,
      effective: null,
      unsetWarning: {
        zh: "还没有设置评测评委：评测不能使用评委。",
        en: "No eval judge is set: evals cannot use a judge.",
      },
    });
    // the fixture plugin has no display name
    expect(find(views, "model-eval.summarize")).toMatchObject({
      kind: "chat",
      label: { zh: "摘要", en: "Summarize" },
      description: { zh: "概括评测结果。", en: "Summarize evaluation results." },
      declaredBy: "model-eval",
      declaredByName: null,
      effective: null,
    });
    expect(find(views, "embed-consumer.memory")).toMatchObject({
      kind: "embedding",
      description: null,
      declaredBy: "embed-consumer",
    });
    const orgViews = await list(admin, orgUrl());
    expect(orgViews.map(({ purpose, description }) => ({ purpose, description }))).toEqual(
      views.map(({ purpose, description }) => ({ purpose, description })),
    );
  });
});

describe("withDeclaredByNames", () => {
  it("names the declaring extension; a kernel purpose has none and is never looked up", async () => {
    const view = (purpose: string, declaredBy: string): PurposeView => ({
      purpose,
      kind: "chat",
      label: { zh: purpose, en: purpose },
      description: null,
      declaredBy,
      default: null,
      override: null,
      effective: null,
      unsetWarning: null,
    });
    const asked: string[][] = [];
    const names = {
      many: async (n: string[]) => {
        asked.push(n);
        return new Map([["ext-a", { zh: "扩展甲", en: "Ext A" }]]);
      },
    };
    const out = await withDeclaredByNames(
      [view("eval", "kernel"), view("a.x", "ext-a"), view("b.y", "ext-b")],
      names,
    );
    expect(asked).toEqual([["ext-a", "ext-b"]]);
    expect(out.map((v) => v.declaredByName)).toEqual([null, { zh: "扩展甲", en: "Ext A" }, null]);
  });
});

describe("effective 与解析", () => {
  it("先取组织覆盖、再取部署默认；清掉后回落；都没有 → model.unconfigured 409", async () => {
    await expect(resolvePurpose(orgId, "eval")).rejects.toMatchObject({
      code: "model.unconfigured",
    });

    const d = await put(ent, adminUrl("eval"), J);
    expect(d).toMatchObject({ default: J, override: null, effective: J });
    expect(find(await list(admin, orgUrl()), "eval")).toMatchObject({
      default: J,
      override: null,
      effective: J,
    });
    expect(await resolvePurpose(orgId, "eval")).toEqual(J);

    const o = await put(admin, orgUrl("eval"), E1);
    expect(o).toMatchObject({ default: J, override: E1, effective: E1 });
    expect(await resolvePurpose(orgId, "eval")).toEqual(E1);
    // 部署级视图不显示组织覆盖
    expect(find(await list(ent, adminUrl()), "eval")).toMatchObject({
      override: null,
      effective: J,
    });

    // 清掉组织覆盖 → 回落到部署默认；再清掉部署默认 → 未映射
    expect(await put(admin, orgUrl("eval"), null)).toMatchObject({ override: null, effective: J });
    expect(await put(ent, adminUrl("eval"), null)).toMatchObject({
      default: null,
      effective: null,
    });
    await expect(resolvePurpose(orgId, "eval")).rejects.toMatchObject({
      code: "model.unconfigured",
    });

    // 只有组织覆盖也行；部署默认改了不影响已覆盖的组织
    await put(admin, orgUrl("model-eval.summarize"), E1);
    expect(await resolvePurpose(orgId, "model-eval.summarize")).toEqual(E1);
    await put(ent, adminUrl("model-eval.summarize"), J);
    expect(await resolvePurpose(orgId, "model-eval.summarize")).toEqual(E1);

    // 审计：每次映射 / 清除一条 model.purpose_mapped
    const rows = await db
      .selectFrom("audit_events")
      .select(["action", "actor_account_id", "org_id", "target", "detail"])
      .where("action", "=", "model.purpose_mapped")
      .orderBy("id")
      .execute();
    expect(rows.map((r) => [r.actor_account_id, r.org_id, r.target])).toEqual([
      [entId, null, "eval"],
      [adminId, orgId, "eval"],
      [adminId, orgId, "eval"],
      [entId, null, "eval"],
      [adminId, orgId, "model-eval.summarize"],
      [entId, null, "model-eval.summarize"],
    ]);
    expect(rows[0]?.detail).toEqual({ scope: "deployment", target: J });
    expect(rows[2]?.detail).toEqual({ scope: "org", target: null });
  });

  it("用途未声明 → model.purpose_unknown 404", async () => {
    const a = await ent({ method: "PUT", url: adminUrl("nope"), payload: { target: J } });
    expect(a.statusCode).toBe(404);
    expect(errCode(a)).toBe("model.purpose_unknown");
    const o = await admin({ method: "PUT", url: orgUrl("other.x"), payload: { target: J } });
    expect(o.statusCode).toBe(404);
    expect(errCode(o)).toBe("model.purpose_unknown");
    const err = await resolvePurpose(orgId, "nope").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).code).toBe("model.purpose_unknown");
  });

  it("目标模型不存在或参数不符它的声明 → 400", async () => {
    const bad = await admin({
      method: "PUT",
      url: orgUrl("eval"),
      payload: { target: { model: { provider: "model-eval", model: "nope" }, params: {} } },
    });
    expect(bad.statusCode, bad.body).toBe(400);
    expect(errCode(bad)).toBe("validation_failed");
    const params = await admin({
      method: "PUT",
      url: orgUrl("eval"),
      payload: { target: { ...E1, params: { "model-eval.level": 5 } } },
    });
    expect(params.statusCode, params.body).toBe(400);
    expect(errCode(params)).toBe("validation_failed");
    expect(params.body).toContain("model-eval.level");
    const unknownKey = await ent({
      method: "PUT",
      url: adminUrl("eval"),
      payload: { target: { ...J, params: { "x.y": 1 } } },
    });
    expect(unknownKey.statusCode, unknownKey.body).toBe(400);
    // 参数缺省为 {}
    expect(
      await put(ent, adminUrl("eval"), { model: { provider: "model-eval", model: "eval-j" } }),
    ).toMatchObject({ default: J });
  });
});

describe("kinds and disabled models (spec B §5.3)", () => {
  const FAKE_1 = { model: { provider: "model-fake", model: "fake-1" }, params: {} };
  const EMBED = { model: { provider: "model-fake", model: "fake-embed" }, params: {} };
  const disable = (req: Req, url: string, change: { disable?: string[]; enable?: string[] }) =>
    req({ method: "PATCH", url, payload: change });
  const orgDisabledUrl = () => `/api/v1/orgs/${orgId}/models/model-fake/disabled`;

  it("a target's kind must equal the purpose's kind", async () => {
    for (const [req, url] of [
      [ent, adminUrl("embed-consumer.memory")],
      [admin, orgUrl("embed-consumer.memory")],
    ] as const) {
      const res = await req({ method: "PUT", url, payload: { target: FAKE_1 } });
      expect(res.statusCode, res.body).toBe(400);
      expect(errCode(res)).toBe("validation_failed");
      expect(res.body).toContain("needs an embedding model");
    }
    const chat = await admin({ method: "PUT", url: orgUrl("eval"), payload: { target: EMBED } });
    expect(chat.statusCode, chat.body).toBe(400);
    expect(chat.body).toContain("needs a chat model");
    expect(await put(admin, orgUrl("embed-consumer.memory"), EMBED)).toMatchObject({
      effective: EMBED,
    });
    expect(await resolvePurpose(orgId, "embed-consumer.memory")).toEqual(EMBED);
  });

  it("compaction maps to a chat model, refuses an embedding model, and shows default, override and effective", async () => {
    expect(await put(ent, adminUrl("compaction"), FAKE_1)).toMatchObject({
      purpose: "compaction",
      default: FAKE_1,
      effective: FAKE_1,
    });
    const refused = await ent({
      method: "PUT",
      url: adminUrl("compaction"),
      payload: { target: EMBED },
    });
    expect(refused.statusCode, refused.body).toBe(400);
    expect(refused.body).toContain("needs a chat model");
    expect(await put(admin, orgUrl("compaction"), E1)).toMatchObject({
      default: FAKE_1,
      override: E1,
      effective: E1,
    });
    expect(find(await list(admin, orgUrl()), "compaction")).toMatchObject({
      default: FAKE_1,
      override: E1,
      effective: E1,
    });
    expect(await resolvePurpose(orgId, "compaction")).toEqual(E1);
    const availability = await purposeAvailability(orgId);
    expect(availability.find((a) => a.purpose === "compaction")).toEqual({
      purpose: "compaction",
      available: true,
    });
    const audited = await db
      .selectFrom("audit_events")
      .select(["target"])
      .where("action", "=", "model.purpose_mapped")
      .where("target", "=", "compaction")
      .execute();
    expect(audited).toHaveLength(2);
  });

  it("image purpose maps to an image model", async () => {
    const IMG = { model: { provider: "model-fake", model: "fake-image" }, params: {} };
    expect(await put(ent, adminUrl("image"), IMG)).toMatchObject({
      kind: "image_generation",
      effective: IMG,
    });
    expect(await resolvePurpose(orgId, "image")).toEqual(IMG);
  });

  it("image purpose refuses a chat model", async () => {
    for (const [req, url] of [
      [ent, adminUrl("image")],
      [admin, orgUrl("image")],
    ] as const) {
      const res = await req({ method: "PUT", url, payload: { target: FAKE_1 } });
      expect(res.statusCode, res.body).toBe(400);
      expect(errCode(res)).toBe("validation_failed");
      expect(res.body).toContain("this purpose needs an image_generation model, not chat");
    }
  });

  it("unmapped image purpose resolves to model.unconfigured", async () => {
    const err = await resolvePurpose(orgId, "image").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).code).toBe("model.unconfigured");
  });

  it("an org override on a model disabled in the org is refused", async () => {
    expect((await disable(admin, orgDisabledUrl(), { disable: ["fake-1"] })).statusCode).toBe(200);
    const res = await admin({ method: "PUT", url: orgUrl("title"), payload: { target: FAKE_1 } });
    expect(res.statusCode, res.body).toBe(400);
    expect(errCode(res)).toBe("validation_failed");
    // the deployment default is checked against the platform's list only
    expect(await put(ent, adminUrl("title"), FAKE_1)).toMatchObject({ default: FAKE_1 });
  });

  it("a default disabled in an org makes the purpose unconfigured there only", async () => {
    await put(ent, adminUrl("title"), FAKE_1);
    const other = await createOrgWithProviders(k, owner, "Other");
    expect((await disable(admin, orgDisabledUrl(), { disable: ["fake-1"] })).statusCode).toBe(200);
    await expect(resolvePurpose(orgId, "title")).rejects.toMatchObject({
      code: "model.unconfigured",
    });
    expect(await resolvePurpose(other, "title")).toEqual(FAKE_1);
    // the org's view still shows the mapping; only resolving treats it as unconfigured
    expect(find(await list(admin, orgUrl()), "title")).toMatchObject({ effective: FAKE_1 });
    // an override disabled later is unconfigured too (no silent fall back to the default)
    expect((await disable(admin, orgDisabledUrl(), { enable: ["fake-1"] })).statusCode).toBe(200);
    await put(admin, orgUrl("title"), FAKE_1);
    expect(
      (await disable(ent, "/api/v1/admin/models/model-fake/disabled", { disable: ["fake-1"] }))
        .statusCode,
    ).toBe(200);
    await expect(resolvePurpose(orgId, "title")).rejects.toMatchObject({
      code: "model.unconfigured",
    });
    await expect(resolvePurpose(other, "title")).rejects.toMatchObject({
      code: "model.unconfigured",
    });
  });
});

describe("vision purpose", () => {
  const FAKE_1 = { model: { provider: "model-fake", model: "fake-1" }, params: {} };
  const VISION = { model: { provider: "model-fake", model: "fake-vision" }, params: {} };

  it("vision purpose refuses a chat model without vision on save", async () => {
    for (const [req, url] of [
      [ent, adminUrl("vision")],
      [admin, orgUrl("vision")],
    ] as const) {
      const res = await req({ method: "PUT", url, payload: { target: FAKE_1 } });
      expect(res.statusCode, res.body).toBe(400);
      expect(errCode(res)).toBe("validation_failed");
      expect(res.body).toContain("target.model");
    }
  });

  it("vision purpose resolves a vision model", async () => {
    expect(await put(ent, adminUrl("vision"), VISION)).toMatchObject({
      requires: { vision: true },
      effective: VISION,
    });
    expect(await resolvePurpose(orgId, "vision")).toEqual(VISION);
  });

  it("a vision target that loses vision is unusable", async () => {
    await put(ent, adminUrl("vision"), VISION);
    const availability = async () =>
      (await purposeAvailability(orgId)).find((a) => a.purpose === "vision");
    expect(await availability()).toEqual({ purpose: "vision", available: true });
    // the org keeps its own copy of model-fake's config, which re-declares the model without vision
    for (const [url, payload] of [
      [`/api/v1/orgs/${orgId}/extensions/model-fake`, { enabled: true }],
      [
        `/api/v1/orgs/${orgId}/extensions/model-fake/overrides`,
        { values: { models: [{ id: "fake-vision", vision: false }] } },
      ],
    ] as const) {
      const res = await owner({ method: "PUT", url, payload });
      expect(res.statusCode, res.body).toBe(200);
    }
    await expect(resolvePurpose(orgId, "vision")).rejects.toMatchObject({
      code: "model.unconfigured",
    });
    expect(await availability()).toEqual({ purpose: "vision", available: false });
  });
});

describe("a target the org cannot use", () => {
  it("a default missing from the org's own provider list is unconfigured there only", async () => {
    const FAKE_1 = { model: { provider: "model-fake", model: "fake-1" }, params: {} };
    await put(ent, adminUrl("title"), FAKE_1);
    const other = await createOrgWithProviders(k, owner, "Other");
    // the org keeps its own copy of model-fake's config, whose list has no fake-1
    for (const [url, payload] of [
      [`/api/v1/orgs/${orgId}/extensions/model-fake`, { enabled: true }],
      [
        `/api/v1/orgs/${orgId}/extensions/model-fake/overrides`,
        { values: { models: [{ id: "mine" }] } },
      ],
    ] as const) {
      const res = await owner({ method: "PUT", url, payload });
      expect(res.statusCode, res.body).toBe(200);
    }
    await expect(resolvePurpose(orgId, "title")).rejects.toMatchObject({
      code: "model.unconfigured",
    });
    expect(await resolvePurpose(other, "title")).toEqual(FAKE_1);
  });

  it("a provider whose list fails keeps the mapping; the call itself then fails retryably", async () => {
    await put(ent, adminUrl("title"), J);
    const clear = async () => {
      for (const pattern of ["cache:*", "capk:models-failed:*"]) {
        const keys = await redis.keys(pattern);
        if (keys.length > 0) await redis.del(...keys);
      }
    };
    await clear();
    evalModelState().listFails = true;
    try {
      expect(await resolvePurpose(orgId, "title")).toEqual(J);
      const err = await withOrgScope(orgId, () =>
        k.app.get(ProviderRegistry).resolve(orgId, J.model),
      ).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ProviderListError);
    } finally {
      evalModelState().listFails = false;
      await clear();
    }
  });
});

describe("chat", () => {
  it("sends to the mapped model and fills in its parameter defaults", async () => {
    await put(ent, adminUrl("eval"), J);
    const out = await chatForOrg(
      orgId,
      "eval",
      {
        system: [{ text: "Be a judge.", cache: false }],
        messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
        tools: [],
        maxOutputTokens: 64,
      },
      new AbortController().signal,
      { hooks: undefined },
    );
    expect(out.provider).toBe("model-eval");
    expect(out.model).toBe("eval-j");
    expect(out.usage.inputTokens).toBe(100);
    const req = evalModelState().requests.at(-1);
    expect(req?.model).toBe("eval-j");
    expect(req?.params).toEqual({ "model-eval.level": 1 });
    expect(req?.maxOutputTokens).toBe(64);
  });

  it("paramDefaults fill only declared, unset parameters whose value fits", async () => {
    const send = () =>
      chatForOrg(
        orgId,
        "eval",
        {
          system: [{ text: "Be a judge.", cache: false }],
          messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
          tools: [],
          maxOutputTokens: 64,
        },
        new AbortController().signal,
        // thinking is not declared by eval-j: dropped like any other parameter
        { hooks: undefined, paramDefaults: { "model-eval.level": 2, thinking: "off" } },
      );
    await put(ent, adminUrl("eval"), J);
    await send();
    expect(evalModelState().requests.at(-1)?.params).toEqual({ "model-eval.level": 2 });
    // the purpose's own setting wins
    await put(ent, adminUrl("eval"), { ...J, params: { "model-eval.level": 0 } });
    await send();
    expect(evalModelState().requests.at(-1)?.params).toEqual({ "model-eval.level": 0 });
    // a value the declaration rejects is dropped, the declared default stays
    await put(ent, adminUrl("eval"), J);
    await chatForOrg(
      orgId,
      "eval",
      { system: [], messages: [], tools: [], maxOutputTokens: 64 },
      new AbortController().signal,
      { hooks: undefined, paramDefaults: { "model-eval.level": 5 } },
    );
    expect(evalModelState().requests.at(-1)?.params).toEqual({ "model-eval.level": 1 });
  });

  it("caps output to the target model maximum", async () => {
    await put(ent, adminUrl("eval"), J);
    await chatForOrg(
      orgId,
      "eval",
      {
        system: [{ text: "Be a judge.", cache: false }],
        messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
        tools: [],
        maxOutputTokens: 50_000,
      },
      new AbortController().signal,
      { hooks: undefined },
    );
    expect(evalModelState().requests.at(-1)?.maxOutputTokens).toBe(2000);
  });
});

describe("权限", () => {
  it("部署级端点只给超级管理员；组织端点要 org.models.manage（admin 起）", async () => {
    for (const req of [owner, admin, alice]) {
      expect((await req({ method: "GET", url: adminUrl() })).statusCode).toBe(403);
      expect(
        (await req({ method: "PUT", url: adminUrl("eval"), payload: { target: J } })).statusCode,
      ).toBe(403);
    }
    const g = await alice({ method: "GET", url: orgUrl() });
    expect(g.statusCode).toBe(403);
    const p = await alice({ method: "PUT", url: orgUrl("eval"), payload: { target: J } });
    expect(p.statusCode).toBe(403);
    expect((await owner({ method: "GET", url: orgUrl() })).statusCode).toBe(200);
    expect((await k.http.inject({ method: "GET", url: orgUrl() })).statusCode).toBe(401);
    expect((await k.http.inject({ method: "GET", url: adminUrl() })).statusCode).toBe(401);
  });
});

describe("purpose availability for a member", () => {
  const availUrl = () => `/api/v1/orgs/${orgId}/model-purposes/available`;
  const FAKE_IMAGE = { model: { provider: "model-fake", model: "fake-image" }, params: {} };
  const imageAvailable = async (req: Req) => {
    const res = await req({ method: "GET", url: availUrl() });
    expect(res.statusCode, res.body).toBe(200);
    const { purposes } = res.json() as { purposes: { purpose: string; available: boolean }[] };
    expect(Object.keys(purposes[0] ?? {}).sort()).toEqual(["available", "purpose"]);
    return purposes.find((p) => p.purpose === "image")?.available;
  };

  /** The kernel here has no object store: `GenerateImage` needs one, so it is faked available. */
  const withStorage = (available = true) =>
    vi.spyOn(k.app.get(StorageService), "available", "get").mockReturnValue(available);
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("a plain member reads false unmapped, true once mapped, false once the target is disabled", async () => {
    withStorage();
    // not an org.models.manage action: the full list refuses the member
    expect((await alice({ method: "GET", url: orgUrl() })).statusCode).toBe(403);
    expect(await imageAvailable(alice)).toBe(false);
    await put(admin, orgUrl("image"), FAKE_IMAGE);
    expect(await imageAvailable(alice)).toBe(true);
    expect(
      (
        await admin({
          method: "PATCH",
          url: `/api/v1/orgs/${orgId}/models/model-fake/disabled`,
          payload: { disable: ["fake-image"] },
        })
      ).statusCode,
    ).toBe(200);
    expect(await imageAvailable(alice)).toBe(false);
  });

  it("a platform pause takes effect for a resolved image provider and its purpose", async () => {
    withStorage();
    await put(admin, orgUrl("image"), FAKE_IMAGE);
    const registry = k.app.get(ProviderRegistry);
    const image = await withOrgScope(orgId, () =>
      registry.resolve(orgId, FAKE_IMAGE.model, { kind: "image_generation" }),
    );
    if (!image.provider.generateImage || !image.info.imageGeneration) {
      throw new Error("Expected the fake image implementation");
    }
    const generate = image.provider.generateImage;
    const size = image.info.imageGeneration.sizes[0];
    if (!size) throw new Error("Expected a supported image size");
    const setAvailable = async (enabled: boolean) => {
      const r = await ent({
        method: "PUT",
        url: "/api/v1/admin/capability-availability/model-provider/model-fake",
        payload: { enabled },
      });
      expect(r.statusCode, r.body).toBe(200);
    };
    expect(find(await list(ent, adminUrl()), "image")?.unsetWarning).not.toBeNull();
    await setAvailable(false);
    try {
      expect(await imageAvailable(alice)).toBe(false);
      expect(find(await list(ent, adminUrl()), "image")?.unsetWarning).toBeNull();
      await expect(
        withOrgScope(orgId, () =>
          generate(
            { model: FAKE_IMAGE.model.model, prompt: "paused", n: 1, params: {}, size },
            { signal: new AbortController().signal },
          ),
        ),
      ).rejects.toMatchObject({ code: "agent.model_unavailable" });
    } finally {
      await setAvailable(true);
    }
    expect(await imageAvailable(alice)).toBe(true);
  });

  it("image reads false without object storage, as GenerateImage is unavailable then", async () => {
    await put(admin, orgUrl("image"), FAKE_IMAGE);
    withStorage(true);
    expect(await imageAvailable(alice)).toBe(true);
    withStorage(false);
    expect(await imageAvailable(alice)).toBe(false);
  });

  it("image reads false while the provider's model list fails, as for GenerateImage", async () => {
    await put(admin, orgUrl("image"), FAKE_IMAGE);
    withStorage();
    const registry = k.app.get(ProviderRegistry);
    const original = registry.resolve.bind(registry);
    vi.spyOn(registry, "resolve").mockImplementation(async (...args) => {
      if (args[1].provider === "model-fake") {
        throw new ProviderListError("model-fake", new Error("list down"));
      }
      return original(...args);
    });
    expect(await imageAvailable(alice)).toBe(false);
  });

  it("GenerateImage lists only the counts the org's image model accepts", async () => {
    withStorage();
    const listed = async () => {
      const { tools } = await withOrgScope(orgId, () =>
        k.app.get(ToolRegistry).forAgent(orgId, { disabledTools: [], source: "web" }),
      );
      const spec = tools.find((t) => t.key === "GenerateImage")?.spec;
      if (spec === undefined) throw new Error("GenerateImage is not listed");
      // biome-ignore lint/suspicious/noExplicitAny: schema properties are probed by name
      return (spec.inputSchema as { properties: Record<string, any> }).properties;
    };
    const mapTo = (model: string) =>
      put(admin, orgUrl("image"), { model: { provider: "model-fake", model }, params: {} });
    await mapTo("fake-image-1");
    const one = await listed();
    expect(one.n).toBeUndefined();
    expect(one.reference_images).toBeUndefined();
    expect(await imageAvailable(alice)).toBe(true);
    await mapTo("fake-image-3");
    expect((await listed()).n.maximum).toBe(3);
  });
});

describe("unsetWarning rules", () => {
  const disablePlatform = async (provider: string, disable: string[]) => {
    const res = await ent({
      method: "PATCH",
      url: `/api/v1/admin/models/${encodeURIComponent(provider)}/disabled`,
      payload: { disable },
    });
    expect(res.statusCode, res.body).toBe(200);
  };
  const disableOrg = async (provider: string, disable: string[]) => {
    const res = await admin({
      method: "PATCH",
      url: `/api/v1/orgs/${orgId}/models/${encodeURIComponent(provider)}/disabled`,
      payload: { disable },
    });
    expect(res.statusCode, res.body).toBe(200);
  };

  it("returns null for fallback kernel purposes and plugin-declared purposes", async () => {
    const adminViews = await list(ent, adminUrl());
    const orgViews = await list(admin, orgUrl());
    for (const views of [adminViews, orgViews]) {
      for (const purpose of [
        "title",
        "review",
        "web_fetch",
        "compaction",
        "subagent_fast",
        "subagent_standard",
        "subagent_capable",
        "model-eval.summarize",
        "embed-consumer.memory",
      ]) {
        expect(find(views, purpose)?.unsetWarning, purpose).toBeNull();
      }
    }
  });

  it("eval warns when unset with enabled chat models and clears when mapped or no chat model is enabled", async () => {
    const expected = {
      zh: "还没有设置评测评委：评测不能使用评委。",
      en: "No eval judge is set: evals cannot use a judge.",
    };
    expect(find(await list(ent, adminUrl()), "eval")?.unsetWarning).toEqual(expected);
    expect(find(await list(admin, orgUrl()), "eval")?.unsetWarning).toEqual(expected);

    // Org override clears only the org view; deployment view still checks default
    const orgMapped = await put(admin, orgUrl("eval"), J);
    expect(orgMapped.unsetWarning).toBeNull();
    expect(find(await list(ent, adminUrl()), "eval")?.unsetWarning).toEqual(expected);

    // Deployment default clears both views (and clearing org override still keeps effective set)
    expect((await put(ent, adminUrl("eval"), J)).unsetWarning).toBeNull();
    expect((await put(admin, orgUrl("eval"), null)).unsetWarning).toBeNull();

    // Clear deployment default again, then disable all chat models in the org only
    expect((await put(ent, adminUrl("eval"), null)).unsetWarning).toEqual(expected);
    await disableOrg("model-fake", ["fake-1", "fake-vision"]);
    await disableOrg("model-eval", ["eval-1", "eval-2", "eval-v", "eval-j"]);
    expect(find(await list(admin, orgUrl()), "eval")?.unsetWarning).toBeNull();
    expect(find(await list(ent, adminUrl()), "eval")?.unsetWarning).toEqual(expected);

    // Disable all chat models on the platform: deployment view also stops warning
    await disablePlatform("model-fake", ["fake-1", "fake-vision"]);
    await disablePlatform("model-eval", ["eval-1", "eval-2", "eval-v", "eval-j"]);
    expect(find(await list(ent, adminUrl()), "eval")?.unsetWarning).toBeNull();
  });

  it("image warns when unset with enabled image_generation models and clears when mapped or none are enabled", async () => {
    const expected = {
      zh: "有可用的图片生成模型，但还没设置：智能体不能生成图片。",
      en: "Image generation models are available, but no model is set: agents cannot generate images.",
    };
    expect(find(await list(ent, adminUrl()), "image")?.unsetWarning).toEqual(expected);
    expect(find(await list(admin, orgUrl()), "image")?.unsetWarning).toEqual(expected);

    // Mapping clears the warning
    const mapped = await put(admin, orgUrl("image"), {
      model: { provider: "model-fake", model: "fake-image" },
      params: {},
    });
    expect(mapped.unsetWarning).toBeNull();
    expect((await put(admin, orgUrl("image"), null)).unsetWarning).toEqual(expected);

    // Disabling all image_generation models in the org clears the org warning only
    await disableOrg("model-fake", ["fake-image", "fake-image-1", "fake-image-3"]);
    expect(find(await list(admin, orgUrl()), "image")?.unsetWarning).toBeNull();
    expect(find(await list(ent, adminUrl()), "image")?.unsetWarning).toEqual(expected);

    // Disabling them on the platform clears the deployment warning too
    await disablePlatform("model-fake", ["fake-image", "fake-image-1", "fake-image-3"]);
    expect(find(await list(ent, adminUrl()), "image")?.unsetWarning).toBeNull();
  });

  it("vision warns only when unset with both vision and non-vision enabled chat models", async () => {
    const expected = {
      zh: "有模型看不了图片，还没设置识图：这些模型无法读取图片。",
      en: "Some models cannot view images, and no vision model is set: those models cannot read images.",
    };
    // Both fake-vision (vision: true) and fake-1 / eval-* (vision: false) are enabled
    expect(find(await list(ent, adminUrl()), "vision")?.unsetWarning).toEqual(expected);
    expect(find(await list(admin, orgUrl()), "vision")?.unsetWarning).toEqual(expected);

    // Mapping clears the warning
    const mapped = await put(admin, orgUrl("vision"), {
      model: { provider: "model-fake", model: "fake-vision" },
      params: {},
    });
    expect(mapped.unsetWarning).toBeNull();
    expect((await put(admin, orgUrl("vision"), null)).unsetWarning).toEqual(expected);

    // Disabling all vision models in the org clears the org warning (no selectable vision model)
    await disableOrg("model-fake", ["fake-vision"]);
    await disableOrg("model-eval", ["eval-v"]);
    expect(find(await list(admin, orgUrl()), "vision")?.unsetWarning).toBeNull();
    expect(find(await list(ent, adminUrl()), "vision")?.unsetWarning).toEqual(expected);

    // Re-enable fake-vision in the org and disable all non-vision chat models instead:
    // every remaining chat model can already view images, so no warning
    const reenable = await admin({
      method: "PATCH",
      url: `/api/v1/orgs/${orgId}/models/model-fake/disabled`,
      payload: { enable: ["fake-vision"], disable: ["fake-1"] },
    });
    expect(reenable.statusCode, reenable.body).toBe(200);
    await disableOrg("model-eval", ["eval-1", "eval-2", "eval-j"]);
    expect(find(await list(admin, orgUrl()), "vision")?.unsetWarning).toBeNull();
    expect(find(await list(ent, adminUrl()), "vision")?.unsetWarning).toEqual(expected);
  });
});

describe("local title requests", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function fixture() {
    const controller = new AbortController();
    const scope = {
      conversationKind: "local",
      orgId,
      accountId: adminId,
      conversationId: "local-conversation",
      runId: "",
    } as const;
    const req: Parameters<typeof chatForOrg>[2] = {
      system: [{ text: "Title", cache: false }],
      messages: [{ role: "user", content: [{ type: "text", text: "First exchange" }] }],
      tools: [],
      toolChoice: "none",
      maxOutputTokens: 32,
    };
    const order: string[] = [];
    const localTitleAccess = vi.fn(async () => {
      order.push("access");
      return true;
    });
    const run = vi.fn(async (): Promise<HookOutcome> => {
      order.push("policy");
      return { allowed: true };
    });
    const hooks = { has: () => true, run };
    const budget = vi
      .spyOn(k.app.get(ModelBudgetAdmission), "check")
      .mockImplementation(async () => {
        order.push("budget");
      });
    const beforeSend = vi.fn(async () => {
      order.push("beforeSend");
    });
    const onDenied = vi.fn(async () => {});
    const opts = { scope, hooks, localTitleAccess, beforeSend, onDenied };
    const send = (overrides: Record<string, unknown> = {}, purpose: "title" | "eval" = "title") =>
      chatForOrg(orgId, purpose, req, controller.signal, { ...opts, ...overrides });
    return {
      controller,
      scope,
      req,
      order,
      run,
      localTitleAccess,
      budget,
      send,
      beforeSend,
      onDenied,
    };
  }

  it("checks the actual owner before policy and before opening a mapped title stream", async () => {
    await put(ent, adminUrl("title"), J);
    const { send, order, budget, scope, run, localTitleAccess } = fixture();
    await expect(send()).resolves.toMatchObject({ model: "eval-j", usage: { inputTokens: 100 } });
    expect(order).toEqual(["access", "policy", "budget", "beforeSend", "access", "access"]);
    expect(budget.mock.calls).toEqual([[orgId, { conversationId: scope.conversationId }]]);
    expect(localTitleAccess).toHaveBeenCalledWith(scope, expect.any(AbortSignal));
    expect(run).toHaveBeenCalledWith(
      "model.request",
      {
        ...scope,
        ...J.model,
        purpose: "title",
        step: 0,
        attempt: 1,
        request: evalModelState().requests[0],
      },
      expect.any(AbortSignal),
    );
    expect(evalModelState().requests).toHaveLength(1);
  });

  it("requires the title mapping and rejects native, eval, unguarded and tool overrides", async () => {
    const { send, scope, req, run, budget } = fixture();
    await expect(send()).rejects.toMatchObject({ code: "model.unconfigured" });
    await expect(send({ fallback: J })).rejects.toThrow();
    await put(ent, adminUrl("title"), J);
    await put(ent, adminUrl("eval"), J);
    for (const bad of [
      { localTitleAccess: undefined },
      { hooks: undefined },
      { budgetSite: { evalRunId: "eval" } },
      { step: 1 },
      { scope: { ...scope, orgId: "different" } },
      { scope: { ...scope, accountId: "" } },
      { scope: { ...scope, conversationId: "" } },
      { scope: { ...scope, runId: "other" } },
      { scope: { ...scope, agentId: "other" } },
      { scope: { ...scope, parent: {} } },
    ])
      await expect(send(bad)).rejects.toThrow();
    await expect(send({}, "eval")).rejects.toThrow();
    req.toolChoice = "auto";
    await expect(send()).rejects.toThrow();
    req.toolChoice = "none";
    req.tools = [{ name: "read", description: "Read files", inputSchema: {} }];
    await expect(send()).rejects.toThrow();
    expect(run).not.toHaveBeenCalled();
    expect(budget).not.toHaveBeenCalled();
    expect(evalModelState().requests).toHaveLength(0);
  });

  it("keeps rejected requests out of policy, budget and dispatch as appropriate", async () => {
    await put(ent, adminUrl("title"), J);
    const { send, order, localTitleAccess, run, budget, onDenied } = fixture();
    localTitleAccess.mockResolvedValueOnce(false);
    await expect(send()).rejects.toThrow();
    expect(order).toEqual([]);
    run.mockResolvedValueOnce({
      allowed: false,
      plugin: "policy",
      reason: "Denied",
      cause: "deny",
    });
    await expect(send()).rejects.toMatchObject({ code: "model.hook_denied" });
    expect(onDenied).toHaveBeenCalledOnce();
    expect(budget).not.toHaveBeenCalled();
    budget.mockRejectedValueOnce(new Error("over budget"));
    await expect(send()).rejects.toThrow("over budget");
    expect(evalModelState().requests).toHaveLength(0);
  });

  it.each(["removed", "switched"])(
    "does not send or bill a title when its mapping is %s during policy",
    async (change) => {
      await put(ent, adminUrl("title"), J);
      const { send, run } = fixture();
      run.mockImplementationOnce(async () => {
        if (change === "removed") await put(ent, adminUrl("title"), null);
        else await put(admin, orgUrl("title"), E1);
        return { allowed: true };
      });
      await expect(send()).rejects.toMatchObject({ code: "model.unconfigured" });
      expect(evalModelState().requests).toHaveLength(0);
    },
  );

  it.each(["disabled", "unloaded", "replaced"])(
    "does not send or bill a title when its provider is %s during policy",
    async (change) => {
      await put(ent, adminUrl("title"), J);
      const { send, run } = fixture();
      run.mockImplementationOnce(async () => {
        if (change === "disabled") {
          vi.spyOn(k.app.get(ModelEnablement), "enabledIn").mockResolvedValue(new Set());
        } else {
          const registry = k.app.get(ExtensionRegistry);
          const current = registry.current.bind(registry);
          vi.spyOn(registry, "current").mockImplementation((name) => {
            const instance = current(name);
            if (name !== J.model.provider || !instance) return instance;
            return change === "unloaded" ? undefined : new Proxy(instance, {});
          });
        }
        return { allowed: true };
      });
      await expect(send()).rejects.toMatchObject({ code: "agent.model_unavailable" });
      expect(evalModelState().requests).toHaveLength(0);
    },
  );

  it("does not send or bill if access is withdrawn while refreshing the provider", async () => {
    await put(ent, adminUrl("title"), J);
    const { send, run, localTitleAccess } = fixture();
    run.mockImplementationOnce(async () => {
      const enablement = k.app.get(ModelEnablement);
      const enabledIn = enablement.enabledIn.bind(enablement);
      vi.spyOn(enablement, "enabledIn").mockImplementationOnce(async (org) => {
        localTitleAccess.mockResolvedValue(false);
        return enabledIn(org);
      });
      return { allowed: true };
    });
    await expect(send()).rejects.toThrow("Local title access withdrawn");
    expect(evalModelState().requests).toHaveLength(0);
  });

  it("does not send or bill if the final config read outlives owner access", async () => {
    await put(ent, adminUrl("title"), J);
    const { send, localTitleAccess } = fixture();
    localTitleAccess.mockResolvedValueOnce(true).mockImplementationOnce(async () => {
      const configs = k.app.get(EffectiveConfigs);
      const get = configs.get.bind(configs);
      vi.spyOn(configs, "get").mockImplementationOnce(async (org, plugin) => {
        const config = await get(org, plugin);
        localTitleAccess.mockResolvedValue(false);
        return config;
      });
      return true;
    });
    await expect(send()).rejects.toThrow("Local title access withdrawn");
    expect(evalModelState().requests).toHaveLength(0);
  });

  it("does not send or bill when the same provider changes config during the owner check", async () => {
    await put(ent, adminUrl("title"), J);
    const { send, localTitleAccess } = fixture();
    localTitleAccess.mockResolvedValueOnce(true).mockImplementationOnce(async () => {
      vi.spyOn(k.app.get(EffectiveConfigs), "get").mockResolvedValue({
        ok: true,
        source: "platform",
        config: { endpoint: "https://changed.invalid" },
      });
      return true;
    });
    await expect(send()).rejects.toMatchObject({ code: "agent.model_unavailable" });
    expect(evalModelState().requests).toHaveLength(0);
  });

  it("does not send or bill a model disabled during the post-listing owner check", async () => {
    await put(ent, adminUrl("title"), J);
    const { send, localTitleAccess } = fixture();
    localTitleAccess.mockResolvedValueOnce(true).mockImplementationOnce(async () => {
      const res = await admin({
        method: "PATCH",
        url: `/api/v1/orgs/${orgId}/models/model-eval/disabled`,
        payload: { disable: ["eval-j"] },
      });
      expect(res.statusCode, res.body).toBe(200);
      return true;
    });
    await expect(send()).rejects.toMatchObject({ code: "agent.model_unavailable" });
    expect(evalModelState().requests).toHaveLength(0);
  });

  it("does not bill a model disabled after policy or an abort during the last access check", async () => {
    await put(ent, adminUrl("title"), J);
    const { send, beforeSend, controller, localTitleAccess } = fixture();
    beforeSend.mockImplementationOnce(async () => {
      vi.spyOn(k.app.get(ProviderRegistry), "platformAllows").mockResolvedValueOnce(false);
    });
    await expect(send()).rejects.toMatchObject({ code: "agent.model_unavailable" });
    expect(localTitleAccess).toHaveBeenCalledOnce();
    localTitleAccess.mockResolvedValueOnce(true).mockImplementationOnce(async () => {
      controller.abort();
      return true;
    });
    await expect(send()).rejects.not.toBeInstanceOf(PurposeAttemptError);
    expect(localTitleAccess).toHaveBeenCalledTimes(3);
    expect(evalModelState().requests).toHaveLength(0);
  });

  it("does not send mutations made to the original request after policy", async () => {
    await put(ent, adminUrl("title"), J);
    const { send, req, beforeSend } = fixture();
    beforeSend.mockImplementationOnce(async () => {
      req.messages.push({ role: "user", content: [{ type: "text", text: "unreviewed" }] });
      req.tools.push({ name: "read", description: "Read files", inputSchema: {} });
    });
    await send();
    expect(evalModelState().requests[0]?.messages).toEqual([req.messages[0]]);
    expect(evalModelState().requests[0]?.tools).toEqual([]);
  });

  it("does not bill lost access or cancellation before dispatch, but accounts for a sent failure", async () => {
    await put(ent, adminUrl("title"), J);
    const { send, controller, localTitleAccess, beforeSend } = fixture();
    localTitleAccess.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    await expect(send()).rejects.not.toBeInstanceOf(PurposeAttemptError);
    expect(beforeSend).toHaveBeenCalledOnce();
    expect(evalModelState().requests).toHaveLength(0);
    evalModelState().failures.push(new Error("failed after opening"));
    await expect(send()).rejects.toMatchObject({
      name: "PurposeAttemptError",
      provider: "model-eval",
      model: "eval-j",
      tokens: expect.any(Number),
    });
    beforeSend.mockImplementationOnce(async () => {
      controller.abort();
    });
    await expect(send()).rejects.not.toBeInstanceOf(PurposeAttemptError);
    expect(evalModelState().requests).toHaveLength(1);
  });

  it.each(["success", "failure"])(
    "keeps the mapped model and authorized estimate after a mutable callback (%s)",
    async (outcome) => {
      await put(ent, adminUrl("title"), J);
      const { send, req } = fixture();
      const inputTokens = estimateTokens(req.messages, req.system, req.tools);
      const availability = vi.spyOn(k.app.get(ProviderRegistry), "platformAllows");
      const beforeSend = async (ref: { provider: string; model: string }, copy: ModelRequest) => {
        availability.mockClear();
        ref.provider = "switched";
        ref.model = "different";
        copy.model = "different";
        copy.system.splice(0, 1, { text: "x".repeat(1000), cache: false });
        req.messages.push({ role: "user", content: [{ type: "text", text: "y".repeat(1000) }] });
      };
      if (outcome === "failure") {
        evalModelState().failures.push(new Error("failed after dispatch"));
        await expect(send({ beforeSend })).rejects.toMatchObject({
          name: "PurposeAttemptError",
          ...J.model,
          usage: { inputTokens },
        });
      } else {
        await expect(send({ beforeSend })).resolves.toMatchObject(J.model);
      }
      expect(availability).toHaveBeenCalledWith("model-eval");
      expect(availability).not.toHaveBeenCalledWith("switched");
      expect(evalModelState().requests).toMatchObject([
        {
          model: "eval-j",
          system: [{ text: "Title" }],
          messages: [{ role: "user", content: [{ type: "text", text: "First exchange" }] }],
        },
      ]);
    },
  );
});
