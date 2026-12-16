import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import {
  parsePermissionConfigProjection,
  permissionProjectionFingerprint,
} from "../../src/sandbox/permission-config-publication.js";
import { activeV4, conversions, largeV3, singleHostV3 } from "./fixtures/device-public-network.js";

const sha = (bytes: string) => createHash("sha256").update(bytes, "utf8").digest("hex");

it.each(conversions)(
  "pins the legacy writer and independent $name baseline",
  ({ input, v3, baseline }) => {
    const parsed = parsePermissionConfigProjection(input);
    expect(JSON.stringify(parsed)).toBe(v3.bytes);
    expect(permissionProjectionFingerprint(parsed)).toBe(v3.hash);
    expect(sha(v3.bytes)).toBe(v3.hash);

    const setting = { kind: "deployment-setting" };
    expect(
      JSON.stringify({
        version: 4,
        ...(parsed.allowedProfiles && { allowedProfiles: parsed.allowedProfiles }),
        network: { mode: setting, hosts: setting },
      }),
    ).toBe(baseline.bytes);
    expect(sha(baseline.bytes)).toBe(baseline.hash);
  },
);

it.each(Object.values(activeV4))(
  "pins an independently configured v4 source ($hash)",
  ({ bytes, hash }) => {
    expect(sha(bytes)).toBe(hash);
  },
);

it.each([
  ["missing mandatory profile", ["full-access"]],
  ["duplicate profile", ["request-approval", "request-approval"]],
  ["unknown profile", ["request-approval", "unknown"]],
] as const)("rejects a %s before hashing", (_, allowedProfiles) => {
  expect(() =>
    parsePermissionConfigProjection({ ...conversions[0].input, allowedProfiles }),
  ).toThrow();
});

it("bounds the compact projection at exactly 64 KiB before publication", () => {
  const limit = largeV3(65536);
  const overflow = largeV3(65537);
  expect(Buffer.byteLength(limit.bytes)).toBe(65536);
  expect(Buffer.byteLength(overflow.bytes)).toBe(65537);
  expect(
    permissionProjectionFingerprint(parsePermissionConfigProjection(JSON.parse(limit.bytes))),
  ).toBe(limit.hash);
  expect(sha(overflow.bytes)).toBe(overflow.hash);
  expect(() => parsePermissionConfigProjection(JSON.parse(overflow.bytes))).toThrow(/64 KiB/);
});

it("checks host count before deduplication against a fixed one-host digest", () => {
  const repeated = (count: number) => ({
    ...conversions[1].input,
    allowHosts: Array(count).fill("x.example"),
  });
  const parsed = parsePermissionConfigProjection(repeated(4096));
  expect(JSON.stringify(parsed)).toBe(singleHostV3.bytes);
  expect(sha(singleHostV3.bytes)).toBe(singleHostV3.hash);
  expect(permissionProjectionFingerprint(parsed)).toBe(singleHostV3.hash);
  expect(() => parsePermissionConfigProjection(repeated(4097))).toThrow();
});
