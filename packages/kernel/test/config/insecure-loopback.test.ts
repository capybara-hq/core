import { describe, expect, it } from "vitest";
import { insecureLoopbackRefusal } from "../../src/config/insecure-loopback.js";
import { resolveConfig } from "../../src/config/load.js";
import { KernelConfigSchema } from "../../src/config/schema.js";

/** `net.allowInsecureLoopback` outside production only, as `extensionPermissions.autoApprove`. */

const base = {
  db: { url: "postgres://u:p@localhost/db" },
  redis: { url: "redis://localhost:6379" },
  masterKey: Buffer.alloc(32, 7).toString("base64"),
};

describe("net.allowInsecureLoopback refusal", () => {
  it("is refused in an official image whatever NODE_ENV says, and with NODE_ENV=production", () => {
    for (const nodeEnv of [undefined, "development", "test", "production"]) {
      expect(insecureLoopbackRefusal({ nodeEnv, officialImage: true })).toMatch(/official images/);
    }
    expect(insecureLoopbackRefusal({ nodeEnv: "production", officialImage: false })).toMatch(
      /NODE_ENV=production.*local development and tests/,
    );
    for (const nodeEnv of [undefined, "development", "test"]) {
      expect(insecureLoopbackRefusal({ nodeEnv, officialImage: false })).toBeUndefined();
    }
  });

  it("refuses to load the configuration under NODE_ENV=production", () => {
    const raw = { ...base, net: { allowInsecureLoopback: true } };
    expect(() => resolveConfig(raw, { NODE_ENV: "production" })).toThrow(
      /net\.allowInsecureLoopback: .*NODE_ENV=production/,
    );
    // the environment's override cannot turn it on in production either
    expect(() =>
      resolveConfig(base, {
        NODE_ENV: "production",
        CAPYBARA_NET__ALLOW_INSECURE_LOOPBACK: "true",
      }),
    ).toThrow(/allowInsecureLoopback/);
    expect(resolveConfig(raw, { NODE_ENV: "development" }).net.allowInsecureLoopback).toBe(true);
    // off (the default): unchanged in production
    expect(resolveConfig(base, { NODE_ENV: "production" }).net.allowInsecureLoopback).toBe(false);
  });

  it("refuses a hand-built config under NODE_ENV=production (schema validation)", () => {
    const before = process.env.NODE_ENV;
    process.env.NODE_ENV = "production";
    try {
      const parsed = KernelConfigSchema.safeParse({
        ...base,
        net: { allowInsecureLoopback: true },
      });
      expect(parsed.success).toBe(false);
      expect(JSON.stringify(parsed.error?.issues)).toMatch(/allowInsecureLoopback/);
      expect(KernelConfigSchema.safeParse(base).success).toBe(true);
    } finally {
      process.env.NODE_ENV = before;
    }
  });
});

describe("the kernel's own plain-http loopback switches", () => {
  const cases = [
    {
      setting: "marketplaces.allowInsecureLoopback",
      raw: { marketplaces: { allowInsecureLoopback: true } },
      env: "CAPYBARA_MARKETPLACES__ALLOW_INSECURE_LOOPBACK",
      read: (c: ReturnType<typeof resolveConfig>) => c.marketplaces.allowInsecureLoopback,
    },
    {
      setting: "tools.oauthAllowInsecureLoopback",
      raw: { tools: { oauthAllowInsecureLoopback: true } },
      env: "CAPYBARA_TOOLS__OAUTH_ALLOW_INSECURE_LOOPBACK",
      read: (c: ReturnType<typeof resolveConfig>) => c.tools.oauthAllowInsecureLoopback,
    },
  ] as const;

  it.each(cases)("$setting is refused in production and allowed in development", (c) => {
    const pattern = new RegExp(`${c.setting.replace(".", "\\.")}: .*NODE_ENV=production`);
    expect(() => resolveConfig({ ...base, ...c.raw }, { NODE_ENV: "production" })).toThrow(pattern);
    expect(() => resolveConfig(base, { NODE_ENV: "production", [c.env]: "true" })).toThrow(pattern);
    expect(c.read(resolveConfig({ ...base, ...c.raw }, { NODE_ENV: "development" }))).toBe(true);
    expect(c.read(resolveConfig(base, { NODE_ENV: "production" }))).toBe(false);
    expect(insecureLoopbackRefusal({ nodeEnv: undefined, officialImage: true }, c.setting)).toMatch(
      /official images/,
    );
  });

  it.each(cases)("$setting fails schema validation in production", (c) => {
    const before = process.env.NODE_ENV;
    process.env.NODE_ENV = "production";
    try {
      const parsed = KernelConfigSchema.safeParse({ ...base, ...c.raw });
      expect(parsed.success).toBe(false);
      expect(JSON.stringify(parsed.error?.issues)).toContain(c.setting.split(".")[1]);
    } finally {
      process.env.NODE_ENV = before;
    }
  });
});
