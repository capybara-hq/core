import { startTestPostgres } from "@capybara-hq/testing";
import { sql } from "kysely";
import { expect, it } from "vitest";
import { kernelDb } from "../../src/db/kernel-schema.js";
import { migrate } from "../../src/db/migrator.js";
import { createDb } from "../../src/db/pool.js";
import { orgCatalogDrift } from "../../src/erasure/org-catalog.js";
import { DeploymentProfileLease, ProfileStore } from "../../src/extensions/deployment-profile.js";
import { KernelDb } from "../../src/infra/database/kernel-db.js";
import { TransactionHost } from "../../src/infra/database/transaction-host.js";
import { KERNEL_MIGRATIONS_DIR } from "../../src/kernel.js";
import { createLogger } from "../../src/log.js";

it("serializes cold starts without Redis, fences expired incarnations and requires a drained reviewed switch", async () => {
  const pg = await startTestPostgres();
  const raw = createDb(pg.url, 4);
  const replica = () => {
    const tx = new TransactionHost(raw, createLogger("info"));
    const store = new ProfileStore(new KernelDb(raw, tx), tx);
    return { store, lease: new DeploymentProfileLease(store) };
  };
  const a = replica(),
    b = replica();
  try {
    await migrate(pg.url, { schema: "capybara", dir: KERNEL_MIGRATIONS_DIR });
    expect(await orgCatalogDrift(kernelDb(raw))).toBeUndefined();
    const starts = await Promise.allSettled([
      a.lease.start("available"),
      b.lease.start("not_configured"),
    ]);
    expect(starts.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const [winner, other] =
      starts[0]?.status === "fulfilled"
        ? ([a, "not_configured"] as const)
        : ([b, "available"] as const);
    winner.lease.assertFresh();
    await expect(winner.store.approve(other, "batch")).rejects.toThrow(/drain/);
    await sql`update capybara.extension_profile_leases set expires_at=clock_timestamp()`.execute(
      raw,
    );
    await expect(winner.lease.renew()).rejects.toThrow();
    expect(winner.lease.signal.aborted).toBe(true);
    expect(() => winner.lease.assertFresh()).toThrow();
    await expect(replica().lease.start(other)).rejects.toThrow(/profile/);
    await winner.store.approve(other, "batch");
    const blocked = replica();
    await blocked.lease.start(other);
    await blocked.lease.stop(false);
    expect(blocked.lease.signal.aborted).toBe(true);
    await expect(winner.store.approve("replacement", "batch")).rejects.toThrow(/drain/);
    await sql`update capybara.extension_profile_leases set expires_at=clock_timestamp()`.execute(
      raw,
    );
    const fresh = replica();
    try {
      await fresh.lease.start(other);
      expect(fresh.lease.generation).toBe("2");
      await sql`update capybara.extension_profile set generation=generation+1`.execute(raw);
      await expect(fresh.lease.renew()).rejects.toThrow();
      expect(fresh.lease.signal.aborted).toBe(true);
    } finally {
      await fresh.lease.stop(true);
    }
  } finally {
    await Promise.all([a.lease.stop(true), b.lease.stop(true)]);
    await raw.destroy();
    await pg.stop();
  }
});
