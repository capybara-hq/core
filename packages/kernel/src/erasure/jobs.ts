import type { OutboxService } from "../infra/outbox/outbox.service.js";
import { MAINTENANCE_QUEUE_NAME } from "../runtime/maintenance-queue.js";

export const DATA_ERASURE_JOB = "data-erasure";
export const erasureJobId = (id: string, generation: number) => `data-erasure-${id}-${generation}`;

export function parseErasureGeneration(id: string, jobId: string | undefined): number | undefined {
  if (!jobId) return;
  const generation = Number(jobId.slice(jobId.lastIndexOf("-") + 1));
  if (Number.isSafeInteger(generation) && generation >= 0 && jobId === erasureJobId(id, generation))
    return generation;
}

export function oweErasure(
  outbox: OutboxService,
  id: string,
  generation: number,
  orgId: string | null,
  runAt?: Date,
) {
  return outbox.add({
    name: DATA_ERASURE_JOB,
    queue: MAINTENANCE_QUEUE_NAME,
    jobId: erasureJobId(id, generation),
    data: { requestId: id },
    ...(orgId !== null && { orgId }),
    ...(runAt && { runAt }),
  });
}
