import { DeviceAccessError, type ToolCallContext } from "@capybara-hq/plugin-sdk";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { KernelExtensionContext } from "../../src/ctx/create-ctx.js";
import type { ExtensionEffects } from "../../src/ctx/durable-effects.service.js";
import { createIsolatedBroker } from "../../src/extensions/isolated/broker.js";
import { BLOCKED_HOST_LIMITS } from "../../src/extensions/isolated/codecs/device-access.js";
import type { Invocation } from "../../src/extensions/isolated/lanes.js";
import { IsolationObserver } from "../../src/extensions/isolated/metrics.js";
import { createLogger } from "../../src/log.js";
import { attachCallScope, endCall, markCallLive } from "../../src/tools/call-scope.js";

// The tool-scoped device access methods of an isolated child (5.1e PR 2): the host runs the
// revision's own ctx.deviceAccess with the invocation's live tool call, never one the child built.

const reportBlockedHosts = vi.fn(async (..._args: unknown[]) => {});
const requestSiteAccess = vi.fn(async (..._args: unknown[]) => {});
const siteGrants = vi.fn(async (..._args: unknown[]): Promise<unknown> => []);
const ctx = {
  log: createLogger("info", { write: () => {} }),
  deviceAccess: { reportBlockedHosts, requestSiteAccess, siteGrants },
} as unknown as KernelExtensionContext;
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
  broker = createIsolatedBroker({
    ctx,
    observer: new IsolationObserver("isolated-fixture", "test", () => "other"),
    plugin: "isolated-fixture",
    current: allow,
    network: async () => false,
    effects: () => ({}) as unknown as ExtensionEffects,
    keys: () => {
      throw new Error("No keyring in this fixture");
    },
  });
});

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
