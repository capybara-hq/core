import { describe, expect, it } from "vitest";
import { executionDecision } from "../../src/extensions/execution-realm.js";
import { ChildRegistrationLedger } from "../../src/extensions/isolated/child-registration.js";
import {
  decodeHttpRequest,
  decodeHttpResponse,
  encodeHttpRequest,
  encodeHttpResponse,
  ISOLATED_HTTP_BODY_MAX,
  ISOLATED_HTTP_ORIGIN,
  IsolatedHttpBodyTooLarge,
} from "../../src/extensions/isolated/codecs/http.js";
import { registeredCallbacks } from "../../src/extensions/isolated/revision.js";
import {
  HTTP_ROUTES_TEST_POINT,
  testIsolatedPointsFor,
} from "../../src/extensions/isolation-test-seam.js";
import { buildPermissionSet, permissionKeys } from "../../src/extensions/permission-set.js";
import { KERNEL_ISOLATION_TEST_SEAMS } from "../../src/lifecycle/tokens.js";

/** The isolated path of declared routes (plan task 3.2a): frames, child binding, checks, seam. */

describe("http.route frames", () => {
  it("carry a validated request to the child and its response back", async () => {
    const req = new Request("http://kernel.test/plugins/p/echo/c1?x=1", {
      method: "POST",
      headers: { "content-type": "application/json", "x-signature": "s" },
      body: '{"text":"hi"}',
    });
    const frame = await encodeHttpRequest(req, {
      params: { id: "c1" },
      query: { x: "1" },
      body: { text: "hi" },
    });
    expect(frame).toMatchObject({ method: "POST", url: "/plugins/p/echo/c1?x=1", raw: false });
    const { req: rebuilt, input } = decodeHttpRequest(
      structuredClone(frame),
      new AbortController().signal,
    );
    // the child's origin is canonical, never the request's host
    expect(new URL(rebuilt.url).origin).toBe(ISOLATED_HTTP_ORIGIN);
    expect(rebuilt.headers.get("x-signature")).toBe("s");
    expect(await rebuilt.text()).toBe('{"text":"hi"}');
    expect(input).toEqual({ params: { id: "c1" }, query: { x: "1" }, body: { text: "hi" } });

    const reply = await encodeHttpResponse(
      new Response("ok", { status: 201, headers: { "content-type": "text/plain" } }),
    );
    const res = decodeHttpResponse(structuredClone(reply));
    expect(res.status).toBe(201);
    expect(res.headers.get("content-type")).toBe("text/plain");
    expect(await res.text()).toBe("ok");
  });

  it("keep a raw body's exact bytes", async () => {
    const bytes = new Uint8Array([0, 255, 10, 13]);
    const req = new Request("http://kernel.test/plugins/p/hook", { method: "POST", body: bytes });
    const frame = await encodeHttpRequest(req, { params: {}, query: {}, body: bytes });
    const { input } = decodeHttpRequest(frame, new AbortController().signal);
    expect(input.body).toEqual(bytes);
  });

  it("refuse bodies over the isolated limit and malformed frames", async () => {
    const big = new Request("http://kernel.test/plugins/p/hook", {
      method: "POST",
      body: new Uint8Array(ISOLATED_HTTP_BODY_MAX + 1),
    });
    await expect(encodeHttpRequest(big, { params: {}, query: {} })).rejects.toBeInstanceOf(
      IsolatedHttpBodyTooLarge,
    );
    await expect(
      encodeHttpResponse(new Response(new Uint8Array(ISOLATED_HTTP_BODY_MAX + 1))),
    ).rejects.toBeInstanceOf(IsolatedHttpBodyTooLarge);
    expect(() =>
      decodeHttpRequest(
        { method: "TRACE", url: "/x", headers: [], params: {}, query: {}, raw: false },
        new AbortController().signal,
      ),
    ).toThrow();
    expect(() => decodeHttpResponse({ status: 101, headers: [], body: null })).toThrow();
    expect(() => decodeHttpResponse({ status: 200, headers: [], body: null, extra: 1 })).toThrow();
  });
});

describe("the child's registerRouter", () => {
  it("registers one http.route per key and answers a frame, with the org caller's config", async () => {
    const ledger = new ChildRegistrationLedger();
    const seen: unknown[] = [];
    ledger.runners().http.registerRouter({
      "GET /who": async (_req, caller) => {
        seen.push(caller);
        return Response.json({ ok: true });
      },
    });
    const [descriptor] = ledger.declarations;
    expect(descriptor).toMatchObject({ kind: "http.route", route: "GET /who" });
    const frame = await encodeHttpRequest(new Request("http://k/plugins/p/who"), {
      params: {},
      query: {},
    });
    const reply = await ledger.handler(descriptor?.id ?? "")(
      [frame, { access: "member", orgId: "o1", accountId: "a1", role: "member" }],
      new AbortController().signal,
      { region: "eu" },
    );
    expect(await decodeHttpResponse(reply).json()).toEqual({ ok: true });
    expect(seen).toEqual([
      { access: "member", orgId: "o1", accountId: "a1", role: "member", config: { region: "eu" } },
    ]);
  });
});

describe("the kernel's checks of a child's routes", () => {
  const report = { refused: () => {} };
  const declared = [
    { method: "GET", path: "/who", access: "public" },
    { method: "GET", path: "/events", access: "public", response: "stream" },
    { method: "GET", path: "/live", access: "public", response: "websocket" },
  ] as const;
  it("accept a declared unary route bound once", () => {
    expect(
      registeredCallbacks(
        [{ kind: "http.route", id: "http:0", route: "GET /who" }],
        [],
        report,
        declared,
      ),
    ).toHaveLength(1);
  });

  it("refuse an undeclared route, a streamed one, a socket and a route bound twice", () => {
    // stream and websocket routes stay refused on the isolated path until its handles land
    for (const [route, rule] of [
      ["GET /events", "stream route not isolatable yet"],
      ["GET /live", "websocket route not isolatable yet"],
    ]) {
      const rules: string[] = [];
      expect(() =>
        registeredCallbacks(
          [{ kind: "http.route", id: "http:0", route }],
          [],
          { refused: (_descriptor, r) => rules.push(r) },
          declared,
        ),
      ).toThrow();
      expect(rules).toEqual([rule]);
    }
    for (const list of [
      [{ kind: "http.route", id: "http:0", route: "GET /other" }],
      [
        { kind: "http.route", id: "http:0", route: "GET /who" },
        { kind: "http.route", id: "http:1", route: "GET /who" },
      ],
    ]) {
      expect(() => registeredCallbacks(list, [], report, declared)).toThrow();
    }
  });
});

describe("the isolation test seam for routes", () => {
  const purpose = { en: "Serves a route", zh: "提供路由" };
  const set = buildPermissionSet({
    provides: [],
    config: { deployment: [] },
    tables: [],
    permissions: { http: [{ method: "GET", path: "/who", access: "public" }] },
    purposes: new Map([["permissions.http.public:GET /who", purpose]]),
  });
  const keys = permissionKeys(set);

  it("lets permissions.http fit isolation only for a plugin the seam names", () => {
    const seams = {
      [KERNEL_ISOLATION_TEST_SEAMS]: { admission: { p: { httpRoutesFixture: true as const } } },
    };
    expect(testIsolatedPointsFor(seams, "p")).toEqual([HTTP_ROUTES_TEST_POINT]);
    expect(testIsolatedPointsFor(seams, "q")).toBeUndefined();
    const plain = executionDecision({ keys, server: true, host: "available" });
    const seamed = executionDecision({
      keys,
      server: true,
      host: "available",
      testIsolatedPoints: [HTTP_ROUTES_TEST_POINT],
    });
    expect(JSON.stringify(plain)).toMatch(/permissions\.http/);
    expect(JSON.stringify(seamed)).not.toMatch(/permissions\.http/);
  });
});
