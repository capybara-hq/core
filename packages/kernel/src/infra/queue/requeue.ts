import { DelayedError, type Job, WaitingError } from "bullmq";

/**
 * Hands a job back to its queue at once, without using up an attempt: a delivery aborted by
 * shutdown, an interrupted run. Straight to waiting, where any replica's worker takes it, never
 * to the delayed set "due now": a delayed job runs only after a worker promotes it, which a busy
 * replica may not do until its next poll (about a minute in usage-report.dual.test.ts). Throws
 * BullMQ's WaitingError, which ends the processor without failing the job or emitting `failed`.
 */
export async function requeueNow(job: Job, token: string | undefined): Promise<never> {
  await job.moveToWait(token);
  throw new WaitingError();
}

/**
 * Whether a processor error is BullMQ's signal that the job was moved back to the queue
 * ({@link requeueNow}, or `moveToDelayed` plus DelayedError), not a failure. Matched by name too,
 * for an error thrown by another copy of BullMQ.
 */
export function isRequeueSignal(err: Error): boolean {
  return (
    err instanceof DelayedError ||
    err instanceof WaitingError ||
    err.name === "DelayedError" ||
    err.name === "WaitingError"
  );
}
