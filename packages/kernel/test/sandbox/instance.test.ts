import { describe, expect, it, vi } from "vitest";
import { isInstance } from "../../src/sandbox/sandbox.service.js";

/** Rebuild detection compares handles independent of key order (final review m9). */
describe("isInstance", () => {
  const at = new Date("2026-10-27T10:00:00Z");
  const row = (handle: { id: string; [k: string]: unknown } | null) => ({
    handle,
    created_at: at,
  });

  it("matches a handle whose keys came back from jsonb in another order", () => {
    const gone = {
      handle: { id: "i-1", region: "eu", meta: { b: 2, a: 1 } },
      createdAt: at.getTime(),
    };
    expect(isInstance(row({ region: "eu", meta: { a: 1, b: 2 }, id: "i-1" }), gone)).toBe(true);
  });

  it("does not match another handle, another created_at, or no instance", () => {
    const gone = { handle: { id: "i-1" }, createdAt: at.getTime() };
    expect(isInstance(row({ id: "i-2" }), gone)).toBe(false);
    expect(
      isInstance({ handle: { id: "i-1" }, created_at: new Date(at.getTime() + 1) }, gone),
    ).toBe(false);
    expect(isInstance(row(null), gone)).toBe(false);
    expect(isInstance(row({ id: "i-1" }), null)).toBe(false);
  });
});

import { networkRevokes } from "../../src/sandbox/permission-ceiling-writes.js";
import { networkApplyJob } from "../../src/sandbox/service-network-jobs.js";

describe("public network publication", () => {
  const after = { mode: "allowlist", hosts: ["*.example.org"] } as const;
  const scope = { writeRoots: "instance", privateHosts: [], publicNetwork: "open" } as const;
  const epochs = { platform: 1, org: 2, device: 3, root: 4 };
  it.each([
    [["a.example.org"], false],
    [["*.example.org"], false],
    [["*.org"], true],
    [["a.example.org", "example.org"], true],
    [[], false],
    [["127.0.0.1"], true],
  ] as const)("checks admitted coverage %j against the new policy", (allowlist, expected) => {
    expect(networkRevokes({ ...scope, publicNetwork: { allowlist } }, epochs, after, false)).toBe(
      expected,
    );
  });
  it("revokes open and uncertain rules and treats conversion as a loss even for a subset", () => {
    for (const input of [
      scope,
      {},
      null,
      { ...scope, writeRoots: "unknown" },
      { ...scope, publicNetwork: null },
    ])
      expect(networkRevokes(input, epochs, after, false)).toBe(true);
    expect(
      networkRevokes({ ...scope, publicNetwork: { allowlist: [] } }, epochs, after, true),
    ).toBe(true);
  });
  it("preserves proven owner rules and owner browsing even on conversion", () => {
    expect(networkRevokes({ ...scope, writeRoots: ["/work"] }, epochs, after, true)).toBe(false);
    expect(networkRevokes(scope, { ...epochs, platform: 0, org: null }, after, true)).toBe(false);
  });
  it("owes one policy-free job per device and writer epoch", () => {
    const data = { level: "org", epoch: 5, orgId: "org", deviceId: "cloud" } as const;
    expect(networkApplyJob(data)).toEqual({
      queue: "cap-kernel-maintenance",
      name: "sandbox-network-apply",
      jobId: "sandbox-network-apply-org-5-cloud",
      orgId: "org",
      data,
    });
  });
});

import { DeviceServices } from "../../src/sandbox/device-services.js";
import type { SandboxService } from "../../src/sandbox/sandbox.service.js";

it("withholds a stream when authority changes while confirming a running service", async () => {
  const signal = new AbortController().signal;
  let revision = 1;
  const send = vi.fn(async () => true);
  const verifiedNetwork = vi.fn(async () => ({ kind: "allowlist", hosts: ["api.example.org"] }));
  const services = new DeviceServices(
    { verifiedNetwork } as unknown as SandboxService,
    { run: async (_key, _options, fn) => fn({ lost: signal } as never) },
    { deviceSandboxFacts: async () => ({ box: { projectReach: "machine" } }) as never },
    { run: async (fn) => fn() },
    { acquire: async () => {} },
    { readLocked: async () => ({ platform: revision, org: 0, device: 0, root: null }) },
    { assertCurrent: async () => {} },
  );
  const ensureService = vi
    .fn()
    .mockImplementationOnce(async () => {
      revision++;
      return { state: "running" };
    })
    .mockResolvedValue({ state: "running" });
  const use = () =>
    services.withConfirmedReach(
      "org",
      "device",
      "test.service",
      { id: "handle" },
      { declarations: { owner: false, egressAllowlist: true } as never, ensureService },
      signal,
      send,
    );
  await expect(use()).rejects.toThrow("authority changed");
  expect(send).not.toHaveBeenCalled();
  expect(ensureService.mock.calls[0]?.[2]).toMatchObject({
    ifRunning: true,
    rules: { publicNetwork: { allowlist: ["api.example.org"] } },
  });
  verifiedNetwork.mockRejectedValueOnce(Error("unverified instance"));
  await expect(use()).rejects.toThrow("unverified instance");
  expect(send).not.toHaveBeenCalled();
  await expect(use()).resolves.toBe(true);
  expect(send).toHaveBeenCalledOnce();
});

import {
  hasPendingLimits,
  networkGeneration,
  readInstanceLimits,
} from "../../src/sandbox/modes.js";

it.each(
  [undefined, null, [42], ["invalid"], ["api.example.org", 42], ["127.0.0.1"]].map((hosts) => ({
    hosts,
  })),
)("never repairs malformed installed hosts %j by dropping entries", ({ hosts }) => {
  const evidence = readInstanceLimits({
    mode: "sandbox",
    network: { kind: "allowlist", hosts },
    networkGeneration: 1,
  });
  expect(evidence.applied).toBeNull();
});

it.each([null, false, {}, { mode: "sandbox", network: { kind: "allowlist", hosts: [42] } }])(
  "withholds installation evidence for corrupt pending %j",
  (pending) => {
    const raw = {
      mode: "sandbox",
      network: { kind: "allowlist", hosts: [] },
      pending,
      networkGeneration: 1,
    };
    expect(hasPendingLimits(raw)).toBe(true);
    expect(readInstanceLimits(raw).applied).toBeNull();
    expect(networkGeneration({ instance_limits: raw, generation: 1 })).toBeUndefined();
  },
);
