import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import {
  parsePermissionConfigProjection,
  permissionProjectionFingerprint,
} from "../../src/sandbox/permission-config-publication.js";
import { activeV4, conversions, largeV3, singleHostV3 } from "./fixtures/device-public-network.js";

const sha = (bytes: string) => createHash("sha256").update(bytes, "utf8").digest("hex");

it.each(conversions)(
  "rejects legacy input and verifies the independent $name baseline",
  ({ input, v3, baseline }) => {
    expect(() => parsePermissionConfigProjection(input)).toThrow();
    expect(sha(v3.bytes)).toBe(v3.hash);
    const parsed = parsePermissionConfigProjection(JSON.parse(baseline.bytes));
    expect(JSON.stringify(parsed)).toBe(baseline.bytes);
    expect(permissionProjectionFingerprint(parsed)).toBe(baseline.hash);
    expect(sha(baseline.bytes)).toBe(baseline.hash);
  },
);

it.each(Object.values(activeV4))(
  "pins an independently configured v4 source ($hash)",
  ({ bytes, hash }) => {
    const parsed = parsePermissionConfigProjection(JSON.parse(bytes));
    expect(JSON.stringify(parsed)).toBe(bytes);
    expect(permissionProjectionFingerprint(parsed)).toBe(hash);
    expect(sha(bytes)).toBe(hash);
  },
);

it.each([
  ["missing mandatory profile", ["full-access"]],
  ["duplicate profile", ["request-approval", "request-approval"]],
  ["unknown profile", ["request-approval", "unknown"]],
] as const)("rejects a %s before hashing", (_, allowedProfiles) => {
  expect(() =>
    parsePermissionConfigProjection({ ...JSON.parse(activeV4.modeOnly.bytes), allowedProfiles }),
  ).toThrow();
});

it("bounds the compact projection at exactly 64 KiB before publication", () => {
  const limit = largeV3(65536);
  const overflow = largeV3(65537);
  expect(Buffer.byteLength(limit.bytes)).toBe(65536);
  expect(Buffer.byteLength(overflow.bytes)).toBe(65537);
  expect(sha(limit.bytes)).toBe(limit.hash);
  expect(sha(overflow.bytes)).toBe(overflow.hash);
  const v4 = JSON.parse(activeV4.hostsOnly.bytes);
  const hosts: string[] = JSON.parse(limit.bytes).allowHosts;
  v4.network.hosts.value = hosts;
  const remaining = 65536 - Buffer.byteLength(JSON.stringify(v4));
  hosts.push(`${"y".repeat(40)}.example.com`, `${"z".repeat(remaining - 70)}.example.com`);
  expect(Buffer.byteLength(JSON.stringify(v4))).toBe(65536);
  expect(permissionProjectionFingerprint(parsePermissionConfigProjection(v4))).toBe(
    sha(JSON.stringify(v4)),
  );
  hosts[hosts.length - 1] = `z${hosts.at(-1)}`;
  expect(() => parsePermissionConfigProjection(v4)).toThrow(/64 KiB/);
});

it("bounds raw host counts and canonicalizes repeated configured hosts", () => {
  expect(sha(singleHostV3.bytes)).toBe(singleHostV3.hash);
  const v4 = JSON.parse(activeV4.hostsOnly.bytes);
  const hosts = Array(4095).fill("a.example.com");
  hosts.push("*.example.com");
  v4.network.hosts.value = hosts;
  expect(permissionProjectionFingerprint(parsePermissionConfigProjection(v4))).toBe(
    activeV4.hostsOnly.hash,
  );
  hosts.push("a.example.com");
  expect(() => parsePermissionConfigProjection(v4)).toThrow();
});

it("restores canonical v4 order after JSONB key reordering", () => {
  const parsed = parsePermissionConfigProjection({
    network: { hosts: { kind: "deployment-setting" }, mode: { value: "open", kind: "configured" } },
    version: 4,
  });
  expect(JSON.stringify(parsed)).toBe(activeV4.modeOnly.bytes);
  const baseline = conversions[0];
  expect(
    permissionProjectionFingerprint(
      parsePermissionConfigProjection({
        ...JSON.parse(baseline.baseline.bytes),
        allowedProfiles: baseline.input.allowedProfiles,
      }),
    ),
  ).toBe(baseline.baseline.hash);
});
it.each([
  { kind: "deployment-setting", value: [] },
  { kind: "configured" },
  { kind: "configured", value: [], extra: true },
  { kind: "configured", value: ["invalid"] },
])("rejects malformed v4 sources", (hosts) => {
  const v4 = JSON.parse(activeV4.modeOnly.bytes);
  expect(() =>
    parsePermissionConfigProjection({ ...v4, network: { ...v4.network, hosts } }),
  ).toThrow();
});
