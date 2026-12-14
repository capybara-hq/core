import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ServiceNetworkEnvelope, ServiceNetworkSnapshot } from "@capybara-hq/plugin-sdk";
import { afterEach, expect, it, vi } from "vitest";
import { NetworkScopes } from "../src/services/network-scopes.js";
import * as privateState from "../src/state.js";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const f of cleanups.splice(0)) f();
  vi.useRealTimers();
});
function fixture() {
  vi.useFakeTimers();
  const dir = mkdtempSync(join(tmpdir(), "net-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const service = "browser.browser";
  let epoch = "enrolled";
  const stop = vi.fn();
  const closed = vi.fn();
  const open = vi.fn(async () => ({
    proxy: { server: "http://127.0.0.1:1234", username: "user", password: randomUUID() },
    ready: async () => {},
    updatePorts: vi.fn(),
    close: closed,
  }));
  const make = () => new NetworkScopes(dir, service, () => epoch, stop);
  const manager = make();
  const route = { conversationId: "one", scopeId: randomUUID() };
  const state: ServiceNetworkSnapshot = {
    epoch,
    service,
    revision: 1,
    expiresAt: Date.now() + 30000,
    scopes: [{ ...route, idleExpiresAt: Date.now() + 1800000, hosts: ["nas:443"] }],
  };
  const publish = vi.fn(async ({ service, epoch, revision }: ServiceNetworkEnvelope) => ({
    service,
    epoch,
    revision,
  }));
  const sync = (s = state, m = manager) =>
    m.sync(
      s,
      { receivedAt: performance.now(), wallAt: Date.now(), transportBoundMs: 5000 },
      open,
      publish,
    );
  return {
    manager,
    make,
    route,
    state,
    sync,
    open,
    closed,
    publish,
    stop,
    unlink: () => {
      epoch = "other";
    },
  };
}
it("renews only a live scope, rejects equivocation and retires before delivery", async () => {
  const { manager, route, state, sync, open, closed, publish } = fixture();
  await sync();
  await sync();
  expect(publish).toHaveBeenCalledTimes(1);
  await expect(sync({ ...state, scopes: [] })).rejects.toThrow();
  expect(manager.allows(route)).toBe(true);
  expect(closed).not.toHaveBeenCalled();
  publish.mockImplementationOnce(async (e) => {
    expect(manager.allows(route)).toBe(true);
    return { service: e.service, epoch: e.epoch, revision: e.revision };
  });
  await sync({ ...state, revision: 2 });
  expect(open).toHaveBeenCalledTimes(1);
  expect(manager.allows(route)).toBe(true);
  await expect(sync()).rejects.toThrow();
  publish.mockImplementationOnce(async (e) => {
    expect(closed).toHaveBeenCalledOnce();
    expect(e.scopes).toEqual([]);
    return { service: e.service, epoch: e.epoch, revision: e.revision };
  });
  await sync({ ...state, revision: 3, scopes: [] });
  expect(manager.allows(route)).toBe(false);
});
it("never restores a grant after loss and fences a stale restart", async () => {
  const { manager, make, route, state, sync, closed, stop } = fixture();
  await sync();
  manager.reset();
  expect(stop).toHaveBeenCalledOnce();
  expect(closed).toHaveBeenCalledOnce();
  const next = make();
  expect(next.allows(route)).toBe(false);
  await expect(sync(state, next)).rejects.toThrow();
  await sync({ ...state, revision: 2 }, next);
  expect(next.allows(route)).toBe(true);
});
it("keeps the original monotonic deadline through retries and wall clock rollback", async () => {
  const { manager, route, sync, closed, stop } = fixture();
  await sync();
  vi.advanceTimersByTime(20000);
  await sync();
  vi.setSystemTime(Date.now() - 20000);
  vi.advanceTimersByTime(5000);
  expect(manager.allows(route)).toBe(false);
  expect(closed).toHaveBeenCalledOnce();
  expect(stop).toHaveBeenCalledOnce();
});
it("closes live tunnels on enrollment loss", async () => {
  const { sync, closed, unlink, stop } = fixture();
  await sync();
  unlink();
  vi.advanceTimersByTime(1000);
  expect(closed).toHaveBeenCalledOnce();
  expect(stop).toHaveBeenCalledOnce();
});
it("blocks same-ID authority changes", async () => {
  const { state, sync, route, stop, closed } = fixture();
  await sync();
  await expect(
    sync({
      ...state,
      revision: 2,
      scopes: [{ ...route, idleExpiresAt: Date.now() + 1800000, hosts: ["new:80"] }],
    }),
  ).rejects.toThrow();
  expect(closed).toHaveBeenCalledOnce();
  expect(stop).toHaveBeenCalledOnce();
});
it("cannot ack a superseded daemon response", async () => {
  const { sync, publish, stop, closed, state } = fixture();
  publish.mockResolvedValueOnce({ service: state.service, epoch: state.epoch, revision: 2 });
  await expect(sync()).rejects.toThrow();
  expect(closed).toHaveBeenCalledOnce();
  expect(stop).toHaveBeenCalledOnce();
});
it("loses authority immediately on a clock discontinuity", async () => {
  const { sync, route, manager, stop } = fixture();
  await sync();
  vi.setSystemTime(Date.now() - 1000);
  expect(manager.allows(route)).toBe(false);
  expect(stop).toHaveBeenCalledOnce();
});
it("deducts queue delay and requires matched transport timing", async () => {
  const { state, manager, open, publish } = fixture();
  const timing = { wallAt: Date.now(), receivedAt: performance.now(), transportBoundMs: 5000 };
  vi.advanceTimersByTime(25000);
  await expect(manager.sync(state, timing, open, publish)).rejects.toThrow();
  expect(open).not.toHaveBeenCalled();
});
it("cannot resurrect a proxy whose startup overlapped disconnect", async () => {
  const { manager, open, sync, closed, publish } = fixture();
  const create = open.getMockImplementation();
  if (!create) throw Error();
  open.mockImplementationOnce(async () => {
    manager.reset();
    return create();
  });
  await expect(sync()).rejects.toThrow();
  expect(closed).toHaveBeenCalledOnce();
  expect(publish).not.toHaveBeenCalled();
});
it("rotates credentials and denies the old route on narrowing", async () => {
  const { manager, state, route, open, sync, closed } = fixture();
  await sync({
    ...state,
    scopes: [{ ...route, idleExpiresAt: Date.now() + 1800000, hosts: ["nas:443", "other:443"] }],
  });
  const replacement = { ...route, scopeId: randomUUID() };
  await sync({
    ...state,
    revision: 2,
    scopes: [{ ...replacement, idleExpiresAt: Date.now() + 1800000, hosts: ["nas:443"] }],
  });
  expect(manager.allows(route)).toBe(false);
  expect(manager.allows(replacement)).toBe(true);
  expect(open).toHaveBeenCalledTimes(2);
  expect(closed).toHaveBeenCalledOnce();
});

it("rejects an expired empty retry without disabling the next revision", async () => {
  const { sync, state, manager, route } = fixture();
  const empty = { ...state, scopes: [] };
  await sync(empty);
  vi.advanceTimersByTime(30001);
  await expect(sync(empty)).rejects.toThrow();
  await sync({ ...state, revision: 2, expiresAt: Date.now() + 30000 });
  expect(manager.allows(route)).toBe(true);
});

it("narrows ports before publishing and commits new ports only after confirmation", async () => {
  const { sync, state, open, publish } = fixture();
  await sync();
  const listener = await open.mock.results[0]?.value;
  const ports = [{ port: 8000, expiresAt: Date.now() + 20000 }];
  listener.updatePorts.mockClear();
  publish.mockImplementationOnce(async (e) => {
    expect(listener.updatePorts.mock.calls.map((c: unknown[]) => c[2])).toEqual([false]);
    expect(e.scopes[0]?.proxy).toEqual(listener.proxy);
    expect(JSON.stringify(e)).not.toContain("loopbackPorts");
    return { service: e.service, epoch: e.epoch, revision: e.revision };
  });
  await sync({
    ...state,
    revision: 2,
    scopes: state.scopes.map((s) => ({ ...s, loopbackPorts: ports })),
  });
  expect(listener.updatePorts).toHaveBeenLastCalledWith(ports, expect.anything(), true);
  expect(open).toHaveBeenCalledOnce();
});

it("binds observations to the committed revision and its original host order", async () => {
  const { manager, state, open, publish, route } = fixture();
  let identity!: Parameters<Parameters<NetworkScopes["sync"]>[2]>[2];
  const sync = (revision: number, hosts: string[]) =>
    manager.sync(
      { ...state, revision, scopes: [{ ...route, idleExpiresAt: Date.now() + 1800000, hosts }] },
      { receivedAt: performance.now(), wallAt: Date.now(), transportBoundMs: 5000 },
      async (_hosts, _live, get) => {
        identity = get;
        return open();
      },
      publish,
    );
  publish.mockImplementationOnce(async (e) => {
    expect(() => identity("nas:443")).toThrow();
    return { epoch: e.epoch, service: e.service, revision: e.revision };
  });
  await sync(1, ["other:443", "nas:443"]);
  expect(identity("nas:443")).toEqual({
    epoch: state.epoch,
    service: state.service,
    revision: 1,
    scopeId: route.scopeId,
    hostIndex: 1,
  });
  publish.mockImplementationOnce(async (e) => {
    expect(identity("nas:443")).toMatchObject({ revision: 1, hostIndex: 1 });
    return { epoch: e.epoch, service: e.service, revision: e.revision };
  });
  await sync(2, ["nas:443", "other:443"]);
  expect(identity("nas:443")).toMatchObject({ revision: 2, hostIndex: 0 });
  expect(() => identity("nas:80")).toThrow();
  manager.reset();
  expect(() => identity("nas:443")).toThrow();
});

it("retires only the idle binding and rejects its retries, extensions and reuse after restart", async () => {
  const { manager, state, route, sync, open, closed, stop, make, publish } = fixture();
  const idleExpiresAt = Date.now() + 10000;
  const other = {
    conversationId: "two",
    scopeId: randomUUID(),
    hosts: ["other:443"],
    idleExpiresAt: Date.now() + 60000,
  };
  const first = { ...route, hosts: ["nas:443"], idleExpiresAt };
  const original = { ...state, scopes: [first, other] };
  await sync(original);
  expect(publish.mock.calls[0]?.[0].scopes[0]?.idleExpiresAt).toBe(idleExpiresAt);
  vi.advanceTimersByTime(9999);
  expect(manager.allows(route)).toBe(true);
  vi.advanceTimersByTime(1);
  expect(manager.allows(route)).toBe(false);
  expect(manager.allows(other)).toBe(true);
  expect(closed).toHaveBeenCalledOnce();
  expect(stop).not.toHaveBeenCalled();
  await expect(sync(original)).rejects.toThrow();
  const stale = {
    ...original,
    revision: 2,
    scopes: [{ ...first, idleExpiresAt: Date.now() + 30000 }, other],
  };
  await expect(sync(stale)).rejects.toThrow();
  expect(manager.allows(other)).toBe(true);
  const fresh = { ...first, scopeId: randomUUID(), idleExpiresAt: Date.now() + 30000 };
  await sync({ ...state, revision: 3, scopes: [fresh, other] });
  expect(manager.allows(fresh)).toBe(true);
  expect(open).toHaveBeenCalledTimes(3);
  expect(publish.mock.calls[1]?.[0].scopes[0]?.proxy).not.toEqual(
    publish.mock.calls[0]?.[0].scopes[0]?.proxy,
  );
  manager.reset(true);
  await expect(sync({ ...stale, revision: 4 }, make())).rejects.toThrow();
});

it("retains credentials on a confirmed timely extension but never extends from unchanged renewals", async () => {
  const { manager, route, state, sync, closed, open } = fixture();
  const original = { ...route, hosts: ["nas:443"], idleExpiresAt: Date.now() + 10000 };
  await sync({ ...state, scopes: [original] });
  vi.advanceTimersByTime(8000);
  const renewed = { ...original, idleExpiresAt: Date.now() + 10000 };
  await sync({ ...state, revision: 2, scopes: [renewed] });
  vi.advanceTimersByTime(3000);
  expect(manager.allows(route)).toBe(true);
  vi.setSystemTime(Date.now() - 20);
  await sync({ ...state, revision: 3, scopes: [renewed] });
  vi.advanceTimersByTime(7000);
  expect(manager.allows(route)).toBe(false);
  expect(open).toHaveBeenCalledOnce();
  expect(closed).toHaveBeenCalledOnce();
});

it("rejects an extension confirmed at the previous cutoff even before timer delivery", async () => {
  const { route, state, sync, publish, closed, make } = fixture();
  const first = { ...route, hosts: ["nas:443"], idleExpiresAt: Date.now() + 10 };
  await sync({ ...state, scopes: [first] });
  publish.mockImplementationOnce(async (e) => {
    vi.setSystemTime(first.idleExpiresAt);
    return { service: e.service, epoch: e.epoch, revision: e.revision };
  });
  const renewed = {
    ...state,
    revision: 2,
    scopes: [{ ...first, idleExpiresAt: Date.now() + 30000 }],
  };
  await expect(sync(renewed)).rejects.toThrow();
  expect(closed).toHaveBeenCalledOnce();
  await expect(sync({ ...renewed, revision: 3 }, make())).rejects.toThrow();
});

it("caps an excessively distant idle cutoff across service lease renewals", async () => {
  const { manager, state, route, sync, open } = fixture();
  const scopes = [{ ...route, hosts: ["nas:443"], idleExpiresAt: Number.MAX_SAFE_INTEGER }];
  for (let revision = 1; revision <= 36; revision++) {
    await sync({ ...state, revision, expiresAt: Date.now() + 60000, scopes });
    vi.advanceTimersByTime(50000);
  }
  expect(open).toHaveBeenCalledOnce();
  expect(manager.allows(route)).toBe(false);
});

it("fences a narrowing whose new deadline is already past and never accepts that ID again", async () => {
  const { manager, state, sync, route, make, closed } = fixture();
  await sync();
  const expired = {
    ...state,
    revision: 2,
    scopes: state.scopes.map((s) => ({ ...s, idleExpiresAt: Date.now() })),
  };
  await expect(sync(expired)).rejects.toThrow();
  expect(manager.allows(route)).toBe(false);
  expect(closed).toHaveBeenCalledOnce();
  await expect(sync({ ...state, revision: 3 }, make())).rejects.toThrow();
});

it("keeps the last confirmed idle deadline while a restarted daemon confirms an extension", async () => {
  const { route, state, manager, make, publish, sync } = fixture();
  const first = { ...route, hosts: ["nas:443"], idleExpiresAt: Date.now() + 10 };
  await sync({ ...state, scopes: [first] });
  manager.reset(true);
  publish.mockImplementationOnce(async (e) => {
    vi.setSystemTime(first.idleExpiresAt);
    return { service: e.service, epoch: e.epoch, revision: e.revision };
  });
  await expect(sync({ ...state, revision: 2 }, make())).rejects.toThrow();
  await expect(sync({ ...state, revision: 3 }, make())).rejects.toThrow();
});

it.each(["watchdog", "before timer", "closed probe"])(
  "preserves the other confirmed scope when idle expiry races readiness (%s)",
  async (mode) => {
    const { manager, state, route, open, publish, sync, stop } = fixture();
    const binding = (conversationId: string, ms: number) => ({
      conversationId,
      scopeId: randomUUID(),
      hosts: ["nas:443"],
      idleExpiresAt: Date.now() + ms,
    });
    const a = { ...binding("one", 1000), ...route };
    const b = binding("two", 20000);
    const withdrawn = binding("withdrawn", 20000);
    const tentative = binding("tentative", 20000);
    const listeners = Array.from({ length: 4 }, () => ({
      proxy: { server: "http://127.0.0.1:1234", username: "user", password: randomUUID() },
      close: vi.fn(),
      ready: vi.fn(async () => {}),
      updatePorts: vi.fn(),
    }));
    const [first, second, removed, added] = listeners;
    if (!first || !second || !removed || !added) throw Error();
    for (const listener of listeners) open.mockResolvedValueOnce(listener);
    await sync({ ...state, scopes: [a, b, withdrawn] });
    const credentials = { ...second.proxy };
    let release!: () => void;
    const hold = new Promise<void>((r) => {
      release = r;
    });
    let started!: () => void;
    const ready = new Promise<void>((r) => {
      started = r;
    });
    second.ready.mockImplementationOnce(async () => {
      started();
      await hold;
    });
    if (mode === "closed probe")
      first.ready.mockImplementationOnce(async () => {
        await hold;
        throw Error("closed");
      });
    const revision = {
      ...state,
      revision: 2,
      scopes: [
        { ...a, idleExpiresAt: Date.now() + 30000 },
        { ...b, idleExpiresAt: Date.now() + 30000 },
        tentative,
      ],
    };
    const pending = manager.sync(
      revision,
      { receivedAt: performance.now(), wallAt: Date.now(), transportBoundMs: 5000 },
      open,
      publish,
      () => {
        throw Error("unused");
      },
    );
    await ready;
    if (mode === "before timer") {
      const now = performance.now();
      const spy = vi.spyOn(performance, "now").mockReturnValue(now + 1000);
      vi.setSystemTime(Date.now() + 1000);
      cleanups.push(() => spy.mockRestore());
    } else vi.advanceTimersByTime(1000);
    release();
    await expect(pending).rejects.toThrow();
    expect(publish).toHaveBeenCalledOnce();
    expect(stop).not.toHaveBeenCalled();
    for (const listener of [first, removed, added]) expect(listener.close).toHaveBeenCalledOnce();
    expect(second.close).not.toHaveBeenCalled();
    expect(manager.allows(a)).toBe(false);
    expect(manager.allows(withdrawn)).toBe(false);
    expect(manager.allows(tentative)).toBe(false);
    expect(manager.allows(b)).toBe(true);
    await expect(sync(revision)).rejects.toThrow();
    await sync({ ...state, revision: 3, scopes: [b] });
    expect(publish.mock.calls[1]?.[0].scopes[0]?.proxy).toEqual(credentials);
    expect(open).toHaveBeenCalledTimes(4);
    expect(stop).not.toHaveBeenCalled();
  },
);

it("retires the generation if writing the last idle tombstone fails, then accepts a fresh ID", async () => {
  const { state, manager, route, sync, closed, stop, make } = fixture();
  await sync({
    ...state,
    scopes: state.scopes.map((s) => ({ ...s, idleExpiresAt: Date.now() + 1000 })),
  });
  const write = vi.spyOn(privateState, "writePrivate").mockImplementationOnce(() => {
    throw Error("storage unavailable");
  });
  cleanups.push(() => write.mockRestore());
  vi.advanceTimersByTime(1000);
  expect(write).toHaveBeenCalledOnce();
  expect(closed).toHaveBeenCalledOnce();
  expect(stop).toHaveBeenCalledOnce();
  expect(manager.allows(route)).toBe(false);
  const replacement = make();
  await expect(sync({ ...state, revision: 2 }, replacement)).rejects.toThrow();
  const fresh = { ...route, scopeId: randomUUID() };
  await sync(
    { ...state, revision: 3, scopes: state.scopes.map((s) => ({ ...s, ...fresh })) },
    replacement,
  );
  expect(replacement.allows(fresh)).toBe(true);
  expect(stop).toHaveBeenCalledOnce();
});

it.each([
  "guard liveness",
  "post-open",
  "control dial",
  "guard failure",
  "lease loss",
  "cancellation",
  "after send",
])("fences listener startup at the %s boundary", async (mode) => {
  const { manager, state, route, sync, open, publish, stop, closed } = fixture();
  await sync();
  const credentials = publish.mock.calls[0]?.[0].scopes[0]?.proxy;
  const tentative = {
    conversationId: "tentative",
    scopeId: randomUUID(),
    hosts: ["nas:443"],
    idleExpiresAt: Date.now() + 60000,
  };
  const expiring = {
    ...tentative,
    conversationId: "short",
    scopeId: randomUUID(),
    idleExpiresAt: Date.now() + 1000,
  };
  const proposal = { ...state, revision: 2, scopes: [...state.scopes, tentative, expiring] };
  const write = vi.fn();
  const create = open.getMockImplementation();
  if (!create) throw Error();
  const temp = await create(),
    short = await create();
  temp.close = vi.fn();
  short.close = vi.fn();
  const delay = async () => {
    await Promise.resolve();
    vi.advanceTimersByTime(mode === "lease loss" ? 25000 : 1000);
  };
  let opened = false;
  const pending = manager.sync(
    proposal,
    { receivedAt: performance.now(), wallAt: Date.now(), transportBoundMs: 5000 },
    async (_hosts, live) => {
      if (!opened) {
        opened = true;
        return temp;
      }
      if (mode === "control dial" || mode === "after send") return short;
      await delay();
      if (mode === "guard failure") throw Error("missing guard");
      if (mode === "cancellation") manager.reset();
      if (mode !== "post-open" && !live()) throw Error("Service network expired");
      return short;
    },
    async (frame, _signal, beforeSend) => {
      if (mode === "control dial") await delay();
      beforeSend();
      write();
      if (mode === "after send") await delay();
      return { service: frame.service, epoch: frame.epoch, revision: frame.revision };
    },
  );
  await expect(pending).rejects.toThrow();
  expect(write).toHaveBeenCalledTimes(mode === "after send" ? 1 : 0);
  expect(temp.close).toHaveBeenCalledOnce();
  expect(manager.allows(expiring)).toBe(false);
  expect(manager.allows(tentative)).toBe(false);
  if (["guard failure", "lease loss", "cancellation", "after send"].includes(mode)) {
    expect(stop).toHaveBeenCalledOnce();
    expect(manager.allows(route)).toBe(false);
    return;
  }
  expect(stop).not.toHaveBeenCalled();
  expect(closed).not.toHaveBeenCalled();
  expect(manager.allows(route)).toBe(true);
  if (mode !== "guard liveness") expect(short.close).toHaveBeenCalledOnce();
  await sync({ ...state, revision: 3 });
  expect(publish.mock.calls[1]?.[0].scopes[0]?.proxy).toEqual(credentials);
});
