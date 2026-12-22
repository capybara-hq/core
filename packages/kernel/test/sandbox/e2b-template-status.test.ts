import { platformOnly, secret } from "@capybara-hq/plugin-sdk";
import { expect, it } from "vitest";
import { z } from "zod";
import { reviewedE2bBuildConfig } from "../../src/extensions/isolated/e2b-config.js";
import { templateState } from "../../src/sandbox/e2b-template/state.js";

it("distinguishes active, pending apply and current templates", () => {
  expect(templateState(null, undefined, undefined)).toBe("not_built");
  expect(templateState("custom", undefined, undefined)).toBe("manual");
  expect(templateState("installed", "applied", true)).toBe("ready");
  expect(templateState("installed", "applied", false)).toBe("outdated");
  for (const phase of ["requested", "submitted", "building"] as const)
    expect(templateState("old", phase, true)).toBe("building");
  expect(templateState("old", "failed", true)).toBe("failed");
  expect(templateState(null, "ready", undefined)).toBe("awaiting_apply");
});
it("allows a first build without a template but requires reviewed destinations", () => {
  const schema = platformOnly(
    z.strictObject({
      apiKey: secret(z.string()),
      apiUrl: z.string(),
      domain: z.string(),
      template: z.string(),
      timeoutSeconds: z.number(),
      domainAllowlist: z.boolean(),
    }),
  );
  const config = { apiKey: "test", apiUrl: "https://api.e2b.app", domain: "e2b.app" };
  expect(reviewedE2bBuildConfig(schema, config).apiOrigin).toBe(config.apiUrl);
  for (const change of [
    { apiUrl: "http://example.com" },
    { domain: "" },
    { apiKey: "" },
    { apiUrl: undefined },
    { template: "../path" },
  ])
    expect(() => reviewedE2bBuildConfig(schema, { ...config, ...change })).toThrow();
  expect(() => reviewedE2bBuildConfig(undefined, config)).toThrow();
});
