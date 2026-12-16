import { describe, expect, it } from "vitest";
import {
  type ConsentReach,
  type DeviceProjectReach,
  type DeviceSandboxDeviceLayer,
  type DeviceSandboxOrgLayer,
  type DeviceSandboxPlatformLayer,
  type DeviceSandboxProviderLayer,
  deviceListAddRefusal,
  effectiveDeviceSandbox,
  hostGrantable,
  hostGrantCeiling,
  hostGrantRefusal,
  orgHostsOf,
  ownerDeviceSandbox,
  providerLayerOf,
  reachWithin,
} from "../../src/sandbox/device-sandbox.js";
import { loopbackRefusal } from "../../src/sandbox/loopback-grant-records.js";
import { ownNetwork } from "../../src/sandbox/permission-facts.js";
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

const HOSTS = ["example.com", "registry.npmjs.org"];

const platform = (
  over: Partial<DeviceSandboxPlatformLayer> & {
    outsideSandbox?: "allowed" | "off";
    ceiling?: "open" | "allowlist";
    default?: "open" | "allowlist";
  } = {},
): DeviceSandboxPlatformLayer => ({
  settings: {
    outsideSandbox: over.outsideSandbox ?? "allowed",
    network: { default: over.default ?? "open", ceiling: over.ceiling ?? "open" },
  },
  allowHosts: over.allowHosts ?? HOSTS,
  orgHosts: over.orgHosts ?? "extend",
  egress: over.egress ?? "allowlist",
});

/** The device layer: the device's stored network choice, the same for every provider. */
const device = (over: Partial<DeviceSandboxDeviceLayer> = {}): DeviceSandboxDeviceLayer => ({
  networkMode: null,
  networkHosts: [],
  ...over,
});

const operation: DeviceSandboxProviderLayer = {
  boundary: "operation",
  network: { openPublic: true, allowlist: true, perOperationHosts: true },
  outsideSandbox: true,
};
const instance: DeviceSandboxProviderLayer = {
  boundary: "instance",
  network: { openPublic: true, allowlist: true, perOperationHosts: false },
  outsideSandbox: false,
};
const NO_ORG: DeviceSandboxOrgLayer = {};

describe("effectiveDeviceSandbox", () => {
  it("defaults: open network, outside allowed where the provider's support allows it", () => {
    expect(effectiveDeviceSandbox(platform(), NO_ORG, device(), operation)).toEqual({
      boundary: "operation",
      networkMode: "open",
      networkCeiling: "open",
      hosts: [],
      outsideSandbox: true,
      perCallHosts: true,
      loopbackPorts: false,
      layer: { network: null, outsideSandbox: null },
    });
  });

  it.each<[string, DeviceSandboxPlatformLayer, DeviceSandboxOrgLayer, string | null]>([
    ["platform off", platform({ outsideSandbox: "off" }), NO_ORG, "platform"],
    ["org off", platform(), { outsideSandbox: "off" }, "org"],
  ])("outside the sandbox: %s names its layer", (_, p, o, layer) => {
    const box = effectiveDeviceSandbox(p, o, device(), operation);
    expect(box.outsideSandbox).toBe(false);
    expect(box.layer.outsideSandbox).toBe(layer);
  });

  it("outside the sandbox follows the provider's support, whatever the provider; an instance boundary never has it", () => {
    expect(
      effectiveDeviceSandbox(platform(), NO_ORG, device(), { ...operation, outsideSandbox: false })
        .layer.outsideSandbox,
    ).toBe("provider");
    expect(effectiveDeviceSandbox(platform(), NO_ORG, device(), operation).outsideSandbox).toBe(
      true,
    );
    expect(
      effectiveDeviceSandbox(platform(), NO_ORG, device(), instance).layer.outsideSandbox,
    ).toBe("provider");
    expect(
      effectiveDeviceSandbox(platform(), NO_ORG, device(), { ...instance, outsideSandbox: true })
        .outsideSandbox,
    ).toBe(false);
  });

  it.each<[DeviceProjectReach, DeviceProjectReach, DeviceProjectReach, "platform" | "org"]>([
    ["machine", "paths", "paths", "org"],
    ["paths", "workspace", "workspace", "org"],
    ["workspace", "paths", "workspace", "platform"],
    ["paths", "paths", "paths", "platform"],
  ])(
    "project reach clamps %s and %s to %s and closes outside authority at %s",
    (deployment, org, ceiling, layer) => {
      const p = platform();
      p.settings.projectReach = deployment;
      const box = effectiveDeviceSandbox(p, { projectReach: org }, device(), {
        ...operation,
        network: { ...operation.network, loopbackPorts: true },
      });
      expect(box).toMatchObject({
        projectReach: ceiling,
        outsideSandbox: false,
        loopbackPorts: false,
        layer: { outsideSandbox: layer, outsideSandboxReason: "reach", projectReach: layer },
      });
    },
  );

  it("the network ceiling is the narrower of the platform's and the org's, and clamps the mode", () => {
    const p = effectiveDeviceSandbox(
      platform({ ceiling: "allowlist" }),
      NO_ORG,
      device(),
      operation,
    );
    expect([p.networkCeiling, p.networkMode, p.layer.network]).toEqual([
      "allowlist",
      "allowlist",
      "platform",
    ]);
    expect(p.hosts).toEqual(HOSTS);
    const o = effectiveDeviceSandbox(
      platform(),
      { deviceNetwork: { ceiling: "allowlist" } },
      device({ networkMode: "open" }),
      instance,
    );
    expect([o.networkCeiling, o.networkMode, o.layer.network]).toEqual([
      "allowlist",
      "allowlist",
      "org",
    ]);
  });

  it("the kill switch closes the network everywhere", () => {
    const box = effectiveDeviceSandbox(platform({ egress: "none" }), NO_ORG, device(), operation);
    expect([box.networkCeiling, box.networkMode, box.hosts]).toEqual(["none", "none", []]);
  });

  it("mode: the device's choice, else the org default, else the platform default", () => {
    expect(
      effectiveDeviceSandbox(platform({ default: "allowlist" }), NO_ORG, device(), instance)
        .networkMode,
    ).toBe("allowlist");
    expect(
      effectiveDeviceSandbox(
        platform({ default: "allowlist" }),
        { deviceNetwork: { default: "open" } },
        device(),
        instance,
      ).networkMode,
    ).toBe("open");
    expect(
      effectiveDeviceSandbox(
        platform(),
        { deviceNetwork: { default: "open" } },
        device({ networkMode: "allowlist" }),
        instance,
      ).networkMode,
    ).toBe("allowlist");
    expect(
      effectiveDeviceSandbox(platform(), NO_ORG, device({ networkMode: "allowlist" }), operation)
        .layer.network,
    ).toBeNull();
  });

  it("a device host list only narrows the org's hosts; an empty one adds no narrowing", () => {
    const own = effectiveDeviceSandbox(
      platform(),
      NO_ORG,
      device({ networkMode: "allowlist", networkHosts: ["example.com", "evil.test"] }),
      operation,
    );
    expect(own.hosts).toEqual(["example.com"]);
    const none = effectiveDeviceSandbox(
      platform(),
      NO_ORG,
      device({ networkMode: "allowlist", networkHosts: [] }),
      instance,
    );
    expect(none.hosts).toEqual(HOSTS);
    const org = effectiveDeviceSandbox(
      platform(),
      { deviceNetwork: { base: "none", extraHosts: ["api.test"] } },
      device({ networkMode: "allowlist", networkHosts: ["api.test", "example.com"] }),
      instance,
    );
    expect(org.hosts).toEqual(["api.test"]);
  });

  it("a provider that cannot enforce the open network clamps it to the allowlist", () => {
    const box = effectiveDeviceSandbox(platform(), NO_ORG, device(), {
      ...instance,
      network: { openPublic: false, allowlist: true, perOperationHosts: false },
    });
    expect([box.networkMode, box.layer.network]).toEqual(["allowlist", "provider"]);
  });

  it("the instance provider layer keeps policy intact and grants no crossings", () => {
    // no crossing: the networks open to the device's choice, no per-call host, nothing outside
    expect(providerLayerOf()).toEqual({
      boundary: "instance",
      network: { openPublic: true, allowlist: true, perOperationHosts: false },
      outsideSandbox: false,
    });
  });
});
describe("a device's own allowlist", () => {
  it("is the same for every provider: an empty one follows the org's hosts", () => {
    for (const provider of [operation, instance]) {
      const box = effectiveDeviceSandbox(
        platform(),
        NO_ORG,
        device({ networkMode: "allowlist", networkHosts: [] }),
        provider,
      );
      expect([box.networkMode, box.hosts]).toEqual(["allowlist", HOSTS]);
    }
  });

  it("every device follows the org default when its mode is null", () => {
    const org: DeviceSandboxOrgLayer = {
      deviceNetwork: { default: "allowlist", extraHosts: ["api.test"] },
    };
    for (const provider of [operation, instance]) {
      const box = effectiveDeviceSandbox(platform(), org, device(), provider);
      expect(box.networkMode).toBe("allowlist");
      expect(box.hosts).toEqual(orgHostsOf(platform(), org));
    }
  });
});

describe("deviceListAddRefusal", () => {
  const LIST = (allowHosts: string[], orgHosts: "extend" | "within" = "extend") =>
    ({ egress: "allowlist", allowHosts, orgHosts }) as const;
  const ALLOWLIST_BOX = {
    networkMode: "allowlist",
    networkCeiling: "open",
    layer: { network: null, outsideSandbox: null },
  } as const;

  it("null for a host within the org's hosts", () => {
    expect(deviceListAddRefusal("a.dev", ALLOWLIST_BOX, LIST(["a.dev"]), {})).toBeNull();
    expect(deviceListAddRefusal("A.Dev", ALLOWLIST_BOX, LIST(["a.dev"]), {})).toBeNull();
    expect(deviceListAddRefusal("x.a.dev", ALLOWLIST_BOX, LIST(["*.a.dev"]), {})).toBeNull();
    // an org extra is within the org's hosts too
    expect(
      deviceListAddRefusal("api.test", ALLOWLIST_BOX, LIST(["a.dev"]), {
        deviceNetwork: { extraHosts: ["api.test"] },
      }),
    ).toBeNull();
    // the device's own list narrows any mode, so an open device may keep one ready
    expect(
      deviceListAddRefusal("a.dev", { ...ALLOWLIST_BOX, networkMode: "open" }, LIST(["a.dev"]), {}),
    ).toBeNull();
  });

  it("names the org admin for a host outside the org's hosts", () => {
    expect(deviceListAddRefusal("x.dev", ALLOWLIST_BOX, LIST(["a.dev"]), {})).toBe(
      "an organization admin adds x.dev to the organization's device network list",
    );
    // under an org allowlist ceiling the list still only narrows the org's hosts
    expect(
      deviceListAddRefusal(
        "x.dev",
        {
          ...ALLOWLIST_BOX,
          networkCeiling: "allowlist",
          layer: { network: "org", outsideSandbox: null },
        },
        LIST(["a.dev"]),
        { deviceNetwork: { ceiling: "allowlist" } },
      ),
    ).toMatch(/organization admin adds x\.dev/);
  });

  it("names the super admin when only the platform's list could cover the host", () => {
    expect(deviceListAddRefusal("x.dev", ALLOWLIST_BOX, LIST(["a.dev"], "within"), {})).toBe(
      "x.dev is outside the platform's host list; a super admin adds the host",
    );
    // within the platform's list, the org admin can bring it back (exclusion or base none)
    expect(
      deviceListAddRefusal("a.dev", ALLOWLIST_BOX, LIST(["a.dev"], "within"), {
        deviceNetwork: { base: "none" },
      }),
    ).toMatch(/organization admin adds a\.dev/);
  });

  // exclusions drop platform entries only (orgEffectiveHosts): never an extra, nothing under base none
  it("an org extra kept in the org's hosts is addable whatever the exclusions say", () => {
    expect(
      deviceListAddRefusal("api.corp.com", ALLOWLIST_BOX, LIST(["*.corp.com"]), {
        deviceNetwork: { excludedHosts: ["*.corp.com"], extraHosts: ["api.corp.com"] },
      }),
    ).toBeNull();
    // the excluded platform wildcard still refuses its other subdomains
    expect(
      deviceListAddRefusal("db.corp.com", ALLOWLIST_BOX, LIST(["*.corp.com"]), {
        deviceNetwork: { excludedHosts: ["*.corp.com"], extraHosts: ["api.corp.com"] },
      }),
    ).toBe("the organization excludes db.corp.com; an organization admin removes the exclusion");
    expect(
      deviceListAddRefusal("a.dev", ALLOWLIST_BOX, LIST(["b.dev"]), {
        deviceNetwork: { base: "none", extraHosts: ["a.dev"], excludedHosts: ["a.dev"] },
      }),
    ).toBeNull();
    // under within, an extra the platform list does not cover is dropped, so not addable
    expect(
      deviceListAddRefusal("x.dev", ALLOWLIST_BOX, LIST(["a.dev"], "within"), {
        deviceNetwork: { extraHosts: ["x.dev"] },
      }),
    ).toMatch(/super admin adds the host/);
  });

  it("an excluded host or a closed network is refused", () => {
    expect(
      deviceListAddRefusal("a.dev", ALLOWLIST_BOX, LIST(["a.dev"]), {
        deviceNetwork: { excludedHosts: ["a.dev"] },
      }),
    ).toBe("the organization excludes a.dev; an organization admin removes the exclusion");
    // an exclusion is a pattern: it refuses a host a wider platform entry still covers
    expect(
      deviceListAddRefusal("x.a.dev", ALLOWLIST_BOX, LIST(["*.a.dev"]), {
        deviceNetwork: { excludedHosts: ["x.a.dev"] },
      }),
    ).not.toBeNull();
    expect(
      deviceListAddRefusal("a.dev", { ...ALLOWLIST_BOX, networkMode: "none" }, LIST(["a.dev"]), {}),
    ).toBe("network access is turned off for this device's sandbox");
    expect(
      deviceListAddRefusal(
        "a.dev",
        ALLOWLIST_BOX,
        { egress: "none", allowHosts: ["a.dev"], orgHosts: "extend" },
        {},
      ),
    ).toMatch(/turned off/);
  });
});

describe("the per-call host grant ceiling", () => {
  const box = (networkCeiling: "open" | "allowlist" = "open") => ({
    boundary: "operation" as const,
    networkMode: "allowlist" as const,
    networkCeiling,
  });
  const lim = (orgHosts: "extend" | "within" = "extend") => ({
    egress: "allowlist" as const,
    allowHosts: HOSTS,
    orgHosts,
  });

  it("an allowlist network ceiling is hard: only the org's effective hosts, under every profile", () => {
    const org = {
      deviceNetwork: { ceiling: "allowlist" as const, excludedHosts: ["example.com"] },
    };
    const ceiling = hostGrantCeiling(box("allowlist"), lim(), org);
    expect(ceiling).toEqual({ kind: "hosts", hosts: ["registry.npmjs.org"] });
    expect(hostGrantRefusal("api.test", box("allowlist"), lim(), org)).toBe(
      "an organization admin adds api.test to the organization's device network list",
    );
    expect(hostGrantRefusal("registry.npmjs.org", box("allowlist"), lim(), org)).toBeNull();
  });

  it("an open ceiling bounds grants by the kernel only, minus the org's exclusions", () => {
    const org = { deviceNetwork: { excludedHosts: ["example.com"] } };
    expect(hostGrantable(hostGrantCeiling(box(), lim(), org), "api.test")).toBe(true);
    expect(hostGrantable(hostGrantCeiling(box(), lim(), org), "example.com")).toBe(false);
    expect(hostGrantRefusal("example.com", box(), lim(), org)).toMatch(
      /organization admin adds example.com/,
    );
  });

  // R3 final review m1: an exclusion is a pattern, like an allowlist entry
  it("an excluded wildcard refuses every subdomain, never the apex", () => {
    const org = { deviceNetwork: { excludedHosts: ["*.Example.com"] } };
    const open = hostGrantCeiling(box(), lim(), org);
    expect(hostGrantable(open, "api.example.com")).toBe(false);
    expect(hostGrantable(open, "a.b.example.com")).toBe(false);
    expect(hostGrantable(open, "example.com")).toBe(true);
    expect(hostGrantRefusal("api.example.com", box(), lim(), org)).toMatch(
      /organization admin adds api.example.com/,
    );
  });

  it("within keeps grants inside the org's effective hosts; base none removes the platform list", () => {
    expect(hostGrantRefusal("api.test", box(), lim("within"), {})).toBe(
      "api.test is outside the platform's host list; a super admin adds the host",
    );
    const none = { deviceNetwork: { base: "none" as const, extraHosts: ["example.com"] } };
    expect(hostGrantCeiling(box(), lim("within"), none)).toEqual({
      kind: "hosts",
      hosts: ["example.com"],
    });
  });

  it("an instance boundary or a closed network grants nothing", () => {
    expect(hostGrantCeiling({ ...box(), boundary: "instance" }, lim(), {})).toEqual({
      kind: "hosts",
      hosts: [],
    });
    expect(hostGrantCeiling({ ...box(), networkMode: "none" }, lim(), {})).toEqual({
      kind: "hosts",
      hosts: [],
    });
  });

  // spec §6.3: `perOperationHosts` gates per-call host grants, not the boundary alone
  it("an operation boundary whose provider lacks perOperationHosts grants no host per call", () => {
    const layer = { ...operation, network: { ...operation.network, perOperationHosts: false } };
    const sandbox = effectiveDeviceSandbox(platform(), NO_ORG, device(), layer);
    expect(sandbox.boundary).toBe("operation");
    expect(sandbox.perCallHosts).toBe(false);
    // running outside the sandbox is a separate dimension: the provider still allows it
    expect(sandbox.outsideSandbox).toBe(true);
    expect(hostGrantCeiling(sandbox, lim(), {})).toEqual({ kind: "hosts", hosts: [] });
    expect(hostGrantRefusal("api.test", sandbox, lim(), {})).toBe(
      "a host cannot be granted per call on this device; add api.test to the device's network list",
    );
    const withHosts = effectiveDeviceSandbox(platform(), NO_ORG, device(), operation);
    expect(withHosts.perCallHosts).toBe(true);
    expect(hostGrantCeiling(withHosts, lim(), {}).kind).toBe("any");
    expect(effectiveDeviceSandbox(platform(), NO_ORG, device(), instance).perCallHosts).toBe(false);
  });
});

describe("a closed device network", () => {
  it("network_mode none is no network; a device without a choice follows its org", () => {
    expect(
      effectiveDeviceSandbox(platform(), NO_ORG, device({ networkMode: "none" }), instance)
        .networkMode,
    ).toBe("none");
    expect(ownNetwork({ network_mode: "none", network_hosts: [] })).toEqual({
      networkMode: "none",
      networkHosts: [],
    });
    expect(ownNetwork({ network_mode: null, network_hosts: [] })).toEqual({
      networkMode: null,
      networkHosts: [],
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
  const box = effectiveDeviceSandbox(
    platform(),
    {},
    { networkMode: null, networkHosts: [] },
    providerLayerOf(),
  );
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
