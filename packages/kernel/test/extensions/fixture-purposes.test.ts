import { runInNewContext } from "node:vm";
import {
  defineExtension,
  type ExtensionManifest,
  lintPermissionPurposes,
  staticManifestOf,
  staticPermissionDeclarations,
} from "@capybara-hq/plugin-sdk";
import { FIXTURE_PURPOSES_SOURCE, withFixturePurposes } from "@capybara-hq/testing";
import { describe, expect, it } from "vitest";
import { z } from "zod";

/**
 * `withFixturePurposes` (`@capybara-hq/testing`, plan task 1.5a): a fixture extension gets a
 * purpose for every permission key, so `extensionPermissions.autoApprove` can grant it, explicit
 * purposes stay, and the embedded source behaves exactly like the function.
 */

const kept = { zh: "保留的用途", en: "Kept purpose" };

const definition = () => ({
  name: "fixture-all",
  version: "1.0.0",
  sdk: "^0.1.0-rc.0",
  provides: ["channel@1", { value: "directory@1", purpose: kept }],
  requires: ["counter@1"],
  optional: ["context@1"],
  migrations: { path: "./migrations", tables: ["records"] },
  config: {
    deployment: z
      .object({
        url: z.string().default(""),
        token: z.string().optional(),
        nested: z.object({ depth: z.number().default(1) }).default({ depth: 1 }),
        explained: z.string().default("").meta({ purpose: kept }),
      })
      .default({ url: "", nested: { depth: 1 }, explained: "" }),
  },
  permissions: {
    secrets: true,
    storage: true,
    kv: true,
    lock: true,
    bus: true,
    queue: true,
    outbox: true,
    client: true,
    inbox: true,
    http: [
      { method: "GET" as const, path: "/a", access: "public" as const },
      { method: "POST" as const, path: "/b", access: "member" as const, purpose: kept },
    ],
    tools: ["read", { value: "write", purpose: kept }],
    hooks: ["tool.preExecute" as const],
    policyHooks: ["tool.preExecute" as const],
    models: [{ purpose: "fixture-all.summary", kind: "chat" as const, label: kept }],
    network: ["api.example.com"],
    setupChecks: ["probe"],
    deviceAccess: { services: ["svc"], hostServices: ["svc"], loopbackPorts: true },
    triggers: { emit: ["item.created"] },
    agents: { read: true as const },
    people: { read: true as const },
    conversations: { subjects: true as const },
  },
  setup() {},
});

/** The purpose lint over the keys a revision's review lists (config fields included). */
const lint = (manifest: ExtensionManifest) => {
  const statics = staticManifestOf(manifest);
  const declarations = staticPermissionDeclarations(statics);
  return lintPermissionPurposes({ ...declarations, config: statics.config }, declarations.purposes);
};

describe("withFixturePurposes", () => {
  it("gives every permission key a fixture purpose and keeps the explicit ones", () => {
    const bare = lint(defineExtension(definition() as never));
    expect(bare.warnings.length).toBeGreaterThan(20);
    const { purposes, errors, warnings } = lint(
      defineExtension(withFixturePurposes(definition()) as never),
    );
    expect(errors).toEqual([]);
    expect(warnings).toEqual([]);
    expect(purposes.get("permissions.tools:read")).toEqual({
      en: "Test fixture: registers the tool `read`",
      zh: "测试夹具：注册工具 `read`",
    });
    expect(purposes.get("config.deployment:nested.depth")).toEqual({
      en: "Test fixture: reads the config field `nested.depth`",
      zh: "测试夹具：读取配置字段 `nested.depth`",
    });
    for (const key of [
      "provides:directory@1",
      "permissions.tools:write",
      "permissions.http.member:POST /b",
      "config.deployment:explained",
    ]) {
      expect(purposes.get(key), key).toEqual(kept);
    }
  });

  it("keeps the config schema working (defaults and optional fields)", () => {
    const manifest = defineExtension(withFixturePurposes(definition()) as never);
    expect(manifest.config?.deployment?.parse(undefined)).toEqual({
      url: "",
      nested: { depth: 1 },
      explained: "",
    });
  });

  it("the embedded source builds the same static manifest (no manifest_mismatch)", () => {
    const embedded = new Function(
      `${FIXTURE_PURPOSES_SOURCE}\nreturn withFixturePurposes;`,
    )() as typeof withFixturePurposes;
    expect(JSON.stringify(staticManifestOf(defineExtension(embedded(definition()) as never)))).toBe(
      JSON.stringify(staticManifestOf(defineExtension(withFixturePurposes(definition()) as never))),
    );
  });

  it("takes a static manifest too (top-level tables, config fields with a purpose)", () => {
    const statics = staticManifestOf(defineExtension(definition() as never));
    const filled = withFixturePurposes(statics);
    const declarations = staticPermissionDeclarations(filled);
    const { errors, warnings } = lintPermissionPurposes(
      { ...declarations, config: filled.config },
      declarations.purposes,
    );
    expect(errors).toEqual([]);
    expect(warnings).toEqual([]);
    expect(declarations.purposes.get("table:records")).toEqual({
      en: "Test fixture: creates the table `records`",
      zh: "测试夹具：创建数据表 `records`",
    });
    // the static form of the purposeful definition is the same manifest
    expect(JSON.stringify(filled)).toBe(
      JSON.stringify(staticManifestOf(defineExtension(withFixturePurposes(definition()) as never))),
    );
  });

  it("the embedded source runs in a fresh context with no helpers around it", () => {
    const statics = staticManifestOf(defineExtension(definition() as never));
    const fresh = runInNewContext(
      `${FIXTURE_PURPOSES_SOURCE}\nwithFixturePurposes(JSON.parse(input));`,
      { input: JSON.stringify(statics) },
    );
    expect(JSON.stringify(fresh)).toBe(JSON.stringify(withFixturePurposes(statics)));
    // nothing but the checked-in text: no transpiler helper or coverage counter in it
    expect(FIXTURE_PURPOSES_SOURCE).not.toMatch(/__name|__vite|cov_|\$\{/);
  });

  it("keeps a refined config object's refinements", () => {
    const refined = {
      ...definition(),
      config: {
        deployment: z
          .object({ a: z.string().default(""), b: z.string().default("") })
          .refine((v) => v.a === v.b, "a and b must match")
          .default({ a: "", b: "" }),
      },
    };
    const manifest = defineExtension(withFixturePurposes(refined) as never);
    expect(lint(manifest).warnings).toEqual([]);
    expect(manifest.config?.deployment?.safeParse({ a: "x", b: "y" }).success).toBe(false);
  });

  it("keeps an object's metadata and each field's own metadata", () => {
    const deployment = z.object({
      oauth: z
        .object({ clientSecret: z.string().meta({ secret: true }) })
        .meta({ platformOnly: true }),
    });
    const out = withFixturePurposes({ ...definition(), config: { deployment } }) as {
      config: { deployment: typeof deployment };
    };
    const oauth = out.config.deployment.shape.oauth;
    expect(oauth.meta()).toEqual({ platformOnly: true });
    expect(oauth.shape.clientSecret.meta()).toMatchObject({
      secret: true,
      purpose: expect.anything(),
    });
  });

  it("reaches the fields of an object behind prefault, keeping the prefault and its value", () => {
    const deployment = z.object({
      webhook: z
        .object({
          path: z.string().default("/hook"),
          token: z.string().meta({ secret: true }).default("t"),
        })
        .prefault({}),
    });
    const out = withFixturePurposes({ ...definition(), config: { deployment } }) as {
      config: { deployment: z.ZodType };
    };
    const manifest = defineExtension(out as never);
    expect(lint(manifest).warnings).toEqual([]);
    expect(out.config.deployment.parse({})).toEqual({
      webhook: { path: "/hook", token: "t" },
    });
  });

  it("leaves the input unchanged", () => {
    const def = definition();
    const before = JSON.stringify({ ...def, config: undefined });
    withFixturePurposes(def);
    expect(JSON.stringify({ ...def, config: undefined })).toBe(before);
  });
});
