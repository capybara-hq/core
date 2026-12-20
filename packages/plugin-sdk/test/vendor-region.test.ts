import { describe, expect, it } from "vitest";
import {
  type CredentialPlacementDeclaration,
  credentialPlacementConfigError,
  vendorRegionBase,
  vendorRegionOrigins,
} from "../src/index.js";

const placement = {
  id: "chat",
  scheme: "bearer",
  field: "apiKey",
  operation: "model-provider.stream",
  destination: { kind: "vendor-region", profile: "bailian-v1" },
  method: "POST",
  pathPrefix: "/services/aigc/text-generation/generation",
  placement: { kind: "bearer" },
  purpose: { en: "Chat", zh: "对话" },
} as const satisfies CredentialPlacementDeclaration;
const valid = (item: object) =>
  credentialPlacementConfigError(item as CredentialPlacementDeclaration, (path) => ({
    secret: path === "apiKey",
    platformOnly: false,
  })) === undefined;

describe("vendor region profiles", () => {
  it("derives the Ark data plane from the region alone", () => {
    expect(vendorRegionBase("ark-v1", { region: null })).toEqual(vendorRegionBase("ark-v1", {}));
    expect(vendorRegionBase("ark-v1", {})).toEqual({
      origin: "https://ark.cn-beijing.volces.com",
      prefix: "/api/v3",
    });
    expect(vendorRegionBase("ark-v1", { region: "cn-shanghai", workspaceId: "x" })).toEqual({
      origin: "https://ark.cn-shanghai.volces.com",
      prefix: "/api/v3",
    });
  });
  it("derives the Bailian origin from region and workspace as the plugin does", () => {
    const origin = (config: object) => vendorRegionBase("bailian-v1", config)?.origin;
    expect(origin({})).toBe("https://dashscope.aliyuncs.com");
    expect(origin({ region: " ", workspaceId: "" })).toBe("https://dashscope.aliyuncs.com");
    expect(origin({ region: "us-east-1", workspaceId: "ws-1" })).toBe(
      "https://dashscope-us.aliyuncs.com",
    );
    expect(origin({ region: "cn-beijing", workspaceId: "ws-1" })).toBe(
      "https://ws-1.cn-beijing.maas.aliyuncs.com",
    );
    expect(origin({ region: "eu-central-1", workspaceId: "ws-1" })).toBe(
      "https://ws-1.eu-central-1.maas.aliyuncs.com",
    );
    expect(vendorRegionBase("bailian-v1", {})?.prefix).toBe("/api/v1");
  });
  it.each([
    ["an unlisted Ark region", "ark-v1", { region: "cn-guangzhou" }],
    ["a blank Ark region", "ark-v1", { region: "" }],
    ["a non-string region", "ark-v1", { region: 1 }],
    ["an unlisted Bailian region", "bailian-v1", { region: "us-west-1", workspaceId: "ws" }],
    ["a region that needs a workspace", "bailian-v1", { region: "ap-southeast-1" }],
    ["a trailing hyphen", "bailian-v1", { workspaceId: "ws-" }],
    ["reserved hyphens", "bailian-v1", { workspaceId: "ab--ws" }],
    ["null Bailian region", "bailian-v1", { region: null }],
    ["a workspace with a dot", "bailian-v1", { workspaceId: "ws.evil.com" }],
    ["a workspace with a port", "bailian-v1", { workspaceId: "ws:443" }],
    ["a workspace with userinfo", "bailian-v1", { workspaceId: "user@ws" }],
    ["a workspace with a percent sign", "bailian-v1", { workspaceId: "ws%2e" }],
    ["a workspace with a slash", "bailian-v1", { workspaceId: "ws/x" }],
    ["an IDNA workspace label", "bailian-v1", { workspaceId: "xn--ws" }],
    ["an uppercase workspace", "bailian-v1", { workspaceId: "WS-1" }],
    ["a non-ASCII workspace", "bailian-v1", { workspaceId: "K" }],
    ["an uppercase IDNA workspace label", "bailian-v1", { workspaceId: "XN--ws" }],
    ["an overlong workspace", "bailian-v1", { workspaceId: `w${"x".repeat(63)}` }],
    ["a bad workspace in us-east-1", "bailian-v1", { region: "us-east-1", workspaceId: "a.b" }],
    ["a non-string workspace", "bailian-v1", { workspaceId: 1 }],
  ] as const)("refuses %s", (_name, profile, config) => {
    expect(vendorRegionBase(profile, config)).toBeUndefined();
  });
  it("lists every origin a profile can choose for review", () => {
    expect(vendorRegionOrigins("ark-v1")).toEqual([
      "https://ark.cn-beijing.volces.com",
      "https://ark.cn-shanghai.volces.com",
    ]);
    expect(vendorRegionOrigins("bailian-v1")).toEqual([
      "https://dashscope-us.aliyuncs.com",
      "https://dashscope.aliyuncs.com",
      "https://{workspaceId}.cn-beijing.maas.aliyuncs.com",
      "https://{workspaceId}.ap-southeast-1.maas.aliyuncs.com",
      "https://{workspaceId}.cn-hongkong.maas.aliyuncs.com",
      "https://{workspaceId}.ap-northeast-1.maas.aliyuncs.com",
      "https://{workspaceId}.eu-central-1.maas.aliyuncs.com",
    ]);
  });
  it("accepts a vendor-region destination only on model operations and known profiles", () => {
    expect(valid(placement)).toBe(true);
    expect(valid({ ...placement, destination: { kind: "vendor-region", profile: "ark-v2" } })).toBe(
      false,
    );
    expect(
      valid({
        ...placement,
        destination: { kind: "vendor-region", profile: "ark-v1", field: "region" },
      }),
    ).toBe(false);
    const search = { ...placement, operation: "web-search.search" };
    expect(valid({ ...search, destination: { kind: "origin", origin: "https://a.example" } })).toBe(
      true,
    );
    expect(valid(search)).toBe(false);
  });
});
