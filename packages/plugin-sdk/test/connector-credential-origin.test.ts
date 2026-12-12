import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  CREDENTIAL_ORIGIN_KEYWORD,
  connectorEndpointJsonSchema,
  connectorEndpointOrigins,
  credentialOrigin,
  credentialOriginFields,
  credentialOrigins,
} from "../src/connector-credential-origin.js";

// The credential origins of a connector endpoint (plan task 3.2d): only fields marked with
// credentialOrigin() name them, as exact origins, through wrappers and nested objects.
const schema = z.object({
  specUrl: z.url().optional(),
  baseUrl: credentialOrigin(z.url()).optional(),
  nested: z.object({ api: credentialOrigin(z.url()).nullable() }).optional(),
  headers: z.record(z.string(), z.string()).default({}),
});

describe("connectorEndpointJsonSchema", () => {
  it("publishes the mark as its keyword on the marked fields only", () => {
    const json = connectorEndpointJsonSchema(schema) as {
      properties: Record<string, Record<string, unknown>>;
    };
    expect(json.properties.baseUrl?.[CREDENTIAL_ORIGIN_KEYWORD]).toBe(true);
    expect(json.properties.specUrl?.[CREDENTIAL_ORIGIN_KEYWORD]).toBeUndefined();
    expect(JSON.stringify(json)).not.toContain('"credentialOrigin"');
  });

  it("names the marked fields", () => {
    expect(credentialOriginFields(connectorEndpointJsonSchema(schema)).sort()).toEqual([
      "baseUrl",
      "nested.api",
    ]);
  });

  it("keeps the mark of a field marked with plain zod meta (what credentialOrigin sets)", () => {
    const plain = z.object({ url: z.url().meta({ credentialOrigin: true }) });
    expect(
      credentialOrigins(connectorEndpointJsonSchema(plain), { url: "https://a.test/x" }),
    ).toEqual(["https://a.test"]);
  });
});

describe("credentialOrigins", () => {
  const json = connectorEndpointJsonSchema(schema);

  it("is the exact origin of each marked value, never of an unmarked one", () => {
    expect(
      credentialOrigins(json, {
        specUrl: "https://docs.example.com/openapi.json",
        baseUrl: "https://api.example.com:8443/v1?x=1",
        nested: { api: "http://10.0.0.5/rpc" },
        headers: {},
      }).sort(),
    ).toEqual(["http://10.0.0.5", "https://api.example.com:8443"]);
  });

  it("normalizes the default port and the host's case", () => {
    expect(credentialOrigins(json, { baseUrl: "https://API.Example.com:443/v1" })).toEqual([
      "https://api.example.com",
    ]);
  });

  it("gives nothing for an absent, null, non-URL, user-info or non-http value", () => {
    expect(credentialOrigins(json, { specUrl: "https://a.test" })).toEqual([]);
    expect(credentialOrigins(json, { nested: { api: null } })).toEqual([]);
    expect(credentialOrigins(json, { baseUrl: "not a url" })).toEqual([]);
    expect(credentialOrigins(json, { baseUrl: "https://user:pw@a.test" })).toEqual([]);
    expect(credentialOrigins(json, { baseUrl: "ftp://a.test" })).toEqual([]);
    expect(credentialOrigins(json, null)).toEqual([]);
  });

  it("reads own fields only", () => {
    const inherited = Object.create({ baseUrl: "https://evil.test" }) as Record<string, unknown>;
    expect(credentialOrigins(json, inherited)).toEqual([]);
  });
});

describe("connectorEndpointOrigins", () => {
  const json = connectorEndpointJsonSchema(
    schema.extend({
      notes: z.string().optional(),
      labels: z.object({ docs: z.url().optional() }).optional(),
    }),
  );

  it("is the exact origin of every URL field: marked ones and the other uri fields", () => {
    expect(
      connectorEndpointOrigins(json, {
        specUrl: "https://docs.example.com/openapi.json",
        baseUrl: "https://api.example.com:8443/v1?x=1",
        nested: { api: "http://10.0.0.5/rpc" },
        labels: { docs: "https://DOCS.example.com:443/guide" },
        notes: "https://not-a-url-field.example",
        headers: { referer: "https://header.example" },
      }).sort(),
    ).toEqual(["http://10.0.0.5", "https://api.example.com:8443", "https://docs.example.com"]);
  });

  it("gives nothing for an absent, non-URL, user-info or non-http value, or inherited fields", () => {
    expect(connectorEndpointOrigins(json, {})).toEqual([]);
    expect(connectorEndpointOrigins(json, { specUrl: "not a url" })).toEqual([]);
    expect(connectorEndpointOrigins(json, { specUrl: "https://user:pw@a.test" })).toEqual([]);
    expect(connectorEndpointOrigins(json, { specUrl: "ftp://a.test" })).toEqual([]);
    const inherited = Object.create({ specUrl: "https://evil.test" }) as Record<string, unknown>;
    expect(connectorEndpointOrigins(json, inherited)).toEqual([]);
  });

  it("includes every credential origin", () => {
    const endpoint = { baseUrl: "https://api.example.com/v1", nested: { api: "https://b.test" } };
    expect(connectorEndpointOrigins(json, endpoint)).toEqual(
      expect.arrayContaining(credentialOrigins(json, endpoint)),
    );
  });

  it("does not count a uri format inside a union branch (only plain properties, and marked ones)", () => {
    const unions = connectorEndpointJsonSchema(
      z.object({
        either: z.union([z.url(), z.string()]).optional(),
        nullable: z.url().nullable().optional(),
        marked: credentialOrigin(z.url().nullable()).optional(),
      }),
    );
    expect(
      connectorEndpointOrigins(unions, {
        either: "https://either.example.com/x",
        nullable: "https://nullable.example.com/x",
        marked: "https://marked.example.com/x",
      }),
    ).toEqual(["https://marked.example.com"]);
  });
});
