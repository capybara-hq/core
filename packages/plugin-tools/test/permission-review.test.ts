import type { ExtensionPackage } from "@capybara-hq/kernel";
import { buildPermissionSet, packPackageTgz } from "@capybara-hq/kernel";
import { defineExtension, staticManifestOf } from "@capybara-hq/plugin-sdk";
import { describe, expect, it } from "vitest";
import { pinReviewFindings } from "../src/bootstrap/check.js";
import { permissionReviewFindings, reviewSetFindings } from "../src/check/permission-review.js";

/**
 * The manifest lint on the shared permission catalog (plan task 1.2e): red fixtures for each
 * failing rule, the error for missing purposes, and the printed execution fit.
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
  it("reports server full access for a third-party device provider", () => {
    const pkg = packageOf({}, { provides: ["device-provider@2"] });
    expect(permissionReviewFindings("plugin.json", pkg)).toContainEqual(
      expect.objectContaining({
        rule: "perm-execution",
        message: expect.stringContaining(
          "server: full access (forced by execution.provider.unsupported:device-provider@2:cloud)",
        ),
      }),
    );
  });
  it("reports isolated placement for reviewed policy hooks", () => {
    const mounts = [{ value: "model.request", purpose }];
    expect(
      permissionReviewFindings("plugin.json", packageOf({ hooks: mounts, policyHooks: mounts })),
    ).toEqual([
      expect.objectContaining({ rule: "perm-execution", message: "Execution: server: isolated" }),
    ]);
  });

  it("passes a reviewed extension that fits isolation and prints that fit", () => {
    expect(
      permissionReviewFindings(
        "plugin.json",
        packageOf({ kv: { purpose }, network: [{ value: "api.example.com", purpose }] }),
      ),
    ).toEqual([
      {
        file: "plugin.json",
        line: 1,
        rule: "perm-execution",
        message: "Execution: server: isolated",
        severity: "warning",
      },
    ]);
  });

  it("fails a declaration without a bilingual purpose", () => {
    expect(rules(packageOf({ kv: true }))).toEqual([
      ["perm-purpose-missing", "error"],
      ["perm-execution", "warning"],
    ]);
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

  it("passes raw egress with a purpose and prints it as the server's forcing key", () => {
    const findings = permissionReviewFindings(
      "plugin.json",
      packageOf({ fullAccess: { rawEgress: { purpose } } }),
    );
    expect(findings.map((f) => [f.rule, f.severity ?? "error"])).toEqual([
      ["perm-execution", "warning"],
    ]);
    expect(findings[0]?.message).toContain(
      "server: full access (forced by permissions.fullaccess.rawegress)",
    );
  });

  it("prints isolated execution for a model provider", () => {
    const findings = permissionReviewFindings(
      "plugin.json",
      packageOf({}, { provides: ["model-provider@2"] }),
    );
    expect(findings.find((f) => f.rule === "perm-execution")?.message).toBe(
      "Execution: server: isolated",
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

describe("perm-purpose-fixture: generated fixture purposes never ship", () => {
  const fixture = { en: "Test fixture: uses kv", zh: "测试夹具：使用 kv" };
  const zhOnly = { en: "Caches results", zh: "测试夹具：缓存结果" };

  it("reports a fixture purpose (en or zh) in a published package", () => {
    const findings = permissionReviewFindings(
      "plugin.json",
      packageOf({
        kv: { purpose: fixture },
        network: [{ value: "api.example.com", purpose: zhOnly }],
      }),
    );
    expect(
      findings.filter((f) => f.rule === "perm-purpose-fixture").map((f) => f.severity),
    ).toEqual([undefined, undefined]);
  });

  it("accepts it in a private package and real purposes anywhere", () => {
    expect(
      permissionReviewFindings("plugin.json", packageOf({ kv: { purpose: fixture } }), {
        published: false,
      }).filter((f) => f.rule === "perm-purpose-fixture"),
    ).toEqual([]);
    expect(
      permissionReviewFindings("plugin.json", packageOf({ kv: { purpose } })).filter(
        (f) => f.rule === "perm-purpose-fixture",
      ),
    ).toEqual([]);
  });
});

describe("reviewSetFindings: sets no valid manifest produces", () => {
  const opts = { client: false, configSchemaIsolatable: true };
  const setWith = (purposes: [string, { zh: string; en: string }][]) =>
    buildPermissionSet({
      provides: [],
      config: { deployment: [] },
      tables: [],
      permissions: { kv: true },
      purposes: new Map(purposes),
    });

  it("fails a purpose that matches no declaration", () => {
    const findings = reviewSetFindings(
      "plugin.json",
      setWith([
        ["permissions.kv", purpose],
        ["permissions.storage", purpose],
      ]),
      opts,
    );
    expect(findings.filter((f) => f.severity !== "warning").map((f) => f.rule)).toEqual([
      "perm-purpose",
    ]);
  });

  it("fails a key no catalog row matches", () => {
    const set = setWith([["permissions.kv", purpose]]);
    // a model purpose with a line break falls outside every catalog pattern
    const odd = {
      ...set,
      permissions: { ...set.permissions, models: [{ purpose: "x\ny", kind: "embedding" }] },
    };
    const findings = reviewSetFindings("plugin.json", odd as never, opts);
    expect(findings.filter((f) => f.severity !== "warning").map((f) => f.rule)).toContain(
      "perm-catalog",
    );
  });
});

describe("permissionReviewFindings: an extension the kernel cannot review", () => {
  it("is a perm-review error, not a crash", () => {
    const broken = packageOf({});
    const findings = permissionReviewFindings("plugin.json", {
      ...broken,
      section: { ...broken.section, manifest: null } as unknown as ExtensionPackage["section"],
    });
    expect(findings.map((f) => [f.rule, f.severity ?? "error"])).toEqual([
      ["perm-review", "error"],
    ]);
  });
});

describe("pinReviewFindings", () => {
  const tgz = (files: Record<string, string>) =>
    packPackageTgz(
      new Map(Object.entries(files).map(([path, text]) => [path, new TextEncoder().encode(text)])),
    );

  it("skips a package without a Capybara manifest (a skills-only tree)", async () => {
    const bytes = await tgz({ "skills/a/SKILL.md": "---\nname: a\ndescription: d\n---\nbody\n" });
    expect(await pinReviewFindings("bootstrap.json", "skills", bytes)).toEqual([]);
  });

  it("skips a Claude Code plugin tree", async () => {
    const bytes = await tgz({
      ".claude-plugin/plugin.json": JSON.stringify({ name: "cc", version: "1.0.0" }),
      "skills/a/SKILL.md": "---\nname: a\ndescription: d\n---\nbody\n",
    });
    expect(await pinReviewFindings("bootstrap.json", "cc", bytes)).toEqual([]);
  });

  it("reports a pinned file that is not a package", async () => {
    const findings = await pinReviewFindings("bootstrap.json", "x", new Uint8Array([1, 2, 3]));
    expect(findings).toEqual([expect.objectContaining({ rule: "perm-review" })]);
  });

  it("reports an extension tree without package.json, as the kernel's import refuses it", async () => {
    const bytes = await tgz({
      ".capybara-plugin/plugin.json": JSON.stringify({
        schemaVersion: 1,
        name: "ext",
        version: "1.0.0",
        publisher: "T",
        description: "Ext",
        extension: {
          entry: "./dist/index.mjs",
          manifest: staticManifestOf(
            defineExtension({
              name: "ext",
              version: "1.0.0",
              sdk: "^0.1.0-rc.0",
              provides: [],
              permissions: {},
              setup() {},
            }),
          ),
        },
      }),
      "dist/index.mjs": "export default {};\n",
    });
    const findings = await pinReviewFindings("bootstrap.json", "ext", bytes);
    expect(findings).toEqual([expect.objectContaining({ rule: "perm-review" })]);
    // the manifest reads fine: it is the extension read that refuses the missing package.json
    expect(findings[0]?.message).toContain("ext: the kernel cannot read the extension");
    expect(findings[0]?.message).toContain("package.json not found");
  });

  it("reports a Capybara package the kernel cannot read, never skipping it", async () => {
    const bytes = await tgz({
      "package.json": JSON.stringify({ name: "broken", version: "1.0.0" }),
      ".capybara-plugin/plugin.json": "{ not json",
    });
    const findings = await pinReviewFindings("bootstrap.json", "broken", bytes);
    expect(findings).toEqual([
      expect.objectContaining({
        rule: "perm-review",
        message: expect.stringContaining("broken: the kernel cannot read the plugin package"),
      }),
    ]);
  });
});
