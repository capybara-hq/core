import pg from "pg";
import type { Arm } from "./arm.js";
import { now } from "./clock.js";

/**
 * The sibling-replica revocation check (isolation capacity spec §8): with the catalog hint dropped
 * on the sibling, a revocation committed on one replica must refuse the next isolated call on the
 * other within 5 s. That bound comes from the grant epoch of plan task 1.1a; before it lands a
 * replica that misses the hint keeps a cached grant for up to 60 s, so the check is skipped.
 */
export type RevocationResult =
  | { status: "skipped"; reason: string }
  | {
      status: "measured";
      /** Commit of the revocation to the sibling's first refusal; null when it never refused. */
      latencyMs: number | null;
      reason?: string;
      waitedMs: number;
    };

export const GRANT_EPOCH_SKIP_REASON = "needs 1.1a (grant epoch)";

/**
 * Capability probe: the grant epoch is present when its table exists in the arm's database after
 * the kernel migrations ran. The table and the `grant-epoch` module land together in task 1.1a.
 */
export async function grantEpochAvailable(databaseUrl: string): Promise<boolean> {
  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    const result = await client.query<{ present: boolean }>(
      "SELECT to_regclass('capybara.extension_grant_epoch') IS NOT NULL AS present",
    );
    return result.rows[0]?.present === true;
  } finally {
    await client.end();
  }
}

const POLL_MS = 25;

/**
 * Runs the check on an isolated arm: drop the hints on replica 1, warm its grant, switch the
 * connector off on replica 0, then call on replica 1 until it refuses or `deadlineMs` passes.
 * The arm's connector stays off afterwards, so run it last.
 */
export async function checkSiblingRevocation(opts: {
  arm: Arm;
  databaseUrl: string;
  probe: (replica: number) => Promise<void>;
  deadlineMs: number;
}): Promise<RevocationResult> {
  const { arm } = opts;
  if (arm.replicas.length < 2) return { status: "skipped", reason: "needs two replicas" };
  if (!(await grantEpochAvailable(opts.databaseUrl))) {
    return { status: "skipped", reason: GRANT_EPOCH_SKIP_REASON };
  }
  arm.dropHints(1);
  await opts.probe(1);
  await arm.disable(0, "connector");
  const committed = now();
  for (;;) {
    try {
      await opts.probe(1);
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      return {
        status: "measured",
        latencyMs: now() - committed,
        reason: typeof code === "string" ? code : String(error),
        waitedMs: now() - committed,
      };
    }
    const waited = now() - committed;
    if (waited > opts.deadlineMs) return { status: "measured", latencyMs: null, waitedMs: waited };
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
}
