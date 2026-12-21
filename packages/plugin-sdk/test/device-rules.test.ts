import {
  classifyAddress,
  DEVICE_METADATA_CIDRS,
  DEVICE_PRIVATE_CIDRS,
  EXEC_NETWORK_REPORT_MAX,
  machineWriteRootRefusal,
  parseExecNetworkReport,
  parseLowerCeilingAck,
  parseMachineConsent,
  parseOperationRules,
  validatePrivateHost,
} from "@capybara-hq/plugin-sdk";
import { describe, expect, it } from "vitest";

const rules = {
  writeRoots: ["/Users/ann/code/core"],
  privateHosts: ["nas.local", "10.0.0.5:5432"],
  publicNetwork: "open",
};

describe("operation rules", () => {
  it("parses rules and refuses relative roots", () => {
    const parsed = parseOperationRules(rules);
    expect(parsed).toEqual(rules);
    expect(Object.isFrozen(parsed)).toBe(true);
    expect(Object.isFrozen(parsed.writeRoots)).toBe(true);
    expect(() => parseOperationRules({ ...rules, writeRoots: ["a"] })).toThrow(
      /writeRoots\[0\] must be absolute/,
    );
    for (const root of ["/a/../b", "/a//b", "/a/./b", "/a/", ""])
      expect(() => parseOperationRules({ ...rules, writeRoots: [root] }), root).toThrow(TypeError);
  });

  it("accepts instance roots only as the literal", () => {
    expect(parseOperationRules({ ...rules, writeRoots: "instance" }).writeRoots).toBe("instance");
    for (const writeRoots of ["Instance", "/", "all", null, undefined])
      expect(() => parseOperationRules({ ...rules, writeRoots }), String(writeRoots)).toThrow(
        /writeRoots/,
      );
  });

  it("parses the network, the outside-sandbox flag and refuses unknown fields", () => {
    const allowlist = { allowlist: ["registry.npmjs.org", "*.github.com"] };
    expect(parseOperationRules({ ...rules, publicNetwork: allowlist }).publicNetwork).toEqual(
      allowlist,
    );
    expect(parseOperationRules({ ...rules, outsideSandbox: true }).outsideSandbox).toBe(true);
    expect(parseOperationRules(rules)).not.toHaveProperty("outsideSandbox");
    for (const [bad, field] of [
      [{ ...rules, outsideSandbox: false }, /outsideSandbox/],
      [{ ...rules, publicNetwork: "closed" }, /publicNetwork/],
      [{ ...rules, publicNetwork: { allowlist: ["10.0.0.1"] } }, /publicNetwork\.allowlist\[0\]/],
      [{ ...rules, privateHosts: ["Nas.local"] }, /privateHosts\[0\]/],
      [{ ...rules, privateHosts: "nas.local" }, /privateHosts/],
      [{ ...rules, ownerCeiling: {} }, /unknown field ownerCeiling/],
    ] as const)
      expect(() => parseOperationRules(bad), JSON.stringify(bad)).toThrow(field);
  });

  it("caps lists", () => {
    const roots = Array.from({ length: 65 }, (_, i) => `/r/${i}`);
    expect(() => parseOperationRules({ ...rules, writeRoots: roots })).toThrow(/at most 64/);
    expect(
      parseOperationRules({ ...rules, writeRoots: roots.slice(0, 64) }).writeRoots,
    ).toHaveLength(64);
    const hosts = Array.from({ length: 257 }, (_, i) => `h${i}`);
    expect(() => parseOperationRules({ ...rules, privateHosts: hosts })).toThrow(/at most 256/);
    const asks = Array.from({ length: EXEC_NETWORK_REPORT_MAX + 1 }, (_, i) => `h${i}.lan`);
    expect(() => parseExecNetworkReport({ asks, privateAccess: [] })).toThrow(/asks/);
    expect(
      parseExecNetworkReport({ asks: asks.slice(0, 20), privateAccess: [] }).asks,
    ).toHaveLength(20);
  });

  it("deduplicates a network report", () => {
    expect(
      parseExecNetworkReport({
        asks: ["nas", "nas", "10.0.0.5:22"],
        privateAccess: ["[fd00::1]:80"],
      }),
    ).toEqual({ asks: ["nas", "10.0.0.5:22"], privateAccess: ["[fd00::1]:80"] });
    expect(() => parseExecNetworkReport({ asks: [] })).toThrow(/privateAccess/);
  });
});

describe("private hosts", () => {
  it("accepts hostnames, IP literals and host:port", () => {
    for (const h of [
      "nas",
      "nas.local",
      "db.internal",
      "10.0.0.5",
      "192.168.1.10:8080",
      "fd00::1",
      "[fd00::1]",
      "[fd00::1]:5432",
      "printer:631",
    ])
      expect(validatePrivateHost(h), h).toEqual([]);
  });

  it("refuses malformed hosts and metadata", () => {
    for (const h of [
      "",
      "Nas",
      "http://nas",
      "nas/x",
      "nas:0",
      "nas:65536",
      "nas:08",
      "10.0.0",
      "[nas]:80",
      "fe80::1%en0",
      "[fd00::1",
      "169.254.169.254",
      "169.254.1.1:80",
      "[fd00:ec2::254]:80",
      "100.100.100.200",
      "fe80::1",
      "metadata",
      "metadata.google.internal",
      "metadata.google.internal:80",
      "instance-data",
      "0xa9.0xfe.0xa9.0xfe",
      "0xa9fea9fe",
      "nas.0x10",
    ])
      expect(validatePrivateHost(h).length, h).toBeGreaterThan(0);
  });
});

describe("metadata and private CIDRs", () => {
  it("metadata and private CIDRs match the address classes", () => {
    for (const cidr of [
      "169.254.0.0/16",
      "fe80::/10",
      "100.100.100.200/32",
      "fd00:ec2::254/128",
      "168.63.129.16/32",
    ])
      expect(DEVICE_METADATA_CIDRS, cidr).toContain(cidr);
    for (const cidr of [
      "100.64.0.0/10",
      "fc00::/7",
      "10.0.0.0/8",
      "172.16.0.0/12",
      "192.168.0.0/16",
    ])
      expect(DEVICE_PRIVATE_CIDRS, cidr).toContain(cidr);
    // the embedded IPv6 forms of the IPv4 ranges are listed too
    expect(DEVICE_METADATA_CIDRS).toContain("::ffff:a9fe:0/112");
    expect(DEVICE_PRIVATE_CIDRS).toContain("2002:a00::/24");
    // every listed network address classifies as the lists' classes
    for (const cidr of DEVICE_METADATA_CIDRS) {
      const address = cidr.split("/")[0] as string;
      expect(["metadata", "link-local"], cidr).toContain(classifyAddress(address));
    }
    for (const cidr of DEVICE_PRIVATE_CIDRS) {
      const address = cidr.split("/")[0] as string;
      expect(["private", "cgnat", "ula"], cidr).toContain(classifyAddress(address));
    }
  });
});

describe("machine consent", () => {
  const consent = {
    epoch: "Zm9vYmFy_epoch-1",
    revision: 3,
    outsideSandbox: false,
    hostServices: true,
  };

  it("takes the largest revision the kernel stores", () => {
    expect(parseMachineConsent({ ...consent, revision: 2 ** 31 - 1 }).revision).toBe(2 ** 31 - 1);
  });

  it("parses a consent into a frozen copy", () => {
    const parsed = parseMachineConsent(consent);
    expect(parsed).toEqual(consent);
    expect(Object.isFrozen(parsed)).toBe(true);
  });

  it("accepts only the exact resulting ceilings for an issued reduction", () => {
    expect(parseLowerCeilingAck(consent, consent)).toEqual(consent);
    for (const other of [
      { epoch: "next" },
      { revision: 2 },
      { revision: 4 },
      { hostServices: false },
      { outsideSandbox: true },
    ])
      expect(() => parseLowerCeilingAck({ ...consent, ...other }, consent)).toThrow(/match/);
    const raised = { ...consent, outsideSandbox: true };
    expect(() => parseLowerCeilingAck(raised, raised)).toThrow(/match/);
  });

  it("refuses malformed consents", () => {
    for (const [bad, field] of [
      [{ ...consent, revision: -1 }, /revision/],
      [{ ...consent, revision: 1.5 }, /revision/],
      // the kernel stores the revision as a PostgreSQL integer
      [{ ...consent, revision: 2 ** 31 }, /revision/],
      [{ ...consent, epoch: "" }, /epoch/],
      [{ ...consent, epoch: "a".repeat(65) }, /epoch/],
      [{ ...consent, epoch: "has space" }, /epoch/],
      [{ ...consent, epoch: 7 }, /epoch/],
      [(({ epoch: _, ...rest }) => rest)(consent), /epoch/],
      [{ ...consent, outsideSandbox: "off" }, /outsideSandbox/],
      [{ ...consent, hostServices: "always" }, /hostServices/],
      [{ ...consent, services: [] }, /services/],
      [{ ...consent, revision: 0 }, /revision/],
      [{ ...consent, extra: 1 }, /unknown field extra/],
    ] as const)
      expect(() => parseMachineConsent(bad), JSON.stringify(bad)).toThrow(field);
  });
});

describe("machine write-root refusals", () => {
  const home = "/Users/ann";
  const cases: [string, ReturnType<typeof machineWriteRootRefusal>][] = [
    ["/", "root"],
    ["/Users", "home-ancestor"],
    ["/users", "home-ancestor"],
    ["/usr/local/bin", "system"],
    ["/USR/local", "system"],
    ["/etc", "system"],
    ["/private/etc/hosts", "system"],
    ["/var/log", "system"],
    ["/Library/LaunchDaemons", "system"],
    ["/Applications/Foo.app", "system"],
    ["/opt/homebrew/bin", "system"],
    ["/opt", "system"],
    ["/OPT", "system"],
    ["/private", "system"],
    ["/opt/local", null],
    ["/proc/1", "system"],
    ["/tmp", "system"],
    ["/run/user/501", "system"],
    ["/var/folders/xy/T/scratch", null],
    ["/private/var/folders/xy/T", null],
    ["/var/tmp/build", null],
    ["/tmp/build", null],
    // the home itself is never a write root; a directory beneath it may be
    ["/Users/ann", "home"],
    ["/users/ANN", "home"],
    ["/Users/ann/code/core", null],
    ["/Users/ann/.ssh", "denied"],
    ["/Users/ann/.aws/credentials", "denied"],
    ["/Users/ann/.capybara/device", "denied"],
    ["/Users/ann/.capybara/device/connections/d1", "denied"],
    // without the caller's own free root, everything under ~/.capybara is refused
    ["/Users/ann/.capybara/workspace/d1", "denied"],
    ["/Users/ann/.gnupg", "denied"],
    ["/Users/ann/.zshrc", "protected"],
    ["/Users/ann/.bash_profile", "protected"],
    ["/Users/ann/.config/fish", "protected"],
    ["/Users/ann/.config/fish/functions", "protected"],
    ["/Users/ann/bin", "protected"],
    ["/Users/ann/code/core/.git/hooks", "protected"],
    ["/Users/ann/code/core/.git/config", "protected"],
    ["/Users/ann/code/core/.git", null],
    ["/Users/ann/Library/LaunchAgents", "protected"],
  ];
  it.each(cases)("%s is %s", (path, expected) => {
    expect(machineWriteRootRefusal(path, home)).toBe(expected);
  });

  it("works for a Linux home", () => {
    expect(machineWriteRootRefusal("/home", "/home/ann")).toBe("home-ancestor");
    expect(machineWriteRootRefusal("/home/ann", "/home/ann")).toBe("home");
    expect(machineWriteRootRefusal("/home/ann/src", "/home/ann")).toBeNull();
    expect(machineWriteRootRefusal("/home/bob", "/home/ann")).toBeNull();
    expect(machineWriteRootRefusal("/boot/efi", "/home/ann")).toBe("system");
  });

  it("refuses relative or unnormalized input", () => {
    expect(() => machineWriteRootRefusal("code", home)).toThrow(TypeError);
    expect(() => machineWriteRootRefusal("/a/../b", home)).toThrow(TypeError);
    expect(() => machineWriteRootRefusal("/a", "ann")).toThrow(TypeError);
  });
});

describe("rule lists are read once", () => {
  it("snapshots the length of a writeRoots array", () => {
    let reads = 0;
    const roots = new Proxy(["/a"], {
      get(target, key, receiver) {
        if (key === "length") return reads++ === 0 ? 1 : 1000;
        return Reflect.get(target, key, receiver);
      },
    });
    expect(parseOperationRules({ ...rules, writeRoots: roots }).writeRoots).toEqual(["/a"]);
    expect(reads).toBe(1);
  });
});

describe("machineWriteRootRefusal with the caller's own free root", () => {
  const home = "/Users/ann";
  const ownFreeRoot = "/Users/ann/.capybara/workspace/d1";
  it("admits only the own free-mode workspace under ~/.capybara", () => {
    expect(machineWriteRootRefusal(ownFreeRoot, home, { ownFreeRoot })).toBeNull();
    expect(machineWriteRootRefusal(`${ownFreeRoot}/app`, home, { ownFreeRoot })).toBeNull();
    for (const path of [
      "/Users/ann/.capybara/workspace/d2",
      "/Users/ann/.capybara/workspace",
      "/Users/ann/.capybara/device",
      "/Users/ann/.capybara",
      "/Users/ann/.CAPYBARA/workspace/d2",
    ])
      expect(machineWriteRootRefusal(path, home, { ownFreeRoot }), path).toBe("denied");
  });
});

it.each(["*.co.uk", "*.amazonaws.com", "*.github.io"])(
  "refuses the public suffix %s in new operation rules",
  (host) => {
    const parse = () => parseOperationRules({ ...rules, publicNetwork: { allowlist: [host] } });
    expect(parse).toThrow(/allowlist\[0\].*narrower domain/);
    expect(parse).toThrow(host);
  },
);
