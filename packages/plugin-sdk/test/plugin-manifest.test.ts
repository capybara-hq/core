import { readFileSync } from "node:fs";
import { Ajv2020 } from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { describe, expect, it } from "vitest";
import {
  appearanceIssues,
  CONNECTOR_TEMPLATE_LIMITS,
  ConnectorTemplateFileSchema,
  type CredentialPlacementDeclaration,
  credentialPlacementKey,
  lintPermissionPurposes,
  PERMISSION_REALM_FIT,
  PLUGIN_MANIFEST_FILE,
  PLUGIN_MANIFEST_LIMITS,
  type PluginManifest,
  PluginManifestSchema,
  PUSH_TOKEN_PLACEHOLDER,
  parseConnectorTemplateFile,
  parsePluginManifest,
  permissionCatalogMatches,
  permissionKeys,
  pluginDescription,
  type StaticExtensionManifest,
  validatePermissions,
  validatePluginPackageJsonFor,
} from "../src/index.js";

const staticManifest = (over: Partial<StaticExtensionManifest> = {}): StaticExtensionManifest => ({
  name: "todo",
  version: "1.0.0",
  sdk: "^0.1.0-rc.0",
  provides: [],
  requires: [],
  optional: [],
  permissions: {},
  config: { deployment: [] },
  ...over,
});

const skillsOnly = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  schemaVersion: 1,
  name: "writing-kit",
  version: "1.2.0",
  publisher: "Acme",
  description: "Skills for writers",
  ...over,
});

const withExtension = (
  over: Record<string, unknown> = {},
  ext: Partial<StaticExtensionManifest> = {},
): Record<string, unknown> => ({
  schemaVersion: 1,
  name: "todo",
  version: "1.0.0",
  publisher: "Capybara",
  description: "A todo list",
  extension: {
    entry: "./dist/index.mjs",
    manifest: staticManifest(ext),
    migrations: "./migrations",
    ui: "./ui",
  },
  ...over,
});

const errorsOf = (json: unknown): string[] => {
  const r = parsePluginManifest(json);
  return "errors" in r ? r.errors : [];
};

it("preserves an incompatible provider for catalog inspection while refusing runtime dial-in", () => {
  const permissions = { dialIn: { protocol: "local/1" } };
  const provides = ["device-provider@1"] as const;
  const raw = withExtension({}, { provides: [...provides], permissions });
  expect(parsePluginManifest(raw)).toEqual(raw);
  expect(validatePermissions("todo", permissions, provides)).toContain(
    'permissions.dialIn needs "device-provider@2" in provides',
  );
  expect(
    parsePluginManifest(
      withExtension({}, { provides: [...provides], permissions: { dialIn: { protocol: "bad" } } }),
    ),
  ).toHaveProperty("errors");
});

describe("parsePluginManifest", () => {
  it("names the manifest file", () => {
    expect(PLUGIN_MANIFEST_FILE).toBe(".capybara-plugin/plugin.json");
  });

  it("a minimal skills-only manifest parses", () => {
    const r = parsePluginManifest(skillsOnly());
    expect("errors" in r).toBe(false);
    expect((r as PluginManifest).name).toBe("writing-kit");
  });

  it("a full declarative manifest parses", () => {
    const m = skillsOnly({
      displayName: { zh: "写作工具", en: "Writing kit" },
      icon: "./assets/icon.svg",
      license: "MIT",
      homepage: "https://example.com/writing-kit",
      dependencies: [{ name: "todo", version: "^1.0.0" }],
      skills: [{ path: "./skills/outline" }, { path: "./skills/edit" }],
      connectorTemplates: [{ path: "./connectors/crm.json" }],
      agents: [],
    });
    expect(errorsOf(m)).toEqual([]);
  });

  it("description is a string (en) or { en, zh? }", () => {
    expect(errorsOf(skillsOnly({ description: { en: "Skills for writers" } }))).toEqual([]);
    expect(
      errorsOf(skillsOnly({ description: { en: "Skills for writers", zh: "写作技能" } })),
    ).toEqual([]);
    expect(errorsOf(skillsOnly({ description: { zh: "写作技能" } }))[0]).toMatch(/^description/);
    expect(errorsOf(skillsOnly({ description: { en: "x", fr: "y" } }))[0]).toMatch(/fr/);
    expect(errorsOf(skillsOnly({ description: { en: "x", zh: " " } }))[0]).toMatch(
      /^description\.zh: /,
    );
    expect(pluginDescription("Skills")).toEqual({ en: "Skills" });
    expect(pluginDescription({ en: "Skills", zh: "技能" })).toEqual({ en: "Skills", zh: "技能" });
  });

  it("an extension-bearing manifest parses", () => {
    const r = parsePluginManifest(withExtension());
    expect(errorsOf(withExtension())).toEqual([]);
    expect((r as PluginManifest).extension?.manifest.name).toBe("todo");
  });

  it("refuses a config.org list (the org-only config level is gone)", () => {
    const json = withExtension(
      {},
      {
        config: {
          deployment: [{ path: "readerUrl", secret: false, hot: false }],
          org: [],
        } as StaticExtensionManifest["config"],
      },
    );
    expect(errorsOf(json).join("\n")).toMatch(/org/);
  });

  it("refuses a configSchemas.org schema", () => {
    const json = withExtension({
      extension: {
        entry: "./dist/index.mjs",
        manifest: staticManifest(),
        configSchemas: { deployment: { type: "object" }, org: { type: "object" } },
      },
    });
    expect(errorsOf(json).join("\n")).toMatch(/org/);
  });

  it("still refuses other unknown configSchemas keys", () => {
    const json = withExtension({
      extension: {
        entry: "./dist/index.mjs",
        manifest: staticManifest(),
        configSchemas: { deployment: { type: "object" }, extra: { type: "object" } },
      },
    });
    expect(errorsOf(json).join()).toMatch(/extra/);
  });

  it("still refuses other unknown config keys and a malformed legacy org list", () => {
    const withConfig = (config: unknown) =>
      withExtension({}, { config: config as StaticExtensionManifest["config"] });
    expect(errorsOf(withConfig({ deployment: [], extra: [] })).join()).toMatch(/extra/);
    expect(errorsOf(withConfig({ deployment: [], org: [{ path: "x" }] })).join()).toMatch(/org/);
  });

  it("reads private endpoint declarations in the static manifest and refuses malformed ones", () => {
    const purpose = { zh: "访问内部对象存储", en: "Reach the internal object store" };
    const withNet = (net: unknown) =>
      withExtension({}, { permissions: { net } as StaticExtensionManifest["permissions"] });
    expect(errorsOf(withNet({ privateEndpoints: [{ alias: "object-store", purpose }] }))).toEqual(
      [],
    );
    expect(
      errorsOf(withNet({ privateEndpoints: [{ alias: "Object_Store", purpose }] })),
    ).not.toEqual([]);
    expect(errorsOf(withNet({ privateEndpoints: [{ alias: "s3" }] }))).not.toEqual([]);
    expect(errorsOf(withNet({ privateEndpoints: [] }))).not.toEqual([]);
    expect(errorsOf(withNet({ other: true }))).not.toEqual([]);
    expect(errorsOf(withNet({}))).not.toEqual([]);
    expect(errorsOf(withNet({ privateEndpoints: [{ alias: "a--b", purpose }] }))).not.toEqual([]);
  });

  it("binds each named engine to its own sensitive purpose without forcing server access", () => {
    const purpose = { zh: "运行设备命令", en: "Run device commands" };
    const row = { name: "docker", purpose };
    const net = { deviceEngine: [row] };
    const key = "permissions.net.deviceengine:docker";
    const input = { permissions: { net } };
    expect(errorsOf(withExtension({}, input))).toEqual([]);
    expect(permissionKeys(input)).toEqual([key]);
    expect(permissionCatalogMatches(key)).toEqual([
      expect.objectContaining({
        family: "permissions.net.deviceengine",
        risk: "sensitive",
        declaration: "docker",
      }),
    ]);
    expect(PERMISSION_REALM_FIT["permissions.net.deviceengine"]).toBe("isolated");
    expect(lintPermissionPurposes(input).purposes.get(key)).toEqual(purpose);
    const both = {
      permissions: { net: { ...net, privateEndpoints: [{ alias: "docker", purpose }] } },
    };
    expect(errorsOf(withExtension({}, both))).toEqual([]);
    expect(permissionKeys(both).sort()).toEqual([key, "permissions.net.privateendpoints:docker"]);
    for (const deviceEngine of [
      [],
      [row, row],
      [{ name: "docker" }],
      [{ ...row, name: "Docker" }],
      [{ ...row, endpoint: "x" }],
      [{ ...row, purpose: { zh: "", en: "x" } }],
      Array.from({ length: 11 }, (_, i) => ({ ...row, name: `a${i}` })),
    ]) {
      const permissions = { net: { deviceEngine } };
      expect(validatePermissions("todo", permissions)).not.toEqual([]);
      expect(
        errorsOf(
          withExtension({}, { permissions: permissions as StaticExtensionManifest["permissions"] }),
        ),
      ).not.toEqual([]);
    }
  });

  it("accepts $schema", () => {
    expect(
      errorsOf(skillsOnly({ $schema: "https://capybarahq.com/schemas/plugin.v1.schema.json" })),
    ).toEqual([]);
  });

  it("accepts the file text and rejects invalid JSON or oversized text", () => {
    expect(errorsOf(JSON.stringify(skillsOnly()))).toEqual([]);
    expect(errorsOf("{ not json")[0]).toMatch(/not valid JSON/);
    expect(errorsOf(" ".repeat(PLUGIN_MANIFEST_LIMITS.manifestChars + 1))[0]).toMatch(
      /larger than/,
    );
    expect(errorsOf([])).toEqual(["plugin.json must be a JSON object"]);
  });

  const rejects: [string, Record<string, unknown>, RegExp][] = [
    ["name", skillsOnly({ name: "Writing" }), /^name: /],
    ["version", skillsOnly({ version: "1.2" }), /^version: .*semver/],
    ["version range", skillsOnly({ version: "^1.2.0" }), /^version: /],
    ["schemaVersion", skillsOnly({ schemaVersion: 2 }), /^schemaVersion: /],
    ["publisher", skillsOnly({ publisher: " " }), /^publisher: /],
    ["description length", skillsOnly({ description: "x".repeat(1025) }), /^description: /],
    ["unknown key", skillsOnly({ extra: 1 }), /extra/],
    ["homepage http", skillsOnly({ homepage: "http://example.com" }), /^homepage: .*https/],
    ["unsafe skill path", skillsOnly({ skills: [{ path: "./../x" }] }), /^skills\.0\.path: /],
    ["skill path without ./", skillsOnly({ skills: [{ path: "skills/x" }] }), /^skills\.0\.path/],
    // pinning is gone (skills default-on): the old suggestion flag is an unknown key
    [
      "skill pinned flag",
      skillsOnly({ skills: [{ path: "./skills/x", pinned: true }] }),
      /^skills\.0.*pinned/,
    ],
    ["unsafe icon", skillsOnly({ icon: "../x.svg" }), /^icon: /],
    ["icon type", skillsOnly({ icon: "./icon.gif" }), /^icon: .*svg/],
    [
      "nested skill paths",
      skillsOnly({ skills: [{ path: "./skills/a" }, { path: "./skills/a/b" }] }),
      /^skills\.1\.path: .*inside another skill/,
    ],
    [
      "duplicate skill path",
      skillsOnly({ skills: [{ path: "./skills/a" }, { path: "./skills/a" }] }),
      /^skills\.1\.path: duplicate/,
    ],
    [
      "connector template not .json",
      skillsOnly({ connectorTemplates: [{ path: "./connectors/crm.yaml" }] }),
      /^connectorTemplates\.0\.path: /,
    ],
    [
      "connector template id",
      skillsOnly({ connectorTemplates: [{ path: "./connectors/CRM.json" }] }),
      /^connectorTemplates\.0\.path: /,
    ],
    [
      "duplicate connector template id",
      skillsOnly({
        connectorTemplates: [{ path: "./connectors/crm.json" }, { path: "./more/crm.json" }],
      }),
      /^connectorTemplates\.1\.path: duplicate connector template id crm/,
    ],
    [
      "duplicate dependency",
      skillsOnly({
        dependencies: [
          { name: "todo", version: "^1.0.0" },
          { name: "todo", version: "^2.0.0" },
        ],
      }),
      /^dependencies\.1\.name: duplicate dependency todo/,
    ],
    [
      "self-dependency",
      skillsOnly({ dependencies: [{ name: "writing-kit", version: "^1.0.0" }] }),
      /^dependencies\.0\.name: .*itself/,
    ],
    [
      "dependency range",
      skillsOnly({ dependencies: [{ name: "todo", version: "not a range" }] }),
      /^dependencies\.0\.version: /,
    ],
    [
      "agent path outside the plugin",
      skillsOnly({ agents: [{ path: "./../agents/a.md" }] }),
      /^agents\.0\.path: /,
    ],
    [
      "agent path not a .md file",
      skillsOnly({ agents: [{ path: "./agents/a.json" }] }),
      /^agents\.0\.path: .*\.md/,
    ],
    [
      "duplicate agent path",
      skillsOnly({ agents: [{ path: "./agents/a.md" }, { path: "./agents/a.md" }] }),
      /^agents\.1\.path: duplicate agent template path/,
    ],
    [
      "more than 64 agents",
      skillsOnly({
        agents: Array.from({ length: 65 }, (_, i) => ({ path: `./agents/a${i}.md` })),
      }),
      /^agents: /,
    ],
    [
      "automation path not a .json file",
      skillsOnly({ automations: [{ path: "./automations/a.md" }] }),
      /^automations\.0\.path: .*\.json/,
    ],
    [
      "duplicate automation path",
      skillsOnly({
        automations: [{ path: "./automations/a.json" }, { path: "./automations/a.json" }],
      }),
      /^automations\.1\.path: duplicate automation template path/,
    ],
    [
      "more than 32 automations",
      skillsOnly({
        automations: Array.from({ length: 33 }, (_, i) => ({ path: `./automations/a${i}.json` })),
      }),
      /^automations: /,
    ],
    [
      "nothing in it",
      skillsOnly({ skills: [], connectorTemplates: [] }),
      /a plugin must contain an extension, a skill, a connector template, an agent template, a theme or a stylesheet/,
    ],
    [
      "extension name ≠ plugin name",
      withExtension({}, { name: "other" }),
      /^extension\.manifest\.name: /,
    ],
    [
      "extension version ≠ plugin version",
      withExtension({}, { version: "1.0.1" }),
      /^extension\.manifest\.version: .*1\.0\.0/,
    ],
    [
      "plugin with an extension needs an extension name",
      withExtension({ name: "9todo" }, { name: "9todo" }),
      /^name: .*extension name/,
    ],
    [
      "extension sdk without upper bound",
      withExtension({}, { sdk: ">=0.1.0" }),
      /^extension\.manifest\.sdk: .*upper bound/,
    ],
    [
      "extension entry not .mjs",
      withExtension({
        extension: { entry: "./dist/index.js", manifest: staticManifest() },
      }),
      /^extension\.entry: /,
    ],
    [
      "extension unknown key",
      withExtension({
        extension: { entry: "./dist/index.mjs", manifest: staticManifest(), extra: 1 },
      }),
      /extra/,
    ],
    [
      "extension manifest rules (defineExtension)",
      withExtension({}, { provides: ["nope@1"] }),
      /^extension\.manifest: .*unregistered extension point/,
    ],
  ];
  for (const [label, json, re] of rejects) {
    it(`rejects: ${label}`, () => {
      const errs = errorsOf(json);
      expect(
        errs.some((e) => re.test(e)),
        errs.join("\n"),
      ).toBe(true);
    });
  }

  it("plugin manifest accepts agents refs and rejects a path outside the plugin", () => {
    const m = skillsOnly({
      skills: [],
      agents: [{ path: "./agents/code-reviewer.md" }, { path: "./more/planner.md" }],
    });
    expect(parsePluginManifest(m)).toEqual(m);
    expect(errorsOf(skillsOnly({ agents: [{ path: "/etc/agents/a.md" }] }))[0]).toMatch(
      /^agents\.0\.path: /,
    );
    expect(PLUGIN_MANIFEST_LIMITS.agents).toBe(64);
  });

  it("more than 64 agents is rejected", () => {
    const refs = (n: number) =>
      Array.from({ length: n }, (_, i) => ({ path: `./agents/a${i}.md` }));
    expect(parsePluginManifest(skillsOnly({ agents: refs(64) }))).not.toHaveProperty("errors");
    expect(errorsOf(skillsOnly({ agents: refs(65) }))[0]).toMatch(/^agents: /);
  });

  it("a plugin of themes only carries something; at most 10 themes, unique ids", () => {
    const refs = (n: number) =>
      Array.from({ length: n }, (_, i) => ({ path: `./themes/t${i}.json` }));
    const themesOnly = skillsOnly({ skills: [], connectorTemplates: [], themes: refs(1) });
    expect(errorsOf(themesOnly)).toEqual([]);
    expect(
      errorsOf(skillsOnly({ skills: [], connectorTemplates: [], themes: [] })).join("\n"),
    ).toMatch(/a theme or a stylesheet/);
    expect(PLUGIN_MANIFEST_LIMITS.themes).toBe(10);
    expect(errorsOf(skillsOnly({ themes: refs(10) }))).toEqual([]);
    expect(errorsOf(skillsOnly({ themes: refs(11) }))[0]).toMatch(/^themes: /);
    expect(errorsOf(skillsOnly({ themes: [{ path: "./themes/Bad.json" }] }))[0]).toMatch(
      /^themes\.0\.path: /,
    );
    expect(errorsOf(skillsOnly({ themes: [{ path: "./themes/a.md" }] }))[0]).toMatch(
      /^themes\.0\.path: /,
    );
    expect(
      errorsOf(skillsOnly({ themes: [{ path: "./themes/a.json" }, { path: "./x/a.json" }] }))[0],
    ).toMatch(/^themes\.1\.path: duplicate theme id a/);
  });

  it("caps errors at 50 and never throws", () => {
    const m = skillsOnly({
      skills: Array.from({ length: 50 }, () => ({ path: "../x" })),
      connectorTemplates: Array.from({ length: 20 }, () => ({ path: "../x" })),
    });
    expect(errorsOf(m)).toHaveLength(50);
    expect(() => parsePluginManifest(undefined)).not.toThrow();
    expect(() => parsePluginManifest(withExtension({ extension: 1 }))).not.toThrow();
  });
});

describe("parseConnectorTemplateFile", () => {
  const file = (template: Record<string, unknown> = {}) => ({
    displayName: { zh: "CRM", en: "CRM" },
    description: "The CRM server",
    icon: "./assets/crm.svg",
    template: {
      plugin: "connector-mcp",
      connector: "mcp",
      endpoint: { url: "https://crm.example.com/mcp" },
      editableEndpoint: ["url"],
      auth: { type: "bearer", ownership: "org" },
      ...template,
    },
  });

  it("a valid file parses", () => {
    const r = parseConnectorTemplateFile(file());
    expect("errors" in r ? r.errors : []).toEqual([]);
  });

  it("rejects a credential key in endpoint (validateConnectorTemplate)", () => {
    const r = parseConnectorTemplateFile(
      file({ endpoint: { url: "https://x.example.com", apiKey: "s3cr3t" } }),
    );
    const errs = "errors" in r ? r.errors : [];
    expect(errs.join("\n")).toMatch(/template\.endpoint\.apiKey looks like a credential/);
    expect(errs.join("\n")).not.toContain("s3cr3t");
  });

  it("rejects unknown keys and a missing displayName", () => {
    const r = parseConnectorTemplateFile({ ...file(), extra: 1, displayName: undefined });
    const errs = "errors" in r ? r.errors : [];
    expect(errs.join("\n")).toMatch(/extra/);
    expect(errs.join("\n")).toMatch(/displayName/);
  });

  it("description is a string or { zh, en }, each text within the limit", () => {
    const max = CONNECTOR_TEMPLATE_LIMITS.descriptionChars;
    const parse = (description: unknown) => parseConnectorTemplateFile({ ...file(), description });
    const both = parse({ zh: "客户管理服务器", en: "The CRM server" });
    expect("errors" in both ? both.errors : both.description).toEqual({
      zh: "客户管理服务器",
      en: "The CRM server",
    });
    const atLimit = parse({ zh: "字".repeat(max), en: "x".repeat(max) });
    expect("errors" in atLimit ? atLimit.errors : []).toEqual([]);
    for (const bad of [
      { zh: "客户管理" },
      { en: "CRM" },
      { zh: "客户管理", en: "CRM", fr: "CRM" },
      { zh: "", en: "CRM" },
      { zh: "  ", en: "CRM" },
      { zh: "字".repeat(max + 1), en: "CRM" },
      { zh: "客户管理", en: "x".repeat(max + 1) },
      "x".repeat(max + 1),
      ["CRM"],
      7,
    ]) {
      const r = parse(bad);
      expect("errors" in r ? r.errors.join("\n") : "", JSON.stringify(bad).slice(0, 40)).toMatch(
        /description/,
      );
    }
  });

  it("accepts the file text", () => {
    const r = parseConnectorTemplateFile(JSON.stringify(file()));
    expect("errors" in r ? r.errors : []).toEqual([]);
  });

  it("defaultEnabled is an optional boolean", () => {
    const off = parseConnectorTemplateFile({ ...file(), defaultEnabled: false });
    expect("errors" in off ? off.errors : off.defaultEnabled).toBe(false);
    const bad = parseConnectorTemplateFile({ ...file(), defaultEnabled: "no" });
    expect("errors" in bad ? bad.errors.join("\n") : "").toMatch(/defaultEnabled/);
  });

  it("an OAuth auth preset may list more bearer token types (tokenTypes)", () => {
    const oauth = (tokenTypes: unknown) =>
      file({
        auth: {
          type: "oauth_code",
          ownership: "personal",
          discovery: "mcp",
          client: "manual",
          tokenTypes,
        },
      });
    const ok = parseConnectorTemplateFile(oauth(["user", "N_A.v2"]));
    expect("errors" in ok ? ok.errors : []).toEqual([]);
    // DPoP binds the token to a key the kernel does not hold: never a bearer token
    for (const bad of [
      ["bad type"],
      [""],
      Array(6).fill("x"),
      "user",
      ["DPoP"],
      ["dpop"],
      ["DPOP"],
    ]) {
      const r = parseConnectorTemplateFile(oauth(bad));
      expect("errors" in r ? r.errors : [], JSON.stringify(bad)).not.toEqual([]);
    }
  });
});

describe("validatePluginPackageJsonFor", () => {
  const HOST = "0.1.0";
  const ext = parsePluginManifest(withExtension()) as PluginManifest;
  const decl = parsePluginManifest(skillsOnly()) as PluginManifest;
  const extPkg = (over: Record<string, unknown> = {}) => ({
    name: "@capybara-hq/plugin-todo",
    version: "1.0.0",
    peerDependencies: { "@capybara-hq/plugin-sdk": "^0.1.0-rc.0", zod: "^4.0.0" },
    ...over,
  });
  const declPkg = (over: Record<string, unknown> = {}) => ({
    name: "@acme/writing-kit",
    version: "1.2.0",
    ...over,
  });

  it("valid packages pass", () => {
    expect(validatePluginPackageJsonFor(extPkg(), ext, HOST, { hostZodVersion: "4.6.7" })).toEqual(
      [],
    );
    expect(validatePluginPackageJsonFor(declPkg(), decl, HOST)).toEqual([]);
  });

  it("rejects a capybara section", () => {
    expect(
      validatePluginPackageJsonFor(declPkg({ capybara: { kind: "skill" } }), decl, HOST),
    ).toEqual([
      "package.json must not have a capybara section (the manifest is .capybara-plugin/plugin.json)",
    ]);
  });

  it("rejects a version mismatch", () => {
    expect(validatePluginPackageJsonFor(declPkg({ version: "1.2.1" }), decl, HOST)).toEqual([
      'package.json version "1.2.1" does not match plugin.json version "1.2.0"',
    ]);
  });

  it("rejects peerDependencies on a declarative plugin", () => {
    const errs = validatePluginPackageJsonFor(
      declPkg({ peerDependencies: { zod: "^4.0.0" } }),
      decl,
      HOST,
    );
    expect(errs.join("\n")).toMatch(
      /peerDependencies is not allowed in a plugin without an extension/,
    );
  });

  it("accepts main / exports naming the extension entry, so the package resolves by name", () => {
    const entry = ext.extension?.entry as string;
    for (const over of [
      { main: entry },
      { exports: entry },
      { exports: { ".": entry } },
      { main: entry, exports: { ".": entry } },
      // main with or without the leading ./ (exports targets must start with ./ for Node)
      { main: entry.replace(/^\.\//, ""), exports: { ".": entry } },
    ]) {
      expect(validatePluginPackageJsonFor(extPkg(over), ext, HOST)).toEqual([]);
    }
  });

  it("rejects main / exports pointing anywhere else", () => {
    for (const over of [
      { main: "./dist/other.mjs" },
      { exports: "./src/index.ts" },
      { exports: { ".": "./dist/index.mjs", "./x": "./x.mjs" } },
      { exports: { ".": { import: "./dist/index.mjs" } } },
      { exports: "dist/index.mjs" },
    ]) {
      expect(validatePluginPackageJsonFor(extPkg(over), ext, HOST).join("\n")).toMatch(
        /package\.json (main|exports) must be absent or name the extension entry/,
      );
    }
  });

  it("rejects main / exports on a declarative plugin (nothing to load)", () => {
    for (const over of [{ main: "./index.js" }, { exports: { ".": "./index.js" } }]) {
      expect(validatePluginPackageJsonFor(declPkg(over), decl, HOST).join("\n")).toMatch(
        /package\.json (main|exports) is not allowed in a plugin without an extension/,
      );
    }
  });

  it("rejects an extension sdk range that differs from the peer range", () => {
    const errs = validatePluginPackageJsonFor(
      extPkg({ peerDependencies: { "@capybara-hq/plugin-sdk": "^0.2.0" } }),
      ext,
      HOST,
    );
    expect(errs.join("\n")).toMatch(
      /peerDependencies "@capybara-hq\/plugin-sdk" "\^0\.2\.0" must equal extension\.manifest\.sdk "\^0\.1\.0-rc\.0"/,
    );
  });

  it("requires the sdk peer for a plugin with an extension, and a host that satisfies it", () => {
    expect(
      validatePluginPackageJsonFor(extPkg({ peerDependencies: {} }), ext, HOST).join("\n"),
    ).toMatch(/is required and must equal extension\.manifest\.sdk/);
    expect(validatePluginPackageJsonFor(extPkg(), ext, "0.2.0").join("\n")).toMatch(
      /not satisfied by the host SDK version 0\.2\.0/,
    );
  });

  it("keeps the common package.json rules", () => {
    const errs = validatePluginPackageJsonFor(
      declPkg({
        name: "Not A Name",
        scripts: { postinstall: "x" },
        gypfile: true,
        dependencies: { lodash: "^4" },
      }),
      decl,
      HOST,
    );
    expect(errs).toEqual([
      "package.json name must be a valid npm package name",
      "package.json scripts.postinstall is not allowed: plugin packages never run scripts",
      "package.json gypfile is not allowed: native addons are not supported",
      "package.json dependencies is not allowed: bundle third-party dependencies into the entry",
    ]);
    expect(
      validatePluginPackageJsonFor(
        extPkg({ peerDependencies: { "@capybara-hq/plugin-sdk": "^0.1.0-rc.0", lodash: "^4" } }),
        ext,
        HOST,
      ).join("\n"),
    ).toMatch(/peerDependencies "lodash" is not provided by the host/);
    expect(
      validatePluginPackageJsonFor(extPkg(), ext, HOST, { hostZodVersion: "3.25.0" }).join("\n"),
    ).toMatch(/zod "\^4\.0\.0" is not satisfied by the host zod 3\.25\.0/);
  });
});

describe("plugin.json setupGuides", () => {
  const channel = { id: "slack-app", place: "channel-connection" };
  const connector = { id: "slack-connector", place: "connector-template", templates: ["slack"] };
  const slack = (guides: unknown[], over: Record<string, unknown> = {}) =>
    withExtension(
      {
        name: "slack",
        connectorTemplates: [{ path: "./connectors/slack.json" }],
        setupGuides: guides,
        ...over,
      },
      { name: "slack", provides: ["channel@1"] },
    );

  it("setupGuides v2 shape", () => {
    const r = parsePluginManifest(slack([channel, connector]));
    expect("errors" in r ? r.errors : []).toEqual([]);
    expect(!("errors" in r) && r.setupGuides).toEqual([channel, connector]);
    // a source plugin.json may omit connectorTemplates (scanned at pack time)
    expect(errorsOf(slack([connector], { connectorTemplates: undefined }))).toEqual([]);
    // v1 fields are gone
    expect(errorsOf(slack([{ ...channel, title: { en: "x" } }])).join()).toMatch(/title/);
    expect(errorsOf(slack([{ ...channel, steps: [] }])).join()).toMatch(/steps/);
    expect(errorsOf(slack([{ ...channel, id: "Bad" }])).join()).toMatch(/id must match/);
    expect(errorsOf(slack([{ ...channel, place: "dashboard" }])).join()).toMatch(/place/);
    expect(errorsOf(slack([channel, { ...connector, id: "slack-app" }])).join()).toMatch(
      /duplicate setup guide id/,
    );
    const many = Array.from({ length: 9 }, (_, i) => ({
      id: `g${i}`,
      place: "connector-template",
      templates: ["slack"],
    }));
    expect(errorsOf(slack(many)).length).toBeGreaterThan(0);
  });

  it("templates must name the plugin's connector templates", () => {
    expect(errorsOf(slack([{ ...connector, templates: undefined }])).join()).toMatch(
      /templates is required/,
    );
    expect(errorsOf(slack([{ ...connector, templates: [] }])).length).toBeGreaterThan(0);
    expect(errorsOf(slack([{ ...channel, templates: ["slack"] }])).join()).toMatch(
      /only for connector-template/,
    );
    expect(errorsOf(slack([{ ...connector, templates: ["slack", "teams"] }])).join()).toMatch(
      /template teams is not one of the plugin's connector templates/,
    );
    expect(errorsOf(slack([connector, { ...connector, id: "other" }])).join()).toMatch(
      /one setup guide per connector template/,
    );
    expect(errorsOf(slack([{ ...connector, templates: ["slack", "slack"] }])).join()).toMatch(
      /one setup guide per connector template \(slack is named twice\)/,
    );
  });

  it("one guide covers several templates", () => {
    const templates = Array.from({ length: 12 }, (_, i) => `t${i}`);
    const r = parsePluginManifest(
      slack([channel, { id: "google", place: "connector-template", templates }], {
        connectorTemplates: templates.map((t) => ({ path: `./connectors/${t}.json` })),
      }),
    );
    expect("errors" in r ? r.errors : []).toEqual([]);
  });

  it("one channel guide per plugin", () => {
    expect(errorsOf(slack([channel, { ...channel, id: "second" }])).join()).toMatch(
      /at most one channel-connection guide/,
    );
    expect(
      errorsOf(
        withExtension({ name: "slack", setupGuides: [channel] }, { name: "slack", provides: [] }),
      ).join(),
    ).toMatch(/needs the plugin's extension to provide channel@1/);
  });
});

describe("plugin.json setupGuides capability", () => {
  const signIn = { id: "slack-sign-in", place: "extension-deployment" };
  const slack = (guides: unknown[], provides = ["channel@1", "identity-source@1"]) =>
    withExtension({ name: "slack", setupGuides: guides }, { name: "slack", provides });

  it("names a point the extension provides", () => {
    const g = { ...signIn, capability: "identity-source@1" };
    const r = parsePluginManifest(slack([g]));
    expect("errors" in r ? r.errors : []).toEqual([]);
    expect(!("errors" in r) && r.setupGuides).toEqual([g]);
  });

  it("manifest rejects a guide capability not provided", () => {
    expect(errorsOf(slack([{ ...signIn, capability: "directory@1" }])).join()).toMatch(
      /setupGuides\[0\]\.capability "directory@1" is not a point this extension provides/,
    );
  });

  it("leaves the capability check to the packed manifest when there is no extension", () => {
    // A source plugin.json never carries the extension: pack checks the manifest it writes.
    expect(
      errorsOf(skillsOnly({ setupGuides: [{ ...signIn, capability: "directory@1" }] })),
    ).toEqual([]);
  });

  it("is a point id, only on extension-deployment guides", () => {
    expect(errorsOf(slack([{ ...signIn, capability: "Bad" }])).length).toBeGreaterThan(0);
    expect(
      errorsOf(
        slack([{ id: "slack-app", place: "channel-connection", capability: "channel@1" }]),
      ).join(),
    ).toMatch(/capability is only for extension-deployment guides/);
  });
});

describe("JSON Schema (ajv) agrees with zod", () => {
  const ajvFor = (file: string) => {
    const schema = JSON.parse(readFileSync(new URL(`../schemas/${file}`, import.meta.url), "utf8"));
    const ajv = new Ajv2020({ allErrors: true, strict: false });
    addFormats.default(ajv);
    return ajv.compile(schema);
  };

  const plugin = ajvFor("plugin.v1.schema.json");
  const pluginFixtures: [string, unknown][] = [
    ["skills only", skillsOnly()],
    ["with extension", withExtension()],
    ["$schema", skillsOnly({ $schema: "./x.json" })],
    ["unknown key", skillsOnly({ extra: 1 })],
    ["skill pinned flag", skillsOnly({ skills: [{ path: "./skills/x", pinned: true }] })],
    [
      "extension unknown key",
      withExtension({ extension: { entry: "./dist/index.mjs", manifest: staticManifest(), x: 1 } }),
    ],
    [
      "legacy config.org (packed before core#720)",
      withExtension(
        {},
        {
          config: { deployment: [], org: [] } as StaticExtensionManifest["config"],
        },
      ),
    ],
    [
      "legacy configSchemas.org (packed before core#720)",
      withExtension({
        extension: {
          entry: "./dist/index.mjs",
          manifest: staticManifest(),
          configSchemas: { deployment: { type: "object" }, org: { type: "object" } },
        },
      }),
    ],
    [
      "unknown configSchemas key",
      withExtension({
        extension: {
          entry: "./dist/index.mjs",
          manifest: staticManifest(),
          configSchemas: { extra: { type: "object" } },
        },
      }),
    ],
    [
      "unknown config key",
      withExtension(
        {},
        {
          config: { deployment: [], extra: [] } as unknown as StaticExtensionManifest["config"],
        },
      ),
    ],
    ["bad name", skillsOnly({ name: "Bad" })],
    ["bad version", skillsOnly({ version: "1" })],
    ["agents without a path", skillsOnly({ agents: [{}] })],
    ["agents", skillsOnly({ agents: [{ path: "./agents/a.md" }] })],
    ["agent path not .md", skillsOnly({ agents: [{ path: "./agents/a.json" }] })],
    ["themes", skillsOnly({ themes: [{ path: "./themes/a.json" }] })],
    ["theme without a path", skillsOnly({ themes: [{}] })],
    ["homepage http", skillsOnly({ homepage: "http://x.example.com" })],
    ["missing publisher", { ...skillsOnly(), publisher: undefined }],
    ["localized description", skillsOnly({ description: { en: "Skills", zh: "技能" } })],
    ["description without en", skillsOnly({ description: { zh: "技能" } })],
    ["description unknown language", skillsOnly({ description: { en: "x", fr: "y" } })],
    [
      "setup guide",
      skillsOnly({ setupGuides: [{ id: "a", place: "connector-template", templates: ["t"] }] }),
    ],
    [
      "setup guide v1 title",
      skillsOnly({ setupGuides: [{ id: "a", place: "channel-connection", title: { en: "x" } }] }),
    ],
    ["setup guide unknown place", skillsOnly({ setupGuides: [{ id: "a", place: "x" }] })],
  ];
  for (const [label, json] of pluginFixtures) {
    it(`plugin.v1: ${label}`, () => {
      const clean = JSON.parse(JSON.stringify(json));
      expect(plugin(clean), JSON.stringify(plugin.errors)).toBe(
        PluginManifestSchema.safeParse(clean).success,
      );
    });
  }

  it("plugin.v1: cross-field rules are only zod's (JSON Schema lets them through)", () => {
    for (const json of [
      withExtension({}, { name: "other" }),
      skillsOnly({ dependencies: [{ name: "writing-kit", version: "^1.0.0" }] }),
      skillsOnly({ skills: [{ path: "./skills/a" }, { path: "./skills/a/b" }] }),
    ]) {
      expect(plugin(json)).toBe(true);
      expect(PluginManifestSchema.safeParse(json).success).toBe(false);
    }
  });

  const template = ajvFor("connector-template.v1.schema.json");
  it("connector-template.v1 agrees", () => {
    const ok = {
      displayName: { zh: "a", en: "a" },
      template: { plugin: "connector-mcp", connector: "mcp", endpoint: {}, auth: { type: "none" } },
    };
    for (const json of [
      ok,
      { ...ok, extra: 1 },
      { ...ok, displayName: { zh: "a" } },
      { ...ok, defaultEnabled: false },
      { ...ok, defaultEnabled: "no" },
    ]) {
      expect(template(json)).toBe(ConnectorTemplateFileSchema.safeParse(json).success);
    }
  });
});

describe("extension route access at import", () => {
  const BAD =
    "permissions.http entries need method GET/POST/PUT/DELETE, a path starting with /, and access public/embed/member/admin";
  it("refuses a route without access", () => {
    const old = withExtension(
      {},
      // the pre-access format, as an old packed plugin carries it
      { permissions: { http: [{ method: "GET", path: "/x", public: true }] } as never },
    );
    expect(errorsOf(old).join("\n")).toContain(BAD);
  });
  it("accepts a route with access", () => {
    const ok = withExtension(
      {},
      { permissions: { http: [{ method: "GET", path: "/x", access: "public" }] } },
    );
    expect(errorsOf(ok)).toEqual([]);
  });
});

describe("client section and suggestedAppearance", () => {
  const sri = `sha384-${"A".repeat(64)}`;
  const ENTRY = "./dist/client/client.mjs";
  const clientSection = {
    entry: ENTRY,
    realm: "inPage",
    integrity: { [ENTRY]: sri },
    apiVersion: 1,
  };
  const comp = (slot: string, id = "brand") => ({
    id,
    title: { zh: "品牌", en: "Brand" },
    slot,
    kind: "component" as const,
  });
  const withClient = (
    over: Record<string, unknown> = {},
    ext: Partial<StaticExtensionManifest> = {},
    section: Record<string, unknown> | null = clientSection,
  ) => {
    const base = withExtension(over, {
      permissions: { client: true, ui: { components: ["brand"] } },
      ui: [comp("shell.brand")],
      ...ext,
    });
    if (section !== null) (base.extension as Record<string, unknown>).client = section;
    return base;
  };

  it("accepts a standalone stylesheet with no extension and rejects a standalone entry", () => {
    const style = "./dist/client/styles/accent.css";
    const css = { styles: [style], integrity: { [style]: sri }, apiVersion: 1 };
    const { extension: _, ...base } = withClient();
    expect(parsePluginManifest({ ...base, client: css })).toMatchObject({ client: css });
    expect(errorsOf({ ...base, client: clientSection })).toEqual(
      expect.arrayContaining([expect.stringMatching(/standalone/i)]),
    );
  });

  it("requires a realm with a browser entry and validates declared realms", () => {
    expect(errorsOf(withClient({}, {}, { ...clientSection, realm: undefined }))).toEqual([
      "extension.client: client.realm is required with a browser entry",
    ]);
    expect(errorsOf(withClient({}, {}, { ...clientSection, realm: "inPage" }))).toEqual([]);
    expect(errorsOf(withClient({}, {}, { ...clientSection, realm: "isolated" }))).toEqual([]);
    expect(errorsOf(withClient({}, {}, { ...clientSection, realm: "unknown" }))).not.toEqual([]);
  });

  it("client needs permissions.client and the reverse", () => {
    expect(errorsOf(withClient())).toEqual([]);
    expect(errorsOf(withExtension({ extension: undefined }))).not.toContain("x");
    const noPerm = withExtension();
    (noPerm.extension as Record<string, unknown>).client = clientSection;
    expect(errorsOf(noPerm)).toContain(
      "extension.client: extension.client needs permissions.client: true",
    );
    // the reverse says what is missing, at the permission's path
    expect(
      errorsOf(withClient({}, { ui: undefined, permissions: { client: true } }, null)),
    ).toContain(
      "extension.manifest.permissions.client: permissions.client is true but extension.client is missing (pack the plugin with its client code, or drop permissions.client)",
    );
  });

  it("a bad client section is reported", () => {
    const bad = withClient({}, {}, { ...clientSection, integrity: {} });
    expect(errorsOf(bad).some((e) => e.includes("client.integrity: missing entry"))).toBe(true);
  });

  it("suggestedAppearance needs theme or replacements", () => {
    expect(errorsOf(withClient({ suggestedAppearance: {} }))).toContain(
      "suggestedAppearance: suggestedAppearance needs theme or replacements",
    );
  });

  it("a replacement in a list slot is refused", () => {
    const m = withClient(
      { suggestedAppearance: { replacements: { "shell.overlay": "brand" } } },
      { ui: [comp("shell.overlay")] },
    );
    expect(errorsOf(m).join("\n")).toContain("shell.overlay is not a replaceable slot");
  });

  it("a replacement naming a view is refused", () => {
    const m = withClient(
      { suggestedAppearance: { replacements: { "shell.brand": "brand" } } },
      {
        permissions: { client: true, ui: { views: ["brand"] } },
        ui: [
          {
            id: "brand",
            title: { zh: "品牌", en: "Brand" },
            slot: "org.page",
            kind: "view" as const,
          },
        ],
      },
    );
    expect(errorsOf(m).join("\n")).toContain(
      "shell.brand names brand, which is not a component contribution in that slot",
    );
  });

  it("two refs to one slot are refused", () => {
    const m = withClient({
      suggestedAppearance: { replacements: { "shell.brand": "brand", "shell.brand@1": "brand" } },
    });
    expect(errorsOf(m).join("\n")).toContain(
      "suggestedAppearance.replacements: shell.brand@1 names the slot shell.brand again; give each slot once",
    );
    // unknown slots are compared by id too
    const u = withClient({
      suggestedAppearance: { replacements: { "future.slot": "brand", "future.slot@2": "brand" } },
    });
    expect(errorsOf(u).join("\n")).toContain("future.slot@2 names the slot future.slot again");
  });

  it("a replacement in an unknown slot is accepted", () => {
    const m = withClient({ suggestedAppearance: { replacements: { "future.slot": "brand" } } });
    expect(errorsOf(m)).toEqual([]);
  });

  it("a valid replacement and theme parse; replacements need an extension", () => {
    expect(
      errorsOf(withClient({ suggestedAppearance: { replacements: { "shell.brand": "brand" } } })),
    ).toEqual([]);
    expect(
      errorsOf(
        skillsOnly({ suggestedAppearance: { replacements: { "shell.brand": "brand" } } }),
      ).join("\n"),
    ).toContain("needs an extension");
  });

  it("nine replacements are refused", () => {
    const replacements = Object.fromEntries(
      Array.from({ length: 9 }, (_, i) => [`future.slot${i}`, "brand"]),
    );
    expect(errorsOf(withClient({ suggestedAppearance: { replacements } })).join("\n")).toContain(
      "9 entries",
    );
  });

  it("a listed theme the plugin does not carry is refused", () => {
    const m = skillsOnly({
      themes: [{ path: "./themes/neon.json" }],
      suggestedAppearance: { theme: "other" },
    });
    expect(errorsOf(m).join("\n")).toContain("suggestedAppearance.theme names other");
  });

  it("appearanceIssues refuses a theme the plugin does not carry", () => {
    const m = parsePluginManifest(
      skillsOnly({ suggestedAppearance: { theme: "neon" } }),
    ) as PluginManifest;
    expect(appearanceIssues(m, ["neon"])).toEqual([]);
    expect(appearanceIssues(m, ["other"])).toEqual([
      "suggestedAppearance.theme names neon, which is not a theme of the plugin",
    ]);
  });
});

it("refuses reviewed push credentials unless the deployment field is a platform-only secret", () => {
  const make = (secret: boolean, platformOnly: boolean, schemaSecret = secret) =>
    withExtension({
      extension: {
        entry: "./dist/index.mjs",
        configSchemas: {
          deployment: {
            type: "object",
            properties: {
              apiKey: {
                type: "string",
                ...(platformOnly && { "x-platform-only": true }),
                ...(schemaSecret && { "x-secret": true }),
              },
            },
          },
        },
        manifest: staticManifest({
          provides: ["push-provider@1"],
          config: { deployment: [{ path: "apiKey", secret, hot: false }] },
          permissions: {
            pushDelivery: [
              {
                id: "send",
                origin: "https://push.example.com",
                method: "POST",
                path: `/send/${PUSH_TOKEN_PLACEHOLDER}`,
                token: { kind: "path-segment" },
                credential: { scheme: "bearer", field: "apiKey" },
                purpose: { en: "Deliver a push", zh: "投递推送" },
              },
            ],
          },
        }),
      },
    });
  expect(errorsOf(make(true, true))).toEqual([]);
  for (const invalid of [make(true, false), make(false, true), make(true, true, false)]) {
    expect(errorsOf(invalid)).toEqual(
      expect.arrayContaining([expect.stringContaining("platform-only deployment fields")]),
    );
  }
});

describe("packaged channel credentials", () => {
  const manifest = staticManifest({
    provides: ["channel@1"],
    permissions: {
      channelCredentials: [
        {
          scheme: "telegram-bot",
          operation: "channel.connect",
          purpose: { en: "Poll for updates.", zh: "轮询消息。" },
        },
      ],
    },
    config: { deployment: [{ path: "apiUrl", secret: false, hot: false }] },
  });
  const packed = (secret: boolean, platform: boolean) =>
    withExtension({
      extension: {
        entry: "./dist/index.mjs",
        manifest,
        configSchemas: {
          deployment: {
            type: "object",
            properties: {
              apiUrl: { type: "string", ...(platform && { "x-platform-only": true }) },
            },
          },
          channel: {
            type: "object",
            properties: { botToken: { type: "string", "x-secret": secret } },
          },
        },
      },
    });

  it("requires a marked connection secret and a platform controlled API root", () => {
    expect(errorsOf(packed(true, true))).toEqual([]);
    expect(errorsOf(packed(false, true)).join()).toContain("botToken");
    expect(errorsOf(packed(true, false)).join()).toContain("platform-only apiUrl");
    expect(errorsOf(withExtension({}, manifest)).join()).toContain("botToken");
  });

  it("refuses a channel schema on an unrelated point", () => {
    expect(
      errorsOf(
        withExtension({
          extension: {
            entry: "./dist/index.mjs",
            manifest: staticManifest(),
            configSchemas: { channel: { type: "object" } },
          },
        }),
      ).join(),
    ).toContain("requires channel@1");
  });
});

describe("platform credential placement", () => {
  const item = {
    id: "login-app",
    operation: "directory.listMembers",
    scheme: "credential-exchange",
    destination: { kind: "config-url", field: "apiUrl" },
    pathPrefix: "/open-apis/tenant/v2/tenant/query",
    method: "GET",
    placement: { kind: "bearer" },
    purpose: { en: "Check tenant", zh: "核对租户" },
    exchange: {
      destination: { kind: "config-url", field: "apiUrl" },
      path: "/open-apis/auth/v3/tenant_access_token/internal",
      fields: [
        { name: "app_id", configField: "appId" },
        { name: "app_secret", configField: "appSecret" },
      ],
      tokenPath: ["tenant_access_token"],
      expiresInPath: ["expire"],
    },
  } satisfies CredentialPlacementDeclaration;
  it("binds the platform exception to a distinct permission key", () => {
    expect(credentialPlacementKey(item)).not.toBe(
      credentialPlacementKey({ ...item, platformCredential: true }),
    );
  });

  function packed(changes: object = {}, override: string[] = []) {
    const names = ["apiUrl", "appId", "appSecret"];
    return withExtension({
      extension: {
        entry: "./dist/index.mjs",
        manifest: staticManifest({
          provides: ["directory@1"],
          permissions: { credentialPlacements: [{ ...item, ...changes }] } as never,
          config: {
            deployment: names.map((path) => ({ path, secret: path === "appSecret", hot: false })),
          },
        }),
        configSchemas: {
          deployment: {
            type: "object",
            properties: Object.fromEntries(
              names.map((name) => [
                name,
                {
                  type: "string",
                  "x-secret": name === "appSecret",
                  ...(!override.includes(name) && { "x-platform-only": true }),
                },
              ]),
            ),
          },
        },
      },
    });
  }
  function nested(root: object, group: object, leaf: object, marked = false) {
    const { exchange: _exchange, ...base } = item;
    const policy = {
      ...base,
      scheme: "bearer",
      field: "directory.botToken",
      ...(marked
        ? { platformCredential: true }
        : { destination: { kind: "origin", origin: "https://vendor.example" } }),
    };

    return withExtension({
      extension: {
        entry: "./dist/index.mjs",
        manifest: staticManifest({
          provides: ["directory@1"],
          permissions: { credentialPlacements: [policy] } as never,
          config: {
            deployment: [
              { path: "directory.botToken", secret: true, hot: false },
              { path: "apiUrl", secret: false, hot: false },
            ],
          },
        }),
        configSchemas: {
          deployment: {
            type: "object",
            ...root,
            properties: {
              apiUrl: { type: "string", "x-platform-only": true },
              directory: {
                type: "object",
                ...group,
                properties: { botToken: { type: "string", "x-secret": true, ...leaf } },
              },
            },
          },
        },
      },
    });
  }
  it("rejects inconsistent ownership in directly parsed fixed-origin manifests", () => {
    for (const value of [false, "true", null]) {
      const mark = { "x-platform-only": value };
      expect(parsePluginManifest(nested(mark, {}, {}))).toHaveProperty("errors");
      expect(parsePluginManifest(nested({}, mark, {}))).toHaveProperty("errors");
    }
    const mark = { "x-platform-only": true };
    expect(parsePluginManifest(nested({}, {}, mark))).toHaveProperty("errors");
    expect(parsePluginManifest(nested({}, mark, mark, true))).toHaveProperty("errors");
    expect(parsePluginManifest(nested({}, { anyOf: [mark] }, {}))).toHaveProperty("errors");
    expect(
      parsePluginManifest(nested({ $defs: { hidden: mark } }, { $ref: "#/$defs/hidden" }, {})),
    ).toHaveProperty("errors");
  });
  it("inherits nested credential ownership from the root or top-level property", () => {
    const mark = { "x-platform-only": true };
    expect(parsePluginManifest(nested({}, {}, {}))).not.toHaveProperty("errors");
    expect(parsePluginManifest(nested({}, {}, {}, true))).toHaveProperty("errors");
    for (const [root, group] of [
      [mark, {}],
      [{}, mark],
    ] as const) {
      expect(parsePluginManifest(nested(root, group, {}))).not.toHaveProperty("errors");
      expect(parsePluginManifest(nested(root, group, {}, true))).not.toHaveProperty("errors");
    }
  });
  it("reads the unmarked Lark login-app without granting isolated access", () => {
    const old = packed();
    expect(parsePluginManifest(old)).toEqual(old);
    expect(errorsOf(packed({}, ["appSecret"]))).toEqual([]);
  });
  it("checks ownership for an explicit platform grant", () => {
    expect(errorsOf(packed({}, ["appId", "appSecret"]))).toEqual([]);
    expect(errorsOf(packed({ platformCredential: true }))).toEqual([]);
    for (const name of ["appId", "appSecret", "apiUrl"])
      expect(errorsOf(packed({ platformCredential: true }, [name]))).not.toEqual([]);
  });
  it("rejects broad paths, fixed origins, mismatched exchanges and model operations", () => {
    for (const change of [
      ...["/", "/tenant/", "/a//b", "/../a", "/tenant?x", "/a%2Fb"].map((pathPrefix) => ({
        pathPrefix,
      })),
      { destination: { kind: "origin", origin: "https://vendor.example" } },
      { exchange: { ...item.exchange, destination: { kind: "config-url", field: "appId" } } },
      { exchange: { ...item.exchange, path: "/" } },
      { platformCredential: false },
    ])
      expect(errorsOf(packed({ platformCredential: true, ...change }))).not.toEqual([]);
    const bearer = {
      id: "model",
      operation: "model-provider.embed",
      scheme: "bearer",
      field: "appSecret",
      method: "POST",
      pathPrefix: "/embed",
      destination: item.destination,
      placement: item.placement,
      purpose: item.purpose,
    };
    expect(
      validatePermissions("test", { credentialPlacements: [bearer] }, ["model-provider@2"]),
    ).toEqual([]);
    expect(
      validatePermissions(
        "test",
        { credentialPlacements: [{ ...bearer, platformCredential: true }] },
        ["model-provider@2"],
      ),
    ).not.toEqual([]);
  });
});
