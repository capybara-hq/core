import { describe, expect, it } from "vitest";
import {
  appliedLacksHost,
  appliedOf,
  appliedWider,
  installedNetwork,
  installedWider,
  instanceLimitsJson,
  readInstanceLimits,
  sameApplied,
  sameAppliedCoverage,
} from "../../src/sandbox/modes.js";

describe("installed coverage against the ownerless target", () => {
  const list = (...hosts: string[]) =>
    appliedOf({ mode: "sandbox", network: { kind: "allowlist", hosts } });
  it("keeps installed and pending limits readable with a legacy public suffix wildcard", () => {
    const applied = list("*.github.io", "ok.example.org");
    expect(installedNetwork(applied.network)).toEqual(applied.network);
    expect(sameAppliedCoverage(applied, list("*.github.io", "ok.example.org"))).toBe(true);
    expect(sameAppliedCoverage(applied, list("tenant.github.io", "ok.example.org"))).toBe(false);
    expect(appliedWider(list("tenant.github.io"), applied)).toBe(true);
    expect(appliedWider(applied, list("ok.example.org"))).toBe(true);
    expect(readInstanceLimits({ ...applied, pending: applied, unapplied: applied })).toEqual({
      applied,
      pending: applied,
      unapplied: applied,
    });
  });

  const wildcard = list("*.example.org");
  it.each([
    [list("x.example.org"), wildcard, false, true],
    [wildcard, list("x.example.org"), true, false],
    [wildcard, list("example.org"), true, true],
    [list(), list("x.example.org"), false, true],
    [list("*.example.org", "x.example.org"), wildcard, false, false],
  ] as const)("compares installed %j with target %j", (installed, target, wider, lacks) => {
    expect(appliedWider(installed, target)).toBe(wider);
    expect(appliedLacksHost(installed, target)).toBe(lacks);
    expect(sameAppliedCoverage(installed, target)).toBe(!wider && !lacks);
  });
  it("requires evidence and applies the wire cap only to the installation", () => {
    const target = list(
      "*.example.org",
      ...Array.from({ length: 100 }, (_, i) => `${i}.example.org`),
    );
    expect(sameAppliedCoverage(null, target)).toBe(false);
    expect(installedNetwork(target.network)).toBeNull();
    expect(sameAppliedCoverage(wildcard, target)).toBe(true);
  });
});

describe("instance limits", () => {
  it("compares the network kind only, never the mode; hosts reach the next create", () => {
    const a = appliedOf({
      mode: "auto",
      network: { kind: "open-public", hosts: [] },
    });
    const b = appliedOf({
      mode: "auto",
      network: { kind: "open-public", hosts: ["a.com"] },
    });
    expect(sameApplied(a, b)).toBe(true);
    // Historic mode labels do not change public network coverage.
    const sandboxMode = appliedOf({ mode: "sandbox", network: { kind: "open-public", hosts: [] } });
    expect(sameApplied(a, sandboxMode)).toBe(true);
    expect(appliedWider(a, sandboxMode)).toBe(false);
    expect(
      sameApplied(a, appliedOf({ mode: "auto", network: { kind: "allowlist", hosts: ["a.com"] } })),
    ).toBe(false);
    expect(sameApplied(null, a)).toBe(false);
  });

  it("round-trips its shape and reads an old tier record as unknown", () => {
    const applied = appliedOf({
      mode: "sandbox",
      network: { kind: "allowlist", hosts: ["a.com"] },
    });
    expect(readInstanceLimits(JSON.parse(instanceLimitsJson(applied) as string))).toEqual({
      applied,
      unapplied: null,
      pending: null,
    });
    expect(readInstanceLimits(JSON.parse(instanceLimitsJson(null, applied) as string))).toEqual({
      applied: null,
      unapplied: applied,
      pending: null,
    });
    // the intent of an update in flight (device update fencing design §7.2)
    expect(
      readInstanceLimits(JSON.parse(instanceLimitsJson(applied, undefined, applied) as string)),
    ).toEqual({ applied, unapplied: null, pending: applied });
    expect(instanceLimitsJson(null)).toBeNull();
    // an instance made before auto mode recorded { tier, egress }: it differs from every value
    expect(readInstanceLimits({ tier: "open", egress: "open" })).toEqual({
      applied: null,
      unapplied: null,
      pending: null,
    });
    expect(readInstanceLimits("nonsense")).toEqual({
      applied: null,
      unapplied: null,
      pending: null,
    });
  });
});

describe("installedWider (#766)", () => {
  const list = (...hosts: string[]) =>
    appliedOf({ mode: "sandbox", network: { kind: "allowlist", hosts } });
  const open = appliedOf({ mode: "auto", network: { kind: "open-public", hosts: [] } });

  it("a host the record does not cover, or the open public network over a list, is wider", () => {
    const rec = list("a.com", "*.b.com");
    expect(installedWider({ kind: "allowlist", hosts: ["a.com", "evil.com"] }, rec, rec)).toBe(
      true,
    );
    expect(installedWider({ kind: "open-public", hosts: [] }, rec, rec)).toBe(true);
    // a wildcard the record lacks is wider even when it names a covered subdomain's parent
    expect(installedWider({ kind: "allowlist", hosts: ["*.a.com"] }, rec, rec)).toBe(true);
  });

  it("equal or narrower is not wider; hosts compare case-insensitively", () => {
    const rec = list("a.com", "*.b.com");
    expect(installedWider({ kind: "allowlist", hosts: ["a.com", "*.b.com"] }, rec, rec)).toBe(
      false,
    );
    expect(installedWider({ kind: "allowlist", hosts: ["A.COM", "x.b.com"] }, rec, rec)).toBe(
      false,
    );
    expect(installedWider({ kind: "allowlist", hosts: [] }, rec, rec)).toBe(false);
    expect(installedWider({ kind: "open-public", hosts: [] }, open, open)).toBe(false);
    expect(installedWider({ kind: "allowlist", hosts: ["any.com"] }, open, open)).toBe(false);
  });

  it("an unknown or malformed answer is wider (fail closed); an unknown record compares with the target", () => {
    const rec = list("a.com");
    for (const v of [null, undefined, "allowlist", { kind: "none" }, { kind: "allowlist" }])
      expect(installedWider(v, rec, rec)).toBe(true);
    expect(installedWider({ kind: "allowlist", hosts: ["a.com", 7] }, rec, rec)).toBe(true);
    expect(installedWider({ kind: "allowlist", hosts: ["a.com"] }, null, rec)).toBe(false);
    expect(installedWider({ kind: "allowlist", hosts: ["b.com"] }, null, rec)).toBe(true);
  });
});
