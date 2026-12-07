import { expect, it, vi } from "vitest";
import { REVOCATION_FIXTURE, startRevocationReplicas } from "../helpers/revocation-replicas.js";

/** The grant reads of the extension host fail while `failing` is set. */
const failing = vi.hoisted(() => ({ on: false }));
vi.mock("../../src/extensions/revocation-leases.js", async (original) => {
  const real = await original<typeof import("../../src/extensions/revocation-leases.js")>();
  const fail = () => Promise.reject(new Error("the grant query failed"));
  return {
    ...real,
    readGrantSurfaceBySha256: (...args: Parameters<typeof real.readGrantSurfaceBySha256>) =>
      failing.on ? fail() : real.readGrantSurfaceBySha256(...args),
    readGrantSurfacesBySha256: (...args: Parameters<typeof real.readGrantSurfacesBySha256>) =>
      failing.on ? fail() : real.readGrantSurfacesBySha256(...args),
  };
});

/**
 * A convergence whose grant queries fail keeps the revision this replica serves loaded (a read
 * error is never a refusal, plan task 1.5a): neither the admission read nor the tier's read
 * after a revocation marks it failed or unloads it.
 */
it("keeps a serving revision loaded through a convergence whose grant queries fail", async () => {
  const r = await startRevocationReplicas();
  try {
    const serving = r.sibling.current(REVOCATION_FIXTURE);
    expect(serving).toBeDefined();
    failing.on = true;
    await r.sibling.converge();
    expect(r.sibling.current(REVOCATION_FIXTURE)).toBe(serving);
    failing.on = false;
    await r.sibling.converge();
    expect(r.sibling.current(REVOCATION_FIXTURE)).toBe(serving);
  } finally {
    failing.on = false;
    await r.close();
  }
});
