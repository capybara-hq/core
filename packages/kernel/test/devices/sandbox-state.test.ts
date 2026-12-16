import { describe, expect, it } from "vitest";
import { sandboxViewOf } from "../../src/devices/devices.service.js";
import { DevicePatchBody } from "../../src/devices/dto.js";
import type { AppliedLimits } from "../../src/sandbox/modes.js";
import { networkRevokes } from "../../src/sandbox/permission-ceiling-writes.js";

const limits = (hosts: string[] | null): AppliedLimits => ({
  mode: "sandbox",
  network: hosts === null ? { kind: "open-public", hosts: [] } : { kind: "allowlist", hosts },
});
const view = (target: string[] | null, installed: string[] | null | undefined, owner = false) =>
  sandboxViewOf(
    {
      effective: limits(target),
      applied: installed === undefined ? null : limits(installed),
      pendingNextUse: !owner && installed !== undefined,
      pendingFilesReset: false,
    },
    owner,
    owner,
    [],
  );

describe("device public access", () => {
  it.each([
    { network: { mode: "none" } },
    { name: "Keep", network: { mode: null } },
    { keepAwake: "off", network: { mode: "allowlist", hosts: [] } },
    { name: "Keep", unknown: true },
    {},
  ])("rejects obsolete or unknown fields before mutation %#", (patch) => {
    expect(DevicePatchBody.safeParse(patch).success).toBe(false);
  });
  it("keeps rename and the independent owner switch", () => {
    expect(DevicePatchBody.parse({ name: " A ", keepAwake: "connected" })).toEqual({
      name: "A",
      keepAwake: "connected",
    });
  });
  it("reports the configured network separately from installed access", () => {
    expect(view(null, ["old.example.org"])).toEqual({
      network: "open",
      hosts: [],
      appliedNetwork: { mode: "allowlist", hosts: ["old.example.org"] },
      outsideSandbox: false,
      pendingNextUse: true,
      pendingFilesReset: false,
      recent: [],
    });
    expect(view([], null)).toMatchObject({
      network: "allowlist",
      hosts: [],
      appliedNetwork: { mode: "open", hosts: [] },
    });
    expect(view([], undefined)).toMatchObject({
      network: "allowlist",
      hosts: [],
      appliedNetwork: null,
      pendingNextUse: false,
    });
    expect(view(null, null, true)).toMatchObject({
      network: "open",
      hosts: [],
      appliedNetwork: null,
      outsideSandbox: true,
    });
  });
  it("retains installed syntax for equal coverage and copies both host lists", () => {
    const hosts = ["*.example.org", "a.example.org"];
    const applied = ["*.example.org"];
    const state = view(hosts, applied);
    hosts.length = 0;
    applied.length = 0;
    expect(state.hosts).toEqual(["*.example.org", "a.example.org"]);
    expect(state.appliedNetwork?.hosts).toEqual(["*.example.org"]);
  });
  it("withdraws uncovered public access even when an old grant named the host", () => {
    const revoke = (hosts: string[] | null, after: string[] | null) =>
      networkRevokes(
        {
          writeRoots: "instance",
          privateHosts: [],
          publicNetwork: hosts === null ? "open" : { allowlist: hosts },
        },
        { platform: 1, org: 1 },
        after === null ? { mode: "open", hosts: [] } : { mode: "allowlist", hosts: after },
        false,
      );
    expect(revoke(["a.com", "b.com"], ["a.com"])).toBe(true);
    expect(revoke(["a.com"], ["a.com"])).toBe(false);
    expect(revoke(null, ["a.com"])).toBe(true);
    expect(revoke(null, null)).toBe(false);
  });
});
