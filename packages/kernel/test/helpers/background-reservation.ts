import { randomUUID } from "node:crypto";
import { managedTaskArtifactPath } from "../../src/background/launch.js";
import type { ManagedTaskReservation } from "../../src/background/store.js";
import { kernelDb } from "../../src/db/kernel-schema.js";
import type { createDb } from "../../src/db/pool.js";
import { seedDevice } from "./sandbox.js";

type TaskSeed = Pick<
  ManagedTaskReservation,
  "id" | "orgId" | "conversationId" | "triggerAccountId"
> &
  Partial<ManagedTaskReservation>;

/** The kernel-written fields of a managed reservation in tests without a live command. */
export function taskReservation(seed: TaskSeed & { deviceId: string }): ManagedTaskReservation {
  const startedAt = seed.startedAt ?? new Date();
  const workingRoot = seed.workingRoot ?? "/workspace";
  return {
    sandboxConversationId: seed.conversationId,
    callId: seed.id,
    runId: randomUUID(),
    operationId: randomUUID(),
    description: `Task ${seed.id}`,
    command: "true",
    workingRoot,
    outputPath: seed.outputPath ?? managedTaskArtifactPath(workingRoot, seed.id),
    startedAt,
    deadlineAt: new Date(startedAt.getTime() + 3_600_000),
    retainUntil: new Date(startedAt.getTime() + 86_400_000),
    ...seed,
  };
}

/** An acknowledged task on a known device whose instance is gone, for finish and wake tests. */
export async function seedAcknowledgedTask(raw: ReturnType<typeof createDb>, seed: TaskSeed) {
  const deviceId = seed.deviceId ?? (await seedDevice(raw, seed.orgId, seed.triggerAccountId));
  const row = taskReservation({ ...seed, deviceId });
  const generation = String(row.startedAt.getTime());
  await kernelDb(raw)
    .insertInto("background_tasks")
    .values({
      id: row.id,
      org_id: row.orgId,
      conversation_id: row.conversationId,
      sandbox_conversation_id: row.sandboxConversationId,
      device_id: deviceId,
      run_id: row.runId,
      call_id: row.callId,
      trigger_account_id: row.triggerAccountId,
      description: row.description,
      command: row.command,
      output_path: row.outputPath,
      working_root: row.workingRoot,
      started_at: row.startedAt,
      deadline_at: row.deadlineAt,
      retain_until: row.retainUntil,
      sandbox_created_at: row.startedAt,
      launch_state: "acknowledged",
      operation_id: row.operationId,
      input_digest: "a".repeat(64),
      run_execution_id: randomUUID(),
      task_tag: row.id,
      instance_id: deviceId,
      instance_provider: "device-fake",
      instance_provider_version: "test",
      instance_generation: generation,
      profile_revision: 1,
      ceiling_revision: "1",
      execution_ref: JSON.stringify({
        operationId: row.operationId,
        executionId: randomUUID(),
        instanceGeneration: generation,
        instanceId: deviceId,
      }),
    })
    .execute();
}
