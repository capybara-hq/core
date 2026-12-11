import { PUSH_PROVIDER_EXTENSION_POINT } from "@capybara-hq/plugin-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  isolatedPointImpl,
  LANE_COLD_START_BUDGET_MS,
} from "../../src/extensions/isolated/cold-start.js";
import type { ExtensionPointEntry, ExtensionRegistry } from "../../src/extensions/registry.js";
import type { KernelLogger } from "../../src/log.js";
import { PUSH_APPS_TIMEOUT_MS, PushProviderHost } from "../../src/push/provider-host.js";

const entry = (
  plugin: string,
  apps: () => string[] | Promise<string[]>,
  capability = PUSH_PROVIDER_EXTENSION_POINT,
) => ({ plugin, capability, impl: { apps } }) as unknown as ExtensionPointEntry;

function setup(initial: ExtensionPointEntry[]) {
  const state = { entries: initial };
  const list = vi.fn((_name: string) => state.entries);
  const log = { warn: vi.fn(), debug: vi.fn() };
  const policy = {
    allows: vi.fn(async () => true),
    deniedExtensions: vi.fn(async () => new Set<string>()),
  };
  const host = new PushProviderHost(
    { list } as unknown as ExtensionRegistry,
    log as unknown as KernelLogger,
    policy,
  );
  return { state, list, log, host, policy };
}

afterEach(() => vi.restoreAllMocks());

describe("PushProviderHost", () => {
  it("lists coverage sorted by app id, then provider name", async () => {
    const { host } = setup([
      entry("push-b", () => ["com.z", "com.a"]),
      entry("push-a", async () => ["com.z"]),
    ]);
    expect(await host.coverage()).toEqual([
      { appId: "com.a", providers: ["push-b"] },
      { appId: "com.z", providers: ["push-a", "push-b"] },
    ]);
  });

  it("reads push denials once per lookup and excludes paused providers", async () => {
    const { host, policy } = setup([
      entry("push-a", () => ["com.a"]),
      entry("push-b", () => ["com.b"]),
    ]);
    policy.deniedExtensions.mockResolvedValueOnce(new Set(["push-a"]));
    expect(await host.coverage()).toEqual([{ appId: "com.b", providers: ["push-b"] }]);
    expect(policy.deniedExtensions).toHaveBeenCalledExactlyOnceWith("push-provider");
    expect(policy.allows).not.toHaveBeenCalled();
    policy.deniedExtensions.mockResolvedValueOnce(new Set(["push-a", "push-b"]));
    expect(await host.any()).toBe(false);
    expect(policy.deniedExtensions).toHaveBeenCalledTimes(2);
  });

  it("answers covers() and provider() negatives and any()", async () => {
    const { host, list } = setup([entry("push-a", () => ["com.a"])]);
    expect(await host.covers("push-a", "com.a")).toBe(true);
    expect(await host.covers("push-a", "com.other")).toBe(false);
    expect(await host.covers("nope", "com.a")).toBe(false);
    expect(host.provider("push-a")).not.toBeNull();
    expect(host.provider("nope")).toBeNull();
    expect(await host.any()).toBe(true);
    expect(list).toHaveBeenCalledWith("push-provider");
  });

  it("ignores an entry of another major version", async () => {
    const { host } = setup([entry("push-a", () => ["com.a"], "push-provider@2" as never)]);
    expect(await host.any()).toBe(false);
    expect(host.provider("push-a")).toBeNull();
    expect(await host.coverage()).toEqual([]);
  });

  it("counts a throwing apps() as not covered, logging the plugin only", async () => {
    const boom = () => {
      throw new Error("secret-config-value");
    };
    const { host, log } = setup([entry("push-a", boom)]);
    expect(await host.covers("push-a", "com.a")).toBe(false);
    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(log.warn).toHaveBeenCalledWith(expect.any(String), { plugin: "push-a" });
    expect(JSON.stringify(log.warn.mock.calls)).not.toContain("secret-config-value");
    // the public meta lists coverage on every request: debug, never warn
    expect(await host.coverage()).toEqual([]);
    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(log.debug).toHaveBeenCalledWith(expect.any(String), { plugin: "push-a" });
  });

  it("budgets apps() with the SDK timeout in process and adds the lane start when isolated", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout");
    const isolated = entry("push-iso", () => ["com.b"]);
    Object.defineProperty(isolated.impl, isolatedPointImpl, { value: true });
    const { host } = setup([entry("push-a", () => ["com.a"]), isolated]);
    await host.coverage();
    await host.covers("push-a", "com.a");
    await host.covers("push-iso", "com.b");
    expect(timeout.mock.calls.map(([ms]) => ms).sort((a, b) => a - b)).toEqual([
      PUSH_APPS_TIMEOUT_MS,
      PUSH_APPS_TIMEOUT_MS,
      PUSH_APPS_TIMEOUT_MS + LANE_COLD_START_BUDGET_MS,
      PUSH_APPS_TIMEOUT_MS + LANE_COLD_START_BUDGET_MS,
    ]);
  });

  // real timers: the budgets are AbortSignal.timeout, which fake timers do not drive
  it("gives an isolated provider's apps() room for a cold lane, at registration and in the meta", async () => {
    // apps() answering after a lane start: slower than the SDK timeout, within the cold budget
    const slow = () =>
      new Promise<string[]>((r) => setTimeout(() => r(["com.a"]), PUSH_APPS_TIMEOUT_MS + 500));
    const isolated = entry("push-a", slow);
    Object.defineProperty(isolated.impl, isolatedPointImpl, { value: true });
    const { host } = setup([isolated]);
    const [coverage, covered] = await Promise.all([
      host.coverage(),
      host.covers("push-a", "com.a"),
    ]);
    expect(coverage).toEqual([{ appId: "com.a", providers: ["push-a"] }]);
    expect(covered).toBe(true);
  });

  it("reads the registry live, with no cache", async () => {
    const { host, state } = setup([entry("push-a", () => ["com.a"])]);
    expect(await host.coverage()).toHaveLength(1);
    state.entries = [];
    expect(await host.any()).toBe(false);
    expect(await host.coverage()).toEqual([]);
    state.entries = [entry("push-b", () => ["com.b"])];
    expect(await host.coverage()).toEqual([{ appId: "com.b", providers: ["push-b"] }]);
  });
});
