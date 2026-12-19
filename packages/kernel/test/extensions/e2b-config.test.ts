import { platformOnly, secret } from "@capybara-hq/plugin-sdk";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { e2bConfigShapeFits, reviewedE2bConfig } from "../../src/extensions/isolated/e2b-config.js";

/** The thin plugin's deployment schema (spec §2): platform-only, `apiKey` the one secret. */
const fields = {
  apiKey: secret(z.string().min(1)),
  apiUrl: z.url({ protocol: /^https$/ }),
  domain: z.string(),
  template: z.string().min(1),
  timeoutSeconds: z.number().int().default(3600),
  domainAllowlist: z.boolean().default(true),
};
const reviewed = platformOnly(z.strictObject(fields));
const { domainAllowlist: _dropped, ...withoutAllowlist } = fields;
const value = {
  apiKey: "e2b_key",
  apiUrl: "https://api.e2b.app",
  domain: "e2b.app",
  template: "capybara-sandbox",
  timeoutSeconds: 3600,
  domainAllowlist: true,
};

describe("reviewedE2bConfig", () => {
  it("accepts the reviewed shape and returns the https origin", () => {
    expect(reviewedE2bConfig(reviewed, value)).toEqual({
      ...value,
      apiOrigin: "https://api.e2b.app",
    });
    expect(e2bConfigShapeFits(reviewed)).toBe(true);
  });

  it("refuses an http: URL, a path, credentials or a query in apiUrl", () => {
    for (const apiUrl of [
      "http://api.e2b.app",
      "https://api.e2b.app/v2",
      "https://user:pw@api.e2b.app",
      "https://api.e2b.app/?x=1",
      "https://api.e2b.app/#x",
    ])
      expect(() => reviewedE2bConfig(reviewed, { ...value, apiUrl }), apiUrl).toThrow();
  });

  it("refuses an off-pattern domain or template and an out-of-range timeout", () => {
    for (const change of [
      { domain: "E2B.app" },
      { domain: "e2b" },
      { domain: "e2b.app/x" },
      { domain: "-e2b.app" },
      { template: "../x" },
      { template: "" },
      { timeoutSeconds: 59 },
      { timeoutSeconds: 86_401 },
      { extra: 1 },
    ])
      expect(
        () => reviewedE2bConfig(reviewed, { ...value, ...change }),
        JSON.stringify(change),
      ).toThrow();
  });

  it("refuses a schema where the plugin author chose a destination or loosened a mark", () => {
    const variants: [string, z.ZodType][] = [
      ["no schema", undefined as never],
      [
        "apiUrl default",
        platformOnly(
          z.strictObject({ ...fields, apiUrl: fields.apiUrl.default("https://x.example") }),
        ),
      ],
      [
        "domain default",
        platformOnly(z.strictObject({ ...fields, domain: z.string().default("e2b.app") })),
      ],
      [
        "template optional",
        platformOnly(z.strictObject({ ...fields, template: z.string().optional() })),
      ],
      [
        "apiUrl optional",
        platformOnly(z.strictObject({ ...fields, apiUrl: fields.apiUrl.optional() })),
      ],
      ["not platform-only", z.strictObject(fields)],
      ["apiKey not secret", platformOnly(z.strictObject({ ...fields, apiKey: z.string() }))],
      ["another secret", platformOnly(z.strictObject({ ...fields, domain: secret(z.string()) }))],
      ["missing field", platformOnly(z.strictObject(withoutAllowlist))],
      ["extra field", platformOnly(z.strictObject({ ...fields, region: z.string() }))],
    ];
    for (const [name, schema] of variants) {
      expect(e2bConfigShapeFits(schema), name).toBe(false);
      expect(() => reviewedE2bConfig(schema, value), name).toThrow();
    }
  });
});
