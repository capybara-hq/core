import { sql } from "kysely";
import type { KernelSchemaDb } from "../../db/kernel-schema.js";
import { assertInTransaction } from "../../infra/database/transaction-guard.js";
import type { RestartLink } from "./probe.js";

/** Only after checking the authenticated finish under the projection locks.
 * The restart history is the evidence. Never manufacture a daemon acknowledgment
 * or change the host placement, consent or launch outcome here. */
export async function settleRestartWork(
  db: KernelSchemaDb,
  link: RestartLink,
  snapshotId: string,
  decisionId: string,
  count: number,
) {
  assertInTransaction(db, "Restart settlement");
  const { orgId, deviceId, accountId, machineId } = link;
  const {
    rows: [result],
  } = await sql<{ stopped: number; settled: number; removed: number }>`
    WITH stopped AS (
      UPDATE capybara.device_work_bindings b
      SET status='stopped', stopped_at=clock_timestamp(), updated_at=clock_timestamp()
      FROM capybara.device_restart_attempts a
      JOIN capybara.device_restart_work w USING (org_id,snapshot_id,account_id,device_id)
      JOIN capybara.device_restart_receipts r USING (org_id,snapshot_id,account_id,device_id,decision_id,tree_id)
      WHERE a.org_id=${orgId} AND a.device_id=${deviceId} AND a.account_id=${accountId}
        AND a.machine_id=${machineId} AND a.snapshot_id=${snapshotId} AND a.decision_id=${decisionId}
        AND a.phase='finished' AND a.tree_count=${count}
        AND b.org_id=a.org_id AND b.device_id=a.device_id AND b.account_id=a.account_id
        AND b.machine_id=a.machine_id AND b.epoch=a.epoch AND b.service=a.service
        AND b.placement_id=a.placement_id AND b.tree_id=w.tree_id
        AND b.id=w.binding_id AND b.revision=w.binding_revision
        AND b.conversation_id=w.conversation_id AND b.instance_id=w.instance_id
        AND b.status='stopping' AND b.stopped_at IS NULL AND b.task_id IS NULL
        AND b.docker_allocation_id IS NULL AND b.e2b_allocation_id IS NULL
      RETURNING b.org_id,b.id,b.device_id,b.machine_id,b.epoch,b.placement_id,b.tree_id,b.stopped_at
    ), settled AS (
      UPDATE capybara.device_provider_stop_evidence s SET settled_at=b.stopped_at
      FROM stopped b WHERE s.org_id=${orgId} AND s.org_id=b.org_id AND s.device_id=b.device_id
        AND s.machine_id=b.machine_id AND s.epoch=b.epoch AND s.allocation_id IS NULL
        AND s.source_kind='binding' AND s.source_id=b.id AND s.target_kind='tree'
        AND s.target_id='['||to_json(b.placement_id)::text||','||to_json(b.tree_id)::text||']'
        AND s.retired_at IS NULL AND s.settled_at IS NULL
      RETURNING s.source_id
    ), removed AS (
      DELETE FROM capybara.device_work_dependencies d USING settled s
      WHERE d.org_id=${orgId} AND d.binding_id=s.source_id RETURNING d.binding_id
    )
    SELECT (SELECT count(*)::int FROM stopped) AS stopped,
      (SELECT count(*)::int FROM settled) AS settled,
      (SELECT count(*)::int FROM removed) AS removed
  `.execute(db);
  // The locked admission has one mode, one host and one service dependency per tree.
  if (
    !count ||
    result?.stopped !== count ||
    result.settled !== count ||
    result.removed !== count * 3
  )
    throw Error("Restart settlement did not cover the exact work");
}
