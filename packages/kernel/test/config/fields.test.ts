import { createRequire } from "node:module";
import { dirname, sep } from "node:path";
import { secret } from "@capybara-hq/plugin-sdk";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  changedPaths,
  configFields,
  secretValues,
  unreachableSecrets,
  withoutSecrets,
} from "../../src/config/fields.js";
import { resolveConfig } from "../../src/config/load.js";
import { KernelConfigSchema, meta } from "../../src/config/schema.js";

const masterKey = Buffer.alloc(32, 1).toString("base64");

describe("configFields", () => {
  it("defaults to userns and accepts only explicit isolation runtime names", () => {
    const input = {
      db: { url: "postgres://a" },
      redis: { url: "redis://a" },
      masterKey,
      extensionHost: {
        isolation: {
          image: `sha256:${"a".repeat(64)}`,
          engineUrl: "http://guard:2375",
          socketDir: "/stage",
        },
      },
    };
    const load = (runtime: string) =>
      resolveConfig(input, { CAPYBARA_EXTENSION_HOST__ISOLATION__RUNTIME: runtime }).extensionHost
        .isolation?.runtime;
    expect(resolveConfig(input, {}).extensionHost.isolation?.runtime).toBe("userns");
    expect(load("runsc")).toBe("runsc");
    for (const runtime of ["runc", "engine-runsc", "kubernetes", "null", ""])
      expect(() => load(runtime)).toThrow();
  });
  it("lists the leaf fields with their hot / secret marks from the schema meta", () => {
    const fields = configFields(KernelConfigSchema);
    const byPath = new Map(fields.map((f) => [f.path, f.meta]));
    expect(byPath.get("log.level")?.hot).toBe(true);
    for (const key of ["devices.network.mode", "devices.network.hosts"])
      expect(byPath.get(key)).toMatchObject({ hot: true, platformOnly: true });
    expect(byPath.get("auth.stepUpMaxAgeSeconds")).toMatchObject({ hot: true, platformOnly: true });
    expect(byPath.get("http.port")?.hot).toBeFalsy();
    expect(byPath.get("db.url")?.secret).toBe(true);
    for (const path of ["db.migrationUrl", "db.provisionerUrl"]) {
      expect(byPath.get(path)?.secret).toBe(true);
      expect(byPath.get(path)?.hot).toBeFalsy();
    }
    expect(byPath.get("masterKeyPrevious")?.secret).toBe(true);
    expect(fields.filter((f) => f.meta?.hot).map((f) => f.path)).toEqual([
      "platform.name",
      "extensionHost.capacity.servingLanes",
      "extensionHost.capacity.maxLanesPerGroup",
      "extensionHost.capacity.scaleUpQueueMs",
      "extensionHost.capacity.maxQueued",
      "extensionHost.capacity.maxQueuedPerLane",
      "extensionHost.capacity.maxQueuedPerOrg",
      "extensionHost.capacity.maxQueuedPerPrincipal",
      "extensionHost.capacity.maxUnaryPerPrincipal",
      "extensionHost.capacity.maxUnaryPerPrincipalLanePercent",
      "extensionHost.capacity.maxStreamsPerPrincipal",
      "extensionHost.capacity.maxQueueWaitMs",
      "extensionHost.capacity.callbackLoopTargetPercent",
      "extensionHost.capacity.callbacksPerPrincipal",
      "extensionHost.capacity.adaptiveCapLoopTargetPercent",
      "extensionHost.capacity.preflightsPerOrg",
      "extensionHost.capacity.controlLanes",
      "extensionHost.capacity.controlWaiters",
      "extensionHost.capacity.controlWaitMs",
      "extensionHost.capacity.startsPerSecond",
      "extensionHost.capacity.controlStartsPerSecond",
      "extensionHost.capacity.ingressFramesPerSecond",
      "extensionHost.capacity.ingressBytesPerSecond",
      "extensionHost.capacity.idleReapMs",
      "extensionHost.capacity.backendsPerLogin",
      "extensionHost.capacity.backendIdleMs",
      "extensionHost.routes.publicPerMinute",
      "extensionHost.routes.accountPerMinute",
      "extensionHost.routes.publicConcurrent",
      "extensionHost.routes.accountConcurrent",
      "extensionHost.routes.publicStreamSeconds",
      "extensionHost.routes.accountStreamSeconds",
      "extensionHost.routes.messageBytes",
      "extensionHost.routes.messagesPerSecond",
      "metrics.orgLabelMinMembers",
      "metrics.orgLabelMaxOrgs",
      "auth.stepUpMaxAgeSeconds",
      "runtime.memberRunConcurrency",
      "runtime.orgConcurrency",
      "runtime.meStreamMaxPerAccount",
      "runtime.orgUiStreamMaxPerAccount",
      "runtime.platformUiStreamMaxPerAccount",
      "runtime.conversationStreamMaxPerAccount",
      "tools.git.enabled",
      "attachments.readImagesPerRequest",
      "attachments.readMaxBytesPerConversation",
      "attachments.readPurgeAfterHours",
      "sharing.external",
      "sharing.maxExpiryDays",
      "push.previews",
      "inbox.retentionDays",
      "subagents.maxDepth",
      "subagents.maxConcurrentPerConversation",
      "subagents.maxDispatchesPerRun",
      "subagents.maxTokensPerRun",
      "skills.catalogBudgetChars",
      "attribution.commit",
      "attribution.pr",
      "attribution.sessionUrl",
      "web.search.maxResults",
      "web.fetch.maxPageChars",
      "web.fetch.maxAnswerTokens",
      "web.fetch.cacheSeconds",
      "web.fetch.timeoutMs",
      "automations.minIntervalFloorMinutes",
      "automations.maxTasksPerMemberCap",
      "automations.maxTasksPerOrgCap",
      "automations.maxRunsPerHourCap",
      "automations.maxEventDepthCap",
      "automations.coalesceSecondsCap",
      "automations.maxEventRunsPerSubjectPerHourCap",
      "automations.eventRetentionDays",
      "sandbox.maxConcurrentCommands",
      "sandbox.review.timeoutMs",
      "sandbox.review.messageTokens",
      "devices.defaultProvider",
      "devices.network.mode",
      "devices.network.hosts",
      "devices.allowedProfiles",
      "devices.maxPersonal",
      "devices.dialIn.reconnectGraceSeconds",
      "evals.orgConcurrency",
      "models.listTimeoutMs",
      "models.embedTimeoutMs",
      "models.imageTimeoutMs",
      "models.imageMaxPerCall",
      "models.imagePromptMaxChars",
      "models.imageStandardPixels",
      "models.visionTimeoutMs",
      "models.visionMaxOutputTokens",
      "hooks.timeoutMs",
      "log.level",
    ]);
  });

  it("嵌套在 default / optional 里的对象也能展开", () => {
    const s = z.object({
      a: z
        .object({ b: z.string().meta(meta({ hot: true, description: "b" })) })
        .optional()
        .default({ b: "x" }),
    });
    expect(configFields(s).map((f) => f.path)).toEqual(["a.b"]);
  });
});

describe("secret 沿对象节点向下传播", () => {
  it("对象节点标 secret -> 所有后代叶子视为 secret", () => {
    const s = z.object({
      creds: z
        .object({
          user: z
            .string()
            .default("u")
            .meta(meta({ description: "user" })),
          nested: z.object({
            pw: z
              .string()
              .default("p")
              .meta(meta({ description: "pw" })),
          }),
        })
        .meta(meta({ secret: true, description: "creds" })),
      open: z
        .string()
        .default("o")
        .meta(meta({ description: "open" })),
    });
    const by = new Map(configFields(s).map((f) => [f.path, f.meta?.secret === true]));
    expect(by.get("creds.user")).toBe(true);
    expect(by.get("creds.nested.pw")).toBe(true);
    expect(by.get("open")).toBe(false);
    expect(
      secretValues(s, { creds: { user: "u", nested: { pw: "p" } }, open: "o" }).sort(),
    ).toEqual(["p", "u"]);
  });
});

describe("changedPaths / secretValues", () => {
  const base = KernelConfigSchema.parse({
    db: { url: "postgres://u:pw@h/db" },
    redis: { url: "redis://h" },
    masterKey,
  });
  it("列出变化的叶子点路径", () => {
    const next = { ...base, http: { ...base.http, port: 1 }, log: { ...base.log, level: "debug" } };
    expect(changedPaths(KernelConfigSchema, base, next).sort()).toEqual(["http.port", "log.level"]);
  });
  it("收集 secret 字段的值（数组展开）", () => {
    const c = { ...base, masterKeyPrevious: [masterKey] };
    expect(secretValues(KernelConfigSchema, c).sort()).toEqual(
      ["postgres://u:pw@h/db", "redis://h", masterKey, masterKey].sort(),
    );
  });
});

describe("resolveConfig", () => {
  it("limits the serving origin pool at the platform level on restart", () => {
    const path = "net.maxConnectionsPerOrigin";
    const input = { db: { url: "postgres://a" }, redis: { url: "redis://a" }, masterKey };
    expect(resolveConfig(input, {}).net.maxConnectionsPerOrigin).toBe(64);
    const field = configFields(KernelConfigSchema).find((f) => f.path === path);
    expect(field?.meta?.platformOnly).toBe(true);
    expect(field?.meta?.hot).toBeFalsy();
    const parse = (limit: string) =>
      resolveConfig(
        { ...input, net: { maxConnectionsPerOrigin: 4 } },
        {
          CAPYBARA_NET__MAX_CONNECTIONS_PER_ORIGIN: limit,
        },
      );
    for (const limit of [1, 2, 128])
      expect(parse(String(limit)).net.maxConnectionsPerOrigin).toBe(limit);
    for (const limit of ["0", "-1", "1.5", "129", "1000000"])
      expect(() => parse(limit)).toThrow(/maxConnectionsPerOrigin/);
  });

  it("原始配置深合并环境变量覆盖后校验", () => {
    const c = resolveConfig(
      { db: { url: "postgres://a" }, redis: { url: "redis://a" }, masterKey },
      { CAPYBARA_HTTP__PORT: "9000" },
    );
    expect(c.http.port).toBe(9000);
    expect(c.db.url).toBe("postgres://a");
  });
  it("非法时抛 ConfigError 并列出路径", () => {
    expect(() => resolveConfig({ masterKey: "x" }, {})).toThrow(/masterKey/);
    expect(() => resolveConfig([], {})).toThrow(/mapping/);
  });
});

describe("unreachableSecrets", () => {
  const sec = <T extends z.ZodType>(s: T): T => s.meta({ secret: true }) as T;

  it("对象路径上的 secret（含包装、整对象标 secret）可达", () => {
    const shared = sec(z.string());
    const schema = z.object({
      a: sec(z.string()).optional(),
      b: z.object({ c: shared.default("x") }).prefault({}),
      d: sec(z.object({ e: z.string(), f: z.array(z.string()) })),
      g: sec(z.array(z.string())),
    });
    expect(unreachableSecrets(schema)).toEqual([]);
  });

  it("union / intersection / pipe / lazy / array / record / tuple 内的 secret 不可达", () => {
    const shared = sec(z.string());
    const schema = z.object({
      u: z.union([z.string(), z.object({ k: sec(z.string()) })]),
      i: z.intersection(z.object({ x: z.string() }), z.object({ k: sec(z.string()) })),
      p: z.object({ k: sec(z.string()) }).transform((v) => v),
      l: z.lazy(() => z.object({ k: sec(z.string()) })),
      a: z.array(z.object({ k: sec(z.string()) })),
      r: z.record(z.string(), sec(z.string())),
      t: z.tuple([z.string(), sec(z.string())]),
      ok: shared,
      reused: z.array(shared),
    });
    expect(unreachableSecrets(schema)).toEqual([
      "u<union#1>.k",
      "i<intersection:right>.k",
      "p<pipe:in>.k",
      "l<lazy>.k",
      "a[].k",
      "r<record:value>",
      "t[1]",
      "reused[]",
    ]);
  });

  it("lazy 自引用不死循环", () => {
    type Node = { child?: Node | undefined };
    const node: z.ZodType<Node> = z.lazy(() => z.object({ child: node.optional() }));
    expect(unreachableSecrets(z.object({ tree: node }))).toEqual([]);
  });
});

describe("vision read config keys", () => {
  const parse = (over: object) =>
    KernelConfigSchema.parse({
      db: { url: "postgres://u:pw@h/db" },
      redis: { url: "redis://h" },
      masterKey,
      ...over,
    });
  const cases: [string, string, number, number, number][] = [
    ["models", "imageStandardPixels", 1_048_576, 262_144, 16_777_216],
    ["models", "visionTimeoutMs", 120_000, 5_000, 600_000],
    ["models", "visionMaxOutputTokens", 2_000, 100, 16_000],
    ["attachments", "readImagesPerRequest", 6, 2, 20],
    ["attachments", "readMaxBytesPerConversation", 536_870_912, 0, 17_179_869_184],
    ["attachments", "readPurgeAfterHours", 24, 1, 720],
  ];
  it.each(cases)("%s.%s has its default and range and is hot", (section, key, def, min, max) => {
    const out = parse({}) as unknown as Record<string, Record<string, number>>;
    expect(out[section]?.[key]).toBe(def);
    expect(parse({ [section]: { [key]: min } })).toBeDefined();
    expect(parse({ [section]: { [key]: max } })).toBeDefined();
    expect(() => parse({ [section]: { [key]: min - 1 } })).toThrow();
    expect(() => parse({ [section]: { [key]: max + 1 } })).toThrow();
    const field = configFields(KernelConfigSchema).find((f) => f.path === `${section}.${key}`);
    expect(field?.meta?.hot).toBe(true);
  });
});

describe("bootstrap.extraManifest and marketplaces.tokens", () => {
  const base = { db: { url: "postgres://a" }, redis: { url: "redis://a" }, masterKey };

  it("reads both from the environment", () => {
    const config = resolveConfig(
      { db: { url: "postgres://a" }, redis: { url: "redis://a" }, masterKey },
      {
        CAPYBARA_BOOTSTRAP__EXTRA_MANIFEST: "/x.json",
        CAPYBARA_MARKETPLACES__TOKENS: '{"acme":"t"}',
      },
    );
    expect(config.bootstrap.extraManifest).toBe("/x.json");
    expect(config.marketplaces.tokens.acme).toBe("t");
  });

  it("defaults to no extra manifest and no tokens", () => {
    const config = KernelConfigSchema.parse(base);
    expect(config.bootstrap.extraManifest).toBeUndefined();
    expect(config.marketplaces.tokens).toEqual({});
  });

  it("rejects a token key that is not a marketplace name and a malformed token", () => {
    for (const tokens of [
      { "Bad Name": "t" },
      { acme: "" },
      { acme: "a\nb" },
      { acme: "x".repeat(4097) },
    ]) {
      expect(KernelConfigSchema.safeParse({ ...base, marketplaces: { tokens } }).success).toBe(
        false,
      );
    }
  });

  it("marks tokens secret and not hot", () => {
    const by = new Map(configFields(KernelConfigSchema).map((f) => [f.path, f.meta]));
    expect(by.get("marketplaces.tokens")?.secret).toBe(true);
    expect(by.get("marketplaces.tokens")?.hot).toBeFalsy();
    expect(by.get("bootstrap.extraManifest")?.hot).toBeFalsy();
    const config = KernelConfigSchema.parse({
      ...base,
      marketplaces: { tokens: { acme: "tok-1" } },
    });
    expect(secretValues(KernelConfigSchema, config)).toContain("tok-1");
  });
});

describe("an extension's schema from another zod instance", () => {
  // Load Zod's CommonJS build alongside the kernel's ESM build. Give it its own registry,
  // even if a dependency has already loaded CommonJS Zod, then restore both shared states.
  function loadOtherZod(): typeof z {
    const require = createRequire(import.meta.url);
    const root = dirname(require.resolve("zod/package.json")) + sep;
    const zodModules = () => Object.keys(require.cache).filter((id) => id.startsWith(root));
    const cached = new Map(zodModules().map((id) => [id, require.cache[id]]));
    const g = globalThis as { __zod_globalRegistry?: unknown };
    const shared = g.__zod_globalRegistry;
    try {
      for (const id of cached.keys()) delete require.cache[id];
      delete g.__zod_globalRegistry;
      return (require("zod") as typeof import("zod")).z;
    } finally {
      g.__zod_globalRegistry = shared;
      for (const id of zodModules()) delete require.cache[id];
      for (const [id, mod] of cached) require.cache[id] = mod;
    }
  }

  it("configFields, secretValues and unreachableSecrets read its secret mark", () => {
    const other = loadOtherZod();
    expect(other.globalRegistry).not.toBe(z.globalRegistry);
    const schema = other.object({
      apiKey: secret(other.string()),
      nested: other.object({ token: secret(other.string()).optional() }),
      plain: other.string().meta({ hot: true }),
    });
    expect(z.globalRegistry.get(schema.shape.apiKey)).toBeUndefined();
    expect(
      configFields(schema).map((f) => [f.path, f.meta?.secret === true, f.meta?.hot === true]),
    ).toEqual([
      ["apiKey", true, false],
      ["nested.token", true, false],
      ["plain", false, true],
    ]);
    expect(
      secretValues(schema, { apiKey: "k-canary", nested: { token: "t-canary" }, plain: "p" }),
    ).toEqual(["k-canary", "t-canary"]);
    expect(unreachableSecrets(schema)).toEqual([]);
  });
});

describe("withoutSecrets (3.3a)", () => {
  const secret = <T extends z.ZodType>(type: T) =>
    type.meta(meta({ secret: true, description: "" }));
  const schema = z.object({
    apiKey: secret(z.string()),
    region: z.string(),
    nested: z.object({ token: secret(z.string()), url: z.string() }),
    // a secret object: every value under it is secret
    keys: secret(z.record(z.string(), z.string())),
  });
  const config = {
    apiKey: "key-canary",
    region: "eu",
    nested: { token: "token-canary", url: "https://x.example" },
    keys: { a: "record-canary" },
  };

  it("drops every secret value, keeps the public fields and never changes its input", () => {
    expect(withoutSecrets(schema, config)).toEqual({
      region: "eu",
      nested: { url: "https://x.example" },
    });
    expect(config.apiKey).toBe("key-canary");
    expect(JSON.stringify(withoutSecrets(schema, config))).not.toMatch(/canary/);
  });

  it("passes through what it cannot strip", () => {
    expect(withoutSecrets(undefined, config)).toBe(config);
    expect(withoutSecrets(schema, undefined)).toBeUndefined();
    expect(withoutSecrets(schema, { region: "eu" })).toEqual({ region: "eu" });
  });
});
it.each(["capybara-probe-foreign", "capybara-probe-runc"])(
  "rejects dry-run RuntimeClass %s for both workloads",
  (runtimeClass) => {
    const kubernetes = { runtimeClass };
    const sandbox = KernelConfigSchema.shape.extensionHost.safeParse({
      isolation: {
        backend: "kubernetes",
        image: `sha256:${"a".repeat(64)}`,
        kubernetes: { ...kubernetes, podIp: "10.2.3.4" },
      },
    });
    const device = KernelConfigSchema.shape.devices.safeParse({ kubernetes });
    expect([sandbox.success, device.success]).toEqual([false, false]);
  },
);
