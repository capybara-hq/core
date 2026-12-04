import type { ExtensionPackage } from "@capybara-hq/kernel";
import { defineExtension, staticManifestOf } from "@capybara-hq/plugin-sdk";
import { describe, expect, it } from "vitest";
import { permissionReviewFindings } from "../src/check/permission-review.js";

/**
 * The manifest lint on the shared permission catalog (plan task 1.2e): red fixtures for each
 * failing rule, the warning for missing purposes, and the printed execution fit.
 */

const purpose = { zh: "原因", en: "Why" };

const packageOf = (
  permissions: Record<string, unknown>,
  opts: { provides?: string[]; client?: boolean } = {},
): ExtensionPackage => {
  const manifest = staticManifestOf(
    defineExtension({
      name: "lint-fixture",
      version: "1.0.0",
      sdk: "^0.1.0-rc.0",
      provides: (opts.provides ?? []) as never,
      permissions: permissions as never,
      setup() {},
    }),
  );
  return {
    sha256: "0".repeat(64),
    size: 1,
    packageJson: { name: "@acme/lint-fixture" },
    section: {
      entry: "./dist/index.mjs",
      manifest,
      ...(opts.client && { client: { entry: "./dist/client.mjs" } }),
    } as unknown as ExtensionPackage["section"],
    files: [],
    migrationSql: [],
  };
};

const rules = (pkg: ExtensionPackage) =>
  permissionReviewFindings("plugin.json", pkg).map((f) => [f.rule, f.severity ?? "error"]);

describe("permissionReviewFindings", () => {
  it("passes a reviewed extension that fits isolation without a finding", () => {
    expect(
      permissionReviewFindings(
        "plugin.json",
        packageOf({ kv: { purpose }, network: [{ value: "api.example.com", purpose }] }),
      ),
    ).toEqual([]);
  });

  it("warns, without failing, for a declaration without a purpose (until 1.5a)", () => {
    expect(rules(packageOf({ kv: true }))).toEqual([["perm-purpose-missing", "warning"]]);
  });

  it("fails full access declared without a purpose and prints the forcing keys", () => {
    const findings = permissionReviewFindings(
      "plugin.json",
      packageOf({ deviceAccess: { services: ["proxy"], hostServices: ["proxy"] } }),
    );
    expect(findings.filter((f) => f.severity !== "warning").map((f) => f.rule)).toContain(
      "perm-full-access",
    );
    expect(findings.find((f) => f.rule === "perm-execution")?.message).toContain(
      "device: full access (forced by permissions.deviceaccess.host:proxy)",
    );
  });

  it("prints the provider contract that forces server full access", () => {
    const findings = permissionReviewFindings(
      "plugin.json",
      packageOf({}, { provides: ["model-provider@2"] }),
    );
    expect(findings.find((f) => f.rule === "perm-execution")?.message).toBe(
      "Execution: server: full access (forced by execution.provider.unsupported:model-provider@2)",
    );
  });

  it("prints browser full access for a client entry in the page", () => {
    const findings = permissionReviewFindings(
      "plugin.json",
      packageOf({ client: { purpose } }, { client: true }),
    );
    expect(findings.find((f) => f.rule === "perm-execution")?.message).toBe(
      "Execution: server: isolated; browser: full access (forced by permissions.client)",
    );
  });
});
