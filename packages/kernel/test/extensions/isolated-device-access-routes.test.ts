import {
  DEVICE_LOOPBACK_PORTS_KEY,
  type DeviceAccessCtx,
  DeviceAccessError,
} from "@capybara-hq/plugin-sdk";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  type DeviceAccessRoute,
  type KernelExtensionContext,
  setRouteDeviceAccess,
} from "../../src/ctx/create-ctx.js";
import type { ExtensionEffects } from "../../src/ctx/durable-effects.service.js";
import { ApiError, ERROR_CODES, type ErrorCode } from "../../src/errors.js";
import { createIsolatedBroker } from "../../src/extensions/isolated/broker.js";
import {
  childDeviceAccess,
  type DeviceAccessInvocation,
} from "../../src/extensions/isolated/child-device-access.js";
import {
  DEVICE_ACCESS_NOT_OWNER_TEXT,
  DEVICE_ROUTE_API_ERRORS,
  DEVICE_ROUTE_METHODS,
  deviceRouteReplyValue,
} from "../../src/extensions/isolated/codecs/device-access.js";
import { CodecSinkBudget } from "../../src/extensions/isolated/codecs/index.js";
import type { Invocation } from "../../src/extensions/isolated/lanes.js";
import { IsolationObserver } from "../../src/extensions/isolated/metrics.js";
import { routeScopeOf } from "../../src/extensions/isolated/revision.js";
import { RpcByteChunk } from "../../src/extensions/isolated/rpc.js";
import { createLogger } from "../../src/log.js";
import { attachCallScope, markCallLive } from "../../src/tools/call-scope.js";
import {
  bindViewerCaller,
  type ViewerSnapshot,
  withViewerCaller,
} from "../../src/ui/viewer-binding.js";

// The viewer device access methods of a unary route invocation (5.1e PR 3b): the host admits only
// an org embed caller with a conversation, runs the revision's route ctx with the route's viewer
// snapshot and deadline on the host's own scope, and lets only allowlisted ApiError codes cross.

const backend = {
  streamTicket: vi.fn(async (..._args: unknown[]): Promise<unknown> => ticket),
  addNetworkHosts: vi.fn(async (..._args: unknown[]): Promise<unknown> => undefined),
  answerHandoff: vi.fn(async (..._args: unknown[]): Promise<unknown> => undefined),
  grantLoopbackPort: vi.fn(async (..._args: unknown[]): Promise<unknown> => grant),
  revokeLoopbackPort: vi.fn(async (..._args: unknown[]): Promise<unknown> => undefined),
  siteGrants: vi.fn(async (..._args: unknown[]): Promise<unknown> => []),
  revokeSiteGrant: vi.fn(async (..._args: unknown[]): Promise<unknown> => undefined),
  request: vi.fn(async (..._args: unknown[]): Promise<unknown> => new Uint8Array([7, 8])),
};
const routes: DeviceAccessRoute[] = [];
const ticket = {
  url: "https://capybara.example.com/stream/x",
  expiresAt: "2999-01-01T00:00:00.000Z",
};
const grant = {
  port: 3000,
  source: "owner-panel",
  expiresAt: "2999-01-01T00:00:00.000Z",
  database: false,
};
const ctx = {
  log: createLogger("info", { write: () => {} }),
} as unknown as KernelExtensionContext;
setRouteDeviceAccess(ctx, (route: DeviceAccessRoute) => {
  routes.push(route);
  return backend as unknown as DeviceAccessCtx;
});
const signal = new AbortController().signal;
let broker: ReturnType<typeof createIsolatedBroker>;

const own = { orgId: "org-a", accountId: "owner", conversationId: "conv-1" };
const viewer: ViewerSnapshot = Object.freeze({
  ...own,
  extension: "fixture",
  contribution: "viewer",
  binding: "binding-1",
});
function caller(overrides: Record<string, unknown> = {}) {
  return {
    access: "embed",
    scope: "org",
    ...own,
    role: "member",
    contribution: "viewer",
    exp: Math.floor(Date.now() / 1000) + 300,
    config: {},
    ...overrides,
  };
}
function routed(
  extra: Partial<Invocation> = {},
  route: Partial<NonNullable<Invocation["route"]>> = {},
): Invocation {
  return {
    mode: "org",
    orgId: "org-a",
    role: "api",
    cleanup: new Set(),
    signal: new AbortController().signal,
    route: {
      caller: caller(),
      viewer,
      deadline: performance.now() + 30_000,
      ...route,
    },
    ...extra,
  } as Invocation;
}
const call = (method: string, frame: Record<string, unknown>, scope = routed(), bytes?: unknown) =>
  broker(
    `broker.deviceAccess.route.${method}`,
    bytes === undefined ? [{ scope: own, ...frame }] : [{ scope: own, ...frame }, bytes],
    scope,
    signal,
  );

beforeEach(() => {
  vi.clearAllMocks();
  routes.length = 0;
  broker = createIsolatedBroker({
    ctx,
    modelUploadBudget: new CodecSinkBudget(1024 * 1024),
    observer: new IsolationObserver("isolated-fixture", "test", () => "other"),
    plugin: "isolated-fixture",
    current: () => true,
    network: async () => false,
    effects: () => ({}) as unknown as ExtensionEffects,
    keys: () => {
      throw new Error("No keyring in this fixture");
    },
  });
});

describe("route viewer methods of an isolated child (5.1e PR 3b)", () => {
  it("runs each method on the host's scope with the route's viewer and deadline", async () => {
    const scope = routed();
    await expect(call("streamTicket", { service: "browser" }, scope)).resolves.toEqual({
      ok: true,
      value: ticket,
    });
    expect(backend.streamTicket).toHaveBeenCalledWith({ ...own, service: "browser" });
    expect(routes[0]).toEqual({ viewer, deadline: scope.route?.deadline });
    await expect(
      call("grantLoopbackPort", { service: "browser", port: 3000 }, scope),
    ).resolves.toEqual({ ok: true, value: grant });
    expect(backend.grantLoopbackPort).toHaveBeenCalledWith({
      ...own,
      service: "browser",
      port: 3000,
    });
    await expect(
      call("revokeLoopbackPort", { service: "browser", port: 3000 }, scope),
    ).resolves.toEqual({ ok: true });
    await expect(call("siteGrants", { service: "browser" }, scope)).resolves.toEqual({
      ok: true,
      value: [],
    });
    await expect(
      call(
        "revokeSiteGrant",
        { service: "browser", origin: "https://a.test", action: "evaluate" },
        scope,
      ),
    ).resolves.toEqual({ ok: true });
    await expect(
      call(
        "answerHandoff",
        { callId: "call-1", handoffConversationId: "conv-1", done: true },
        scope,
      ),
    ).resolves.toEqual({ ok: true });
    expect(backend.answerHandoff).toHaveBeenCalledWith({
      ...own,
      callId: "call-1",
      handoffConversationId: "conv-1",
      done: true,
    });
  });

  it("refuses outside an org embed route with a conversation, and any differing scope field", async () => {
    const live = {
      orgId: "org-a",
      accountId: "owner",
      ownerAccountId: "owner",
      conversationId: "conv-1",
      callId: "c",
    };
    attachCallScope(live as never, undefined, { watch: false });
    markCallLive(live as never);
    const refusals: Invocation[] = [
      // no route: a tool, watcher, target or setup invocation
      { ...routed(), route: undefined } as unknown as Invocation,
      // a route invocation that also carries a tool or watcher call: no grant from a tool (g)
      routed({ toolCall: live }),
      routed({ watchCall: live }),
      routed({}, { caller: { access: "public" } }),
      routed({}, { caller: caller({ scope: "platform" }) }),
      routed({}, { caller: caller({ conversationId: undefined }) }),
      routed({}, { caller: caller({ conversationId: "" }) }),
      routed({}, { caller: caller({ orgId: "org-b" }) }),
      routed({ orgId: "org-b" }),
      routed({}, { deadline: performance.now() - 1 }),
      // an embed token past its expiry at the point of use (#2275 F4)
      routed({}, { caller: caller({ exp: Math.floor(Date.now() / 1000) - 1 }) }),
    ];
    for (const scope of refusals)
      await expect(
        call("grantLoopbackPort", { service: "browser", port: 3000 }, scope),
      ).rejects.toMatchObject({ code: "refused" });
    for (const changed of [
      { accountId: "someone-else" },
      { orgId: "org-b" },
      { conversationId: "conv-2" },
    ])
      await expect(
        broker(
          "broker.deviceAccess.route.streamTicket",
          [{ scope: { ...own, ...changed }, service: "browser" }],
          routed(),
          signal,
        ),
      ).rejects.toMatchObject({ code: "refused" });
    // an extra frame field is not part of the frame
    await expect(
      call("streamTicket", { service: "browser", deviceId: "dev-9" }),
    ).rejects.toMatchObject({ name: "IsolatedRpcError", code: "invalid" });
    expect(backend.grantLoopbackPort).not.toHaveBeenCalled();
    expect(backend.streamTicket).not.toHaveBeenCalled();
  });

  it("lets each allowlisted ApiError cross with its status, and refuses everything else", async () => {
    for (const [method, codes] of Object.entries(DEVICE_ROUTE_API_ERRORS))
      for (const [code, status] of Object.entries(codes)) {
        backend[method as "addNetworkHosts" | "answerHandoff"].mockRejectedValueOnce(
          new ApiError(code as ErrorCode, "secret backend detail"),
        );
        const frame =
          method === "addNetworkHosts"
            ? { hosts: ["a.test"] }
            : { callId: "call-1", handoffConversationId: "conv-1", done: true };
        await expect(call(method, frame)).resolves.toEqual({
          ok: false,
          error: { kind: "api", code, status },
        });
      }
    // a code listed for another method, an unlisted code, a TypeError, any other error
    const refused: [string, Record<string, unknown>, unknown][] = [
      ["addNetworkHosts", { hosts: ["a.test"] }, new ApiError("question.not_found", "x")],
      [
        "answerHandoff",
        { callId: "c", handoffConversationId: "conv-1", done: true },
        new ApiError("device.network_not_allowed", "x"),
      ],
      [
        "answerHandoff",
        { callId: "c", handoffConversationId: "conv-1", done: true },
        new ApiError("conversation.not_found", "x"),
      ],
      ["addNetworkHosts", { hosts: ["a.test"] }, new TypeError("wildcard")],
      ["streamTicket", { service: "browser" }, new ApiError("forbidden", "x")],
      ["streamTicket", { service: "browser" }, new Error("database down")],
    ];
    for (const [method, frame, error] of refused) {
      backend[method as "addNetworkHosts"].mockRejectedValueOnce(error);
      await expect(call(method, frame)).rejects.toMatchObject({ code: "refused" });
    }
    // a DeviceAccessError still crosses in its fixed form
    backend.grantLoopbackPort.mockRejectedValueOnce(
      new DeviceAccessError("loopback_unavailable", "secret detail"),
    );
    await expect(call("grantLoopbackPort", { service: "browser", port: 3000 })).resolves.toEqual({
      ok: false,
      error: { kind: "access", code: "loopback_unavailable", message: "Device access was refused" },
    });
  });

  it("registers each allowlisted status as the code's own", () => {
    for (const codes of Object.values(DEVICE_ROUTE_API_ERRORS))
      for (const [code, status] of Object.entries(codes))
        expect(ERROR_CODES[code as ErrorCode], code).toBe(status);
    // only route methods carry an allowlist
    for (const method of Object.keys(DEVICE_ROUTE_API_ERRORS))
      expect(DEVICE_ROUTE_METHODS).toContain(method);
  });

  it("rebuilds an allowlisted failure as an ApiError with the fixed message, nothing else", () => {
    const thrown = (() => {
      try {
        deviceRouteReplyValue("answerHandoff", {
          ok: false,
          error: { kind: "api", code: "question.already_answered", status: 409 },
        });
      } catch (error) {
        return error as Error & { code: string; status: number };
      }
    })();
    expect(thrown).toMatchObject({
      name: "ApiError",
      code: "question.already_answered",
      status: 409,
      message: "The question was already answered",
    });
    for (const error of [
      // another method's code, a wrong status, an extra field
      { kind: "api", code: "device.network_not_allowed", status: 400 },
      { kind: "api", code: "question.already_answered", status: 500 },
      { kind: "api", code: "question.already_answered", status: 409, message: "leak" },
    ])
      expect(() => deviceRouteReplyValue("answerHandoff", { ok: false, error })).toThrow(
        expect.objectContaining({ code: "invalid" }),
      );
  });

  it("runs a viewer request ifRunning on the host's scope, only with the route's viewer", async () => {
    await expect(
      call("request", { service: "browser", timeoutMs: 600_001 }, routed()),
    ).resolves.toMatchObject({
      ok: false,
      error: {
        code: "invalid_request",
        message: "Set the device service request timeout to an integer from 1 through 600000 ms.",
      },
    });
    expect(backend.request).not.toHaveBeenCalled();
    const reply = await call(
      "request",
      { service: "browser", timeoutMs: 600_000 },
      routed(),
      new Uint8Array([1]),
    );
    expect(reply).toBeInstanceOf(RpcByteChunk);
    expect((reply as RpcByteChunk).bytes).toEqual(new Uint8Array([7, 8]));
    const [passed, req] = backend.request.mock.calls[0] as [
      Record<string, unknown>,
      { ifRunning: boolean; timeoutMs: number; body: Uint8Array },
    ];
    // the viewer scope form (5.1e PR 3b'): exactly the host's scope, no call fields
    expect(passed).toEqual(own);
    expect(Object.isFrozen(passed)).toBe(true);
    expect(req.ifRunning).toBe(true);
    expect(req.body).toEqual(new Uint8Array([1]));
    // never past the route budget
    expect(req.timeoutMs).toBeLessThanOrEqual(30_000);
    await expect(
      call("request", { service: "browser", timeoutMs: 1000 }, routed({}, { viewer: null })),
    ).rejects.toMatchObject({ code: "refused" });
    // a body above one chunk does not cross beside the frame
    await expect(
      call(
        "request",
        { service: "browser", timeoutMs: 1000 },
        routed(),
        new Uint8Array(64 * 1024 + 1),
      ),
    ).rejects.toMatchObject({ code: "refused" });
    expect(backend.request).toHaveBeenCalledTimes(1);
  });

  it("reads route loopbackPorts through a listing bound to the guard's caller object", async () => {
    const view = { ...grant, source: "owner-panel" };
    const lookup = vi.fn(async (expected: Record<string, unknown>) => ({
      key: { ...expected },
      unattended: false,
      views: [view],
    }));
    Object.assign(ctx, {
      loopbackListing: {
        extension: "fixture",
        revision: "sha-1",
        services: ["browser"],
        lookup,
        live: async () => ({
          conversation: { orgId: "org-a", accountId: "owner", rootConversationId: "root-1" },
          root: { accountId: "owner", deviceId: "dev-1" },
          unattended: false,
        }),
        active: () => true,
        loadedProvider: () => "device-local@1.0.0",
        permissions: async () => [DEVICE_LOOPBACK_PORTS_KEY],
        history: async () => ({
          binding: "b",
          rows: "1",
          permission: "1",
          provider: "device-local",
        }),
      },
    });
    const scope = routed();
    await expect(call("loopbackPorts", { service: "browser" }, scope)).resolves.toEqual({
      ok: true,
      value: [view],
    });
    expect(lookup.mock.calls[0]?.[0]).toEqual({
      orgId: "org-a",
      ownerAccountId: "owner",
      conversationId: "conv-1",
      rootConversationId: "root-1",
      deviceId: "dev-1",
      serviceId: "fixture.browser",
    });
    // an expired viewer token refuses the bind
    await expect(
      call(
        "loopbackPorts",
        { service: "browser" },
        routed({}, { caller: caller({ exp: Math.floor(Date.now() / 1000) - 1 }) }),
      ),
    ).rejects.toMatchObject({ code: "refused" });
  });
});

describe("the child's route viewer methods (5.1e PR 3b)", () => {
  const sent: { method: string; args: unknown[]; bytes?: Uint8Array }[] = [];
  let answerOf: (method: string) => unknown = () => ({ ok: true });
  const fake = (async (
    _domain: string,
    method: string,
    args: unknown[],
    _signal?: AbortSignal | null,
    bytes?: Uint8Array,
  ) => {
    sent.push({ method, args, ...(bytes && { bytes }) });
    return answerOf(method);
  }) as never;
  let state: DeviceAccessInvocation | undefined;
  const access = childDeviceAccess(fake, () => state);
  const scope = { ...own };
  beforeEach(() => {
    sent.length = 0;
    answerOf = () => ({ ok: true });
    state = { reports: [], route: true };
  });
  const codeOf = async (run: () => Promise<unknown>) => {
    try {
      await run();
      return "served";
    } catch (e) {
      const error = e as { name: string; code?: string; status?: number; message: string };
      return { name: error.name, code: error.code, status: error.status, message: error.message };
    }
  };

  it("sends only the scope and data, and rethrows an allowlisted ApiError", async () => {
    answerOf = () => ({ ok: true, value: ticket });
    await expect(access.streamTicket({ ...scope, service: "browser" })).resolves.toEqual(ticket);
    expect(sent[0]).toEqual({
      method: "route.streamTicket",
      args: [{ scope, service: "browser" }],
    });
    answerOf = () => ({
      ok: false,
      error: { kind: "api", code: "question.not_found", status: 404 },
    });
    expect(
      await codeOf(() =>
        access.answerHandoff({
          ...scope,
          callId: "c",
          handoffConversationId: "conv-1",
          done: true,
        }),
      ),
    ).toEqual({
      name: "ApiError",
      code: "question.not_found",
      status: 404,
      message: "No pending question of this tool call in this conversation",
    });
  });

  it("checks a wildcard host before any frame, and refuses outside a route", async () => {
    expect(
      await codeOf(() => access.addNetworkHosts({ ...scope, hosts: ["*.a.test"] })),
    ).toMatchObject({
      name: "TypeError",
    });
    expect(sent).toHaveLength(0);
    state = { reports: [] };
    for (const run of [
      () => access.streamTicket({ ...scope, service: "browser" }),
      () => access.grantLoopbackPort({ ...scope, service: "browser", port: 3000 }),
      () => access.addNetworkHosts({ ...scope, hosts: ["a.test"] }),
    ])
      expect(await codeOf(run)).toMatchObject({ code: "capability_missing" });
    expect(sent).toHaveLength(0);
  });

  it("uses the tool path inside a tool invocation and refuses a large panel body", async () => {
    state = { reports: [], route: true, toolCall: { callId: "call-1", conversationId: "conv-1" } };
    answerOf = () => ({ ok: true, value: [] });
    await access.loopbackPorts({ ...scope, service: "browser" });
    expect(sent[0]?.method).toBe("loopbackPorts");
    state = { reports: [], route: true };
    sent.length = 0;
    expect(
      await codeOf(() =>
        access.request(scope as never, {
          service: "browser",
          body: new Uint8Array(64 * 1024 + 1),
          timeoutMs: 1000,
        }),
      ),
    ).toMatchObject({ code: "invalid_request" });
    expect(sent).toHaveLength(0);
    answerOf = () => new RpcByteChunk({ ok: true }, new Uint8Array([5]));
    await expect(
      access.request(scope as never, {
        service: "browser",
        body: new Uint8Array([1]),
        timeoutMs: 1000,
      }),
    ).resolves.toEqual(new Uint8Array([5]));
    expect(sent[0]).toMatchObject({
      method: "route.request",
      args: [{ scope, service: "browser", timeoutMs: 1000 }],
      bytes: new Uint8Array([1]),
    });
  });

  it("refuses a viewer scope outside its route not_owner, as in process (#2275 D2)", async () => {
    const ask = () =>
      codeOf(() =>
        access.request(scope as never, {
          service: "browser",
          body: new Uint8Array([1]),
          timeoutMs: 1000,
        }),
      );
    for (const outside of [
      { reports: [] },
      { reports: [], toolCall: { callId: "call-1", conversationId: "conv-1" } },
      { reports: [], route: true, toolCall: { callId: "call-1", conversationId: "conv-1" } },
    ]) {
      state = outside as typeof state;
      sent.length = 0;
      expect(await ask()).toMatchObject({
        name: "DeviceAccessError",
        code: "not_owner",
        message: DEVICE_ACCESS_NOT_OWNER_TEXT,
      });
      expect(sent).toHaveLength(0);
    }
  });
});

describe("the route scope a unary route invocation carries (5.1e PR 3b)", () => {
  it("keeps the guard's caller object, snapshots the viewer once, and starts the budget", async () => {
    const guard = caller() as never;
    const value = { ...viewer };
    const verified = {};
    bindViewerCaller(verified, value);
    const before = performance.now();
    const scope = await withViewerCaller(verified, async () => routeScopeOf(guard, "unary"));
    expect(scope?.caller).toBe(guard);
    expect(scope?.viewer).toEqual(viewer);
    // a snapshot: a later change of the request's value does not reach it
    expect(scope?.viewer).not.toBe(value);
    expect(Object.isFrozen(scope?.viewer)).toBe(true);
    expect(scope?.deadline).toBeGreaterThanOrEqual(before + 30_000);
    expect(scope?.deadline).toBeLessThanOrEqual(performance.now() + 30_000);
    // the dispatcher's deadline from the request's receipt wins (#2275 F3): a slow body read
    // does not stretch the budget
    const received = performance.now() - 5_000;
    bindViewerCaller(verified, value);
    const early = await withViewerCaller(verified, async () => routeScopeOf(guard, "unary"), {
      deadline: received + 30_000,
    });
    expect(early?.deadline).toBe(received + 30_000);
    // no verified viewer: null, never read later from elsewhere
    expect(
      (await withViewerCaller({}, async () => routeScopeOf(guard, "unary")))?.viewer,
    ).toBeNull();
    // a stream or socket route carries none
    expect(routeScopeOf(guard, "stream")).toBeUndefined();
    expect(routeScopeOf(guard, "websocket")).toBeUndefined();
  });
});
