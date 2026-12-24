import { expect, it } from "vitest";
import {
  coversNetworkRule,
  intersectNetworkRules,
  matchesNetworkRule,
  NETWORK_RULE_VECTORS,
  networkRuleForUrl,
  networkRuleKey,
  parseNetworkRule,
} from "../src/index.js";

const rule = { scope: "public", host: "*.example.org", port: 443, protocol: "https" } as const;
const target = { ...rule, host: "api.example.org" };

it("matches portable vectors and intersects only at the narrower rule", () => {
  expect(NETWORK_RULE_VECTORS.length).toBeGreaterThan(0);
  for (const [grant, requested, covered] of NETWORK_RULE_VECTORS) {
    expect(coversNetworkRule(grant, requested)).toBe(covered);
    const intersection = intersectNetworkRules(grant, requested);
    expect(intersection).toEqual(intersectNetworkRules(requested, grant));
    if (covered) expect(intersection).toEqual(parseNetworkRule(requested));
    if (intersection) {
      expect(coversNetworkRule(grant, intersection)).toBe(true);
      expect(coversNetworkRule(requested, intersection)).toBe(true);
    }
  }
  expect(matchesNetworkRule(rule, target)).toBe(true);
  expect(matchesNetworkRule(rule, rule)).toBe(false);
  expect(intersectNetworkRules(rule, { ...target, protocol: "wss" })).toBeNull();
});

it("keys include scope, protocol, port and canonical host", () => {
  const normalized = parseNetworkRule({ ...target, host: "API.Example.org" });
  expect(normalized).toEqual(target);
  expect(parseNetworkRule(normalized)).toEqual(normalized);
  expect(Object.isFrozen(normalized)).toBe(true);
  expect(
    new Set(
      [
        target,
        rule,
        { ...target, scope: "private" },
        { ...target, protocol: "tcp" },
        { ...target, port: 1 },
      ].map((v) => networkRuleKey(parseNetworkRule(v))),
    ).size,
  ).toBe(5);
  const ip = parseNetworkRule({ ...target, scope: "private", host: "[fd00:0000::1]", port: 65535 });
  expect(ip.host).toBe("fd00::1");
  expect(networkRuleKey(ip)).toBe(networkRuleKey({ ...ip, host: "fd00::1" }));
  expect(matchesNetworkRule(ip, { ...ip, host: "api.example.org" })).toBe(false);
});

it("derives effective URL ports without inferring protocols from ports", () => {
  for (const [protocol, port] of [
    ["https", 443],
    ["http", 80],
    ["ws", 80],
    ["wss", 443],
  ] as const) {
    expect(networkRuleForUrl("public", new URL(`${protocol}://api.example.org/`))).toEqual({
      ...target,
      protocol,
      port,
    });
  }
  expect(networkRuleForUrl("public", new URL("http://api.example.org:443"))).toEqual({
    ...target,
    protocol: "http",
  });
  expect(() => networkRuleForUrl("public", new URL("ftp://api.example.org:443"))).toThrow();
  expect(() => networkRuleForUrl("public", new URL("https://*.example.org"))).toThrow();
});

it("refuses malformed rules even when both operands are identical", () => {
  for (const invalid of [
    null,
    [],
    { ...target, extra: true },
    { ...target, scope: "other" },
    ...[0, 65536, 1.1, "443", undefined, Infinity].map((port) => ({ ...target, port })),
    ...["", "HTTPS", "connect", "udp", undefined].map((protocol) => ({ ...target, protocol })),
    ...[
      "*.com",
      "*.github.io",
      "*.co.uk",
      "127.0.0.1",
      "internal",
      "api.local",
      "https://x.org",
      "x.org:443",
      "x.org.",
      "x.org/path",
      "x.org\n",
    ].map((host) => ({ ...target, host })),
    ...[
      "*.example.org",
      "10.1",
      "0x7f.0.0.1",
      "[fd00::1]:80",
      "[fd00::1",
      "fd00::1%lo",
      "169.254.169.254",
      "metadata.google.internal",
      "nas:80",
    ].map((host) => ({ ...target, scope: "private", host })),
  ]) {
    expect(() => parseNetworkRule(invalid), JSON.stringify(invalid)).toThrow();
    expect(coversNetworkRule(invalid, invalid)).toBe(false);
    expect(intersectNetworkRules(invalid, invalid)).toBeNull();
    expect(matchesNetworkRule(rule, invalid)).toBe(false);
  }
});
