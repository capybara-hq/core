import {
  isSandboxOperationOutcomeUnknownError,
  outsideSandboxConsentOf,
  parseExecResult,
  rootsOf,
  type SandboxHandle,
  SandboxOperationOutcomeUnknownError,
  SandboxScopeDeniedError,
} from "@capybara-hq/plugin-sdk";
import { sql } from "kysely";
import { trackExec } from "../../devices/grant-exec.js";
import type { ExecPresentation } from "../held-operations.js";
import { OPERATION_REVOKE } from "../operation-revoke.js";
import { cancelIntent, exactIntentUpdate, stopRequested } from "./helpers.js";
import { launchRefusedText, operationIdFor, operationResult } from "./results.js";
import {
  OPERATION_RECONCILE,
  type OperationFailure,
  type OperationIntent,
  type OperationIntentsHost,
} from "./types.js";

export async function readIntent(host: OperationIntentsHost, id: string): Promise<OperationIntent> {
  // org-filter: operation ids are kernel-minted (operationIdFor over the run claim, or a random
  // scope id) and reach here only from the tool worker, the sandbox lifecycle and the kernel's
  // reconcile and revoke jobs; no route or tool input names one
  return host.db
    .selectFrom("sandbox_operation_intents")
    .selectAll()
    .where("operation_id", "=", id)
    .executeTakeFirstOrThrow();
}

export async function readIntentByTag(
  host: OperationIntentsHost,
  orgId: string,
  deviceId: string,
  tag: string,
): Promise<OperationIntent> {
  return host.db
    .selectFrom("sandbox_operation_intents")
    .selectAll()
    .where("org_id", "=", orgId)
    .where("device_id", "=", deviceId)
    .where("tag", "=", tag)
    .where("method", "in", ["exec", "background"])
    .executeTakeFirstOrThrow();
}

export async function acknowledgeBackgroundIntent(
  host: OperationIntentsHost,
  row: OperationIntent,
  startedAt: string | null,
): Promise<void> {
  if (row.legacy || !row.instance_id || row.method !== "background")
    throw new Error("Invalid background dispatch");
  const ref = JSON.stringify({ instanceId: row.instance_id, tag: row.tag, startedAt });
  const updated = await exactIntentUpdate(host.db, row)
    .set({
      state: "background-running",
      execution_ref: ref,
      outcome_unknown: false,
      updated_at: new Date(),
    })
    .where("state", "in", ["dispatching", "started-or-unknown"])
    .executeTakeFirst();
  if (!updated.numUpdatedRows) return;
  await trackExec(host.db.db, row, "background-running");
  const task = await host.db
    .updateTable("background_tasks")
    .set({
      launch_state: "acknowledged",
      execution_ref: ref,
      sandbox_created_at: row.instance_created_at,
    })
    .where("org_id", "=", row.org_id)
    .where("device_id", "=", row.device_id)
    .where("operation_id", "=", row.operation_id)
    .where("instance_id", "=", row.instance_id)
    .where("task_tag", "=", row.tag)
    .where("status", "=", "running")
    .where("launch_state", "=", "dispatched")
    .where(sql<boolean>`NOT ${stopRequested}`)
    .executeTakeFirst();
  if (!task.numUpdatedRows) await cancelIntent(host, row, "cancelled");
}

export async function settleIntent(
  host: OperationIntentsHost,
  row: OperationIntent,
  result: unknown,
  presentation?: ExecPresentation,
): Promise<void> {
  const updated = await exactIntentUpdate(host.db, row)
    .set({
      state: "completed",
      outcome_unknown: false,
      updated_at: new Date(),
    })
    .where("state", "in", ["dispatching", "started-or-unknown"])
    .where("legacy", "=", false)
    .executeTakeFirst();
  if (!updated.numUpdatedRows) return;
  await trackExec(host.db.db, row, "stopped");
  if (row.method === "background") {
    if (!result || typeof result !== "object" || !("$failure" in result))
      throw new Error("A background launch must be acknowledged");
    const failure = result.$failure as OperationFailure;
    await host.db
      .updateTable("background_tasks")
      .set({
        status: "failed",
        launch_state: "terminal",
        finished_at: new Date(),
        lost_reason: `launch refused: ${launchRefusedText(failure.kind, failure.message)}`,
        stopping_at: null,
      })
      .where("org_id", "=", row.org_id)
      .where("device_id", "=", row.device_id)
      .where("operation_id", "=", row.operation_id)
      .where("task_tag", "=", row.tag)
      .where("status", "=", "running")
      .execute();
  }
  const payload =
    row.retain_until.getTime() <= Date.now()
      ? JSON.stringify({ $expired: true })
      : await host.payloads.save(row.operation_id, "result", result);
  await exactIntentUpdate(host.db, row)
    .set({
      result: payload,
      ...(presentation && { input: JSON.stringify({ ...(row.input as object), presentation }) }),
    })
    .execute();
}

export interface RecoverCommandKey {
  orgId: string;
  accountId: string;
  conversationId: string;
  runId: string;
  callId: string;
}

const UNCERTAIN_COMMAND = { kind: "uncertain" } as const;

async function recoverCompletedCommand(
  host: OperationIntentsHost,
  key: RecoverCommandKey,
  id: string,
  row: OperationIntent,
  instanceHandle: SandboxHandle,
) {
  let value: unknown;
  try {
    value = await host.payloads.load(id, "result", row.result);
  } catch (error) {
    if (isSandboxOperationOutcomeUnknownError(error)) return UNCERTAIN_COMMAND;
    throw error;
  }
  if (value && typeof value === "object" && "$failure" in value) {
    const failure = value.$failure as OperationFailure;
    if (failure.kind === "not_sent") return;
    if (failure.kind !== "failed")
      return {
        kind: "refused" as const,
        consent: outsideSandboxConsentOf(new SandboxScopeDeniedError(failure.message)),
      };
    return { kind: "failed" as const, message: failure.message };
  }
  if (row.method !== "exec" || !value || typeof value !== "object" || "$expired" in value)
    return UNCERTAIN_COMMAND;
  const { timeoutMs, presentation, outputId } =
    (row.input as {
      timeoutMs?: number;
      presentation?: ExecPresentation;
      outputId?: string;
    } | null) ?? {};
  // An approval can force a spill below the usual output threshold. Only the
  // archive reserved by this invocation is evidence that the spill happened.
  const archive = outputId
    ? await host.db
        .selectFrom("tool_outputs")
        .select(["id", "content", "size_chars as sizeChars", "line_count as lineCount"])
        .where("org_id", "=", key.orgId)
        .where("conversation_id", "=", key.conversationId)
        .where("call_id", "=", key.callId)
        .where("id", "=", outputId)
        .where("expires_at", ">", sql<Date>`now()`)
        .executeTakeFirst()
    : undefined;
  return {
    kind: "completed" as const,
    archive,
    result: parseExecResult(operationResult(value)),
    workspace: rootsOf(instanceHandle).workspace,
    presentation,
    timeoutMs,
  };
}

/** Recover only the admitted Bash call. No provider, instance or current grant is needed. */
export async function recoverCommandIntent(host: OperationIntentsHost, key: RecoverCommandKey) {
  // Bash has a single mutating invocation. Reads do not consume an ordinal.
  const id = operationIdFor({ claim: key, callId: key.callId, ordinal: 0 });
  const row = await host.db
    .selectFrom("sandbox_operation_intents")
    .selectAll()
    .where("org_id", "=", key.orgId)
    .where("account_id", "=", key.accountId)
    .where("conversation_id", "=", key.conversationId)
    .where("run_id", "=", key.runId)
    .where("call_id", "=", key.callId)
    .where("operation_id", "=", id)
    .where("method", "in", ["exec", "background"])
    .executeTakeFirst();
  if (!row || row.state === "pending" || row.state === "admitted") return;
  if (row.legacy || row.outcome_unknown || row.state === "revoked") return UNCERTAIN_COMMAND;
  if (
    row.method === "background" &&
    row.state === "background-running" &&
    row.execution_ref?.tag === row.tag
  ) {
    const task = await host.db
      .selectFrom("background_tasks")
      .select(["id", "description", "output_path"])
      .where("org_id", "=", key.orgId)
      .where("conversation_id", "=", key.conversationId)
      .where("run_id", "=", key.runId)
      .where("call_id", "=", key.callId)
      .where("operation_id", "=", id)
      .where("task_tag", "=", row.tag)
      .executeTakeFirst();
    return task ? { kind: "background" as const, task } : UNCERTAIN_COMMAND;
  }
  if (row.state !== "completed" || !row.instance_handle) return UNCERTAIN_COMMAND;
  return recoverCompletedCommand(host, key, id, row, row.instance_handle);
}

export async function loadIntentResult(
  host: OperationIntentsHost,
  row: OperationIntent,
): Promise<unknown> {
  if (row.legacy || row.outcome_unknown || row.state !== "completed")
    throw new SandboxOperationOutcomeUnknownError(
      "This operation may have run. Its outcome is unknown. Do not retry it.",
    );
  return operationResult(await host.payloads.load(row.operation_id, "result", row.result));
}

export async function markIntentUnknown(
  host: OperationIntentsHost,
  row: OperationIntent,
): Promise<void> {
  const changed = await exactIntentUpdate(host.db, row)
    .set({ state: "started-or-unknown", outcome_unknown: true, updated_at: new Date() })
    .where("state", "=", "dispatching")
    .executeTakeFirst();
  if (changed.numUpdatedRows) await trackExec(host.db.db, row, "started-or-unknown");
  if (changed.numUpdatedRows)
    await host.outbox.add({
      queue: "cap-kernel-maintenance",
      name: OPERATION_RECONCILE,
      jobId: `${OPERATION_RECONCILE}-${row.operation_id}-unknown`,
      orgId: row.org_id,
      data: { operationId: row.operation_id, orgId: row.org_id },
    });
}

export async function deferIntentAttempt(
  host: OperationIntentsHost,
  row: OperationIntent,
  revoke: boolean,
): Promise<void> {
  const key = revoke ? "revoke_attempt" : "reconcile_attempt";
  // An exhausted stop stays owed. Only a wake or the bounded sweep retries it from here.
  if (revoke && row.revoke_attempt >= 8) return;
  const attempt = row[key] + 1;
  const changed = await exactIntentUpdate(host.db, row)
    .set({ [key]: attempt, updated_at: new Date() })
    .where(key, "=", row[key])
    .where("state", "in", revoke ? ["revoked"] : ["dispatching", "started-or-unknown"])
    .where("owner_acknowledged_uncertain", "=", false)
    .where("revoke_acknowledged", "=", false)
    .executeTakeFirst();
  if (!changed.numUpdatedRows) return;
  if (revoke && attempt >= 8) return;
  const name = revoke ? OPERATION_REVOKE : OPERATION_RECONCILE;
  await host.outbox.add({
    queue: "cap-kernel-maintenance",
    name,
    jobId: `${name}-${row.operation_id}-retry-${attempt}`,
    orgId: row.org_id,
    data: { operationId: row.operation_id, orgId: row.org_id, attempt },
    runAt: new Date(Date.now() + Math.min(30000 * 2 ** Math.min(attempt - 1, 10), 3600000)),
  });
}

/** Keep the consumed ID/hash and cleanup obligations; expired bytes cannot authorize replay. */
export async function expireIntentPayload(
  host: OperationIntentsHost,
  id: string,
  orgId: string,
): Promise<void> {
  const expired = await host.db
    .updateTable("sandbox_operation_intents")
    .set({ input: "null", result: JSON.stringify({ $expired: true }), updated_at: new Date() })
    .where("operation_id", "=", id)
    .where("org_id", "=", orgId)
    .where("retain_until", "<=", new Date())
    .returning("operation_id")
    .executeTakeFirst();
  if (expired) await host.payloads.expire(id);
}
