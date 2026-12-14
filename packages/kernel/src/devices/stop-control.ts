import { IsolatedRpcError } from "../extensions/isolated/rpc-frame.js";

/**
 * The caller owns the stop and must verify its target before either delivery path.
 * Sample the database clock alongside the immutable obligation, anchoring it to the
 * worker's monotonic clock *before* the read so query latency cannot add time.
 * A direct result hands the still-owed stop back to the host, never to another queue.
 */
export async function attemptStopControl(
  clock: { stop_owed_at: Date; sampled_at: Date; startedAt: number },
  enclosingDeadline: number,
  control: (deadline: number) => Promise<void>,
): Promise<"direct" | "delivered"> {
  const age = clock.sampled_at.getTime() - clock.stop_owed_at.getTime();
  const deadline = Math.min(enclosingDeadline, clock.startedAt + (5000 - age));
  if (age < 0 || !(deadline > performance.now())) return "direct";
  try {
    await control(deadline);
    return "delivered";
  } catch (error) {
    // Both a full queue and admission overload surface as overloaded.
    if (
      error instanceof IsolatedRpcError &&
      ["deadline", "overloaded", "closed"].includes(error.code)
    )
      return "direct";
    throw error;
  }
}
