import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { z } from "zod";
import {
  CREDENTIAL_ORIGIN_KEYWORD,
  configJsonSchema,
  connectorEndpointJsonSchema,
  credentialOrigin,
  credentialOriginFields,
  isPlatformOnly,
  isSecret,
  platformOnly,
  secret,
  ui,
} from "../src/index.js";

// An extension's schema may be built by another zod instance than the one converting it (the
// extension's own zod beside the kernel's or the isolated runtime's). `z.toJSONSchema` reads meta
// from its own zod's registry; a zod instance with a registry of its own (an older zod, a bundled
// copy, another realm) would hold the SDK's marks where the converter never looks. These tests load
// a second copy of zod with its own registry and check every mark survives the SDK's conversions.

let other: typeof z;
let copy: string;

beforeAll(async () => {
  const pkg = dirname(createRequire(import.meta.url).resolve("zod/package.json"));
  copy = mkdtempSync(join(tmpdir(), "sdk-second-zod-"));
  cpSync(pkg, copy, {
    recursive: true,
    dereference: true,
    filter: (source) => !/\.(d\.[cm]?ts|cjs|map)$/.test(source),
  });
  // zod 4 shares its registry through this global: hide it while the copy loads, so the copy makes
  // a registry of its own
  const g = globalThis as { __zod_globalRegistry?: unknown };
  const shared = g.__zod_globalRegistry;
  delete g.__zod_globalRegistry;
  try {
    other = ((await import(pathToFileURL(join(copy, "index.js")).href)) as { z: typeof z }).z;
  } finally {
    g.__zod_globalRegistry = shared;
  }
});

afterAll(() => {
  if (copy) rmSync(copy, { recursive: true, force: true });
});

describe("marks on a schema from another zod instance", () => {
  it("the second instance has a registry of its own (the case under test)", () => {
    const marked = other.string().meta({ secret: true });
    const g = globalThis as { __zod_globalRegistry?: { get(s: unknown): unknown } };
    expect(g.__zod_globalRegistry?.get(marked)).toBeUndefined();
    expect(marked.meta()).toEqual({ secret: true });
  });

  it("connectorEndpointJsonSchema keeps credentialOrigin", () => {
    const schema = other.object({
      url: credentialOrigin(other.url()),
      specUrl: other.url().optional(),
      baseUrl: credentialOrigin(other.url()).optional(),
    });
    const json = connectorEndpointJsonSchema(schema);
    const properties = json.properties as Record<string, Record<string, unknown>>;
    expect(properties.url?.[CREDENTIAL_ORIGIN_KEYWORD]).toBe(true);
    expect(properties.specUrl?.[CREDENTIAL_ORIGIN_KEYWORD]).toBeUndefined();
    expect(credentialOriginFields(json)).toEqual(["url", "baseUrl"]);
  });

  it("configJsonSchema keeps secret, platformOnly, hot, ui and description", () => {
    const schema = other.object({
      apiKey: secret(other.string()).optional(),
      region: platformOnly(other.string().default("eu")),
      mode: ui(other.string().meta({ hot: true, description: "How it runs" }), {
        label: { en: "Mode", zh: "模式" },
      }),
    });
    expect(isSecret(schema.shape.apiKey)).toBe(true);
    expect(isPlatformOnly(schema.shape.region)).toBe(true);
    const properties = configJsonSchema(schema).properties as Record<
      string,
      Record<string, unknown>
    >;
    expect(properties.apiKey?.["x-secret"]).toBe(true);
    expect(properties.region?.["x-platform-only"]).toBe(true);
    expect(properties.mode).toMatchObject({
      "x-hot": true,
      "x-ui": { label: { en: "Mode", zh: "模式" } },
      description: "How it runs",
      title: "Mode",
    });
  });

  it("a secret from another instance publishes no default", () => {
    const schema = other.object({ token: secret(other.string().default("canary-default")) });
    const properties = configJsonSchema(schema).properties as Record<
      string,
      Record<string, unknown>
    >;
    expect(properties.token?.["x-secret"]).toBe(true);
    expect(properties.token).not.toHaveProperty("default");
  });
});
