import { describe, expect, it } from "vitest";
import {
  type PoolEvidence,
  poolEligible,
  resolvePlacement,
} from "../../src/extensions/isolated/pool-eligibility.js";

const reviewed: PoolEvidence = {
  owners: [null],
  scope: "all",
  authority: "operator",
  reviewed: true,
  keys: ["permissions.kv"],
  realms: {},
  isolated: true,
  workerSafe: true,
};
describe("pool eligibility", () => {
  it("requires unambiguous platform ownership and platform approval", () => {
    expect(poolEligible(reviewed)).toBe(true);
    expect(poolEligible({ ...reviewed, scope: "optional", authority: "super_admin" })).toBe(true);
    for (const change of [
      { owners: [] },
      { owners: ["A"] },
      { owners: [null, "A"] },
      { owners: [undefined] },
      { scope: "named" },
      { authority: "auto" },
      { reviewed: false },
      { isolated: false },
      { workerSafe: false },
      { realms: { browser: ["reason"] } },
      ...[
        "permissions.secrets.rawread:key",
        "execution.full-access:server",
        "execution.full-access:browser",
        "execution.full-access:device",
        "unknown",
      ].map((key) => ({ keys: [key] })),
    ] satisfies Partial<PoolEvidence>[])
      expect(poolEligible({ ...reviewed, ...change }), JSON.stringify(change)).toBe(false);
  });
  it("uses a complete recent org window and checks each work kind independently", () => {
    const base = { mode: "auto", eligible: true, capacity: { unary: 10, stream: 20 } } as const;
    const low = { unary: 6, stream: 13 };
    expect(resolvePlacement(base)).toBe("dedicated");
    expect(resolvePlacement({ ...base, p95: low })).toBe("pooled");
    for (const p95 of [
      { ...low, unary: 7 },
      { ...low, stream: 14 },
      { ...low, unary: -1 },
    ])
      expect(resolvePlacement({ ...base, p95 })).toBe("dedicated");
    expect(resolvePlacement({ ...base, extension: "pooled", org: "inherit" })).toBe("pooled");
    expect(resolvePlacement({ ...base, extension: "pooled", org: "dedicated" })).toBe("dedicated");
    expect(resolvePlacement({ ...base, extension: "pooled", eligible: false })).toBe("dedicated");
    expect(resolvePlacement({ ...base, extension: "dedicated", p95: low })).toBe("dedicated");
  });
});
