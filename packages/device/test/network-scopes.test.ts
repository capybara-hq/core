import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ServiceNetworkEnvelope, ServiceNetworkSnapshot } from "@capybara-hq/plugin-sdk";
import { afterEach, expect, it, vi } from "vitest";
import { NetworkScopes } from "../src/services/network-scopes.js";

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
    scopes: [{ ...route, hosts: ["nas:443"] }],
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
    sync({ ...state, revision: 2, scopes: [{ ...route, hosts: ["new:80"] }] }),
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
  await sync({ ...state, scopes: [{ ...route, hosts: ["nas:443", "other:443"] }] });
  const replacement = { ...route, scopeId: randomUUID() };
  await sync({ ...state, revision: 2, scopes: [{ ...replacement, hosts: ["nas:443"] }] });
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
      { ...state, revision, scopes: [{ ...route, hosts }] },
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
