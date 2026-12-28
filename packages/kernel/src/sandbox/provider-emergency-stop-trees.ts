import { isDeepStrictEqual } from "node:util";
import type { Binding } from "../devices/grant-lifecycle.js";
import type { KernelDb } from "../infra/database/kernel-db.js";
import type { LockService } from "../infra/lock/lock.service.js";
import type { DockerAllocations } from "./docker-allocations.js";
import type { E2bMaintenance } from "./e2b-maintenance.js";
import { isE2bAllocationDestroyed, requireStop } from "./provider-emergency-stop-helpers.js";
import type { TrackStop } from "./provider-transports/contracts.js";

export type DirectStopRunner = <Receipt>(
  obligationId: string,
  deliver: (signal: AbortSignal, active: () => void, track: TrackStop) => Promise<Receipt>,
  settle: (receipt: Receipt, active: () => void) => Promise<void>,
  budgetMs?: number,
) => Promise<void>;

function queryTreeStopEvidence(db: KernelDb, b: Binding, allocationId: string) {
  return db
    .selectFrom("device_provider_stop_evidence")
    .select("obligation_id")
    .where("org_id", "=", b.org_id)
    .where("device_id", "=", b.device_id)
    .where("source_kind", "=", "binding")
    .where("source_id", "=", b.id)
    .where("target_kind", "=", "tree")
    .where("target_id", "=", JSON.stringify([b.placement_id, b.tree_id]))
    .where("allocation_id", "=", allocationId)
    .where("retired_at", "is", null)
    .where("settled_at", "is", null)
    .executeTakeFirstOrThrow();
}

async function verifyStoppingBinding(
  db: KernelDb,
  b: Binding,
  allocationId: string,
  obligationId: string,
) {
  requireStop((await queryTreeStopEvidence(db, b, allocationId)).obligation_id === obligationId);
  const source = await db
    .selectFrom("device_work_bindings")
    .selectAll()
    .where("org_id", "=", b.org_id)
    .where("device_id", "=", b.device_id)
    .where("id", "=", b.id)
    .where("status", "=", "stopping")
    .executeTakeFirstOrThrow();
  requireStop(isDeepStrictEqual(source, b));
}

export async function executeDockerTreeStop(
  deps: {
    db: KernelDb;
    locks: LockService;
    worker: DockerAllocations | undefined;
    direct: DirectStopRunner;
  },
  b: Binding,
  settle: (active: () => void, delivered: boolean) => Promise<void>,
) {
  const { db, locks, worker, direct } = deps;
  const allocationId = b.docker_allocation_id;
  requireStop(worker && allocationId && b.tree_id && b.placement_id && b.service);
  const { obligation_id } = await queryTreeStopEvidence(db, b, allocationId);
  // Serialize with ensure through receipt, without holding a database transaction.
  await locks.run(`docker-service:${allocationId}`, { ttlMs: 15000 }, async (writer) =>
    direct(
      obligation_id,
      async (signal, active, track) => {
        const check = async () => {
          writer.lost.throwIfAborted();
          active();
          await verifyStoppingBinding(db, b, allocationId, obligation_id);
          writer.lost.throwIfAborted();
          active();
        };
        await check();
        // Lifecycle destroy retires the exact bound instance. Erasure also
        // retires its evidence, so cannot settle here. An Engine 404 is no proof.
        const destroyed = await db
          .selectFrom("device_provider_allocations")
          .select("allocation_id")
          .where("org_id", "=", b.org_id)
          .where("device_id", "=", b.device_id)
          .where("provider", "=", "device-docker")
          .where("resource_role", "=", "instance")
          .where("allocation_id", "=", allocationId)
          .where("engine_resource_id", "=", b.instance_id)
          .where("state", "=", "retired")
          .executeTakeFirst();
        if (destroyed) {
          await check();
          return false;
        }
        // The stopping binding fences further inserts. Include every replaced launch.
        let after: string | undefined;
        for (;;) {
          await check();
          const query = db
            .selectFrom("device_docker_service_tags")
            .select("tag")
            .where("org_id", "=", b.org_id)
            .where("device_id", "=", b.device_id)
            .where("binding_id", "=", b.id);
          const tags: { tag: string }[] = await (after ? query.where("tag", ">", after) : query)
            .orderBy("tag")
            .limit(1000)
            .execute();
          if (!tags.length) {
            requireStop(after);
            return true;
          }
          const send = worker.stopLaunches(
            b,
            tags.map((t) => t.tag),
            signal,
            check,
          );
          track(send);
          await send;
          if (tags.length < 1000) return true;
          after = tags.at(-1)?.tag;
        }
      },
      (delivered, active) =>
        settle(() => {
          writer.lost.throwIfAborted();
          active();
        }, delivered),
    ),
  );
}

export async function executeE2bTreeStop(
  deps: {
    db: KernelDb;
    worker: E2bMaintenance | undefined;
    direct: DirectStopRunner;
  },
  b: Binding,
  settle: (active: () => void) => Promise<void>,
) {
  const { db, worker, direct } = deps;
  const allocationId = b.e2b_allocation_id;
  requireStop(worker && allocationId && b.tree_id && b.placement_id && b.service);
  const key = { orgId: b.org_id, deviceId: b.device_id, instanceId: b.instance_id, allocationId };
  const { obligation_id } = await queryTreeStopEvidence(db, b, allocationId);
  await direct(
    obligation_id,
    async (signal, active, track) => {
      const check = async () => {
        active();
        await verifyStoppingBinding(db, b, allocationId, obligation_id);
        active();
      };
      await check();
      if (await isE2bAllocationDestroyed(db, key.orgId, key.deviceId, allocationId, key.instanceId))
        return;
      // stopBinding has fenced new admissions under the same row lock taken
      // FOR SHARE by admitTag. The set is now stable, including an empty set.
      await worker.route(key);
      let after: string | undefined;
      for (;;) {
        await check();
        const query = db
          .selectFrom("device_e2b_tags")
          .select("tag")
          .where("org_id", "=", b.org_id)
          .where("device_id", "=", b.device_id)
          .where("tree_binding_id", "=", b.id);
        const page: { tag: string }[] = await (after ? query.where("tag", ">", after) : query)
          .orderBy("tag")
          .limit(1000)
          .execute();
        if (!page.length) return;
        const send = worker.kill(
          key,
          page.map((t) => t.tag),
          signal,
          async () => {
            await check();
            await worker.route(key);
          },
        );
        track(send);
        await send;
        if (page.length < 1000) return;
        after = page.at(-1)?.tag;
      }
    },
    (_, active) => settle(active),
  );
}
