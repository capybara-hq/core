import { describe, expect, it, vi } from "vitest";
import { NetworkPolicyCache } from "../../src/extensions/isolated/network-policy-cache.js";
import type { OrgNetworkPolicy } from "../../src/orgs/network-allowances.service.js";

const policy = (host: string): OrgNetworkPolicy => ({
  allowPrivateHosts: [host],
  trustedOrigins: [],
});

/** A cache over counting reads, with a settable fresh epoch (`undefined`: stale or unknown). */
function cache(maxOrgs?: number) {
  let epoch: string | undefined = "1";
  const reads: string[] = [];
  const policies = new Map<string, OrgNetworkPolicy>();
  const read = vi.fn(async (orgId: string) => {
    reads.push(orgId);
    const found = policies.get(orgId);
    if (!found) throw new Error("PostgreSQL unavailable");
    return found;
  });
  const instance = new NetworkPolicyCache(read, () => epoch, maxOrgs);
  return {
    instance,
    reads,
    policies,
    setEpoch: (next: string | undefined) => {
      epoch = next;
    },
  };
}

describe("isolated network policy cache (plan task 2.7c)", () => {
  it("reads once per org at a fresh epoch, and again after the epoch changes", async () => {
    const c = cache();
    c.policies.set("a", policy("internal.a"));
    expect(await c.instance.get("a")).toEqual(policy("internal.a"));
    expect(await c.instance.get("a")).toEqual(policy("internal.a"));
    expect(c.reads).toEqual(["a"]);
    // An allowance change commits: the epoch advances and the next lookup reads the new policy.
    c.policies.set("a", policy("internal.a2"));
    c.setEpoch("2");
    expect(await c.instance.get("a")).toEqual(policy("internal.a2"));
    expect(c.reads).toEqual(["a", "a"]);
  });

  it("reads every time at a stale or unknown epoch (fail closed)", async () => {
    const c = cache();
    c.policies.set("a", policy("internal.a"));
    await c.instance.get("a");
    c.setEpoch(undefined);
    c.policies.set("a", policy("internal.removed"));
    expect(await c.instance.get("a")).toEqual(policy("internal.removed"));
    expect(await c.instance.get("a")).toEqual(policy("internal.removed"));
    expect(c.reads).toEqual(["a", "a", "a"]);
    expect(c.instance.size).toBe(0);
  });

  it("keeps one org's entry when another org's policy changes", async () => {
    const c = cache();
    c.policies.set("a", policy("internal.a"));
    c.policies.set("b", policy("internal.b"));
    await c.instance.get("a");
    await c.instance.get("b");
    expect(c.reads).toEqual(["a", "b"]);
    expect(await c.instance.get("b")).toEqual(policy("internal.b"));
    expect(c.reads).toEqual(["a", "b"]);
  });

  it("does not keep a read whose epoch moved while it ran", async () => {
    const c = cache();
    c.policies.set("a", policy("internal.a"));
    const read = c.instance.get("a");
    c.setEpoch("2");
    await read;
    expect(c.instance.size).toBe(0);
    await c.instance.get("a");
    expect(c.reads).toEqual(["a", "a"]);
  });

  it("caches nothing when the read fails, and drops the least recently used org at its bound", async () => {
    const c = cache(2);
    await expect(c.instance.get("missing")).rejects.toThrow("PostgreSQL unavailable");
    expect(c.instance.size).toBe(0);
    for (const org of ["a", "b", "c"]) c.policies.set(org, policy(`internal.${org}`));
    await c.instance.get("a");
    await c.instance.get("b");
    await c.instance.get("a"); // a is now the most recently used
    await c.instance.get("c"); // b goes
    expect(c.instance.size).toBe(2);
    c.reads.length = 0;
    await c.instance.get("a");
    await c.instance.get("b");
    expect(c.reads).toEqual(["b"]);
  });
});
