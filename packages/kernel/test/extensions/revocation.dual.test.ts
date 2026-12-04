import { expect, it } from "vitest";
import { REVOCATION_FIXTURE, startRevocationReplicas } from "../helpers/revocation-replicas.js";

/**
 * Shadow mode (production until plan task 1.5a): a revocation whose hint the sibling dropped is
 * computed there within 5 s, while every permission keeps serving. The enforcing branches are
 * covered by `revocation-enforcing.dual.test.ts`.
 */
it("computes a revocation whose hint the sibling dropped within 5 s while shadow mode keeps every permission serving", async () => {
  const r = await startRevocationReplicas({ enforce: false });
  try {
    const { siblingCtx, revocations, revision } = r;
    expect(await r.policyOnSibling()).toEqual({ allowed: true });
    await expect(siblingCtx.kv.set("k", "v", { ttlSeconds: 60 })).resolves.toBeUndefined();
    const stillServing = async () => {
      await expect(siblingCtx.kv.get("k")).resolves.toBe("v");
      await expect(siblingCtx.bus.publish("revocation", {})).resolves.toBeUndefined();
      expect(r.echoOnSibling()).toBe(true);
      expect(await r.policyOnSibling()).toEqual({ allowed: true });
    };
    await stillServing();

    const before = await r.epoch();
    const partial = await revocations.revokeKeys(revision, ["permissions.kv"], {
      accountId: null,
      reason: "dual-replica test",
    });
    const committedAt = performance.now();
    expect(await r.epoch()).toBe(before + 1n);
    expect(partial.grant.state).toBe("partially_revoked");
    await expect
      .poll(r.refusedOnSibling, { timeout: 5_000, interval: 50 })
      .toEqual(["permissions.kv"]);
    expect(performance.now() - committedAt).toBeLessThan(5_000);
    await stillServing();

    // a registration key, a policy mount and server full access: computed, nothing enforced
    await revocations.revokeKeys(
      revision,
      [
        "permissions.tools:echo",
        "permissions.hooks.policy:tool.preExecute",
        "execution.full-access:server",
      ],
      { accountId: null },
    );
    const secondAt = performance.now();
    await expect
      .poll(r.refusedOnSibling, { timeout: 5_000, interval: 50 })
      .toEqual([
        "execution.full-access:server",
        "permissions.hooks.policy:tool.preExecute",
        "permissions.kv",
        "permissions.tools:echo",
      ]);
    expect(performance.now() - secondAt).toBeLessThan(5_000);
    const [decision] = r.sibling.revocationDecisions(REVOCATION_FIXTURE);
    expect(decision).toMatchObject({ status: "partially_revoked", realmsRevoked: ["server"] });
    await stillServing();
    // the in-process generation stays loaded on the old approval path
    expect(r.sibling.current(REVOCATION_FIXTURE)).toBeDefined();
    expect(await revocations.view(revision)).toMatchObject({
      state: "partially_revoked",
      fullAccess: [{ realm: "server", next: "pending_approval" }],
    });
    // the hints did reach the sibling and were dropped there
    await expect.poll(() => r.dropped.mock.calls.length).toBeGreaterThan(0);
  } finally {
    await r.close();
  }
});
