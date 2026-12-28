import {
  DEVICE_LOOPBACK_PORTS_KEY,
  DEVICE_SERVICE_MAX_MESSAGE,
  DeviceAccessError,
  type ToolCallContext,
} from "@capybara-hq/plugin-sdk";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { STANDARD_CAPACITY } from "../../src/config/capacity-presets.js";
import type { KernelExtensionContext } from "../../src/ctx/create-ctx.js";
import type { ExtensionEffects } from "../../src/ctx/durable-effects.service.js";
import { createIsolatedBroker } from "../../src/extensions/isolated/broker.js";
import { childDeviceAccess } from "../../src/extensions/isolated/child-device-access.js";
import {
  BLOCKED_HOST_LIMITS,
  DEVICE_TRANSFER_CHUNK,
  parseEnsureService,
  parseUploadOpen,
} from "../../src/extensions/isolated/codecs/device-access.js";
import { CodecSinkBudget } from "../../src/extensions/isolated/codecs/index.js";
import { DEVICE_ACCESS_LANE_BYTES } from "../../src/extensions/isolated/device-access-broker.js";
import { type Invocation, IsolatedExtensionQuota } from "../../src/extensions/isolated/lanes.js";
import { IsolationObserver } from "../../src/extensions/isolated/metrics.js";
import { IsolatedRpcError, RpcByteChunk } from "../../src/extensions/isolated/rpc.js";
import { createLogger } from "../../src/log.js";
import { attachCallScope, endCall, markCallLive } from "../../src/tools/call-scope.js";

// The tool-scoped device access methods of an isolated child (5.1e PR 2): the host runs the
// revision's own ctx.deviceAccess with the invocation's live tool call, never one the child built.

const reportBlockedHosts = vi.fn(async (..._args: unknown[]) => {});
const requestSiteAccess = vi.fn(async (..._args: unknown[]) => {});
const siteGrants = vi.fn(async (..._args: unknown[]): Promise<unknown> => []);
const request = vi.fn(async (..._args: unknown[]): Promise<unknown> => new Uint8Array(0));
const ensureService = vi.fn(async (..._args: unknown[]): Promise<unknown> => status);
const ctx = {
  log: createLogger("info", { write: () => {} }),
  deviceAccess: { reportBlockedHosts, requestSiteAccess, siteGrants, request, ensureService },
} as unknown as KernelExtensionContext;
const status = {
  name: "browser",
  state: "running",
  startedAt: "2026-12-19T00:00:00.000Z",
  stateDir: "/state/browser",
};
let budget: CodecSinkBudget;
const allow = vi.fn(() => true);
const signal = new AbortController().signal;
let broker: ReturnType<typeof createIsolatedBroker>;

function liveCall(overrides: Partial<ToolCallContext> = {}, watch = false): ToolCallContext {
  const call = {
    orgId: "org-a",
    accountId: "owner",
    ownerAccountId: "owner",
    conversationId: "conv-1",
    callId: "call-1",
    ...overrides,
  } as ToolCallContext;
  attachCallScope(call, undefined, { watch });
  markCallLive(call);
  return call;
}

function invocation(toolCall: unknown, extra: Partial<Invocation> = {}): Invocation {
  return {
    mode: "org",
    orgId: "org-a",
    toolCall,
    deadline: performance.now() + 60_000,
    ...extra,
  } as Invocation;
}

const identity = { callId: "call-1", conversationId: "conv-1" };
const hosts = [{ host: "intranet.example", layer: "org" }];
const report = (body: Record<string, unknown> = {}) => [{ call: identity, hosts, ...body }];

beforeEach(() => {
  vi.clearAllMocks();
  allow.mockReturnValue(true);
  useBudget(new CodecSinkBudget(1024 * 1024));
});

function useBudget(replica: CodecSinkBudget) {
  budget = replica;
  broker = createIsolatedBroker({
    ctx,
    modelUploadBudget: budget,
    observer: new IsolationObserver("isolated-fixture", "test", () => "other"),
    plugin: "isolated-fixture",
    current: allow,
    network: async () => false,
    effects: () => ({}) as unknown as ExtensionEffects,
    keys: () => {
      throw new Error("No keyring in this fixture");
    },
  });
}

describe("the tool-scoped device access methods of an isolated child (5.1e PR 2)", () => {
  it("runs a report with the invocation's own live call object", async () => {
    const call = liveCall();
    await expect(
      broker(
        "broker.deviceAccess.reportBlockedHosts",
        report({ opts: { url: "https://a.test/" } }),
        invocation(call),
        signal,
      ),
    ).resolves.toEqual({ ok: true });
    expect(reportBlockedHosts).toHaveBeenCalledTimes(1);
    const [passed, sentHosts, opts] = reportBlockedHosts.mock.calls[0] ?? [];
    // the host's object, not a copy built from the child's fields
    expect(passed).toBe(call);
    expect(sentHosts).toEqual(hosts);
    expect(opts).toEqual({ url: "https://a.test/" });
  });

  it("refuses a call the child names but the invocation does not hold", async () => {
    const call = liveCall();
    const refusals: [unknown[], Invocation][] = [
      // another call id or conversation than the invocation's call
      [[{ call: { ...identity, callId: "call-2" }, hosts }], invocation(call)],
      [[{ call: { ...identity, conversationId: "conv-2" }, hosts }], invocation(call)],
      // a route, target or watcher invocation carries no tool call
      [report(), invocation(undefined)],
      // the invocation's org differs from the call's
      [report(), invocation(call, { orgId: "org-b" })],
      // an object that only looks like the call (never marked live)
      [report(), invocation({ ...call })],
    ];
    for (const [args, scope] of refusals) {
      await expect(
        broker("broker.deviceAccess.reportBlockedHosts", args, scope, signal),
      ).rejects.toMatchObject({ code: "refused" });
    }
    // a call run by someone other than its owner is not live for device access
    const delegated = liveCall({ accountId: "member" });
    await expect(
      broker(
        "broker.deviceAccess.requestSiteAccess",
        [
          {
            call: identity,
            ask: { service: "browser", action: "evaluate", origin: "https://a.test", detail: "" },
          },
        ],
        invocation(delegated),
        signal,
      ),
    ).rejects.toMatchObject({ code: "refused" });
    // an ended call
    endCall(call);
    await expect(
      broker("broker.deviceAccess.reportBlockedHosts", report(), invocation(call), signal),
    ).rejects.toMatchObject({ code: "refused" });
    expect(reportBlockedHosts).not.toHaveBeenCalled();
    expect(requestSiteAccess).not.toHaveBeenCalled();
  });

  it("refuses after the deadline, on abort and once the revision is no longer current", async () => {
    const call = liveCall();
    await expect(
      broker(
        "broker.deviceAccess.reportBlockedHosts",
        report(),
        invocation(call, { deadline: performance.now() - 1 }),
        signal,
      ),
    ).rejects.toMatchObject({ code: "refused" });
    await expect(
      broker(
        "broker.deviceAccess.reportBlockedHosts",
        report(),
        invocation(call, { deadline: undefined }),
        signal,
      ),
    ).rejects.toMatchObject({ code: "refused" });
    const aborted = new AbortController();
    aborted.abort();
    await expect(
      broker("broker.deviceAccess.reportBlockedHosts", report(), invocation(call), aborted.signal),
    ).rejects.toBeDefined();
    allow.mockReturnValue(false);
    await expect(
      broker("broker.deviceAccess.reportBlockedHosts", report(), invocation(call), signal),
    ).rejects.toMatchObject({ code: "refused" });
    expect(reportBlockedHosts).not.toHaveBeenCalled();
  });

  it("refuses a backend that outlives the deadline and drops its late answer", async () => {
    const call = liveCall();
    requestSiteAccess.mockImplementationOnce(() => new Promise(() => {}));
    await expect(
      broker(
        "broker.deviceAccess.requestSiteAccess",
        [
          {
            call: identity,
            ask: { service: "browser", action: "evaluate", origin: "https://a.test", detail: "" },
          },
        ],
        invocation(call, { deadline: performance.now() + 20 }),
        signal,
      ),
    ).rejects.toMatchObject({ code: "refused" });
  });

  it("drops report frames past the per-invocation limits without failing the call", async () => {
    const call = liveCall();
    const scope = invocation(call);
    const full = Array.from({ length: BLOCKED_HOST_LIMITS.hostsPerFrame }, (_, i) => ({
      host: `h${i}.example`,
      layer: "org",
    }));
    // 4 full frames reach the 256 host total; the fifth is dropped
    for (let i = 0; i < 5; i++) {
      await expect(
        broker(
          "broker.deviceAccess.reportBlockedHosts",
          [{ call: identity, hosts: full }],
          scope,
          signal,
        ),
      ).resolves.toEqual({ ok: true });
    }
    expect(reportBlockedHosts).toHaveBeenCalledTimes(BLOCKED_HOST_LIMITS.hosts / full.length);
    // a fresh invocation: past 32 frames the rest are dropped
    reportBlockedHosts.mockClear();
    const next = invocation(call);
    for (let i = 0; i < BLOCKED_HOST_LIMITS.frames + 3; i++) {
      await expect(
        broker("broker.deviceAccess.reportBlockedHosts", report(), next, signal),
      ).resolves.toEqual({ ok: true });
    }
    expect(reportBlockedHosts).toHaveBeenCalledTimes(BLOCKED_HOST_LIMITS.frames);
  });

  it("rejects frames past the field limits", async () => {
    const call = liveCall();
    const scope = invocation(call);
    const invalid: unknown[][] = [
      [
        {
          call: identity,
          hosts: [{ host: "a".repeat(BLOCKED_HOST_LIMITS.hostBytes + 1), layer: "org" }],
        },
      ],
      [
        {
          call: identity,
          hosts: Array.from({ length: BLOCKED_HOST_LIMITS.hostsPerFrame + 1 }, () => hosts[0]),
        },
      ],
      [{ call: identity, hosts: [] }],
      [
        {
          call: identity,
          hosts,
          opts: { url: `https://a.test/${"x".repeat(BLOCKED_HOST_LIMITS.urlBytes)}` },
        },
      ],
      [{ call: identity, hosts: [{ host: "a.test", layer: "granted" }] }],
      [{ call: { ...identity, extra: 1 }, hosts }],
      [{ call: identity, hosts }, "second"],
    ];
    for (const args of invalid) {
      await expect(
        broker("broker.deviceAccess.reportBlockedHosts", args, scope, signal),
      ).rejects.toBeDefined();
    }
    expect(reportBlockedHosts).not.toHaveBeenCalled();
  });

  it("drops a watcher's reports and refuses its site calls", async () => {
    const call = liveCall({}, true);
    await expect(
      broker("broker.deviceAccess.reportBlockedHosts", report(), invocation(call), signal),
    ).resolves.toEqual({ ok: true });
    await expect(
      broker(
        "broker.deviceAccess.siteGrants",
        [{ call: identity, service: "browser" }],
        invocation(call),
        signal,
      ),
    ).rejects.toMatchObject({ code: "refused" });
    expect(reportBlockedHosts).not.toHaveBeenCalled();
    expect(siteGrants).not.toHaveBeenCalled();
  });

  it("answers a DeviceAccessError in its fixed form and refuses any other failure", async () => {
    const call = liveCall();
    const ask = [
      {
        call: identity,
        ask: { service: "browser", action: "evaluate", origin: "https://a.test", detail: "pay" },
      },
    ];
    requestSiteAccess.mockRejectedValueOnce(
      new DeviceAccessError("site_access_not_declared", "secret internal detail"),
    );
    await expect(
      broker("broker.deviceAccess.requestSiteAccess", ask, invocation(call), signal),
    ).resolves.toEqual({
      ok: false,
      error: {
        kind: "access",
        code: "site_access_not_declared",
        message: "Device access was refused",
      },
    });
    requestSiteAccess.mockRejectedValueOnce(new Error("database down: secret"));
    await expect(
      broker("broker.deviceAccess.requestSiteAccess", ask, invocation(call), signal),
    ).rejects.toMatchObject({ code: "refused" });
    await expect(
      broker("broker.deviceAccess.requestSiteAccess", ask, invocation(call), signal),
    ).resolves.toEqual({ ok: true });
    expect(requestSiteAccess.mock.calls.at(-1)?.[0]).toBe(call);
  });

  it("reads site grants for the acting account and the live conversation only", async () => {
    const call = liveCall();
    const grant = {
      origin: "https://a.test",
      action: "evaluate",
      source: "human",
      expiresAt: "2026-12-20T00:00:00.000Z",
    };
    siteGrants.mockResolvedValueOnce([grant]);
    await expect(
      broker(
        "broker.deviceAccess.siteGrants",
        [{ call: identity, service: "browser" }],
        invocation(call),
        signal,
      ),
    ).resolves.toEqual({ ok: true, value: [grant] });
    expect(siteGrants).toHaveBeenCalledWith({
      orgId: "org-a",
      accountId: "owner",
      conversationId: "conv-1",
      service: "browser",
    });
    // child scope fields are not part of the frame
    await expect(
      broker(
        "broker.deviceAccess.siteGrants",
        [{ call: identity, service: "browser", accountId: "someone-else" }],
        invocation(call),
        signal,
      ),
    ).rejects.toBeDefined();
    // a malformed backend answer never reaches the child
    siteGrants.mockResolvedValueOnce([{ ...grant, source: "auto" }]);
    await expect(
      broker(
        "broker.deviceAccess.siteGrants",
        [{ call: identity, service: "browser" }],
        invocation(call),
        signal,
      ),
    ).rejects.toBeDefined();
  });
});

describe("the byte methods of an isolated child's device access (5.1e PR 2b)", () => {
  const bytes = (size: number, seed = 1) =>
    Uint8Array.from({ length: size }, (_, i) => (i * 31 + seed) % 251);
  const frame = (extra: Record<string, unknown> = {}) => ({
    call: identity,
    service: "browser",
    timeoutMs: 5_000,
    ...extra,
  });
  const bodyOf = (n: number) => {
    const req = request.mock.calls[n]?.[1] as { body: Uint8Array } | undefined;
    if (!req) throw new Error(`no request ${n}`);
    return req.body;
  };
  const withCleanup = (call: unknown, extra: Partial<Invocation> = {}) =>
    invocation(call, { cleanup: new Set(), ...extra });
  const end = async (scope: Invocation) => {
    for (const close of [...(scope.cleanup ?? [])]) await close();
  };
  async function send(scope: Invocation, data: Uint8Array, files = false): Promise<string> {
    const id = (await broker(
      "broker.deviceAccess.openUpload",
      [{ call: identity, size: data.byteLength, ...(files && { files: true }) }],
      scope,
      signal,
    )) as string;
    for (let offset = 0; offset < data.byteLength; offset += DEVICE_TRANSFER_CHUNK) {
      const chunk = data.subarray(offset, offset + DEVICE_TRANSFER_CHUNK);
      await broker("broker.deviceAccess.write", [id, offset, chunk], scope, signal);
    }
    return id;
  }

  it("only queues a live invocation's own service file callbacks", async () => {
    const { serviceUploadSignal } = await import("../../src/extensions/isolated/service-upload.js");
    const scope = withCleanup(liveCall(), { signal });
    const scopes = new Map([
      ["live", scope],
      ["other", withCleanup(liveCall(), { signal })],
    ]);
    const eligible = (method: string, args: unknown[], invocation = "live") => {
      const frame = { invocation, args };
      return serviceUploadSignal(
        scopes,
        `broker.deviceAccess.${method}`,
        method === "write" ? new RpcByteChunk(frame, bytes(1)) : frame,
      );
    };
    try {
      const upload = await send(scope, bytes(1), true);
      const message = await send(scope, bytes(1));
      expect(eligible("openUpload", [{ files: true, call: identity, size: 1 }])).toBe(signal);
      expect(eligible("openUpload", [{ call: identity, size: 1 }])).toBeUndefined();
      expect(eligible("write", [upload, 0])).toBe(signal);
      expect(eligible("write", [message, 0])).toBeUndefined();
      expect(eligible("write", [upload, 0], "other")).toBeUndefined();
      expect(eligible("ensureService", [{ upload }])).toBe(signal);
      expect(eligible("ensureHostService", [{ upload }])).toBe(signal);
      expect(eligible("request", [{ upload }])).toBeUndefined();
      expect(eligible("close", [upload])).toBe(signal);
      await broker("broker.deviceAccess.close", [upload], scope, signal);
      expect(eligible("write", [upload, 0])).toBeUndefined();
    } finally {
      await end(scope);
    }
    expect(budget.usedBytes).toBe(0);
  });

  it("sends a one-chunk body beside the frame and clamps the timeout to the deadline", async () => {
    const call = liveCall();
    await expect(
      broker(
        "broker.deviceAccess.request",
        [frame({ timeoutMs: 600_001 })],
        invocation(call),
        signal,
      ),
    ).resolves.toMatchObject({
      ok: false,
      error: {
        code: "invalid_request",
        message: "Set the device service request timeout to an integer from 1 through 600000 ms.",
      },
    });
    expect(request).not.toHaveBeenCalled();
    request.mockResolvedValueOnce(bytes(10, 7));
    const body = bytes(DEVICE_TRANSFER_CHUNK);
    const reply = await broker(
      "broker.deviceAccess.request",
      [frame({ timeoutMs: 600_000 }), body],
      invocation(call),
      signal,
    );
    expect(reply).toBeInstanceOf(RpcByteChunk);
    expect((reply as RpcByteChunk).metadata).toEqual({ ok: true });
    expect((reply as RpcByteChunk).bytes).toEqual(bytes(10, 7));
    const [passed, req] = request.mock.calls[0] as [
      unknown,
      { body: Uint8Array; timeoutMs: number },
    ];
    expect(passed).toBe(call);
    expect(req.body).toEqual(body);
    expect(req.timeoutMs).toBeLessThanOrEqual(60_000);
    // an empty body and an empty answer
    await expect(
      broker("broker.deviceAccess.request", [frame()], invocation(call), signal),
    ).resolves.toEqual({ ok: true });
    expect(bodyOf(1).byteLength).toBe(0);
    // a body above one chunk must be uploaded
    await expect(
      broker(
        "broker.deviceAccess.request",
        [frame(), bytes(DEVICE_TRANSFER_CHUNK + 1)],
        invocation(call),
        signal,
      ),
    ).rejects.toMatchObject({ code: "refused" });
  });

  it("carries a large body as an upload and a large answer back in order, within the budget", async () => {
    const call = liveCall();
    const scope = withCleanup(call);
    const body = bytes(3 * DEVICE_TRANSFER_CHUNK + 100);
    const answer = bytes(4 * DEVICE_TRANSFER_CHUNK + 5, 3);
    request.mockResolvedValueOnce(answer);
    const upload = await send(scope, body);
    expect(budget.usedBytes).toBe(body.byteLength);
    const reply = (await broker(
      "broker.deviceAccess.request",
      [frame({ upload })],
      scope,
      signal,
    )) as { ok: true; value: { response: string; size: number } };
    // Compare the full byte sequences without a deep assertion per array index.
    expect(Buffer.from(body).equals(bodyOf(0))).toBe(true);
    // the upload is released once the call settled; the answer is held until read
    expect(budget.usedBytes).toBe(answer.byteLength);
    expect(reply.value.size).toBe(answer.byteLength);
    const read = new Uint8Array(answer.byteLength);
    let offset = 0;
    while (offset < answer.byteLength) {
      const part = (await broker(
        "broker.deviceAccess.read",
        [reply.value.response, offset],
        scope,
        signal,
      )) as RpcByteChunk<{ done: boolean }>;
      read.set(part.bytes, offset);
      offset += part.bytes.byteLength;
      expect(part.metadata.done).toBe(offset === answer.byteLength);
    }
    expect(Buffer.from(answer).equals(read)).toBe(true);
    expect(budget.usedBytes).toBe(0);
    // the upload was taken: it cannot be sent twice
    await expect(
      broker("broker.deviceAccess.request", [frame({ upload })], scope, signal),
    ).rejects.toBeDefined();
  });

  it("refuses an upload out of order and releases what it held", async () => {
    const call = liveCall();
    const scope = withCleanup(call);
    const open = () =>
      broker(
        "broker.deviceAccess.openUpload",
        [{ call: identity, size: 2 * DEVICE_TRANSFER_CHUNK }],
        scope,
        signal,
      ) as Promise<string>;
    const write = (id: string, offset: number, chunk: Uint8Array) =>
      broker("broker.deviceAccess.write", [id, offset, chunk], scope, signal);
    const cases: [number, Uint8Array][] = [
      // a gap, a short chunk before the end, a chunk above the chunk size, past the end
      [DEVICE_TRANSFER_CHUNK, bytes(DEVICE_TRANSFER_CHUNK)],
      [0, bytes(10)],
      [0, bytes(DEVICE_TRANSFER_CHUNK + 1)],
    ];
    for (const [offset, chunk] of cases) {
      const id = await open();
      await expect(write(id, offset, chunk)).rejects.toMatchObject({ code: "refused" });
      // the refused upload is gone
      await expect(write(id, 0, bytes(DEVICE_TRANSFER_CHUNK))).rejects.toBeDefined();
      expect(budget.usedBytes).toBe(0);
    }
    // an incomplete upload is refused at the call and released
    const partial = await open();
    await write(partial, 0, bytes(DEVICE_TRANSFER_CHUNK));
    await expect(
      broker("broker.deviceAccess.request", [frame({ upload: partial })], scope, signal),
    ).rejects.toMatchObject({ code: "refused" });
    expect(budget.usedBytes).toBe(0);
    expect(request).not.toHaveBeenCalled();
  });

  it("bounds one lane's uploads to its share of the replica's budget", async () => {
    // the replica's full budget, so only the lane's share can refuse here
    const replica = new CodecSinkBudget();
    useBudget(replica);
    const MAX = DEVICE_SERVICE_MAX_MESSAGE;
    const open = (scope: Invocation) =>
      broker("broker.deviceAccess.openUpload", [{ call: identity, size: MAX }], scope, signal);
    const call = liveCall();
    // Four invocations with two maximum-size messages each fill the lane.
    const held: Invocation[] = [];
    for (let i = 0; i < DEVICE_ACCESS_LANE_BYTES / (2 * MAX); i++) {
      const scope = withCleanup(call);
      await open(scope);
      await open(scope);
      held.push(scope);
    }
    expect(replica.usedBytes).toBe(DEVICE_ACCESS_LANE_BYTES);
    // a fifth invocation in the same lane is refused, with nothing reserved, while the replica
    // still has room
    const fifth = withCleanup(call);
    await expect(open(fifth)).rejects.toMatchObject({ code: "overloaded" });
    expect(replica.usedBytes).toBe(DEVICE_ACCESS_LANE_BYTES);
    // another org's lane still has its own share
    const otherOrg = withCleanup(liveCall({ orgId: "org-b" }), { orgId: "org-b" });
    await open(otherOrg);
    expect(replica.usedBytes).toBe(DEVICE_ACCESS_LANE_BYTES + MAX);
    // the invocations' ends give the lane's share back
    for (const scope of [...held, otherOrg]) await end(scope);
    expect(replica.usedBytes).toBe(0);
    await open(fifth);
    await end(fifth);
    expect(replica.usedBytes).toBe(0);
  });

  it("bounds uploads per invocation, by size and by the replica's budget", async () => {
    const call = liveCall();
    const scope = withCleanup(call);
    const open = (size: number) =>
      broker("broker.deviceAccess.openUpload", [{ call: identity, size }], scope, signal);
    await open(10);
    await open(10);
    await expect(open(10)).rejects.toMatchObject({ code: "refused" });
    // past DEVICE_SERVICE_MAX_MESSAGE
    await expect(
      broker(
        "broker.deviceAccess.openUpload",
        [{ call: identity, size: 8 * 1024 * 1024 + 1 }],
        withCleanup(call),
        signal,
      ),
    ).rejects.toBeDefined();
    // past the replica budget (1 MiB here)
    await expect(
      broker(
        "broker.deviceAccess.openUpload",
        [{ call: identity, size: 1024 * 1024 }],
        withCleanup(call),
        signal,
      ),
    ).rejects.toMatchObject({ code: "overloaded" });
    // the invocation's end releases its uploads
    await end(scope);
    expect(budget.usedBytes).toBe(0);
    // another invocation's upload is not this one's
    const other = withCleanup(call);
    const id = await send(other, bytes(DEVICE_TRANSFER_CHUNK + 1));
    await expect(
      broker("broker.deviceAccess.request", [frame({ upload: id })], withCleanup(call), signal),
    ).rejects.toMatchObject({ code: "refused" });
    // an upload for a call the invocation does not hold
    await expect(
      broker(
        "broker.deviceAccess.openUpload",
        [{ call: { ...identity, callId: "x" }, size: 1 }],
        withCleanup(call),
        signal,
      ),
    ).rejects.toMatchObject({ code: "refused" });
    await end(other);
  });

  it("releases a held answer when it is read out of order or the invocation ends", async () => {
    const call = liveCall();
    const scope = withCleanup(call);
    request.mockResolvedValue(bytes(2 * DEVICE_TRANSFER_CHUNK));
    const first = (await broker("broker.deviceAccess.request", [frame()], scope, signal)) as {
      value: { response: string };
    };
    await expect(
      broker("broker.deviceAccess.read", [first.value.response, 5], scope, signal),
    ).rejects.toMatchObject({ code: "refused" });
    expect(budget.usedBytes).toBe(0);
    await broker("broker.deviceAccess.request", [frame()], scope, signal);
    expect(budget.usedBytes).toBe(2 * DEVICE_TRANSFER_CHUNK);
    await end(scope);
    expect(budget.usedBytes).toBe(0);
    request.mockReset();
  });

  it("runs a watcher's request only ifRunning, with the watcher's own call", async () => {
    const watcher = liveCall({}, true);
    const scope = invocation(undefined, { watchCall: watcher });
    await expect(
      broker("broker.deviceAccess.request", [frame()], scope, signal),
    ).rejects.toMatchObject({ code: "refused" });
    await expect(
      broker("broker.deviceAccess.request", [frame({ ifRunning: true })], scope, signal),
    ).resolves.toEqual({ ok: true });
    expect(request.mock.calls[0]?.[0]).toBe(watcher);
    // every other method refuses in a watcher run
    await expect(
      broker(
        "broker.deviceAccess.siteGrants",
        [{ call: identity, service: "browser" }],
        scope,
        signal,
      ),
    ).rejects.toMatchObject({ code: "refused" });
    await expect(
      broker(
        "broker.deviceAccess.ensureService",
        [
          {
            call: identity,
            spec: {
              name: "browser",
              runtime: "node",
              entry: "a.js",
              args: [],
              files: [["a.js", 0]],
            },
          },
        ],
        scope,
        signal,
      ),
    ).rejects.toMatchObject({ code: "refused" });
    // a watcher's call carried as a tool call never starts a service (#2261 L3)
    const manifest = {
      name: "browser",
      runtime: "node",
      entry: "a.js",
      args: [],
      files: [["a.js", 0]],
    };
    await expect(
      broker(
        "broker.deviceAccess.ensureService",
        [{ call: identity, spec: manifest }],
        invocation(watcher),
        signal,
      ),
    ).rejects.toMatchObject({ code: "refused" });
    expect(ensureService).not.toHaveBeenCalled();
    // a handler's call carried as a watcher call is refused
    const handler = liveCall();
    await expect(
      broker(
        "broker.deviceAccess.request",
        [frame({ ifRunning: true })],
        invocation(undefined, { watchCall: handler }),
        signal,
      ),
    ).rejects.toMatchObject({ code: "refused" });
  });

  const maxFiles = 64 * 1024 * 1024;
  const service = { name: "browser", runtime: "node" as const, entry: "main.js", args: [] };
  function child(scope: Invocation, charge?: (bytes: number) => void, childSignal = scope.signal) {
    return childDeviceAccess(
      async <T>(
        domain: string,
        method: string,
        args: unknown[],
        _signal?: AbortSignal | null,
        chunk?: Uint8Array,
      ) => {
        if (chunk) charge?.(chunk.byteLength);
        return (await broker(
          `broker.${domain}.${method}`,
          chunk ? [...args, chunk] : args,
          scope,
          signal,
        )) as T;
      },
      () => ({ toolCall: identity, reports: [], signal: childSignal }),
    );
  }

  it.each([8 * 1024 * 1024 + 2048, 10 * 1024 * 1024])(
    "uploads %i service file bytes through the child and broker",
    async (size) => {
      useBudget(new CodecSinkBudget());
      const call = liveCall();
      const input = new Uint8Array(size);
      input[size - 1] = 73;
      const reserved: number[] = [];
      ensureService.mockImplementationOnce(async (_call, spec) => {
        reserved.push(budget.usedBytes);
        const file = (spec as { files: Record<string, Uint8Array> }).files["main.js"];
        expect(file?.byteLength).toBe(size);
        expect(file?.at(-1)).toBe(73);
        return status;
      });
      await expect(
        child(withCleanup(call)).ensureService(call, { ...service, files: { "main.js": input } }),
      ).resolves.toEqual(status);
      expect(reserved).toEqual([size]);
      expect(budget.usedBytes).toBe(0);
    },
  );

  it("streams sorted service files without retaining a second full-size backing buffer", async () => {
    const call = liveCall();
    const writes: Uint8Array[] = [];
    const access = childDeviceAccess(
      async <T>(
        _domain: string,
        method: string,
        _args: unknown[],
        _signal?: AbortSignal | null,
        data?: Uint8Array,
      ) => {
        if (method === "openUpload") return "upload" as T;
        if (method === "write" && data) {
          writes.push(data);
          return undefined as T;
        }
        return { ok: true, value: status } as T;
      },
      () => ({ toolCall: identity, reports: [] }),
    );
    const files = {
      "z.js": new Uint8Array([3, 4]),
      "main.js": new Uint8Array(DEVICE_TRANSFER_CHUNK - 1).fill(2),
      empty: new Uint8Array(),
    };
    await access.ensureService(call, { ...service, files });
    expect(writes.map((part) => part.byteLength)).toEqual([DEVICE_TRANSFER_CHUNK, 1]);
    expect(writes.every((part) => part.buffer.byteLength <= DEVICE_TRANSFER_CHUNK)).toBe(true);
    expect(writes[0]?.slice(-2)).toEqual(new Uint8Array([2, 3]));
    expect(writes[1]).toEqual(new Uint8Array([4]));
  });

  it("paces consecutive Browser-sized uploads across children sharing the default quota", async () => {
    useBudget(new CodecSinkBudget());
    const quota = new IsolatedExtensionQuota(() => STANDARD_CAPACITY);
    const files = { "main.js": new Uint8Array(8 * 1024 * 1024 + 2048) };
    // The invocation after approval can immediately follow the one that requested it.
    for (let attempt = 0; attempt < 2; attempt++) {
      const lease = quota.process("serving");
      if (!lease) throw Error("No serving lease");
      const call = liveCall();
      const scope = withCleanup(call);
      // Allow 1 KiB for each write header and for each of the two control frames.
      const charge = (size: number) => {
        if (!lease.requestBudget.take(size + 1024)) throw new IsolatedRpcError("overloaded");
      };
      try {
        charge(0); // openUpload
        await expect(
          child(scope, charge).ensureService(call, { ...service, files }),
        ).resolves.toEqual(status);
        charge(0); // ensureService
        expect(budget.usedBytes).toBe(0);
      } finally {
        await end(scope);
        lease.release();
      }
    }
    expect(ensureService).toHaveBeenCalledTimes(2);
  });

  it("explains a service file rate refusal from a smaller host bucket without retry", async () => {
    const quota = new IsolatedExtensionQuota(() => ({
      ...STANDARD_CAPACITY,
      ingressBytesPerSecond: DEVICE_TRANSFER_CHUNK,
    }));
    const lease = quota.process("serving");
    if (!lease) throw Error("No serving lease");
    const call = liveCall();
    const charge = vi.fn((size: number) => {
      if (!lease.requestBudget.take(size)) throw new IsolatedRpcError("overloaded");
    });
    try {
      await expect(
        child(withCleanup(call), charge).ensureService(call, {
          ...service,
          files: { "main.js": new Uint8Array(DEVICE_TRANSFER_CHUNK) },
        }),
      ).rejects.toMatchObject({
        name: "DeviceAccessError",
        message:
          "Service file upload exceeded the RPC rate or capacity limit. Reduce the service files or ask an administrator to check ingressBytesPerSecond.",
      });
      expect(charge).toHaveBeenCalledTimes(1);
      expect(budget.usedBytes).toBe(0);
      expect(ensureService).not.toHaveBeenCalled();
    } finally {
      lease.release();
    }
  });

  it("releases the service file upload on abort during a pacing wait", async () => {
    useBudget(new CodecSinkBudget());
    const call = liveCall();
    const controller = new AbortController();
    const host = new AbortController();
    const scope = withCleanup(call, { signal: host.signal });
    const listen = controller.signal.addEventListener.bind(controller.signal);
    const during: number[] = [];
    vi.spyOn(controller.signal, "addEventListener").mockImplementation((...args) => {
      listen(...args);
      if (args[0] === "abort") {
        during.push(budget.usedBytes);
        queueMicrotask(() => {
          host.abort();
          controller.abort();
        });
      }
    });
    await expect(
      child(scope, undefined, controller.signal).ensureService(call, {
        ...service,
        files: { "main.js": new Uint8Array(maxFiles) },
      }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(during).toEqual([maxFiles]);
    expect(budget.usedBytes).toBe(0);
    expect(scope.cleanup?.size).toBe(0);
    expect(ensureService).not.toHaveBeenCalled();
    // Reserve the entire lane on the same broker to prove the lane share was also released.
    const held: Invocation[] = [];
    for (let remaining = DEVICE_ACCESS_LANE_BYTES; remaining > 0; remaining -= maxFiles) {
      const next = withCleanup(liveCall());
      held.push(next);
      await broker(
        "broker.deviceAccess.openUpload",
        [{ call: identity, files: true, size: Math.min(remaining, maxFiles) }],
        next,
        signal,
      );
    }
    expect(budget.usedBytes).toBe(DEVICE_ACCESS_LANE_BYTES);
    for (const next of held) await end(next);
    expect(budget.usedBytes).toBe(0);
  });

  it("rejects oversized service file totals before opening an upload", async () => {
    const call = liveCall();
    const half = new Uint8Array(maxFiles / 2);
    await expect(
      child(withCleanup(call)).ensureService(call, {
        ...service,
        files: { "main.js": half, "lib.js": half, extra: new Uint8Array(1) },
      }),
    ).rejects.toMatchObject({
      code: "invalid_request",
      message:
        "Service files total 67108865 bytes. Reduce the combined file size to 67108864 bytes or less.",
    });
    expect(ensureService).not.toHaveBeenCalled();
    expect(budget.usedBytes).toBe(0);
  });

  it("checks service file totals independently of individual lengths and message sizes", () => {
    const open = { call: identity, size: maxFiles, files: true };
    expect(parseUploadOpen(open)).toEqual(open);
    expect(() => parseUploadOpen({ ...open, size: maxFiles + 1 })).toThrow();
    expect(() => parseUploadOpen({ call: identity, size: 8 * 1024 * 1024 + 1 })).toThrow();
    const parse = (n: number) =>
      parseEnsureService({
        call: identity,
        spec: {
          ...service,
          files: [
            ["lib.js", 1],
            ["main.js", n],
          ],
        },
      });
    expect(parse(maxFiles - 1).spec.files).toHaveLength(2);
    expect(() => parse(maxFiles)).toThrow();
  });

  it("refuses to consume a service file upload as a request", async () => {
    useBudget(new CodecSinkBudget());
    const scope = withCleanup(liveCall());
    const upload = await send(scope, new Uint8Array(DEVICE_SERVICE_MAX_MESSAGE + 1), true);
    await expect(
      broker("broker.deviceAccess.request", [frame({ upload })], scope, signal),
    ).rejects.toMatchObject({ code: "refused" });
    expect(request).not.toHaveBeenCalled();
    expect(budget.usedBytes).toBe(0);
  });

  it("splits uploaded service files by the frame's ordered manifest", async () => {
    const call = liveCall();
    const scope = withCleanup(call);
    const a = bytes(DEVICE_TRANSFER_CHUNK, 1);
    const b = bytes(500, 2);
    const all = new Uint8Array(a.byteLength + b.byteLength);
    all.set(a);
    all.set(b, a.byteLength);
    const spec = {
      name: "browser",
      runtime: "node",
      entry: "main.js",
      args: ["--port", "0"],
      env: { MODE: "x" },
      files: [
        ["lib/a.js", a.byteLength],
        ["main.js", b.byteLength],
      ],
    };
    ensureService.mockResolvedValueOnce({ ...status, extra: "dropped" });
    const upload = await send(scope, all, true);
    await expect(
      broker(
        "broker.deviceAccess.ensureService",
        [{ call: identity, spec, upload }],
        scope,
        signal,
      ),
    ).resolves.toEqual({ ok: true, value: status });
    const [passed, sent] = ensureService.mock.calls[0] as [
      unknown,
      { files: Record<string, Uint8Array> },
    ];
    expect(passed).toBe(call);
    expect(sent).toEqual({ ...spec, files: { "lib/a.js": a, "main.js": b } });
    expect(budget.usedBytes).toBe(0);
    const refused = [
      // out of order, an entry that is not a file, a traversal, a manifest that does not match
      {
        ...spec,
        files: [
          ["main.js", 1],
          ["lib/a.js", 1],
        ],
      },
      { ...spec, entry: "other.js" },
      { ...spec, files: [["../main.js", 1]], entry: "../main.js" },
      { ...spec, env: { NODE_OPTIONS: "--require x" } },
    ];
    for (const bad of refused) {
      await expect(
        broker(
          "broker.deviceAccess.ensureService",
          [{ call: identity, spec: bad, upload: await send(scope, bytes(2), true) }],
          scope,
          signal,
        ),
      ).rejects.toBeDefined();
      await end(scope);
    }
    // files that need bytes without an upload
    await expect(
      broker("broker.deviceAccess.ensureService", [{ call: identity, spec }], scope, signal),
    ).rejects.toMatchObject({ code: "refused" });
    expect(ensureService).toHaveBeenCalledTimes(1);
  });

  it("counts a taken upload toward the cap until its call settles (#2261 M1)", async () => {
    const call = liveCall();
    const scope = withCleanup(call);
    const pending: ((value: Uint8Array) => void)[] = [];
    request.mockImplementation(() => new Promise<Uint8Array>((resolve) => pending.push(resolve)));
    const body = bytes(DEVICE_TRANSFER_CHUNK + 1);
    const first = broker(
      "broker.deviceAccess.request",
      [frame({ upload: await send(scope, body) })],
      scope,
      signal,
    );
    const second = broker(
      "broker.deviceAccess.request",
      [frame({ upload: await send(scope, body) })],
      scope,
      signal,
    );
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(2));
    // both uploads are still reserved and counted: a third is refused
    expect(budget.usedBytes).toBe(2 * body.byteLength);
    await expect(
      broker("broker.deviceAccess.openUpload", [{ call: identity, size: 1 }], scope, signal),
    ).rejects.toMatchObject({ code: "refused" });
    // a request with no room for its answer is refused before dispatch
    await expect(
      broker("broker.deviceAccess.request", [frame()], scope, signal),
    ).rejects.toMatchObject({ code: "refused" });
    expect(request).toHaveBeenCalledTimes(2);
    for (const resolve of pending) resolve(new Uint8Array(0));
    await expect(first).resolves.toEqual({ ok: true });
    await expect(second).resolves.toEqual({ ok: true });
    expect(budget.usedBytes).toBe(0);
    request.mockReset();
  });

  it("refuses a large answer at the cap after the side effect", async () => {
    const call = liveCall();
    const scope = withCleanup(call);
    const pending: ((value: Uint8Array) => void)[] = [];
    request.mockImplementation(() => new Promise<Uint8Array>((resolve) => pending.push(resolve)));
    // one idle upload: each request still has room before dispatch
    await broker("broker.deviceAccess.openUpload", [{ call: identity, size: 1 }], scope, signal);
    const a = broker("broker.deviceAccess.request", [frame()], scope, signal);
    const b = broker("broker.deviceAccess.request", [frame()], scope, signal);
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(2));
    const large = bytes(DEVICE_TRANSFER_CHUNK + 1);
    pending[0]?.(large);
    await expect(a).resolves.toMatchObject({ ok: true, value: { size: large.byteLength } });
    pending[1]?.(large);
    // the request was sent; only its answer is refused
    await expect(b).rejects.toMatchObject({ code: "refused" });
    await end(scope);
    expect(budget.usedBytes).toBe(0);
    request.mockReset();
  });

  it("releases an upload when its call is aborted or misses the deadline", async () => {
    const call = liveCall();
    request.mockImplementation(() => new Promise(() => {}));
    const body = bytes(DEVICE_TRANSFER_CHUNK + 1);
    const late = withCleanup(call, { deadline: performance.now() + 30 });
    await expect(
      broker(
        "broker.deviceAccess.request",
        [frame({ upload: await send(late, body) })],
        late,
        signal,
      ),
    ).rejects.toMatchObject({ code: "refused" });
    expect(budget.usedBytes).toBe(0);
    const abort = new AbortController();
    const aborted = withCleanup(call);
    const pendingCall = broker(
      "broker.deviceAccess.request",
      [frame({ upload: await send(aborted, body) })],
      aborted,
      abort.signal,
    );
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(2));
    abort.abort();
    await expect(pendingCall).rejects.toBeDefined();
    expect(budget.usedBytes).toBe(0);
    request.mockReset();
  });

  it("refuses the wrong kind of handle and a handle after close", async () => {
    const call = liveCall();
    const scope = withCleanup(call);
    request.mockResolvedValueOnce(bytes(DEVICE_TRANSFER_CHUNK + 1));
    const answer = (
      (await broker("broker.deviceAccess.request", [frame()], scope, signal)) as {
        value: { response: string };
      }
    ).value.response;
    const upload = (await broker(
      "broker.deviceAccess.openUpload",
      [{ call: identity, size: 4 }],
      scope,
      signal,
    )) as string;
    await expect(
      broker("broker.deviceAccess.read", [upload, 0], scope, signal),
    ).rejects.toMatchObject({ code: "refused" });
    await expect(
      broker("broker.deviceAccess.write", [answer, 0, bytes(4)], scope, signal),
    ).rejects.toMatchObject({ code: "refused" });
    await broker("broker.deviceAccess.close", [upload], scope, signal);
    await broker("broker.deviceAccess.close", [answer], scope, signal);
    await expect(
      broker("broker.deviceAccess.write", [upload, 0, bytes(4)], scope, signal),
    ).rejects.toMatchObject({ code: "refused" });
    await expect(
      broker("broker.deviceAccess.read", [answer, 0], scope, signal),
    ).rejects.toMatchObject({ code: "refused" });
    expect(budget.usedBytes).toBe(0);
  });

  it("refuses a manifest that does not match its upload, absolute paths and NUL", async () => {
    const call = liveCall();
    const scope = withCleanup(call);
    const spec = {
      name: "browser",
      runtime: "node",
      entry: "main.js",
      args: [],
      files: [["main.js", 3]],
    };
    // the manifest says 3 bytes, the upload holds 2
    await expect(
      broker(
        "broker.deviceAccess.ensureService",
        [{ call: identity, spec, upload: await send(scope, bytes(2), true) }],
        scope,
        signal,
      ),
    ).rejects.toMatchObject({ code: "refused" });
    expect(budget.usedBytes).toBe(0);
    const invalid = [
      { ...spec, files: [["/etc/x", 3]], entry: "/etc/x" },
      { ...spec, env: { MODE: "a\u0000b" } },
      { ...spec, args: ["--x\u0000"] },
      { ...spec, entry: "main.js\u0000" },
    ];
    for (const bad of invalid) {
      await expect(
        broker(
          "broker.deviceAccess.ensureService",
          [{ call: identity, spec: bad, upload: await send(scope, bytes(3), true) }],
          scope,
          signal,
        ),
      ).rejects.toBeDefined();
      await end(scope);
    }
    expect(ensureService).not.toHaveBeenCalled();
    expect(budget.usedBytes).toBe(0);
  });
});

describe("tool loopbackPorts through the invocation's listing (5.1e PR 3a)", () => {
  const view = {
    port: 3000,
    source: "human",
    expiresAt: "2999-01-01T00:00:00.000Z",
    database: false,
  };
  const key = {
    orgId: "org-a",
    ownerAccountId: "owner",
    conversationId: "conv-1",
    rootConversationId: "conv-1",
    deviceId: "dev-1",
    serviceId: "fixture.browser",
  };
  let history: { binding: string; rows: string; permission: string };
  let active: boolean;
  let loaded: string | undefined;
  let device: string | null;
  const lookup = vi.fn(async (expected: typeof key, _service: string) => ({
    key: { ...expected },
    unattended: false,
    views: [view],
  }));
  const live = vi.fn(async () => ({
    conversation: { orgId: "org-a", accountId: "owner", rootConversationId: "conv-1" },
    root: { accountId: "owner", deviceId: device },
    unattended: false,
  }));
  const support = {
    extension: "fixture",
    revision: "sha-1",
    services: ["browser"],
    lookup,
    live,
    active: () => active,
    loadedProvider: (name: string) => (name === "device-local" ? loaded : undefined),
    permissions: async () => [DEVICE_LOOPBACK_PORTS_KEY],
    history: vi.fn(async () => ({ ...history, provider: "device-local" })),
  };
  const frame = (extra: Record<string, unknown> = {}) => [
    { call: identity, service: "browser", ...extra },
  ];
  const scopeOf = (call: unknown, extra: Partial<Invocation> = {}) =>
    invocation(call, {
      role: "api",
      cleanup: new Set(),
      signal: new AbortController().signal,
      ...extra,
    });

  beforeEach(() => {
    history = { binding: "b1", rows: "1", permission: "7" };
    active = true;
    loaded = "device-local@1.0.0";
    device = "dev-1";
    Object.assign(ctx, { loopbackListing: support });
  });

  it("reads the live grants of the bound key and reuses the binding within the invocation", async () => {
    const scope = scopeOf(liveCall());
    await expect(
      broker("broker.deviceAccess.loopbackPorts", frame(), scope, signal),
    ).resolves.toEqual({ ok: true, value: [view] });
    await expect(
      broker("broker.deviceAccess.loopbackPorts", frame(), scope, signal),
    ).resolves.toEqual({ ok: true, value: [view] });
    // the expected key comes from the live call and the root's bound device, never the child
    expect(lookup).toHaveBeenCalledTimes(2);
    expect(lookup.mock.calls[0]).toEqual([key, "browser"]);
    // another service in the same invocation does not match its binding
    await expect(
      broker("broker.deviceAccess.loopbackPorts", frame({ service: "other" }), scope, signal),
    ).rejects.toMatchObject({ code: "refused" });
  });

  it("refuses a watcher, a mismatched call, a root without device and a superseded revision", async () => {
    const refusals: [unknown[], Invocation][] = [
      [frame(), scopeOf(liveCall({}, true))],
      [frame(), scopeOf(undefined, { watchCall: liveCall({}, true) })],
      [
        [{ call: { ...identity, conversationId: "conv-2" }, service: "browser" }],
        scopeOf(liveCall()),
      ],
      // a child scope field is not part of the frame
      [frame({ accountId: "someone-else" }), scopeOf(liveCall())],
      // a gateway role never binds
      [frame(), scopeOf(liveCall(), { role: "gateway" })],
    ];
    for (const [args, scope] of refusals)
      await expect(
        broker("broker.deviceAccess.loopbackPorts", args, scope, signal),
      ).rejects.toBeDefined();
    device = null;
    await expect(
      broker("broker.deviceAccess.loopbackPorts", frame(), scopeOf(liveCall()), signal),
    ).rejects.toMatchObject({ code: "refused" });
    device = "dev-1";
    active = false;
    await expect(
      broker("broker.deviceAccess.loopbackPorts", frame(), scopeOf(liveCall()), signal),
    ).rejects.toMatchObject({ code: "refused" });
    expect(lookup).not.toHaveBeenCalled();
  });

  it("refuses a read after the history moved, and after the invocation ended", async () => {
    const scope = scopeOf(liveCall());
    await broker("broker.deviceAccess.loopbackPorts", frame(), scope, signal);
    // a replacement followed by a restoration still shows in the binding digest
    history = { ...history, binding: "b2" };
    await expect(
      broker("broker.deviceAccess.loopbackPorts", frame(), scope, signal),
    ).rejects.toMatchObject({ code: "refused" });
    history = { ...history, binding: "b1" };
    // grant rows moving during the lookup discard its result
    lookup.mockImplementationOnce(async (expected) => {
      history = { ...history, rows: "2" };
      return { key: { ...expected }, unattended: false, views: [view] };
    });
    await expect(
      broker("broker.deviceAccess.loopbackPorts", frame(), scope, signal),
    ).rejects.toMatchObject({ code: "refused" });
    await expect(
      broker("broker.deviceAccess.loopbackPorts", frame(), scope, signal),
    ).resolves.toEqual({ ok: true, value: [view] });
    for (const close of [...(scope.cleanup ?? [])]) await close();
    await expect(
      broker("broker.deviceAccess.loopbackPorts", frame(), scope, signal),
    ).rejects.toMatchObject({ code: "refused" });
  });

  it("refuses a read whose revision or provider changed after the last history read (#2271 F1)", async () => {
    const scope = scopeOf(liveCall());
    await broker("broker.deviceAccess.loopbackPorts", frame(), scope, signal);
    // the revision is superseded after live() and the final history read, before the publish
    lookup.mockImplementationOnce(async (expected) => {
      support.history.mockImplementationOnce(async () => {
        active = false;
        return { ...history, provider: "device-local" };
      });
      return { key: { ...expected }, unattended: false, views: [view] };
    });
    await expect(
      broker("broker.deviceAccess.loopbackPorts", frame(), scope, signal),
    ).rejects.toMatchObject({ code: "refused" });
    active = true;
    // the provider is reloaded at another version in that window
    lookup.mockImplementationOnce(async (expected) => {
      support.history.mockImplementationOnce(async () => {
        loaded = "device-local@2.0.0";
        return { ...history, provider: "device-local" };
      });
      return { key: { ...expected }, unattended: false, views: [view] };
    });
    await expect(
      broker("broker.deviceAccess.loopbackPorts", frame(), scope, signal),
    ).rejects.toMatchObject({ code: "refused" });
    // a provider not loaded at bind never binds
    loaded = undefined;
    await expect(
      broker("broker.deviceAccess.loopbackPorts", frame(), scopeOf(liveCall()), signal),
    ).rejects.toMatchObject({ code: "refused" });
  });

  it("refuses to bind without the invocation's cleanup or signal (#2271 F4)", async () => {
    for (const missing of [{ cleanup: undefined }, { signal: undefined }])
      await expect(
        broker(
          "broker.deviceAccess.loopbackPorts",
          frame(),
          scopeOf(liveCall(), missing as Partial<Invocation>),
          signal,
        ),
      ).rejects.toMatchObject({ code: "refused" });
    expect(lookup).not.toHaveBeenCalled();
  });

  it("never publishes a lookup that refused before its comparison", async () => {
    const scope = scopeOf(liveCall());
    lookup.mockRejectedValueOnce(
      new DeviceAccessError("invalid_request", "The listing's binding no longer holds."),
    );
    await expect(
      broker("broker.deviceAccess.loopbackPorts", frame(), scope, signal),
    ).rejects.toMatchObject({ code: "refused" });
    // a key the backend resolved differently is a mismatch, never followed
    lookup.mockImplementationOnce(async (expected) => ({
      key: { ...expected, deviceId: "dev-2" },
      unattended: false,
      views: [view],
    }));
    await expect(
      broker("broker.deviceAccess.loopbackPorts", frame(), scope, signal),
    ).rejects.toMatchObject({ code: "refused" });
  });
});
