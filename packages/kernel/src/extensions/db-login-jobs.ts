// The extension login reconcile's queue, job name, id, data and producer: a leaf module, so the
// writers (approvals, the admin operations, the bootstrap step, the relay, the host) owe the job
// without the consumer, and the health overview counts the queue.

import { Module } from "@nestjs/common";
import type { OutboxService } from "../infra/outbox/outbox.service.js";
import { QueueModule } from "../infra/queue/queue.module.js";

/**
 * The queue of extension login reconciles (provisioning spec, "Desired state and reconcile"):
 * each job brings one extension's login, schema and handoff to its row's current `desired`
 * through the non-superuser provisioner. Consumed only under `WorkerModule`.
 */
export const EXTENSION_DB_RECONCILE_QUEUE = "cap-extension-db-reconcile";

/** Reconciles one extension's login to its row's current desired state. */
export const EXTENSION_DB_RECONCILE_JOB = "extension-db-reconcile";

/** Data of an {@link EXTENSION_DB_RECONCILE_JOB}: the extension only, never a login or password. */
export interface ExtensionDbReconcileJobData {
  name: string;
}

/**
 * `extension-db-reconcile-<name>-<generation>`. Every writer bumps the generation, so an id is never
 * reused and a manual retry never collides with an id BullMQ still holds. Extension names have no
 * `:`.
 */
export const extensionDbReconcileJobId = (name: string, generation: number): string =>
  `extension-db-reconcile-${name}-${generation}`;

/** Owes the reconcile of `name` at `generation` in the transaction in context. */
export async function oweExtensionDbReconcile(
  outbox: Pick<OutboxService, "add">,
  name: string,
  generation: number,
  runAt?: Date,
): Promise<void> {
  await outbox.add<ExtensionDbReconcileJobData>({
    queue: EXTENSION_DB_RECONCILE_QUEUE,
    name: EXTENSION_DB_RECONCILE_JOB,
    jobId: extensionDbReconcileJobId(name, generation),
    data: { name },
    ...(runAt !== undefined && { runAt }),
  });
}

const EXTENSION_DB_RECONCILE_QUEUE_REGISTRATION = QueueModule.registerQueue(
  EXTENSION_DB_RECONCILE_QUEUE,
);

/**
 * The reconcile queue, registered once and shared: imported by the reconcile module (the worker's
 * outbox dispatcher adds the owed jobs through it; other roles and the CLI leave their rows to the
 * worker's relay) and by the admin module (the health overview).
 */
@Module({
  imports: [EXTENSION_DB_RECONCILE_QUEUE_REGISTRATION],
  exports: [EXTENSION_DB_RECONCILE_QUEUE_REGISTRATION],
})
export class ExtensionDbReconcileQueueModule {}
