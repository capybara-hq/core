import type { RouteSocket, RouteSocketMessage } from "@capybara-hq/plugin-sdk";
import { describe, expect, it, vi } from "vitest";
import { executionDecision } from "../../src/extensions/execution-realm.js";
import {
  bodyPuller,
  childRouteSocket,
  responseWriter,
} from "../../src/extensions/isolated/child-http.js";
import { ISOLATED_STREAM_CHUNK } from "../../src/extensions/isolated/child-protocol.js";
import { ChildRegistrationLedger } from "../../src/extensions/isolated/child-registration.js";
import type { InvokeBroker } from "../../src/extensions/isolated/child-streams.js";
import {
  decodeHttpRequest,
  decodeHttpResponse,
  encodeHttpRequest,
  encodeHttpResponse,
  ISOLATED_HTTP_BODY_MAX,
  ISOLATED_HTTP_ORIGIN,
} from "../../src/extensions/isolated/codecs/http.js";
import {
  HTTP_EXCHANGE_WAIT_MS,
  HttpExchange,
} from "../../src/extensions/isolated/http-exchange.js";
import { registeredCallbacks } from "../../src/extensions/isolated/revision.js";
import {
  HTTP_ROUTES_TEST_POINT,
  testIsolatedPointsFor,
} from "../../src/extensions/isolation-test-seam.js";
import { buildPermissionSet, permissionKeys } from "../../src/extensions/permission-set.js";
import { KERNEL_ISOLATION_TEST_SEAMS } from "../../src/lifecycle/tokens.js";

/**
 * The isolated path of declared routes (plan tasks 3.2a, 3.2b): frames, pulled bodies, written
 * responses, sockets, child binding, checks, seam.
 */

/** A broker that hands the child's `http.*` calls straight to the kernel's exchange. */
function loopback(exchange: HttpExchange, waitMs = HTTP_EXCHANGE_WAIT_MS): InvokeBroker {
  return async <T>(
    domain: string,
    method: string,
    args: unknown[],
    _signal?: AbortSignal | null,
    bytes?: Uint8Array,
  ) =>
    (await exchange.dispatch(
      `${domain}.${method}`,
      bytes ? [...args, bytes] : args,
      new AbortController().signal,
      waitMs,
    )) as T;
}

/** Reads a stream whole. */
async function drain(body: ReadableStream<Uint8Array>): Promise<Buffer> {
  const chunks: Uint8Array[] = [];
  for await (const chunk of body) chunks.push(chunk);
  return Buffer.concat(chunks);
}

describe("http.route frames", () => {
  it("carry a validated request to the child and its response back", async () => {
    const req = new Request("http://kernel.test/plugins/p/echo/c1?x=1", {
      method: "POST",
      headers: { "content-type": "application/json", "x-signature": "s" },
      body: '{"text":"hi"}',
    });
    const { frame, pulled } = await encodeHttpRequest(
      req,
      { params: { id: "c1" }, query: { x: "1" }, body: { text: "hi" } },
      "unary",
    );
    expect(pulled).toBeUndefined();
    expect(frame).toMatchObject({ method: "POST", url: "/plugins/p/echo/c1?x=1", raw: false });
    const unused = loopback(new HttpExchange());
    const { req: rebuilt, input } = await decodeHttpRequest(
      structuredClone(frame),
      new AbortController().signal,
      bodyPuller(unused),
    );
    // the child's origin is canonical, never the request's host
    expect(new URL(rebuilt.url).origin).toBe(ISOLATED_HTTP_ORIGIN);
    expect(rebuilt.headers.get("x-signature")).toBe("s");
    expect(await rebuilt.text()).toBe('{"text":"hi"}');
    expect(input).toEqual({ params: { id: "c1" }, query: { x: "1" }, body: { text: "hi" } });

    const reply = await encodeHttpResponse(
      new Response("ok", { status: 201, headers: { "content-type": "text/plain" } }),
      "unary",
      responseWriter(unused),
      ISOLATED_STREAM_CHUNK,
    );
    const res = decodeHttpResponse(structuredClone(reply));
    expect(res.status).toBe(201);
    expect(res.headers.get("content-type")).toBe("text/plain");
    expect(await res.text()).toBe("ok");
  });

  it("keep a raw body's exact bytes", async () => {
    const bytes = new Uint8Array([0, 255, 10, 13]);
    const req = new Request("http://kernel.test/plugins/p/hook", { method: "POST", body: bytes });
    const { frame } = await encodeHttpRequest(req, { params: {}, query: {}, body: bytes }, "unary");
    const { input } = await decodeHttpRequest(
      frame,
      new AbortController().signal,
      bodyPuller(loopback(new HttpExchange())),
    );
    expect(input.body).toEqual(bytes);
  });

  it("refuse malformed frames", async () => {
    const pull = bodyPuller(loopback(new HttpExchange()));
    await expect(
      decodeHttpRequest(
        {
          method: "TRACE",
          mode: "unary",
          url: "/x",
          headers: [],
          params: {},
          query: {},
          raw: false,
        },
        new AbortController().signal,
        pull,
      ),
    ).rejects.toThrow();
    expect(() => decodeHttpResponse({ status: 101, headers: [], body: null })).toThrow();
    expect(() => decodeHttpResponse({ status: 200, headers: [], body: null, extra: 1 })).toThrow();
  });
});

describe("bodies over the frame limit and written responses (plan task 3.2b)", () => {
  it("lets the child pull a 1 MiB request body in chunks", async () => {
    const body = new Uint8Array(1024 * 1024).map((_, i) => i % 251);
    const req = new Request("http://kernel.test/plugins/p/hook", { method: "POST", body });
    const { frame, pulled } = await encodeHttpRequest(
      req,
      { params: {}, query: {}, body },
      "unary",
    );
    expect(frame.body).toBeUndefined();
    expect(frame.bodyBytes).toBe(body.byteLength);
    const exchange = new HttpExchange(pulled);
    const { input } = await decodeHttpRequest(
      frame,
      new AbortController().signal,
      bodyPuller(loopback(exchange)),
    );
    expect(Buffer.from(input.body as Uint8Array).equals(Buffer.from(body))).toBe(true);
  });

  it("parses a pulled JSON body in the child", async () => {
    const text = JSON.stringify({ blob: "x".repeat(ISOLATED_HTTP_BODY_MAX) });
    const req = new Request("http://kernel.test/plugins/p/doc", { method: "POST", body: text });
    const { frame, pulled } = await encodeHttpRequest(
      req,
      { params: {}, query: {}, body: JSON.parse(text) },
      "unary",
    );
    expect(frame.json).toBeUndefined();
    const { input } = await decodeHttpRequest(
      frame,
      new AbortController().signal,
      bodyPuller(loopback(new HttpExchange(pulled))),
    );
    expect(input.body).toEqual(JSON.parse(text));
  });

  it("writes a 4 MiB unary response through the exchange, one taken chunk at a time", async () => {
    const big = new Uint8Array(4 * 1024 * 1024).map((_, i) => i % 13);
    const exchange = new HttpExchange();
    const reply = encodeHttpResponse(
      new Response(big, { headers: { "content-type": "application/octet-stream" } }),
      "unary",
      responseWriter(loopback(exchange)),
      ISOLATED_STREAM_CHUNK,
    );
    const head = await exchange.head;
    expect(head.status).toBe(200);
    const got = await drain(exchange.body);
    expect(await reply).toEqual({ written: true });
    expect(got.equals(Buffer.from(big))).toBe(true);
  });

  it("holds a writer until the consumer reads (backpressure), answering waits meanwhile", async () => {
    const exchange = new HttpExchange();
    let written = 0;
    const writer = responseWriter(loopback(exchange, 5));
    const done = (async () => {
      await writer.respond(200, [["content-type", "text/event-stream"]]);
      for (let i = 0; i < 3; i++) {
        await writer.write(new TextEncoder().encode(`data: ${i}\n\n`));
        written += 1;
      }
      await writer.end();
    })();
    await exchange.head;
    const reader = exchange.body.getReader();
    // nothing is taken before the consumer reads: the first write waits (several 5 ms waits)
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(written).toBe(0);
    expect(new TextDecoder().decode((await reader.read()).value)).toBe("data: 0\n\n");
    expect(new TextDecoder().decode((await reader.read()).value)).toBe("data: 1\n\n");
    expect(new TextDecoder().decode((await reader.read()).value)).toBe("data: 2\n\n");
    await done;
    expect((await reader.read()).done).toBe(true);
  });

  it("writes a stream route at once and refuses writes after its consumer cancelled", async () => {
    const exchange = new HttpExchange();
    let push!: ReadableStreamDefaultController<Uint8Array>;
    const source = new ReadableStream<Uint8Array>({
      start(c) {
        push = c;
      },
    });
    const reply = encodeHttpResponse(
      new Response(source),
      "stream",
      responseWriter(loopback(exchange)),
      ISOLATED_STREAM_CHUNK,
    );
    push.enqueue(new TextEncoder().encode("first"));
    await exchange.head;
    const reader = exchange.body.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toBe("first");
    await reader.cancel();
    push.enqueue(new TextEncoder().encode("late"));
    await expect(reply).rejects.toThrow();
  });

  it("settles an idle stream route at once when its invocation aborts, cancelling its body (#1519 P3.2)", async () => {
    // an SSE route waiting for its next event: before, the read never returned, the invocation
    // outlived the kernel's cancel grace and the kernel ended the whole lane
    const exchange = new HttpExchange();
    let push!: ReadableStreamDefaultController<Uint8Array>;
    const cancelled = vi.fn();
    const source = new ReadableStream<Uint8Array>({
      start(c) {
        push = c;
      },
      cancel: cancelled,
    });
    const call = new AbortController();
    const reply = encodeHttpResponse(
      new Response(source),
      "stream",
      responseWriter(loopback(exchange)),
      ISOLATED_STREAM_CHUNK,
      call.signal,
    );
    push.enqueue(new TextEncoder().encode(": subscribed\n\n"));
    await exchange.head;
    const reader = exchange.body.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toBe(": subscribed\n\n");
    // nothing more arrives; the client goes away
    call.abort();
    await expect(reply).rejects.toThrow();
    expect(cancelled).toHaveBeenCalledOnce();
    // a unary response aborted before its body ended settles the same way
    const unary = new AbortController();
    const pending = encodeHttpResponse(
      new Response(new ReadableStream<Uint8Array>()),
      "unary",
      responseWriter(loopback(new HttpExchange())),
      ISOLATED_STREAM_CHUNK,
      unary.signal,
    );
    unary.abort();
    await expect(pending).rejects.toThrow();
  });

  it("lets one call at a time wait for write credit: concurrent waits are refused (#1859 M1)", async () => {
    const exchange = new HttpExchange();
    const signal = new AbortController().signal;
    exchange.dispatch("http.respond", [200, []], signal);
    // nothing reads: the write waits, then answers waiting (5 ms here)
    await expect(exchange.dispatch("http.write", [new Uint8Array(4)], signal, 5)).resolves.toEqual({
      waiting: true,
    });
    const waits = Array.from({ length: 5 }, () =>
      Promise.resolve()
        .then(() => exchange.dispatch("http.wait", [], signal, 60_000))
        .then(
          () => "accepted",
          (e: { code?: string }) => e.code,
        ),
    );
    // a write while the wait holds the credit slot is refused as well
    await expect(
      Promise.resolve().then(() => exchange.dispatch("http.write", [new Uint8Array(1)], signal)),
    ).rejects.toMatchObject({ code: "refused" });
    // the reader takes the chunk: the one accepted wait resolves
    const reader = exchange.body.getReader();
    await reader.read();
    const outcomes = await Promise.all(waits);
    expect(outcomes.filter((o) => o === "accepted")).toHaveLength(1);
    expect(outcomes.filter((o) => o === "refused")).toHaveLength(4);
  });

  it("refuses every late http call once the invocation ended or was aborted (#1859 L1)", async () => {
    const live = new AbortController();
    const calls: [string, unknown[]][] = [
      ["http.read", []],
      ["http.respond", [200, []]],
      ["http.write", [new Uint8Array(1)]],
      ["http.wait", []],
      ["http.end", []],
      ["http.ws.send", ["x"]],
      ["http.ws.receive", []],
      ["http.ws.close", [1000, ""]],
    ];
    const late = async (exchange: HttpExchange, signal: AbortSignal) => {
      for (const [name, args] of calls) {
        await expect(
          Promise.resolve().then(() => exchange.dispatch(name, args, signal)),
          name,
        ).rejects.toMatchObject({ code: "refused" });
      }
    };
    // ended (the reply settled, or the socket's invocation answered)
    const ended = new HttpExchange(new Uint8Array(200_000));
    ended.finish();
    await late(ended, live.signal);
    // aborted or revoked: the call's own signal is aborted (it links the grant and the lane)
    const aborted = new AbortController();
    aborted.abort();
    await late(new HttpExchange(new Uint8Array(200_000)), aborted.signal);
  });

  it("refuses a second head, a write before the head and a chunk over the credit", async () => {
    const exchange = new HttpExchange();
    const signal = new AbortController().signal;
    expect(() => exchange.dispatch("http.write", [new Uint8Array(1)], signal)).toThrow();
    exchange.dispatch("http.respond", [200, []], signal);
    expect(() => exchange.dispatch("http.respond", [200, []], signal)).toThrow();
    expect(() =>
      exchange.dispatch("http.write", [new Uint8Array(ISOLATED_STREAM_CHUNK + 1)], signal),
    ).toThrow();
    expect(() => exchange.dispatch("http.read", [], signal)).toThrow();
  });
});

describe("isolated websocket routes (plan task 3.2b)", () => {
  /** A kernel-side socket double with a client end. */
  function kernelSocket() {
    const messageListeners: ((m: RouteSocketMessage) => void)[] = [];
    const closeListeners: ((code: number, reason: string) => void)[] = [];
    const ac = new AbortController();
    const sent: RouteSocketMessage[] = [];
    let closedCode: number | undefined;
    const socket: RouteSocket = {
      signal: ac.signal,
      send: (m) => sent.push(m),
      close: (code = 1000, reason = "") => {
        closedCode = code;
        client.close(code, reason);
      },
      onMessage: (l) => messageListeners.push(l),
      onClose: (l) => closeListeners.push(l),
    };
    const client = {
      say: (m: RouteSocketMessage) => {
        for (const l of messageListeners) l(m);
      },
      close: (code: number, reason: string) => {
        if (ac.signal.aborted) return;
        ac.abort();
        for (const l of closeListeners) l(code, reason);
      },
    };
    return { socket, client, sent, closedCode: () => closedCode };
  }

  it("echoes text and bytes through the kernel's socket and ends when the client closes", async () => {
    const k = kernelSocket();
    const exchange = new HttpExchange(undefined, k.socket);
    const { socket, closed } = childRouteSocket(loopback(exchange, 5));
    const codes: number[] = [];
    // a message before the handler listens is held
    k.client.say("early");
    await new Promise<void>((resolve) => setImmediate(resolve));
    socket.onMessage((m) => socket.send(typeof m === "string" ? `echo ${m}` : m));
    socket.onClose((code) => codes.push(code));
    k.client.say(new Uint8Array([1, 2, 3]));
    await vi.waitFor(() => expect(k.sent).toHaveLength(2));
    expect(k.sent).toEqual(["echo early", new Uint8Array([1, 2, 3])]);
    k.client.close(1000, "bye");
    await closed;
    expect(codes).toEqual([1000]);
    expect(socket.signal.aborted).toBe(true);
  });

  it("closes through the kernel with an allowed code only", async () => {
    const k = kernelSocket();
    const exchange = new HttpExchange(undefined, k.socket);
    const { socket, closed } = childRouteSocket(loopback(exchange, 5));
    expect(() => socket.close(1001)).toThrow(RangeError);
    socket.close(4000, "done");
    await closed;
    expect(k.closedCode()).toBe(4000);
  });
});

describe("the kernel's checks of a child's routes", () => {
  const report = { refused: () => {} };
  const declared = [
    { method: "GET", path: "/who", access: "public" },
    { method: "GET", path: "/events", access: "public", response: "stream" },
    { method: "GET", path: "/live", access: "public", response: "websocket" },
  ] as const;
  it("accept a declared route of every response mode bound once (plan task 3.2b)", () => {
    expect(
      registeredCallbacks(
        [
          { kind: "http.route", id: "http:0", route: "GET /who" },
          { kind: "http.route", id: "http:1", route: "GET /events" },
          { kind: "http.route", id: "http:2", route: "GET /live" },
        ],
        [],
        report,
        declared,
      ),
    ).toHaveLength(3);
  });

  it("refuse an undeclared route and a route bound twice", () => {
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
