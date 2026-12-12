import {
  type Connector,
  type ConnectorCredential,
  connectorEndpointJsonSchema,
  credentialOrigin,
  ToolError,
} from "@capybara-hq/plugin-sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { InflightTracker, trackCalls } from "../../src/extensions/inflight.js";
import { isolatedEndpointSchema } from "../../src/extensions/isolated/admission.js";
import { isolatedConnector } from "../../src/extensions/isolated/connector-adapter.js";
import {
  CONNECTOR_REFERENCE_MAX_TTL_MS,
  CONNECTOR_REFERENCES_PER_OPERATION,
  type ConnectorReferenceAuth,
  ConnectorReferences,
  connectorAuth,
  connectorCredentialOrigins,
  isConnectorReference,
} from "../../src/tools/connector-references.js";
import type { AuthInjection } from "../../src/tools/credentials.js";

// Connector credential references (plan task 3.2d): connector code gets a one-use reference from
// `auth()`, never the token; `ctx.net` or the isolated broker claims it for one plugin, org and
// exact origin. Unit level: the registry, the shared `auth` adapter and the origins the kernel
// derives from the endpoint shapes the released connectors use.

const TOKEN = "Bearer ref-canary-7d1c55e0a9b2";
const BEARER: AuthInjection = { headers: { Authorization: TOKEN } };
const API = "https://api.vendor.example";

let references: ConnectorReferences;
let operation: AbortController;

const issue = (over: Partial<Parameters<ConnectorReferences["issue"]>[0]> = {}) =>
  references.issue({
    plugin: "connector-mcp",
    orgId: "org-a",
    injection: BEARER,
    origins: [API],
    signal: operation.signal,
    ttlMs: 30_000,
    ...over,
  });

const claim = (ref: string, over: Partial<Parameters<ConnectorReferences["claim"]>[0]> = {}) =>
  references.claim({ plugin: "connector-mcp", orgId: "org-a", ref, url: `${API}/mcp`, ...over });

const refusal = { message: "The request secret reference is unavailable" };

beforeEach(() => {
  references = new ConnectorReferences();
  operation = new AbortController();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("ConnectorReferences", () => {
  it("issues opaque ccr_ references that cannot be mistaken for named secret references", () => {
    const ref = issue();
    expect(ref).toMatch(/^ccr_[A-Za-z0-9_-]{43}$/);
    expect(isConnectorReference(ref)).toBe(true);
    // a 2.3g named reference is 32 characters without the prefix
    expect(isConnectorReference("a".repeat(32))).toBe(false);
    expect(ref).not.toContain(TOKEN);
    expect(issue()).not.toBe(ref);
  });

  it("is single use: the first claim gets the injection, the second is refused", () => {
    const ref = issue();
    expect(claim(ref)).toEqual({
      injection: BEARER,
      origins: [API],
      signal: operation.signal,
    });
    expect(() => claim(ref)).toThrow(refusal.message);
    expect(references.size()).toBe(0);
  });

  it("refuses another plugin or another org, and the refused claim spends the reference", () => {
    for (const over of [{ plugin: "connector-openapi" }, { orgId: "org-b" }]) {
      const ref = issue();
      expect(() => claim(ref, over)).toThrow(refusal.message);
      // spent: not even the right plugin and org can claim it afterwards
      expect(() => claim(ref)).toThrow(refusal.message);
    }
  });

  it("matches the origin exactly: no other scheme, port, subdomain or suffix host", () => {
    const wrong = [
      "http://api.vendor.example/mcp",
      "https://api.vendor.example:8443/mcp",
      "https://eu.api.vendor.example/mcp",
      "https://api.vendor.example.evil.test/mcp",
      "https://vendor.example/mcp",
      "https://evilapi.vendor.example/mcp",
      "not a url",
    ];
    for (const url of wrong) {
      expect(() => claim(issue(), { url }), url).toThrow(refusal.message);
    }
    // the default port is the origin's own
    expect(claim(issue(), { url: "https://api.vendor.example:443/other?x=1" }).injection).toBe(
      BEARER,
    );
    const loopback = issue({ origins: ["http://127.0.0.1:4000"] });
    expect(claim(loopback, { url: "http://127.0.0.1:4000/" }).injection).toBe(BEARER);
  });

  it("refuses an unknown or malformed reference without revealing why", () => {
    expect(() => claim(`ccr_${"A".repeat(43)}`)).toThrow(refusal.message);
    expect(() => claim("whatever")).toThrow(refusal.message);
  });

  it("expires at its TTL on the monotonic clock, capped at a minute", () => {
    // performance.now only: a wall-clock change neither stretches nor cuts a reference's life
    vi.useFakeTimers({ toFake: ["performance"] });
    vi.setSystemTime(new Date("2026-12-12T00:00:00Z"));
    const short = issue({ ttlMs: 5_000 });
    const long = issue({ ttlMs: 10 * 60_000 });
    const fresh = issue({ ttlMs: 10 * 60_000 });
    vi.advanceTimersByTime(5_000);
    expect(() => claim(short)).toThrow(refusal.message);
    vi.advanceTimersByTime(CONNECTOR_REFERENCE_MAX_TTL_MS - 5_001);
    expect(claim(fresh).injection).toBe(BEARER);
    vi.advanceTimersByTime(1);
    expect(() => claim(long)).toThrow(refusal.message);
    expect(references.size()).toBe(0);
  });

  it("ignores the wall clock: moving it does not expire a reference", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const ref = issue({ ttlMs: 5_000 });
    vi.setSystemTime(Date.now() + 10 * 60_000);
    expect(claim(ref).injection).toBe(BEARER);
  });

  it("dies with its operation: an abort prunes every reference of it, and none is issued after", () => {
    const first = issue();
    const second = issue();
    const other = new AbortController();
    const kept = issue({ signal: other.signal });
    operation.abort();
    expect(references.size()).toBe(1);
    expect(() => claim(first)).toThrow(refusal.message);
    expect(() => claim(second)).toThrow(refusal.message);
    expect(() => issue()).toThrow(refusal.message);
    expect(claim(kept).injection).toBe(BEARER);
  });

  it("bounds the unclaimed references of one operation", () => {
    for (let i = 0; i < CONNECTOR_REFERENCES_PER_OPERATION; i++) issue();
    expect(() => issue()).toThrow(refusal.message);
    // another operation is not affected
    expect(issue({ signal: new AbortController().signal })).toMatch(/^ccr_/);
  });

  it("issues nothing without an origin, a plugin, an org or a positive TTL", () => {
    for (const over of [{ origins: [] }, { plugin: "" }, { orgId: "" }, { ttlMs: 0 }]) {
      expect(() => issue(over)).toThrow(refusal.message);
    }
  });
});

/** A connector whose endpoint schema is `schema` (open is never called here). */
const connectorWith = (schema: z.ZodTypeAny): Connector => ({
  kind: "test",
  endpointSchema: schema,
  open: async () => {
    throw new Error("not opened in this test");
  },
});

describe("connectorAuth", () => {
  let refreshes = 0;
  const warnings: { msg: string; fields?: unknown }[] = [];
  const log = { warn: (msg: string, fields?: unknown) => void warnings.push({ msg, fields }) };
  beforeEach(() => {
    refreshes = 0;
    warnings.length = 0;
  });

  it("refreshes only after a 401 for one of its references, and once per operation", async () => {
    const auth = authFor(marked, { url: `${API}/mcp` }, BEARER);
    // no 401 seen: nothing happens but a warning with closed fields
    await auth();
    await auth.onUnauthorized();
    expect(refreshes).toBe(0);
    expect(warnings).toEqual([
      {
        msg: "connector onUnauthorized without a 401 for its credential",
        fields: { plugin: "connector-mcp", orgId: "org-a" },
      },
    ]);
    // a 200 for a claimed reference is no 401 either; the warning is not repeated in one operation
    claim((await auth()).secretRef as string).observe?.(200);
    for (let i = 0; i < 20; i++) await auth.onUnauthorized();
    expect(refreshes).toBe(0);
    expect(warnings).toHaveLength(1);
    // a 401 for a claimed reference: one refresh
    claim((await auth()).secretRef as string).observe?.(401);
    await auth.onUnauthorized();
    expect(refreshes).toBe(1);
    // alternating auth and onUnauthorized 50 times, even with more 401s: still one
    for (let i = 0; i < 50; i++) {
      claim((await auth()).secretRef as string).observe?.(401);
      await auth.onUnauthorized();
    }
    expect(refreshes).toBe(1);
  });

  const marked = connectorWith(
    z.object({ url: credentialOrigin(z.url()), docs: z.url().optional() }),
  );

  const authFor = (
    connector: Connector,
    endpoint: unknown,
    injection: AuthInjection,
  ): ConnectorReferenceAuth =>
    connectorAuth({
      references,
      plugin: "connector-mcp",
      orgId: "org-a",
      connector,
      endpoint,
      injection: async () => injection,
      refresh: async () => {
        refreshes++;
      },
      log,
      signal: operation.signal,
      ttlMs: 30_000,
    });

  it("gives no reference when the connection authenticates with nothing", async () => {
    await expect(authFor(marked, { url: `${API}/mcp` }, { headers: {} })()).resolves.toEqual({});
    await expect(
      authFor(marked, { url: `${API}/mcp` }, { headers: {}, query: {} })(),
    ).resolves.toEqual({});
    expect(references.size()).toBe(0);
  });

  it("hands out a reference bound to the marked field's origin, never the value", async () => {
    const auth = authFor(marked, { url: `${API}/mcp`, docs: "https://docs.example/x" }, BEARER);
    const credential = await auth();
    expect(JSON.stringify(credential)).not.toContain("ref-canary");
    const ref = credential.secretRef as string;
    expect(() => claim(ref, { url: "https://docs.example/x" })).toThrow(refusal.message);
    const again = (await auth()).secretRef as string;
    expect(again).not.toBe(ref);
    expect(claim(again)).toMatchObject({ injection: BEARER, origins: [API] });
  });

  it("revokes the references nobody claimed when the operation ends", async () => {
    const auth = authFor(marked, { url: `${API}/mcp` }, BEARER);
    const used = (await auth()).secretRef as string;
    const unused = (await auth()).secretRef as string;
    expect(claim(used)).toMatchObject({ injection: BEARER });
    auth.end();
    expect(references.size()).toBe(0);
    expect(() => claim(unused)).toThrow(refusal.message);
  });

  it("names the fields to set when the endpoint sets no credential origin", async () => {
    const optional = connectorWith(
      z.object({ specUrl: z.url(), baseUrl: credentialOrigin(z.url()).optional() }),
    );
    const error = await authFor(optional, { specUrl: `${API}/spec.json` }, BEARER)().catch(
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(ToolError);
    expect((error as ToolError).message).toBe(
      "This connection has credentials but its endpoint sets no credential origin: set baseUrl.",
    );
    expect(references.size()).toBe(0);
  });

  it("says the connector declares no field when none is marked", async () => {
    const unmarked = connectorWith(z.object({ url: z.url() }));
    await expect(authFor(unmarked, { url: `${API}/mcp` }, BEARER)()).rejects.toThrow(
      "its connector declares no endpoint field that may receive them",
    );
  });
});

// The endpoint schemas of the released connector-mcp and connector-openapi (capybara-hq/plugins,
// `plugins/connector-mcp/src/session.ts` and `plugins/connector-openapi/src/endpoint.ts`), copied
// as they ship: they mark the field with zod meta `{ credentialOrigin: true }` directly. If either
// changes shape, the kernel must still derive these origins.
describe("released connector endpoint shapes", () => {
  const httpUrl = (raw: string) => /^https?:$/.test(new URL(raw).protocol);
  const mcp = connectorWith(
    z.object({
      url: z
        .url()
        .refine(httpUrl, { message: "URL must use http or https" })
        .meta({ credentialOrigin: true }),
      headers: z.record(z.string(), z.string()).default({}),
    }),
  );
  const openapi = connectorWith(
    z
      .object({
        specUrl: z.url().max(2000).refine(httpUrl).optional(),
        specText: z.string().min(1).optional(),
        baseUrl: z.url().max(2000).refine(httpUrl).meta({ credentialOrigin: true }).optional(),
        operations: z.array(z.string().min(1).max(200)).min(1).max(1000).optional(),
      })
      .strict()
      .superRefine(() => {}),
  );

  it("connector-mcp: the url's origin", () => {
    expect(
      connectorCredentialOrigins(mcp, { url: "https://mcp.vendor.example:8443/v1/mcp?x=1" }),
    ).toEqual({ origins: ["https://mcp.vendor.example:8443"], fields: ["url"] });
    expect(connectorCredentialOrigins(mcp, { url: "http://10.0.0.5/mcp" }).origins).toEqual([
      "http://10.0.0.5",
    ]);
  });

  it("connector-openapi: the baseUrl's origin, never the specUrl's", () => {
    expect(
      connectorCredentialOrigins(openapi, {
        specUrl: "https://docs.vendor.example/openapi.json",
        baseUrl: "https://api.vendor.example/v2/",
      }),
    ).toEqual({ origins: ["https://api.vendor.example"], fields: ["baseUrl"] });
    expect(
      connectorCredentialOrigins(openapi, { specUrl: "https://api.vendor.example/openapi.json" }),
    ).toEqual({ origins: [], fields: ["baseUrl"] });
  });

  it("a URL with user info or another scheme is no origin", () => {
    expect(connectorCredentialOrigins(mcp, { url: "https://u:p@mcp.example/x" }).origins).toEqual(
      [],
    );
    expect(connectorCredentialOrigins(mcp, { url: "ftp://mcp.example/x" }).origins).toEqual([]);
  });
});

describe("an isolated connector's credential origins through the kernel's wrappers", () => {
  // The registry hands callers the provides gate's shell (an Object.create of the provided object)
  // behind the in-flight tracker's Proxy, never the object the adapter registered: the registered
  // endpoint JSON Schema (with the credential-origin mark the compiled zod schema lacks) must still
  // be found through them.
  const registered = connectorEndpointJsonSchema(
    z.object({
      url: credentialOrigin(z.url()),
      headers: z.record(z.string(), z.string()).optional(),
    }),
  );
  const connector = isolatedConnector({
    kind: "mcp",
    endpointSchema: isolatedEndpointSchema(registered) as never,
    endpointJsonSchema: registered,
    inspect: false,
    send: async () => {
      throw new Error("not sent in this test");
    },
  });
  const served = trackCalls(Object.create(connector) as Connector, new InflightTracker("mcp"), {
    keys: ["provides:connector@1"],
  });

  it("reads the marked field through the gate shell and the in-flight Proxy", () => {
    expect(served).not.toBe(connector);
    expect(connectorCredentialOrigins(served, { url: "https://mcp.vendor.example/mcp" })).toEqual({
      origins: ["https://mcp.vendor.example"],
      fields: ["url"],
    });
  });
});
