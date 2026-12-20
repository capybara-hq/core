import type { CredentialPlacementDeclaration } from "@capybara-hq/plugin-sdk";
import { describe, expect, it } from "vitest";
import { declaresVendorRow, vendorRequestAllowed } from "../../src/net/model-routes.js";

const placement = (
  profile: "ark-v1" | "bailian-v1",
  operation: CredentialPlacementDeclaration["operation"],
  method: "GET" | "POST",
  pathPrefix: string,
) =>
  ({
    id: "p",
    scheme: "bearer",
    field: "apiKey",
    operation,
    destination: { kind: "vendor-region", profile },
    method,
    pathPrefix,
    placement: { kind: "bearer" },
    purpose: { en: "Model", zh: "模型" },
  }) as const satisfies CredentialPlacementDeclaration;

const ark = { config: { region: "cn-shanghai" } };
const bailian = { config: { region: "cn-beijing" } };
const workspace = { config: { region: "ap-southeast-1", workspaceId: "ws-1" } };
const streaming = { ...bailian, model: "qwen-plus" };
const ARK = "https://ark.cn-shanghai.volces.com/api/v3";
const DS = "https://dashscope.aliyuncs.com/api/v1";
const LIST = "page_no=1&page_size=200&supports=inference&language=zh-CN";

const list = placement("bailian-v1", "model-provider.listModels", "GET", "/models");
const lookup = placement("bailian-v1", "model-provider.stream", "GET", "/models");
const text = placement(
  "bailian-v1",
  "model-provider.stream",
  "POST",
  "/services/aigc/text-generation/generation",
);
const synthesis = placement(
  "bailian-v1",
  "model-provider.generateImage",
  "POST",
  "/services/aigc/text2image/image-synthesis",
);
const task = placement("bailian-v1", "model-provider.generateImage", "GET", "/tasks");
const chat = placement("ark-v1", "model-provider.stream", "POST", "/chat/completions");

type Call = { config: unknown; model?: string };
const allowed = (
  d: CredentialPlacementDeclaration,
  call: Call,
  url: string,
  method = d.method as string,
  headers: [string, string][] = [],
) => vendorRequestAllowed(d, call, new URL(url), method, headers);

describe("vendor-region routes", () => {
  it("names only reviewed rows in declarations", () => {
    for (const d of [list, lookup, text, synthesis, task, chat])
      expect(declaresVendorRow(d)).toBe(true);
    expect(
      declaresVendorRow(placement("ark-v1", "model-provider.listModels", "GET", "/models")),
    ).toBe(true);
    expect(declaresVendorRow({ ...task, pathPrefix: "/tasks/" })).toBe(false);
    expect(declaresVendorRow({ ...chat, pathPrefix: "/chat" })).toBe(false);
    expect(declaresVendorRow({ ...chat, method: "GET" })).toBe(false);
    expect(declaresVendorRow({ ...task, operation: "model-provider.stream" })).toBe(false);
  });
  it("admits the plugins' exact requests", () => {
    expect(allowed(chat, ark, `${ARK}/chat/completions`)).toBe(true);
    expect(allowed(list, bailian, `${DS}/models?${LIST}`)).toBe(true);
    // Parameter order is free; one percent-escape decodes once.
    expect(
      allowed(
        list,
        bailian,
        `${DS}/models?language=en-US&supports=inference&page_size=200&page_no=1000`,
      ),
    ).toBe(true);
    expect(allowed(list, bailian, `${DS}/models?${LIST.replace("zh-CN", "zh%2DCN")}`)).toBe(true);
    expect(allowed(lookup, streaming, `${DS}/models?${LIST}&model=qwen-plus`)).toBe(true);
    expect(
      allowed(text, streaming, `${DS}/services/aigc/text-generation/generation`, "POST", [
        ["X-DashScope-SSE", "enable"],
        ["content-type", "application/json"],
        ["accept", "text/event-stream"],
      ]),
    ).toBe(true);
    expect(
      allowed(synthesis, bailian, `${DS}/services/aigc/text2image/image-synthesis`, "POST", [
        ["x-dashscope-async", "enable"],
      ]),
    ).toBe(true);
    expect(allowed(task, bailian, `${DS}/tasks/86ecf553-d340-4e21-af6e-a0c6a421c010`)).toBe(true);
    expect(
      allowed(
        list,
        workspace,
        `https://ws-1.ap-southeast-1.maas.aliyuncs.com/api/v1/models?${LIST}`,
      ),
    ).toBe(true);
  });
  it.each([
    ["an extra query key", list, bailian, `${DS}/models?${LIST}&model=qwen-plus`],
    ["a duplicate key", list, bailian, `${DS}/models?${LIST}&page_no=2`],
    ["an empty value", list, bailian, `${DS}/models?${LIST.replace("zh-CN", "")}`],
    ["a key without a value", list, bailian, `${DS}/models?${LIST}&supports`],
    ["a missing key", list, bailian, `${DS}/models?page_no=1&page_size=200&supports=inference`],
    ["double encoding", list, bailian, `${DS}/models?${LIST.replace("zh-CN", "zh%252DCN")}`],
    ["an encoded key", list, bailian, `${DS}/models?${LIST.replace("page_no", "page%5Fno%25")}`],
    ["a plus sign", list, bailian, `${DS}/models?${LIST.replace("inference", "inference+")}`],
    ["a wrong page_size", list, bailian, `${DS}/models?${LIST.replace("200", "100")}`],
    ["a page_no past its bound", list, bailian, `${DS}/models?${LIST.replace("no=1", "no=1001")}`],
    ["a page_no of zero", list, bailian, `${DS}/models?${LIST.replace("no=1", "no=0")}`],
    ["a padded page_no", list, bailian, `${DS}/models?${LIST.replace("no=1", "no=01")}`],
    ["another language", list, bailian, `${DS}/models?${LIST.replace("zh-CN", "fr-FR")}`],
    ["another model in stream", lookup, streaming, `${DS}/models?${LIST}&model=qwen-max`],
    ["no model in stream", lookup, streaming, `${DS}/models?${LIST}`],
    [
      "a model lookup without a call model",
      lookup,
      bailian,
      `${DS}/models?${LIST}&model=qwen-plus`,
    ],
    ["an unlisted path", chat, ark, `${ARK}/responses`],
    ["a longer path", chat, ark, `${ARK}/chat/completions/x`],
    ["a path outside the prefix", chat, ark, "https://ark.cn-shanghai.volces.com/chat/completions"],
    [
      "another region's origin",
      chat,
      ark,
      "https://ark.cn-beijing.volces.com/api/v3/chat/completions",
    ],
    [
      "another origin",
      chat,
      ark,
      "https://ark.cn-shanghai.volces.com.evil.example/api/v3/chat/completions",
    ],
    [
      "an unconfigured workspace origin",
      list,
      workspace,
      `https://ws-2.ap-southeast-1.maas.aliyuncs.com/api/v1/models?${LIST}`,
    ],
    ["the shared origin for a workspace region", list, workspace, `${DS}/models?${LIST}`],
    ["a query on a no-query route", chat, ark, `${ARK}/chat/completions?stream=true`],
    ["an empty query on a no-query route", chat, ark, `${ARK}/chat/completions?`],
    ["a fragment", chat, ark, `${ARK}/chat/completions#x`],
    ["userinfo", chat, ark, "https://u:p@ark.cn-shanghai.volces.com/api/v3/chat/completions"],
    ["a task id with two segments", task, bailian, `${DS}/tasks/a/b`],
    ["an escaped task id", task, bailian, `${DS}/tasks/a%2Fb`],
    ["an empty task id", task, bailian, `${DS}/tasks/`],
    ["a query on a task", task, bailian, `${DS}/tasks/abc?x=1`],
    ["an unlisted region", chat, { config: { region: "cn-guangzhou" } }, `${ARK}/chat/completions`],
  ] as const)("refuses %s", (_name, d, call, url) => {
    expect(allowed(d, call, url)).toBe(false);
  });
  it("refuses an unlisted method", () => {
    expect(allowed(chat, ark, `${ARK}/chat/completions`, "GET")).toBe(false);
    expect(allowed(task, bailian, `${DS}/tasks/abc`, "POST")).toBe(false);
  });
  it.each([
    ["an unlisted X-DashScope header", text, [["x-dashscope-workspace", "ws"]]],
    ["another value of an allowed header", text, [["x-dashscope-sse", "disable"]]],
    ["an X-DashScope header on a row without one", task, [["x-dashscope-sse", "enable"]]],
    ["Authorization set by the child", text, [["authorization", "Bearer x"]]],
    ["Cookie set by the child", text, [["cookie", "a=b"]]],
    ["X-Api-Key set by the child", text, [["x-api-key", "x"]]],
  ] as const)("refuses %s", (_name, d, headers) => {
    const path = d === task ? "/tasks/abc" : "/services/aigc/text-generation/generation";
    expect(
      allowed(
        d,
        streaming,
        `${DS}${path}`,
        d.method,
        headers.map(([k, v]) => [k, v]),
      ),
    ).toBe(false);
  });
  it("refuses DashScope headers on Ark", () => {
    expect(
      allowed(chat, ark, `${ARK}/chat/completions`, "POST", [["X-DashScope-SSE", "enable"]]),
    ).toBe(false);
  });
  it("refuses X-Api-Key set by the child on Ark", () => {
    expect(allowed(chat, ark, `${ARK}/chat/completions`, "POST", [["X-Api-Key", "x"]])).toBe(false);
  });
});
