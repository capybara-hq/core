import { describe, expect, it } from "vitest";
import {
  type ConsentReach,
  hostGrantable,
  ownerDeviceSandbox,
  ownerlessDeviceSandbox,
  reachWithin,
} from "../../src/sandbox/device-sandbox.js";
import { loopbackRefusal } from "../../src/sandbox/loopback-grant-records.js";
import {
  networkDelta,
  type PublicNetwork,
  resolvePublicNetwork,
  sameCoverage,
  within,
} from "../../src/sandbox/public-network.js";

describe("ownerless public network", () => {
  const a = "a.example.com";
  const b = "b.example.com";
  const c = "c.example.com";
  const wildcard = "*.example.com";
  const nested = "*.a.example.com";
  const open: PublicNetwork = { mode: "open", hosts: [] };
  const list = (...hosts: string[]): PublicNetwork => ({ mode: "allowlist", hosts });

  it.each<[string, PublicNetwork, readonly string[] | null | undefined, PublicNetwork]>([
    ["follows an open platform", open, null, open],
    ["ignores dormant hosts while open", { ...open, hosts: [a] }, undefined, open],
    ["restricts open access", open, [b, a], list(a, b)],
    ["denies all on an explicit empty list", open, [], list()],
    ["follows a platform list", list(b, a, b), undefined, list(a, b)],
    ["follows a platform list on null", list(a), null, list(a)],
    ["denies a nonempty platform list on an empty org list", list(a), [], list()],
    ["sorts and deduplicates overlapping matches", list(b, wildcard, a), [b, a], list(a, b)],
    ["intersects lists", list(a, b), [b, c], list(b)],
    ["denies disjoint lists", list(a), [b], list()],
    ["keeps an empty platform closed", list(), [a], list()],
    ["excludes the wildcard apex", list(wildcard), [a, "example.com"], list(a)],
    ["keeps a concrete platform host", list(a), [wildcard], list(a)],
    ["keeps the narrower org wildcard", list(wildcard), [nested], list(nested)],
    ["keeps the narrower platform wildcard", list(nested), [wildcard], list(nested)],
  ])("%s", (_, policy, hosts, expected) => {
    const org = hosts == null ? hosts : { hosts };
    expect(resolvePublicNetwork(policy, org)).toEqual(expected);
  });

  it.each<[string, PublicNetwork, PublicNetwork, boolean, boolean]>([
    ["closing open access", open, list(), true, false],
    ["opening public access", list(a), open, false, true],
    ["removing the last host", list(a), list(), true, false],
    ["replacing one host", list(a, b), list(b, c), true, true],
    ["replacing disjoint wildcards", list(wildcard), list("*.other.com"), true, true],
    ["restricting a wildcard", list(wildcard), list(a), true, false],
    ["widening a nested wildcard", list(nested), list(wildcard), false, true],
    ["reordering hosts", list(a, b), list(b, a), false, false],
    ["adding a covered host", list(wildcard), list(wildcard, a), false, false],
    ["removing a covered host", list(wildcard, a), list(wildcard), false, false],
    ["changing dormant hosts", open, { ...open, hosts: [a] }, false, false],
  ])("compares coverage when %s", (_, before, after, narrowed, widened) => {
    expect(within(before, after)).toBe(!narrowed);
    expect(within(after, before)).toBe(!widened);
    expect(sameCoverage(before, after)).toBe(!narrowed && !widened);
    expect(networkDelta(before, after)).toEqual({ narrowed, widened });
  });

  it("preserves configured inputs when resolving effective hosts", () => {
    const hosts = Object.freeze([b, a, a]);
    const policy = { ...open, hosts };
    expect(resolvePublicNetwork(policy, { hosts })).toEqual(list(a, b));
    expect(policy.hosts).toEqual([b, a, a]);
  });
});

describe("ownerless instance policy", () => {
  const platform = { mode: "allowlist" as const, hosts: ["*.example.org"] };
  it.each([
    [undefined, ["*.example.org"]],
    [{ hosts: [] }, []],
    [{ hosts: ["example.org", "api.example.org", "other.example"] }, ["api.example.org"]],
  ] as const)("uses only the current intersection for %j", (org, hosts) => {
    const box = ownerlessDeviceSandbox(platform, org);
    expect(box).toMatchObject({
      boundary: "instance",
      networkMode: "allowlist",
      networkCeiling: "allowlist",
      hosts,
      outsideSandbox: false,
      perCallHosts: false,
      loopbackPorts: false,
    });
    expect(box).not.toHaveProperty("projectReach");
    expect(loopbackRefusal(box, null)).toContain("cannot open");
  });
  it("does not make open public access a private port or outside grant", () => {
    expect(ownerlessDeviceSandbox({ mode: "open", hosts: [] })).toMatchObject({
      networkMode: "open",
      hosts: [],
      outsideSandbox: false,
      perCallHosts: false,
      loopbackPorts: false,
    });
  });
  it("retains historical wildcard exclusions without excluding the apex", () => {
    const old = { kind: "any" as const, excluded: ["*.example.org"] };
    expect(hostGrantable(old, "deep.api.example.org")).toBe(false);
    expect(hostGrantable(old, "example.org")).toBe(true);
  });
});

describe("closed public access", () => {
  it("denies all public hosts for an explicit empty org list", () => {
    expect(resolvePublicNetwork({ mode: "open", hosts: [] }, { hosts: [] })).toEqual({
      mode: "allowlist",
      hosts: [],
    });
  });
});

describe("the Full access consent reach", () => {
  const reach = (over: Partial<ConsentReach> = {}): ConsentReach => ({
    outsideSandbox: true,
    networkCeiling: "open",
    networkMode: "open",
    hostCeiling: { kind: "any", excluded: [] },
    ...over,
  });
  it.each([
    ["workspace", false],
    ["paths", false],
    ["machine", true],
  ] as const)(
    "compares an omitted current reach with historical %s consent",
    (projectReach, expected) => {
      const current = reach();
      expect(current).not.toHaveProperty("projectReach");
      expect(reachWithin(current, reach({ projectReach }))).toBe(expected);
    },
  );

  it("a narrowing stays within the consent; a widening of any dimension does not", () => {
    const wide = reach();
    for (const narrow of [
      reach({ outsideSandbox: false }),
      reach({ networkMode: "allowlist" }),
      reach({ networkCeiling: "allowlist", networkMode: "allowlist" }),
      reach({ hostCeiling: { kind: "any", excluded: ["a.test"] } }),
      reach({ hostCeiling: { kind: "hosts", hosts: ["a.test"] } }),
    ])
      expect(reachWithin(narrow, wide)).toBe(true);
    const narrowest = reach({
      outsideSandbox: false,
      networkMode: "allowlist",
      hostCeiling: { kind: "hosts", hosts: ["a.test"] },
    });
    for (const widened of [
      reach({ networkMode: "allowlist", hostCeiling: { kind: "hosts", hosts: ["a.test"] } }),
      reach({ outsideSandbox: false, hostCeiling: { kind: "hosts", hosts: ["a.test"] } }),
      reach({
        outsideSandbox: false,
        networkMode: "allowlist",
        hostCeiling: { kind: "hosts", hosts: ["a.test", "b.test"] },
      }),
      reach({ outsideSandbox: false, networkMode: "allowlist" }),
    ])
      expect(reachWithin(widened, narrowest)).toBe(false);
    // an exclusion removed widens; a wildcard covering an excluded host is wider
    expect(
      reachWithin(
        reach({ hostCeiling: { kind: "any", excluded: [] } }),
        reach({ hostCeiling: { kind: "any", excluded: ["a.test"] } }),
      ),
    ).toBe(false);
    expect(
      reachWithin(
        reach({ hostCeiling: { kind: "hosts", hosts: ["*.test"] } }),
        reach({ hostCeiling: { kind: "any", excluded: ["a.test"] } }),
      ),
    ).toBe(false);
    // an excluded wildcard narrowed to one of its hosts widens; widened to cover it narrows
    expect(
      reachWithin(
        reach({ hostCeiling: { kind: "any", excluded: ["api.test"] } }),
        reach({ hostCeiling: { kind: "any", excluded: ["*.test"] } }),
      ),
    ).toBe(false);
    expect(
      reachWithin(
        reach({ hostCeiling: { kind: "any", excluded: ["*.test"] } }),
        reach({ hostCeiling: { kind: "any", excluded: ["api.test"] } }),
      ),
    ).toBe(true);
    // an owner list that keeps its exclusion stays within; dropping the exclusion widens
    const kept = { kind: "hosts" as const, hosts: ["*.other.test"], excluded: ["bad.other.test"] };
    expect(reachWithin(reach({ hostCeiling: kept }), reach({ hostCeiling: kept }))).toBe(true);
    expect(
      reachWithin(
        reach({ hostCeiling: { kind: "hosts", hosts: ["*.other.test"] } }),
        reach({ hostCeiling: kept }),
      ),
    ).toBe(false);
  });
});

it("a provider declaration cannot authorize loopback grants", () => {
  const box = ownerlessDeviceSandbox({ mode: "open", hosts: [] });
  expect(loopbackRefusal(box, null)).toContain("cannot open");
});
it("requires both outside-sandbox capability and enrollment consent for loopback", () => {
  const owner = {
    owner: true,
    outsideSandbox: true,
    privateHosts: true,
    egressAllowlist: false,
    hostServices: true,
  };
  expect(ownerDeviceSandbox(owner, false).loopbackPorts).toBe(false);
  expect(ownerDeviceSandbox({ ...owner, outsideSandbox: false }, true).loopbackPorts).toBe(false);
  expect(ownerDeviceSandbox(owner, true).loopbackPorts).toBe(true);
});
