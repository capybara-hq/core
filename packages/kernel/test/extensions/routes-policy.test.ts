import { describe, expect, it } from "vitest";
import type { ApiError } from "../../src/errors.js";
import {
  forwardedRequestHeaders,
  pathEscapes,
  queryObject,
  routeInput,
} from "../../src/extensions/routes/request.js";
import {
  kernelResponseHeaders,
  locationAllowed,
  policeResponse,
  ResponsePolicyError,
} from "../../src/extensions/routes/response-policy.js";

describe("declared route requests (plan task 3.2a)", () => {
  it("refuses encoded separators and dot segments", () => {
    expect(pathEscapes("/plugins/p/a%2Fb", "/plugins/p/a/b")).toBe(true);
    expect(pathEscapes("/plugins/p/a%5cb", "/plugins/p/a\\b")).toBe(true);
    expect(pathEscapes("/plugins/p/%2e%2e/x", "/plugins/p/../x")).toBe(true);
    expect(pathEscapes("/plugins/p/../x", "/plugins/p/../x")).toBe(true);
    expect(pathEscapes("/plugins/p/./x", "/plugins/p/./x")).toBe(true);
    expect(pathEscapes("/plugins/p/%6Frgs/x", "/plugins/p/orgs/x")).toBe(false);
    expect(pathEscapes("/plugins/p/a.b/x", "/plugins/p/a.b/x")).toBe(false);
  });

  it("forwards the default headers and the declared ones, never a privileged one", () => {
    const headers = forwardedRequestHeaders(
      { headers: ["x-signature", "cookie"] },
      {
        accept: "text/html",
        cookie: "a=1",
        authorization: "Bearer x",
        "x-signature": "s",
        "x-forwarded-for": "1.2.3.4",
        "user-agent": ["a", "b"],
      },
    );
    expect(Object.fromEntries(headers)).toEqual({
      accept: "text/html",
      "x-signature": "s",
      "user-agent": "a, b",
    });
  });

  it("parses the query, repeated names as lists", () => {
    expect(queryObject("?a=1&b=2&a=3")).toEqual({ a: ["1", "3"], b: "2" });
    expect(queryObject("")).toEqual({});
  });

  it("validates params, query and a JSON body against the declared schemas", () => {
    const declaration = {
      method: "POST",
      path: "/cards/:id",
      access: "embed",
      schema: {
        params: {
          type: "object",
          properties: { id: { type: "string", maxLength: 36 } },
          required: ["id"],
        },
        query: { type: "object", properties: { limit: { type: "string" } } },
        body: {
          type: "object",
          properties: { title: { type: "string" } },
          required: ["title"],
          additionalProperties: false,
        },
      },
    } as const;
    const ok = routeInput(
      "POST /cards/:id",
      declaration,
      "POST",
      { id: "c1" },
      "?limit=5",
      Buffer.from('{"title":"t"}'),
    );
    expect(ok).toEqual({ params: { id: "c1" }, query: { limit: "5" }, body: { title: "t" } });
    const refused = (body: string, params = { id: "c1" }) => {
      try {
        routeInput("POST /cards/:id", declaration, "POST", params, "", Buffer.from(body));
        return undefined;
      } catch (error) {
        return error as ApiError;
      }
    };
    expect(refused('{"title":1}')?.code).toBe("validation_failed");
    expect(refused('{"title":"t","extra":1}')?.message).toMatch(/body/);
    expect(refused("not json")?.message).toMatch(/not valid JSON/);
    expect(refused('{"title":"t"}', { id: "x".repeat(40) })?.message).toMatch(/params/);
    // the message names paths, never the values sent
    expect(refused('{"title":"secret-value-1"}', { id: "x".repeat(40) })?.message).not.toMatch(
      /secret-value-1/,
    );
  });

  it("keeps a raw body's exact bytes and enforces the route's request limit", () => {
    const declaration = {
      method: "POST",
      path: "/hook",
      access: "public",
      body: "raw",
      limits: { requestBytes: 8 },
    } as const;
    const bytes = Buffer.from('{ "a": 1 }'.slice(0, 8));
    expect(routeInput("POST /hook", declaration, "POST", {}, "", bytes).body).toEqual(
      new Uint8Array(bytes),
    );
    expect(() =>
      routeInput("POST /hook", declaration, "POST", {}, "", Buffer.alloc(9)),
    ).toThrowError(expect.objectContaining({ code: "payload_too_large" }));
  });
});

describe("declared route responses (plan task 3.2a)", () => {
  it("allows a location only within the extension, resolved against the request path (L1)", () => {
    const at = "/plugins/p/a/b";
    expect(locationAllowed("next", "p", at)).toBe(true);
    expect(locationAllowed("./c?x=1", "p", at)).toBe(true);
    expect(locationAllowed("../c", "p", at)).toBe(true);
    expect(locationAllowed("/plugins/p/next", "p", at)).toBe(true);
    // a relative ../ that climbs out of the extension is refused, as a browser would resolve it
    expect(locationAllowed("../../../api/v1/x", "p", at)).toBe(false);
    expect(locationAllowed("../../other/x", "p", at)).toBe(false);
    expect(locationAllowed("/plugins/p/../q/x", "p", at)).toBe(false);
    expect(locationAllowed("/plugins/pq/x", "p", at)).toBe(false);
    expect(locationAllowed("/api/v1/me", "p", at)).toBe(false);
    expect(locationAllowed("//evil.example", "p", at)).toBe(false);
    expect(locationAllowed("https://evil.example", "p", at)).toBe(false);
    expect(locationAllowed("javascript:alert(1)", "p", at)).toBe(false);
    expect(locationAllowed("/\\evil.example", "p", at)).toBe(false);
  });

  it("sandboxes HTML responses outside /ui/; /ui/ pages get the proxy's embed sandbox (L2)", () => {
    const csp = (path: string, type: string | null) =>
      Object.fromEntries(kernelResponseHeaders(path, type))["content-security-policy"];
    expect(csp("/x", "text/html; charset=utf-8")).toBe(
      "frame-ancestors 'none'; sandbox allow-forms",
    );
    expect(csp("/x", null)).toBe("frame-ancestors 'none'; sandbox allow-forms");
    expect(csp("/x", "application/json")).toBe("frame-ancestors 'none'");
    expect(csp("/ui/page", "text/html")).toBe("frame-ancestors 'self'");
    expect(csp("/ui/app.js", "text/javascript")).toBe("frame-ancestors 'self'");
  });

  it("bounds a unary body, and passes a stream through", async () => {
    const big = new Response(new Uint8Array(10));
    await expect(
      policeResponse(big, "p", { path: "/x", limits: { responseBytes: 9 } }, "/plugins/p/x"),
    ).rejects.toBeInstanceOf(ResponsePolicyError);
    const fits = await policeResponse(new Response("hello"), "p", { path: "/x" }, "/plugins/p/x");
    expect(fits.body).toEqual(new TextEncoder().encode("hello"));
    const stream = await policeResponse(
      new Response("s"),
      "p",
      { path: "/x", response: "stream" },
      "/plugins/p/x",
    );
    expect(stream.body).toBeInstanceOf(ReadableStream);
    // a proxy in front of the kernel must not buffer it (plan task 3.2b)
    expect(stream.headers).toContainEqual(["x-accel-buffering", "no"]);
  });
});
