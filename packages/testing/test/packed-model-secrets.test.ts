import type { CredentialPlacementDeclaration } from "@capybara-hq/plugin-sdk";
import { describe, expect, it } from "vitest";
import {
  livePackedModelNet,
  type PackedModelManifest,
  packedModelSecrets,
} from "../src/packed-model-secrets.js";

const bearer = (field: string): CredentialPlacementDeclaration => ({
  id: `${field}-stream`,
  scheme: "bearer",
  field,
  placement: { kind: "bearer" },
  operation: "model-provider.stream",
  destination: { kind: "config-url", field: "baseUrl" },
  pathPrefix: "/v1",
  method: "POST",
  purpose: { en: "Call the model", zh: "调用模型" },
});

const ark: PackedModelManifest & { permissions: NonNullable<PackedModelManifest["permissions"]> } =
  {
    permissions: {
      credentialPlacements: [bearer("apiKey")],
      arkDiscovery: {
        profile: "ark-v1",
        action: "ListEndpoints",
        accessKeyId: "management.accessKeyId",
        secretAccessKey: "management.secretAccessKey",
        purpose: { en: "List endpoints", zh: "列出接入点" },
      },
    },
    config: {
      deployment: [
        { path: "apiKey", secret: true },
        { path: "management.accessKeyId", secret: true },
        { path: "management.secretAccessKey", secret: true },
        { path: "baseUrl", secret: false },
      ],
    },
  };

describe("packedModelSecrets", () => {
  it("fakes the data-plane key and leaves the reviewed Ark management pair unset", () => {
    const settings = packedModelSecrets(ark, { baseUrl: "https://x" });
    expect(typeof settings.apiKey).toBe("string");
    expect(settings).not.toHaveProperty(["management.accessKeyId"]);
    expect(settings).not.toHaveProperty(["management.secretAccessKey"]);
    expect(settings).not.toHaveProperty("management");
  });

  it("passes a live management pair through, nested at its reviewed path", () => {
    const settings = packedModelSecrets(
      ark,
      {},
      {
        apiKey: "k",
        "management.accessKeyId": "ak",
        "management.secretAccessKey": "sk",
      },
    );
    expect(settings).toEqual({
      apiKey: "k",
      management: { accessKeyId: "ak", secretAccessKey: "sk" },
    });
  });

  it("still refuses a secret that neither a bearer placement nor Ark discovery reviews", () => {
    const { arkDiscovery: _, ...permissions } = ark.permissions;
    expect(() => packedModelSecrets({ ...ark, permissions }, {})).toThrow(
      "Expected a brokered model secret",
    );
  });

  it("refuses a live credential for an unreviewed field", () => {
    expect(() => packedModelSecrets(ark, {}, { apiKey: "k", other: "x" })).toThrow(
      "Unreviewed credential",
    );
  });

  it("refuses a missing live data-plane credential", () => {
    expect(() => packedModelSecrets(ark, {}, { "management.accessKeyId": "ak" })).toThrow(
      "Missing model credential",
    );
  });
});

describe("livePackedModelNet", () => {
  it("is undefined without a proxy variable", () => {
    expect(livePackedModelNet({})).toBeUndefined();
  });

  it("routes both tiers through the named egress proxy", () => {
    expect(
      livePackedModelNet({
        CAPYBARA_TEST_NET_HTTPS_PROXY: "http://172.16.0.95:7890",
        CAPYBARA_TEST_NET_NO_PROXY: " 10.0.0.0/8, .internal ,",
      }),
    ).toEqual({ httpsProxy: "http://172.16.0.95:7890", noProxy: ["10.0.0.0/8", ".internal"] });
  });
});
