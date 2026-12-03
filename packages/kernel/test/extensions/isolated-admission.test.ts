import { expect, it } from "vitest";
import {
  isolatedDeploymentSchema,
  isTrustedPublisherRevision,
} from "../../src/extensions/isolated/admission.js";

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
