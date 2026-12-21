import { createHash } from "node:crypto";
import { configJsonSchema, secret } from "@capybara-hq/plugin-sdk";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { OFFICIAL_MARKETPLACE_ID } from "../../src/catalog/publisher-policy.js";
import type { LoadedBootstrapManifest } from "../../src/extensions/bootstrap-extra.js";
import type { DesiredExtension } from "../../src/extensions/installs.js";
import {
  assertIsolatedToolSchema,
  isolatedDeploymentSchema,
  isolatedEndpointSchema,
  isTrustedPublisherRevision,
} from "../../src/extensions/isolated/admission.js";
import { projectModelConfig } from "../../src/extensions/isolated/model-credentials.js";
import {
  BootstrapPinMovedError,
  installedExtensionTier,
  PUBLISHER_PROOF_MISSING,
  publisherProofMissing,
  publisherProofRefusal,
} from "../../src/extensions/isolated/tier.js";
import { validateInput } from "../../src/tools/validate.js";

it("only trusts publisher evidence for the exact approved official version", () => {
  const integrity = `sha512-${Buffer.alloc(64).toString("base64")}`;
  const revision = { name: "@capybara-hq/plugin-example", version: "0.0.1", integrity };
  const evidence = {
    checked: true,
    policyVersion: 1,
    repository: "https://github.com/capybara-hq/plugins",
    workflow: ".github/workflows/release.yml",
    commit: "a".repeat(40),
    evidenceDigest: "b".repeat(64),
    revision,
  };
  expect(isTrustedPublisherRevision(evidence, revision)).toBe(true);
  expect(isTrustedPublisherRevision(evidence, { ...revision, version: "0.0.2" })).toBe(false);
  expect(isTrustedPublisherRevision({ ...evidence, checked: false }, revision)).toBe(false);
});

it("validates declarative config and refuses arbitrary patterns, references and unsupported nodes", () => {
  const schema = isolatedDeploymentSchema({
    type: "object",
    properties: { count: { type: "integer", minimum: 1, default: 2 } },
    additionalProperties: false,
  });
  expect(schema.parse({})).toEqual({ count: 2 });
  expect(schema.safeParse({ count: 0 }).success).toBe(false);
  for (const property of [
    { type: "string", pattern: ".+" },
    { $ref: "#/elsewhere" },
    { "x-unsupported": true },
  ]) {
    expect(() => isolatedDeploymentSchema({ type: "object", properties: { property } })).toThrow(
      "Unsupported isolated extension config schema",
    );
  }
});

it("validates a packaged deployment field with a permission purpose", () => {
  const purpose = { en: "Selects the listener port", zh: "设置监听端口" };
  const config = configJsonSchema(z.object({ port: z.number().meta({ purpose }) }));
  expect(config).toMatchObject({ properties: { port: { purpose } } });
  const schema = isolatedDeploymentSchema(config);
  expect(schema.safeParse({}).success).toBe(false);
  expect(schema.safeParse({ port: "8080" }).success).toBe(false);
  expect(schema.parse({ port: 8080 })).toEqual({ port: 8080 });
});

it("refuses executable or recursive tool schema features before kernel registration", () => {
  expect(() =>
    assertIsolatedToolSchema({
      type: "object",
      properties: { nested: { $ref: "#" } },
    }),
  ).toThrow("Unsupported isolated extension tool schema");
  expect(() =>
    assertIsolatedToolSchema({
      type: "object",
      properties: { name: { type: "string", minLength: 1 } },
    }),
  ).not.toThrow();
});

const toolSchema = (field: unknown) => ({ type: "object", properties: { field } });

it("accepts a primitive or structured type made nullable in a tool schema, in either order", () => {
  for (const type of [
    ["string", "null"],
    ["null", "integer"],
    ["object", "null"],
  ]) {
    expect(() => assertIsolatedToolSchema(toolSchema({ type }))).not.toThrow();
  }
  for (const type of [
    ["string", "number"],
    ["string", "null", "number"],
    ["null", "null"],
    "any",
  ]) {
    expect(() => assertIsolatedToolSchema(toolSchema({ type }))).toThrow(
      "Unsupported isolated extension tool schema",
    );
  }
  // the deployment config gate keeps its own subset
  expect(() => isolatedDeploymentSchema(toolSchema({ type: ["string", "null"] }))).toThrow(
    "Unsupported isolated extension config schema",
  );
});

it("accepts numeric exclusive bounds in a tool schema", () => {
  expect(() =>
    assertIsolatedToolSchema(
      toolSchema({ type: "number", exclusiveMinimum: 0, exclusiveMaximum: 720 }),
    ),
  ).not.toThrow();
  // draft-04 boolean bounds are not a number
  expect(() =>
    assertIsolatedToolSchema(toolSchema({ type: "integer", exclusiveMinimum: true })),
  ).toThrow("Unsupported isolated extension tool schema");
  expect(() =>
    isolatedDeploymentSchema(toolSchema({ type: "number", exclusiveMaximum: 0 })),
  ).toThrow("Unsupported isolated extension config schema");
});

it("refuses a tool schema over the untrusted validation size instead of skipping validation", () => {
  const properties = (count: number, size: number) =>
    Object.fromEntries(
      Array.from({ length: count }, (_, i) => [
        `field${i}`,
        { type: "string", description: "d".repeat(size) },
      ]),
    );
  // 100 fields is the subset's own limit: make each one large instead
  expect(() =>
    assertIsolatedToolSchema({ type: "object", properties: properties(100, 500) }),
  ).not.toThrow();
  expect(() =>
    assertIsolatedToolSchema({ type: "object", properties: properties(100, 700) }),
  ).toThrow("Unsupported isolated extension tool schema");
});

it("takes a tool schema pattern as bounded data and never compiles it", () => {
  // an invalid expression and a catastrophic one: compiling would throw or hang
  for (const pattern of ["(", "^(a+)+$", "^[A-Z][A-Z0-9]{1,9}$", "x".repeat(1024)]) {
    expect(() => assertIsolatedToolSchema(toolSchema({ type: "string", pattern }))).not.toThrow();
  }
  for (const pattern of ["x".repeat(1025), 42, null, ["a"]]) {
    expect(() => assertIsolatedToolSchema(toolSchema({ type: "string", pattern }))).toThrow(
      "Unsupported isolated extension tool schema",
    );
  }
  expect(() => isolatedDeploymentSchema(toolSchema({ type: "string", pattern: "a" }))).toThrow(
    "Unsupported isolated extension config schema",
  );
});

// what the pipeline then runs on an isolated tool's input (untrusted, like a connector tool)
it("validates an isolated tool's input without its pattern but with nulls and exclusive bounds", () => {
  const spec = {
    name: "create",
    description: "Create a project.",
    inputSchema: {
      type: "object",
      properties: {
        key: { type: "string", pattern: "^[A-Z]+$" },
        agent: { type: ["string", "null"] },
        hours: { type: "number", exclusiveMinimum: 0 },
      },
      additionalProperties: false,
    },
  };
  const check = (input: unknown) => validateInput("p__create", spec, input, { untrusted: true });
  expect(check({ key: "lower case", agent: null, hours: 1 })).toBeNull();
  expect(check({ key: "CAP", agent: 7 })).toContain("Invalid arguments");
  expect(check({ key: "CAP", hours: 0 })).toContain("Invalid arguments");
});

it("requires array secrets to be marked on the reachable field", () => {
  expect(() =>
    isolatedDeploymentSchema({
      type: "object",
      properties: {
        tokens: { type: "array", items: { type: "string", "x-secret": true } },
      },
    }),
  ).toThrow("Unsupported isolated extension config schema");
  expect(() =>
    isolatedDeploymentSchema({
      type: "object",
      properties: {
        tokens: { type: "array", "x-secret": true, items: { type: "string" } },
      },
    }),
  ).not.toThrow();
});

it("refuses official marketplace installs whose revision evidence is absent", async () => {
  const revision = {
    name: "official-fixture",
    source: "catalog",
    marketplaceId: OFFICIAL_MARKETPLACE_ID,
    sha256: "a".repeat(64),
    version: "1.0.0",
  } as DesiredExtension;
  const unavailable = async (): Promise<never> => {
    throw new Error("No package bytes should be read");
  };
  await expect(
    installedExtensionTier(revision, unavailable, { get: unavailable }, true),
  ).resolves.toBe("refused");
});

it("names a missing publisher proof only for official marketplace revisions without one", () => {
  const evidence = {
    marketplaceId: OFFICIAL_MARKETPLACE_ID,
    npmName: "@capybara-hq/plugin-example",
    version: "1.0.0",
    source: "marketplace",
    integrity: `sha512-${Buffer.alloc(64).toString("base64")}`,
    proof: undefined,
  };
  const revision = {
    name: "example",
    source: "catalog",
    marketplaceId: OFFICIAL_MARKETPLACE_ID,
    sha256: "a".repeat(64),
    version: "1.0.0",
    catalogEvidence: evidence,
  } as DesiredExtension;
  expect(publisherProofMissing(revision)).toBe(true);
  expect(
    publisherProofMissing({
      ...revision,
      catalogEvidence: { ...evidence, proof: { checked: true } },
    }),
  ).toBe(false);
  expect(publisherProofMissing({ ...revision, marketplaceId: "acme" })).toBe(false);
  expect(publisherProofMissing({ ...revision, source: "file" })).toBe(false);
});

it("advises an upgrade for a missing proof only when the platform requires publisher proof", () => {
  const required = publisherProofRefusal("require");
  expect(required.detail).toBe(PUBLISHER_PROOF_MISSING);
  expect(required.action).toMatch(/rechecks .* automatically/);
  expect(required.action).toMatch(/upgrade it from the official marketplace/);
  const pinOnly = publisherProofRefusal("pin-only");
  expect(pinOnly.detail).not.toMatch(/upgrade/);
  expect(pinOnly.action).toMatch(/record no proof/);
  expect(pinOnly.action).toMatch(/require/);
});

describe("a bootstrap install on another version than the kernel's pin", () => {
  const integrityOf = (bytes: Uint8Array) =>
    `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
  const oldBytes = new Uint8Array([1, 2, 3]);
  const newBytes = new Uint8Array([4, 5, 6]);
  const manifest = async () =>
    ({
      plugins: [
        { name: "alpha", version: "1.1.0", source: "npm", integrity: integrityOf(newBytes) },
      ],
    }) as unknown as LoadedBootstrapManifest;
  const install = {
    name: "alpha",
    source: "bootstrap",
    sha256: "b".repeat(64),
    version: "1.0.0",
  } as DesiredExtension;
  const blobs = (bytes: Uint8Array) => ({ get: async () => bytes });
  const recorded = (pins: Record<string, string>) => ({
    pin: async (name: string, version: string) => {
      const integrity = pins[`${name}@${version}`];
      return integrity ? { integrity, npmName: null } : undefined;
    },
  });

  it("is trusted when the latest bootstrap run pinned that version, checked by its bytes", async () => {
    const pins = recorded({ "alpha@1.0.0": integrityOf(oldBytes) });
    const tier = (bytes: Uint8Array) =>
      installedExtensionTier(install, manifest, blobs(bytes), true, undefined, undefined, pins);
    await expect(tier(oldBytes)).resolves.toBe("trusted");
    // other bytes under the recorded version are refused, as for the kernel's own pin
    await expect(tier(newBytes)).resolves.toBe("refused");
  });

  it("waits as a moved pin, not a refused revision, when the latest run did not pin it", async () => {
    const err = await installedExtensionTier(
      install,
      manifest,
      blobs(oldBytes),
      true,
      undefined,
      undefined,
      recorded({}),
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BootstrapPinMovedError);
    expect(err).toMatchObject({ plugin: "alpha", installed: "1.0.0", pinned: "1.1.0" });
    // the CLI steps always: offline, or with the upgrade held, the web has no version to offer
    const action = (err as BootstrapPinMovedError).action;
    expect(action).toContain("Move alpha to 1.1.0");
    expect(action).toContain("capybara bootstrap approve --review-hash");
  });
});

describe("isolated model deployment fields", () => {
  it.each(["integer", "number"])("enforces a finite exclusive minimum on %s", (type) => {
    const field = { type, exclusiveMinimum: 0 };
    const schema = isolatedDeploymentSchema(toolSchema(field));
    expect(schema.safeParse({ field: 0 }).success).toBe(false);
    expect(schema.safeParse({ field: 1 }).success).toBe(true);
    expect(schema.safeParse({ field: 0.5 }).success).toBe(type === "number");
    for (const exclusiveMinimum of [true, Infinity, NaN, "0"]) {
      expect(() => isolatedDeploymentSchema(toolSchema({ type, exclusiveMinimum }))).toThrow();
    }
    expect(() => isolatedDeploymentSchema(toolSchema({ ...field, default: 0 }))).toThrow();
    expect(() => isolatedEndpointSchema(toolSchema(field))).toThrow();
  });

  it.each([
    [/^[A-Za-z0-9][A-Za-z0-9-]{0,62}$/, 63, "a.b"],
    [/^[A-Za-z0-9][A-Za-z0-9._-]*$/, 4096, "a/b"],
  ] as const)(
    "validates the reviewed pattern %s before accepting a deployment",
    (pattern, limit, invalid) => {
      const raw = configJsonSchema(z.object({ field: z.string().regex(pattern) }));
      const schema = isolatedDeploymentSchema(raw);
      expect(schema.safeParse({ field: "x".repeat(limit) }).success).toBe(true);
      for (const field of ["", invalid, "-a", "x".repeat(limit + 1)])
        expect(schema.safeParse({ field }).success).toBe(false);
      expect(() => isolatedEndpointSchema(raw)).toThrow();
      expect(() =>
        isolatedDeploymentSchema(
          toolSchema({ type: "string", pattern: pattern.source, default: invalid }),
        ),
      ).toThrow();
    },
  );

  it("admits only a whole secret string record and projects only the selected presence flag", () => {
    const raw = configJsonSchema(
      z.object({
        endpoints: z.array(
          z.object({
            name: z.string(),
            baseUrl: z.string(),
            models: z.array(z.object({ id: z.string() })),
          }),
        ),
        apiKeys: secret(z.record(z.string(), z.string().min(1))),
      }),
    );
    const schema = isolatedDeploymentSchema(raw);
    const endpoints = [
      { name: "west", baseUrl: "https://models.example", models: [{ id: "chat" }] },
    ];
    for (const apiKeys of [{ west: "fixture", other: "hidden" }, { other: "hidden" }]) {
      const config = schema.parse({ endpoints, apiKeys });
      expect(
        projectModelConfig(
          schema,
          {
            scope: "org",
            orgId: "one",
            source: "copy",
            operation: "model-provider.stream",
            model: "west/chat",
            config,
          },
          [
            {
              id: "chat",
              scheme: "bearer",
              operation: "model-provider.stream",
              field: "apiKeys",
              destination: { kind: "model-endpoint", field: "endpoints" },
              method: "POST",
              pathPrefix: "/chat",
              placement: { kind: "bearer" },
              purpose: { en: "Chat", zh: "对话" },
            },
          ],
        ),
      ).toEqual({ config: { endpoints }, credentialPresent: { apiKeys: "west" in apiKeys } });
    }
    expect(schema.safeParse({ endpoints, apiKeys: { west: "" } }).success).toBe(false);
  });

  it("keeps unreviewed patterns and arbitrary maps outside deployment configs", () => {
    const map = {
      type: "object",
      "x-secret": true,
      propertyNames: { type: "string" },
      additionalProperties: { type: "string" },
    };
    for (const field of [
      ...["(", "x".repeat(1025), "^[a-z]+$", 42].map((pattern) => ({ type: "string", pattern })),
      { ...map, "x-secret": false },
      { ...map, additionalProperties: { type: "object" } },
      { ...map, properties: { mixed: { type: "string" } } },
      { ...map, propertyNames: { type: "string", pattern: "x" } },
      { ...map, required: ["mixed"] },
      { type: "array", items: map },
    ])
      expect(() => isolatedDeploymentSchema(toolSchema(field))).toThrow();
    expect(() => isolatedDeploymentSchema(map)).toThrow();
    expect(() => assertIsolatedToolSchema(toolSchema(map))).toThrow();
  });
});
