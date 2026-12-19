import { randomUUID } from "node:crypto";
import { startTestPostgres } from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { kernelDb } from "../../src/db/kernel-schema.js";
import { migrate } from "../../src/db/migrator.js";
import { createDb } from "../../src/db/pool.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { KERNEL_MIGRATIONS_DIR } from "../../src/kernel.js";
import { reserveDeviceAllocation } from "../../src/sandbox/provider-allocation.js";
import { currentAllocation, hostInspectionRoute } from "../../src/sandbox/provider-inspection.js";

import { seedCloudVersion } from "../helpers/cloud-credentials.js";
import { handlesFor } from "../helpers/identity.js";

let pg: Awaited<ReturnType<typeof startTestPostgres>>, raw: ReturnType<typeof createDb>;
beforeAll(async () => {
  pg = await startTestPostgres();
  await migrate(pg.url, { schema: "capybara", dir: KERNEL_MIGRATIONS_DIR });
  raw = createDb(pg.url, 2);
  await sql`INSERT INTO capybara.orgs(id,slug,name) VALUES ('one','one','One'),('two','two','Two')`.execute(
    raw,
  );
});
afterAll(async () => {
  await raw?.destroy();
  await pg?.stop();
});
const origin = { engineId: "host-engine", deploymentId: "host-deployment" };
it("refuses missing, reserved, mismatched, retired and ambiguous instances on fresh ledger reads", async () => {
  const { version } = await seedCloudVersion(raw);
  const db = kernelDb(raw);
  const h = handlesFor(raw);
  const load = currentAllocation(db, origin);
  const lookup = () => load("one", "d");
  await withOrgScope("two", async () => {
    await expect(lookup()).rejects.toThrow();
  });
  await withOrgScope("one", async () => {
    await expect(lookup()).rejects.toThrow();
    async function reserve() {
      return (
        await h.txHost.run(() =>
          reserveDeviceAllocation(h.db, {
            org_id: "one",
            device_id: "d",
            provider: "device-e2b",
            deployment_id: origin.deploymentId,
            engine_id: origin.engineId,
            profile_digest: "a".repeat(64),
            resource_role: "instance",
            instance_generation: randomUUID(),
            fence: 1,
            credential_origin: "platform",
            cleanup_credential_ref: version,
            parent_fs_allocation_id: null,
          }),
        )
      ).row;
    }
    async function bind(id: string, resource: string) {
      await db
        .updateTable("device_provider_allocations")
        .set({ state: "bound", engine_resource_id: resource })
        .where("org_id", "=", "one")
        .where("allocation_id", "=", id)
        .execute();
    }
    const first = await reserve();
    await expect(lookup()).rejects.toThrow();
    await bind(first.allocation_id, "actual");
    const expected = {
      orgId: "one",
      deviceId: "d",
      instanceId: "actual",
      provider: "device-e2b",
      allocationId: first.allocation_id,
      instanceGeneration: first.instance_generation,
    };
    expect(await lookup()).toEqual(expected);
    for (const mismatch of [{ engineId: "other" }, { deploymentId: "other" }])
      await expect(currentAllocation(db, { ...origin, ...mismatch })("one", "d")).rejects.toThrow();
    const second = await reserve();
    await bind(second.allocation_id, "second");
    await expect(lookup()).rejects.toThrow();
    await db
      .updateTable("device_provider_allocations")
      .set({ state: "retired" })
      .where("org_id", "=", "one")
      .where("allocation_id", "=", first.allocation_id)
      .execute();
    expect(await lookup()).toEqual({
      ...expected,
      instanceId: "second",
      allocationId: second.allocation_id,
      instanceGeneration: second.instance_generation,
    });
    await db
      .updateTable("device_provider_allocations")
      .set({ state: "retired" })
      .where("org_id", "=", "one")
      .execute();
    await expect(lookup()).rejects.toThrow();
  });
});

it.each(["device-e2b", "device-docker"] as const)(
  "stamps %s from the authenticated route even with forged response fields",
  async (provider) => {
    const forged = { engineId: "forged", deploymentId: "forged", token: "secret" };
    const actual =
      provider === "device-e2b"
        ? { sandboxID: "actual", metadata: {} }
        : { Id: "actual", Config: { Labels: {} } };
    const inspect = vi.fn(async () => ({ ...actual, ...forged }));
    const transport = { ...origin, provider, inspect };
    const route = hostInspectionRoute(transport);
    transport.engineId = "changed";
    transport.deploymentId = "changed";
    const signal = new AbortController().signal;
    const binding = { ...origin, provider, resourceId: "actual", orgId: "one" };
    await withOrgScope("one", async () => {
      await expect(route({ ...binding, engineId: "forged" }, signal)).rejects.toThrow();
      await expect(route({ ...binding, deploymentId: "forged" }, signal)).rejects.toThrow();
      await expect(route({ ...binding, orgId: "two" }, signal)).rejects.toThrow();
      expect(inspect).not.toHaveBeenCalled();
      expect(await route(binding, signal)).toEqual({ ...actual, ...origin });
      expect(inspect).toHaveBeenCalledExactlyOnceWith("actual", signal);
    });
  },
);
