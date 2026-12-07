import { configJsonSchema } from "@capybara-hq/plugin-sdk";
import { expect, it } from "vitest";
import { z } from "zod";
import { OFFICIAL_MARKETPLACE_ID } from "../../src/catalog/publisher-policy.js";
import type { DesiredExtension } from "../../src/extensions/installs.js";
import {
  assertIsolatedToolSchema,
  isolatedDeploymentSchema,
  isTrustedPublisherRevision,
} from "../../src/extensions/isolated/admission.js";
import {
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
    isolatedDeploymentSchema(toolSchema({ type: "number", exclusiveMinimum: 0 })),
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
