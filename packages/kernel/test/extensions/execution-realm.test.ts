import {
  defineExtension,
  ISOLATED_CLIENT_REALM_AVAILABLE,
  ISOLATED_EXTENSION_POINTS,
  ISOLATED_SINCE,
  ISOLATED_SURFACE_SINCE,
  PERMISSION_CATALOG_VERSION,
  PERMISSION_FAMILIES,
  PERMISSION_REALM_FIT,
  type PluginExtensionSection,
  PROVIDER_CONTRACTS,
  permissionCatalogMatches,
  type StaticConfigField,
  staticManifestOf,
} from "@capybara-hq/plugin-sdk";
import { describe, expect, it } from "vitest";
import {
  CONFIG_SCHEMA_UNSUPPORTED_KEY,
  describeExecution,
  executionDecision,
  fullAccessKeys,
  HOST_NO_ISOLATION_KEY,
  SECRET_UNBROKERED_KEY_PREFIX,
  surfacePrefix,
} from "../../src/extensions/execution-realm.js";
import {
  assertIsolatedSection,
  deploymentConfigIsolatable,
  secretMarkMismatches,
  unbrokeredSecretFields,
} from "../../src/extensions/isolated/admission.js";
import { permissionSetOfSection } from "../../src/extensions/package.js";
import { permissionKeys } from "../../src/extensions/permission-set.js";
import { unmarkedProviders } from "../helpers/unmarked-provider.js";

unmarkedProviders();

/**
 * The execution decision table of the extension permission model spec ("Purpose and boundary"),
 * one case per row, plus the catalog's realm fit (plan task 1.2e).
 */

const ISOLATED_KEYS = ["permissions.kv", "permissions.network:api.example.com", "table:todos"];

describe("executionDecision: spec rows", () => {
  it("declarative assets only: no extension process", () => {
    expect(executionDecision({ keys: [], server: false, host: "available" })).toEqual({
      kind: "declarative",
      server: { mode: "none" },
      browser: { mode: "none" },
      device: { mode: "none" },
      fullAccess: {},
      unknownKeys: [],
      confirmable: true,
    });
  });

  it("every server declaration isolatable and the supervisor available: isolated", () => {
    const d = executionDecision({ keys: ISOLATED_KEYS, server: true, host: "available" });
    expect(d).toMatchObject({ kind: "code", server: { mode: "isolated" }, fullAccess: {} });
    expect(fullAccessKeys(d)).toEqual([]);
  });

  it("isolates object storage from catalog 15 (P5.2)", () => {
    expect(ISOLATED_SINCE["object-store@1"]).toBe(15);
    expect(ISOLATED_EXTENSION_POINTS).toContain("object-store@1");
    expect(
      executionDecision({ keys: ["provides:object-store@1"], server: true, host: "available" })
        .server.mode,
    ).toBe("isolated");
  });

  it("an isolated point (trigger-source@1) stays isolated", () => {
    expect(ISOLATED_EXTENSION_POINTS).toContain("trigger-source@1");
    const d = executionDecision({
      keys: ["provides:trigger-source@1", "requires:trigger-source@1"],
      server: true,
      host: "available",
    });
    expect(d.server).toEqual({ mode: "isolated" });
  });

  it("host configured without isolation: server full access forced by host.no-isolation", () => {
    const d = executionDecision({ keys: ISOLATED_KEYS, server: true, host: "not_configured" });
    expect(d.server).toEqual({ mode: "full-access", forcingKeys: [HOST_NO_ISOLATION_KEY] });
    expect(d.fullAccess).toEqual({ server: [HOST_NO_ISOLATION_KEY] });
    expect(fullAccessKeys(d)).toEqual(["execution.full-access:server"]);
  });

  it("supervisor configured but failing: isolation unavailable, never an in-process fallback", () => {
    const d = executionDecision({ keys: ISOLATED_KEYS, server: true, host: "failing" });
    expect(d.server).toEqual({ mode: "unavailable", reason: "isolation_unavailable" });
    expect(d.fullAccess).toEqual({});
  });

  it("isolates channels from catalog 20", () => {
    expect(ISOLATED_SINCE["channel@1"]).toBe(20);
    expect(
      executionDecision({
        keys: ["provides:channel@1", "requires:channel@1"],
        server: true,
        host: "available",
      }).server,
    ).toEqual({ mode: "isolated" });
  });

  it("isolates model providers from catalog 18", () => {
    expect(ISOLATED_SINCE["model-provider@2"]).toBe(18);
    expect(
      executionDecision({ keys: ["provides:model-provider@2"], server: true, host: "available" })
        .server,
    ).toEqual({ mode: "isolated" });
  });

  it("declarations without an isolated contract force server full access, each a forcing key", () => {
    const d = executionDecision({
      keys: [
        ...ISOLATED_KEYS,
        "provides:model-provider@999",
        "requires:model-provider@998",
        "permissions.secrets",
        "permissions.http.member:GET /x",
        "permissions.fullaccess.rawegress",
      ],
      server: true,
      host: "available",
    });
    expect(d.server).toEqual({
      mode: "full-access",
      forcingKeys: [
        "execution.provider.unsupported:model-provider@999",
        "permissions.fullaccess.rawegress",
        "requires:model-provider@998",
      ],
    });
  });

  it("places a counter with no other forcing permissions isolated (2.5c)", () => {
    expect(
      executionDecision({
        keys: ["provides:counter@1"],
        server: true,
        host: "available",
      }).server,
    ).toEqual({ mode: "isolated" });
    // a point still outside the catalog keeps its provider forcing key
    expect(
      executionDecision({
        keys: ["provides:model-provider@999"],
        server: true,
        host: "available",
      }).server,
    ).toEqual({
      mode: "full-access",
      forcingKeys: ["execution.provider.unsupported:model-provider@999"],
    });
  });

  it("an unsupported contract runs in process even while the supervisor is failing", () => {
    const d = executionDecision({
      keys: ["provides:model-provider@999"],
      server: true,
      host: "failing",
    });
    expect(d.server.mode).toBe("full-access");
  });

  it("an unsupported contract on a host without isolation also lists host.no-isolation", () => {
    const d = executionDecision({
      keys: ["provides:model-provider@999"],
      server: true,
      host: "not_configured",
    });
    expect(d.server).toEqual({
      mode: "full-access",
      forcingKeys: ["execution.provider.unsupported:model-provider@999", HOST_NO_ISOLATION_KEY],
    });
  });

  it("a client needs browser full access until the kernel provides the isolated client realm", () => {
    expect(ISOLATED_CLIENT_REALM_AVAILABLE).toBe(false);
    const keys = [...ISOLATED_KEYS, "permissions.client", "ui.component:hud"];
    for (const client of [{ realm: "isolated" as const }, { realm: "inPage" as const }, {}]) {
      expect(executionDecision({ keys, server: true, client, host: "available" }).browser).toEqual({
        mode: "full-access",
        forcingKeys: ["permissions.client", "ui.component:hud"],
      });
    }
    // a client entry with no client declaration is still in the page
    expect(
      executionDecision({ keys: [], server: false, client: {}, host: "available" }),
    ).toMatchObject({
      kind: "code",
      server: { mode: "none" },
      browser: { mode: "full-access", forcingKeys: ["permissions.client"] },
    });
  });

  it("a config schema outside the isolated subset forces server full access through the kernel key", () => {
    const keys = ["config.deployment:apiKey", "permissions.kv"];
    expect(executionDecision({ keys, server: true, host: "available" }).server).toEqual({
      mode: "isolated",
    });
    expect(
      executionDecision({ keys, server: true, host: "available", configSchemaIsolatable: false })
        .server,
    ).toEqual({ mode: "full-access", forcingKeys: [CONFIG_SCHEMA_UNSUPPORTED_KEY] });
  });

  it("a config schema outside the subset with no declared field still forces full access", () => {
    const d = executionDecision({
      keys: ["permissions.kv"],
      server: true,
      host: "available",
      configSchemaIsolatable: false,
    });
    expect(d.server).toEqual({
      mode: "full-access",
      forcingKeys: [CONFIG_SCHEMA_UNSUPPORTED_KEY],
    });
    // the kernel key is its own full-access family, never a declared field's
    const [match] = permissionCatalogMatches(CONFIG_SCHEMA_UNSUPPORTED_KEY);
    expect(match).toMatchObject({ family: "execution.config.unsupported", risk: "fullAccess" });
  });

  it.each([
    ["permissions.deviceaccess.loopbackports", "server"],
    ["permissions.deviceaccess.siteaccess", "server"],
    ["permissions.deviceaccess:proxy", "server"],
  ] as const)("%s alone forces the %s realm", (key, realm) => {
    const d = executionDecision({ keys: [key], server: true, host: "available" });
    expect(d.fullAccess).toEqual({ [realm]: [key] });
  });

  it("a service outside the device sandbox forces device full access, and the server it registers in", () => {
    const host = "permissions.deviceaccess.host:proxy";
    const d = executionDecision({
      keys: [...ISOLATED_KEYS, host],
      server: true,
      host: "available",
    });
    expect(d.device).toEqual({ mode: "full-access", forcingKeys: [host] });
    // the isolated runtime has no ctx.deviceAccess: a server nothing else forces would run where
    // it could never serve the host service, so the host-service key forces it too
    expect(d.server).toEqual({ mode: "full-access", forcingKeys: [host] });
    expect(fullAccessKeys(d)).toEqual([
      "execution.full-access:device",
      "execution.full-access:server",
    ]);
    // a server another key already forces keeps its own forcing keys (no new review)
    const forced = executionDecision({
      keys: ["permissions.http:GET /x", host],
      server: true,
      host: "available",
    });
    expect(forced.server).toEqual({
      mode: "full-access",
      forcingKeys: ["permissions.http:GET /x"],
    });
  });

  it("an unknown key is reported and fails closed into server full access", () => {
    const d = executionDecision({
      keys: ["permissions.unknownthing"],
      server: true,
      host: "available",
    });
    expect(d.unknownKeys).toEqual(["permissions.unknownthing"]);
    expect(d.server).toEqual({ mode: "full-access", forcingKeys: ["permissions.unknownthing"] });
    expect(d.confirmable).toBe(false);
  });

  it.each([
    ["declarative-only", { server: false }],
    ["client-only", { server: false, client: {} }],
  ])("an unknown key makes a %s decision unconfirmable", (_name, over) => {
    const d = executionDecision({ keys: ["permissions.unknownthing"], host: "available", ...over });
    expect(d.unknownKeys).toEqual(["permissions.unknownthing"]);
    expect(d.confirmable).toBe(false);
    expect(describeExecution(d)).toContain("unconfirmable: unknown permissions.unknownthing");
  });

  it("describes the decision on one line", () => {
    expect(
      describeExecution(
        executionDecision({
          keys: ["permissions.http:GET /x"],
          server: true,
          host: "available",
        }),
      ),
    ).toBe("server: full access (forced by permissions.http:GET /x)");
    expect(
      describeExecution(executionDecision({ keys: [], server: false, host: "available" })),
    ).toBe("declarative only: no extension process");
  });
});

describe("surfacePrefix", () => {
  it("keeps a key without a colon whole and cuts a qualified key at its first colon", () => {
    expect(surfacePrefix("permissions.deviceaccess.loopbackports")).toBe(
      "permissions.deviceaccess.loopbackports",
    );
    expect(surfacePrefix("permissions.deviceaccess.siteaccess")).toBe(
      "permissions.deviceaccess.siteaccess",
    );
    expect(surfacePrefix("permissions.hooks.policy:tool.before")).toBe("permissions.hooks.policy");
    expect(surfacePrefix("ui.embed:board:x")).toBe("ui.embed");
    expect(surfacePrefix("")).toBe("");
  });
});

describe("PERMISSION_REALM_FIT", () => {
  it("is frozen, as are the isolated points", () => {
    expect(Object.isFrozen(PERMISSION_REALM_FIT)).toBe(true);
    expect(Object.isFrozen(ISOLATED_EXTENSION_POINTS)).toBe(true);
    expect(Object.isFrozen(ISOLATED_SINCE)).toBe(true);
    expect(Object.isFrozen(ISOLATED_SURFACE_SINCE)).toBe(true);
    for (const since of Object.values(ISOLATED_SURFACE_SINCE)) {
      expect(Number.isInteger(since) && since >= 12).toBe(true);
      expect(since).toBeLessThanOrEqual(PERMISSION_CATALOG_VERSION);
    }
  });

  it("dates every isolated point by a catalog version this catalog has reached", () => {
    expect([...ISOLATED_EXTENSION_POINTS].sort()).toEqual(Object.keys(ISOLATED_SINCE).sort());
    for (const [point, since] of Object.entries(ISOLATED_SINCE)) {
      expect(PROVIDER_CONTRACTS[point], point).toBeDefined();
      expect(Number.isInteger(since) && since >= 2, point).toBe(true);
      expect(since, point).toBeLessThanOrEqual(PERMISSION_CATALOG_VERSION);
    }
  });

  it.each(["member", "admin", "public", "embed"])("isolates HTTP access %s", (access) => {
    const keys = [`permissions.http.${access}:GET /ui/board`];
    expect(executionDecision({ keys, server: true, host: "available" }).server).toEqual({
      mode: "isolated",
    });
  });

  it("isolates policy mounts from catalog 14 while unmarked providers stay privileged", () => {
    const keys = ["permissions.hooks:tool.preExecute", "permissions.hooks.policy:tool.preExecute"];
    expect(PERMISSION_REALM_FIT["permissions.hooks.policy"]).toBe("surface");
    expect(ISOLATED_SURFACE_SINCE["permissions.hooks.policy"]).toBe(14);
    expect(executionDecision({ keys, server: true, host: "available" }).server).toEqual({
      mode: "isolated",
    });
    expect(
      executionDecision({
        keys: [...keys, "provides:model-provider@999"],
        server: true,
        host: "available",
      }).server,
    ).toMatchObject({ mode: "full-access" });
  });

  it("says where every catalog family runs", () => {
    for (const family of PERMISSION_FAMILIES)
      expect(PERMISSION_REALM_FIT[family], family).toBeDefined();
    expect(Object.keys(PERMISSION_REALM_FIT).sort()).toEqual([...PERMISSION_FAMILIES].sort());
  });

  it("matches today's isolated admission: trusted-only capabilities never fit isolation", () => {
    for (const family of [
      "permissions.deviceaccess",
      "permissions.fullaccess.rawegress",
    ] as const) {
      expect(PERMISSION_REALM_FIT[family], family).toBe("server");
    }
    expect(PERMISSION_REALM_FIT["permissions.client"]).toBe("browser");
    expect(PERMISSION_REALM_FIT["ui.component"]).toBe("browser");
    expect(PERMISSION_REALM_FIT["permissions.deviceaccess.host"]).toBe("device");
  });
});

describe("parity with today's isolated admission", () => {
  const sectionOf = (
    manifest: Record<string, unknown>,
    extra: Partial<PluginExtensionSection> = {},
  ): PluginExtensionSection =>
    ({
      entry: "./dist/index.mjs",
      manifest: staticManifestOf(
        defineExtension({
          name: "parity",
          version: "1.0.0",
          sdk: "^0.1.0-rc.0",
          provides: [],
          permissions: {},
          setup() {},
          ...manifest,
        } as never),
      ),
      ...extra,
    }) as PluginExtensionSection;
  const admitted = (section: PluginExtensionSection) => {
    try {
      assertIsolatedSection(section);
      return true;
    } catch {
      return false;
    }
  };
  const decided = (section: PluginExtensionSection) =>
    executionDecision({
      keys: permissionKeys(permissionSetOfSection(section, [])),
      server: true,
      host: "available",
      configSchemaIsolatable: deploymentConfigIsolatable(section),
      unbrokeredSecrets: unbrokeredSecretFields(section),
    }).server.mode === "isolated";

  it("admits a channel without a fixture grant", () => {
    const section = sectionOf({ provides: ["channel@1"] });
    expect(decided(section)).toBe(true);
    expect(() => assertIsolatedSection(section)).not.toThrow();
  });

  it.each<[string, Record<string, unknown>]>([
    ["kv", { permissions: { kv: true } }],
    ["storage", { permissions: { storage: true } }],
    ["network", { permissions: { network: ["api.example.com"] } }],
    ["tools", { permissions: { tools: ["search"] } }],
    ["inbox", { permissions: { inbox: true } }],
    ["a trigger source", { provides: ["trigger-source@1"] }],
    ["secrets", { permissions: { secrets: true } }],
    ["an HTTP route", { permissions: { http: [{ method: "GET", path: "/x", access: "member" }] } }],
    [
      "a policy hook",
      { permissions: { hooks: ["tool.preExecute"], policyHooks: ["tool.preExecute"] } },
    ],
    ["device services", { permissions: { deviceAccess: { services: ["s"] } } }],
    ["loopback ports", { permissions: { deviceAccess: { services: ["s"], loopbackPorts: true } } }],
    ["site access", { permissions: { deviceAccess: { services: ["s"], siteAccess: true } } }],
    ["a host service", { permissions: { deviceAccess: { services: ["s"], hostServices: ["s"] } } }],
    [
      "raw egress",
      { permissions: { fullAccess: { rawEgress: { purpose: { zh: "原因", en: "Why" } } } } },
    ],
    ["a model provider", { provides: ["model-provider@2"] }],
    ["a required channel", { requires: ["channel@1"] }],
  ])("%s: the decision agrees with admission", (_name, manifest) => {
    const section = sectionOf(manifest);
    expect(decided(section)).toBe(admitted(section));
  });

  const withConfig = (
    fields: StaticConfigField[],
    schema?: Record<string, unknown>,
  ): PluginExtensionSection => {
    const section = sectionOf(
      { permissions: { kv: true } },
      schema ? ({ configSchemas: { deployment: schema } } as never) : {},
    );
    return { ...section, manifest: { ...section.manifest, config: { deployment: fields } } };
  };

  it.each<[string, PluginExtensionSection]>([
    [
      "a declarative schema with a field",
      withConfig([{ path: "region", secret: false, hot: false }], {
        type: "object",
        properties: { region: { type: "string" } },
      }),
    ],
    ["config fields without a schema", withConfig([{ path: "region", secret: false, hot: false }])],
    ["a schema outside the subset with no field", withConfig([], { type: "string" })],
    [
      "a schema outside the subset with a field",
      withConfig([{ path: "region", secret: false, hot: false }], { type: "string" }),
    ],
  ])("config: %s: the decision agrees with admission", (_name, section) => {
    expect(decided(section)).toBe(admitted(section));
  });

  // 3.3a prerequisite (b): every secret field of an isolated revision is named by a broker
  const placement = (field: string) => ({
    id: "search",
    operation: "web-search.search",
    scheme: "bearer",
    field,
    destination: { kind: "origin", origin: "https://vendor.example" },
    pathPrefix: "/",
    method: "GET",
    placement: { kind: "bearer" },
    purpose: { zh: "放置密钥", en: "Place the key" },
  });
  const secretFields = (paths: string[]): StaticConfigField[] => [
    ...paths.map((path) => ({ path, secret: true, hot: false })),
    { path: "region", secret: false, hot: false },
  ];
  const withSecrets = (paths: string[], permissions: Record<string, unknown>) => {
    const section = sectionOf({
      provides: ["web-search@1"],
      permissions: { kv: true, ...permissions },
    });
    const properties = Object.fromEntries([
      ...paths.map((path) => [path, { type: "string", "x-secret": true }]),
      ["region", { type: "string" }],
    ]);
    return {
      ...section,
      manifest: { ...section.manifest, config: { deployment: secretFields(paths) } },
      configSchemas: { deployment: { type: "object", properties } },
    } as PluginExtensionSection;
  };

  it.each<[string, PluginExtensionSection, boolean]>([
    ["an unbrokered secret", withSecrets(["apiKey"], {}), false],
    [
      "a secret named by a credential placement",
      withSecrets(["apiKey"], { credentialPlacements: [placement("apiKey")] }),
      true,
    ],
    [
      "one of two secrets named by a placement",
      withSecrets(["apiKey", "other"], { credentialPlacements: [placement("apiKey")] }),
      false,
    ],
    ["no secret at all", withSecrets([], {}), true],
  ])("secrets: %s: the decision agrees with admission", (_name, section, isolated) => {
    expect(decided(section)).toBe(isolated);
    expect(admitted(section)).toBe(isolated);
  });

  it("brokers an object store's S3 credentials through the host transport (catalog 15)", () => {
    const store = (paths: string[]) => {
      const section = withSecrets(paths, {});
      return {
        ...section,
        manifest: { ...section.manifest, provides: ["object-store@1"] },
      } as PluginExtensionSection;
    };
    const brokered = store(["accessKeyId", "secretAccessKey"]);
    expect(unbrokeredSecretFields(brokered)).toEqual([]);
    expect(decided(brokered)).toBe(true);
    expect(admitted(brokered)).toBe(true);
    // only the two fields the transport holds: any other secret still forces full access
    const other = store(["accessKeyId", "secretAccessKey", "apiKey"]);
    expect(unbrokeredSecretFields(other)).toEqual(["apiKey"]);
    expect(decided(other)).toBe(false);
    expect(admitted(other)).toBe(false);
  });

  it("brokers device-e2b's apiKey through the kernel's E2B transport only for the reviewed shape", () => {
    const string = { type: "string", "x-platform-only": true };
    const reviewed = {
      apiKey: { ...string, "x-secret": true },
      apiUrl: { ...string, format: "uri" },
      domain: string,
      template: string,
      timeoutSeconds: { type: "integer", "x-platform-only": true, default: 3600 },
      domainAllowlist: { type: "boolean", "x-platform-only": true, default: true },
    };
    const required = ["apiKey", "apiUrl", "domain", "template"];
    const e2b = (
      change: {
        name?: string;
        provides?: string[];
        requires?: string[];
        properties?: Record<string, unknown>;
        required?: string[];
      } = {},
    ) => {
      const properties = change.properties ?? reviewed;
      const section = sectionOf({
        name: change.name ?? "device-e2b",
        provides: change.provides ?? ["device-provider@2"],
        requires: change.requires ?? [],
        permissions: {},
      });
      return {
        ...section,
        manifest: {
          ...section.manifest,
          config: {
            deployment: Object.keys(properties).map((path) => ({
              path,
              secret: path === "apiKey",
              hot: false,
            })),
          },
        },
        configSchemas: {
          deployment: { type: "object", properties, required: change.required ?? required },
        },
      } as PluginExtensionSection;
    };
    expect(unbrokeredSecretFields(e2b())).toEqual([]);
    // Each deviation keeps the key unbrokered, so the revision needs server full access.
    for (const [why, section] of [
      ["another plugin name", e2b({ name: "device-e2b-fork" })],
      ["another point too", e2b({ provides: ["device-provider@2", "web-search@1"] })],
      ["a requirement", e2b({ requires: ["web-search@1"] })],
      [
        "an apiUrl default",
        e2b({ properties: { ...reviewed, apiUrl: { ...string, default: "https://x.example" } } }),
      ],
      [
        "a domain default",
        e2b({ properties: { ...reviewed, domain: { ...string, default: "e2b.app" } } }),
      ],
      ["an optional template", e2b({ required: ["apiKey", "apiUrl", "domain"] })],
      [
        "a field not platform-only",
        e2b({ properties: { ...reviewed, domain: { type: "string" } } }),
      ],
      ["an extra field", e2b({ properties: { ...reviewed, region: string } })],
    ] as const)
      expect(unbrokeredSecretFields(section), why).toEqual(["apiKey"]);
  });

  it("refuses a revision whose manifest and config schema disagree on a secret, even a brokered one (#1880 L1)", () => {
    const section = withSecrets(["apiKey"], { credentialPlacements: [placement("apiKey")] });
    // the compiled schema no longer marks apiKey secret: the kernel would hand it to the child
    // while the review shows a broker for it
    const altered = {
      ...section,
      configSchemas: {
        deployment: {
          type: "object",
          properties: { apiKey: { type: "string" }, region: { type: "string" } },
        },
      },
    } as PluginExtensionSection;
    expect(secretMarkMismatches(altered)).toEqual(["apiKey"]);
    expect(unbrokeredSecretFields(altered)).toEqual(["apiKey"]);
    expect(() => assertIsolatedSection(altered)).toThrow(
      /secret mark of config field apiKey differs between the manifest and its config schema/,
    );
    expect(decided(altered)).toBe(false);
    // the other way round: the schema marks a field the manifest does not
    const hidden = {
      ...section,
      configSchemas: {
        deployment: {
          type: "object",
          properties: {
            apiKey: { type: "string", "x-secret": true },
            region: { type: "string", "x-secret": true },
          },
        },
      },
    } as PluginExtensionSection;
    expect(secretMarkMismatches(hidden)).toEqual(["region"]);
    expect(() => assertIsolatedSection(hidden)).toThrow(/config field region/);
    expect(decided(hidden)).toBe(false);
    // agreeing marks: isolated
    expect(secretMarkMismatches(section)).toEqual([]);
    expect(decided(section)).toBe(true);
  });

  it.each<[string, Record<string, unknown>]>([
    [
      "a trigger source declared with its purpose",
      {
        provides: [
          { value: "trigger-source@1", purpose: { zh: "提供触发事件", en: "Provides events" } },
        ],
      },
    ],
    ["a required isolated point", { requires: ["trigger-source@1"] }],
    ["an optional point without an isolated contract", { optional: ["model-provider@999"] }],
  ])("isolated points come from the catalog: %s", (_name, manifest) => {
    const section = sectionOf(manifest);
    expect(decided(section)).toBe(admitted(section));
  });

  describe("UI embeds on catalog 12", () => {
    const purpose = { zh: "原因", en: "Why" };
    const embedManifest = {
      ui: [
        {
          id: "board",
          title: { zh: "看板", en: "Board" },
          slot: "org.page",
          kind: "embed",
          path: "/ui/board",
        },
      ],
      permissions: {
        http: [
          { method: "GET", path: "/ui/board", access: "public", purpose },
          { method: "GET", path: "/ui/data", access: "embed", surfaces: ["board"], purpose },
        ],
        ui: { embeds: [{ covers: ["board"], purpose }] },
      },
    };
    const section = sectionOf(embedManifest);
    const keys = permissionKeys(permissionSetOfSection(section, []));
    it("admits both the embed and its routes without fixture flags", () => {
      expect(keys).toEqual(
        expect.arrayContaining([
          "ui.embed:board",
          "permissions.http.embed:GET /ui/data",
          "permissions.http.public:GET /ui/board",
        ]),
      );
      expect(() => assertIsolatedSection(section)).not.toThrow();
      expect(executionDecision({ keys, server: true, host: "available" }).server).toEqual({
        mode: "isolated",
      });
    });

    it("opens nothing else: other UI kinds and trusted-only declarations stay refused", () => {
      // a component entry (the manifest edited directly: the SDK would also ask for a client)
      const component: PluginExtensionSection = {
        ...section,
        manifest: {
          ...section.manifest,
          ui: [
            ...(section.manifest.ui ?? []),
            {
              id: "c",
              title: { zh: "组件", en: "Component" },
              slot: "org.page",
              kind: "component",
            },
          ],
        } as PluginExtensionSection["manifest"],
      };
      expect(() => assertIsolatedSection(component)).toThrow("requires trusted execution");
      const hooked = sectionOf({
        ...embedManifest,
        permissions: {
          ...embedManifest.permissions,
          hooks: ["tool.preExecute"],
          policyHooks: ["tool.preExecute"],
        },
      });
      expect(() => assertIsolatedSection(hooked)).not.toThrow();
    });
  });

  it("keeps the one intended divergence: a client entry beside an isolated server (plan task 1.3b)", () => {
    const section = sectionOf({ permissions: { kv: true } }, {
      client: { entry: "./dist/client.mjs" },
    } as never);
    expect(admitted(section)).toBe(false);
    // admission follows the decision once the revision's grant covers browser full access
    expect(() => assertIsolatedSection(section, { browserFullAccess: true })).not.toThrow();
    expect(
      executionDecision({
        keys: permissionKeys(permissionSetOfSection(section, [])),
        server: true,
        client: {},
        host: "available",
      }),
    ).toMatchObject({ server: { mode: "isolated" }, browser: { mode: "full-access" } });
  });
});

describe("secrets no broker names (3.3a prerequisite (b))", () => {
  const keys = ["config.deployment.secret:apiKey", "permissions.kv"];

  it("force server full access, one key per field, when nothing else does", () => {
    const d = executionDecision({
      keys,
      server: true,
      host: "available",
      unbrokeredSecrets: ["apiKey", "nested.token"],
    });
    expect(d.server).toEqual({
      mode: "full-access",
      forcingKeys: [
        `${SECRET_UNBROKERED_KEY_PREFIX}apiKey`,
        `${SECRET_UNBROKERED_KEY_PREFIX}nested.token`,
      ],
    });
    const [match] = permissionCatalogMatches(`${SECRET_UNBROKERED_KEY_PREFIX}apiKey`);
    expect(match).toMatchObject({
      family: "execution.config.secret-unbrokered",
      risk: "fullAccess",
    });
    expect(d.confirmable).toBe(true);
  });

  it("leave a revision another key already forces as it was reviewed (its review hash stays)", () => {
    const forced = ["config.deployment.secret:apiKey", "provides:model-provider@999"];
    const without = executionDecision({ keys: forced, server: true, host: "available" });
    const withSecrets = executionDecision({
      keys: forced,
      server: true,
      host: "available",
      unbrokeredSecrets: ["apiKey"],
    });
    expect(withSecrets).toEqual(without);
  });

  it("change nothing without isolation configured", () => {
    const d = executionDecision({
      keys,
      server: true,
      host: "not_configured",
      unbrokeredSecrets: ["apiKey"],
    });
    expect(d.server).toEqual({ mode: "full-access", forcingKeys: [HOST_NO_ISOLATION_KEY] });
  });
});
