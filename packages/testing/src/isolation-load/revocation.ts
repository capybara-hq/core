import pg from "pg";
import type { Arm } from "./arm.js";
import { now } from "./clock.js";

/**
 * The sibling-replica revocation check (isolation capacity spec §8): with the catalog hints and the
 * periodic revalidation dropped on the sibling, a revocation committed on one replica must refuse
 * the next isolated call on the other within 5 s. Only the grant epoch (plan task 1.1a,
 * `packages/kernel/src/extensions/grant-epoch.ts`) can act there: the sibling polls
 * `capybara.extension_grant_epoch` and stops trusting its cached grant once the epoch moves.
 */
export type RevocationResult =
  | { status: "skipped"; reason: string }
  | {
      status: "measured";
      /** Commit of the revocation to the sibling's first refusal; null when it never refused. */
      latencyMs: number | null;
      /** `refused` on a refusal; otherwise the last other error seen while polling, if any. */
      reason?: string;
      waitedMs: number;
      /** The grant epoch before the switch-off and right after its commit. */
      epoch: { before: string; after: string };
    };

/** The isolated RPC code of a refused grant (`IsolatedRpcError("refused")`). */
export const REFUSED_CODE = "refused";

/** Reads the deployment grant epoch row the replicas poll (migration 0234). */
export async function readGrantEpoch(databaseUrl: string): Promise<string> {
  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    const result = await client.query<{ epoch: string }>(
      "SELECT epoch::text AS epoch FROM capybara.extension_grant_epoch WHERE id = 1",
    );
    const epoch = result.rows[0]?.epoch;
    if (epoch === undefined) throw new Error("The grant epoch row is missing");
    return epoch;
  } finally {
    await client.end();
  }
}

const POLL_MS = 25;

function errorCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : String(error);
}

/**
 * Runs the check on an isolated arm: drop the hints on replica 1, warm its grant, switch the
 * connector off in the org on replica 0 (which advances the epoch in its transaction), then call
 * on replica 1 until it is refused or `deadlineMs` passes. Other errors while polling are not a
 * refusal and polling goes on. Throws when the setup itself fails (the warm call, or an epoch that
 * did not move): that is a broken harness, not a miss. The arm's connector stays off afterwards,
 * so run it last.
 */
export async function checkSiblingRevocation(opts: {
  arm: Arm;
  databaseUrl: string;
  probe: (replica: number) => Promise<void>;
  deadlineMs: number;
  readEpoch?: (databaseUrl: string) => Promise<string>;
}): Promise<RevocationResult> {
  const { arm } = opts;
  const readEpoch = opts.readEpoch ?? readGrantEpoch;
  if (arm.replicas.length < 2) return { status: "skipped", reason: "needs two replicas" };
  await arm.dropHints(1);
  try {
    await opts.probe(1);
  } catch (error) {
    throw new Error(`The revocation check's warm call on replica 1 failed: ${errorCode(error)}`);
  }
  const before = await readEpoch(opts.databaseUrl);
  await arm.disable(0, "connector");
  const committed = now();
  const after = await readEpoch(opts.databaseUrl);
  if (after === before) {
    throw new Error(`The org switch-off did not advance the grant epoch (still ${before})`);
  }
  const epoch = { before, after };
  let lastError: string | undefined;
  for (;;) {
    try {
      await opts.probe(1);
    } catch (error) {
      const code = errorCode(error);
      if (code === REFUSED_CODE) {
        const latencyMs = now() - committed;
        return { status: "measured", latencyMs, reason: code, waitedMs: latencyMs, epoch };
      }
      lastError = code;
    }
    const waited = now() - committed;
    if (waited > opts.deadlineMs) {
      return {
        status: "measured",
        latencyMs: null,
        ...(lastError !== undefined && { reason: lastError }),
        waitedMs: waited,
        epoch,
      };
    }
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
}
