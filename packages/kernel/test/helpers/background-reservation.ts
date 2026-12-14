import { randomUUID } from "node:crypto";
import { deviceExecTag } from "@capybara-hq/plugin-sdk";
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
  const tag = deviceExecTag(row.startedAt.getTime(), randomUUID());
  const executionId = randomUUID();
  const executionRef = JSON.stringify({
    instanceId: deviceId,
    tag,
    startedAt: row.startedAt.toISOString(),
  });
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
      run_execution_id: executionId,
      task_tag: tag,
      instance_id: deviceId,
      instance_provider: "device-fake",
      instance_provider_version: "test",
      instance_generation: generation,
      profile_revision: 1,
      ceiling_revision: "1",
      execution_ref: executionRef,
    })
    .execute();
  return { row, tag, executionId, executionRef };
}

/** Stop and wake tests need the original intent even after the instance disappears. */
export async function seedAcknowledgedTaskWithIntent(
  raw: ReturnType<typeof createDb>,
  seed: TaskSeed,
) {
  const { row, tag, executionId, executionRef } = await seedAcknowledgedTask(raw, seed);
  await kernelDb(raw)
    .insertInto("sandbox_operation_intents")
    .values({
      operation_id: row.operationId,
      org_id: row.orgId,
      account_id: row.triggerAccountId,
      device_id: row.deviceId,
      root_conversation_id: row.sandboxConversationId,
      conversation_id: row.conversationId,
      run_id: row.runId,
      call_id: row.callId,
      ordinal: 0,
      method: "background",
      input_hash: "a".repeat(64),
      tag,
      rules: JSON.stringify({
        writeRoots: [row.workingRoot],
        privateHosts: [],
        publicNetwork: { allowlist: [] },
      }),
      epochs: JSON.stringify({ platform: 0, org: 0, device: 0, root: 0 }),
      provider: "device-fake",
      provider_version: "test",
      instance_id: row.deviceId,
      instance_handle: JSON.stringify({ id: row.deviceId }),
      instance_created_at: row.startedAt,
      deadline: row.deadlineAt,
      retain_until: row.retainUntil,
      state: "background-running",
      execution_id: executionId,
      execution_ref: executionRef,
    })
    .execute();
}
