import { randomUUID } from "node:crypto";
import { deviceExecTag } from "@capybara-hq/plugin-sdk";
import { vi } from "vitest";
import { kernelDb } from "../../src/db/kernel-schema.js";
import type { createDb } from "../../src/db/pool.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { currentStore } from "../../src/infra/database/transaction-host.js";
import { SandboxOperationReconcileJob } from "../../src/sandbox/operation-reconcile.job.js";
import {
  type CommandStopBinding,
  DeviceStopHost,
} from "../../src/sandbox/provider-emergency-stop.js";
import type { StopTarget } from "../../src/sandbox/provider-transports/contracts.js";
import { seedCloudVersion } from "../helpers/cloud-credentials.js";
import type { TestKernel } from "../helpers/runs.js";
import { seedDevice } from "../helpers/sandbox.js";
import { seedConversation } from "../helpers/tool-fixtures.js";

export function verified(target: StopTarget) {
  return { target, admissionFenced: true, descendantsExited: true } as const;
}

const created = new Date(1700000000000);
const instanceId = "device7";
async function seed(raw: ReturnType<typeof createDb>, provider = "device-docker") {
  const { orgId, accountId, conversationId } = await seedConversation(raw);
  const deviceId = await seedDevice(raw, orgId, accountId, provider);
  await kernelDb(raw)
    .insertInto("device_instances")
    .values({
      org_id: orgId,
      device_id: deviceId,
      provider,
      generation: 7,
      status: "running",
      handle: JSON.stringify({ id: instanceId }),
      created_at: created,
      fs_handle: JSON.stringify({ id: "fs" }),
      fs_status: "ready",
    })
    .execute();
  return { orgId, deviceId, accountId, conversationId, provider };
}

export async function debt(
  raw: ReturnType<typeof createDb>,
  kernel: TestKernel,
  provider = "device-docker",
  age = 6000,
) {
  const f = await seed(raw, provider);
  const machineId = provider === "device-local" ? randomUUID() : null;
  const epoch = randomUUID(),
    bootId = randomUUID(),
    connectionId = randomUUID(),
    bindingId = randomUUID();
  const processIdentity = { kind: "boot" as const, bootId };
  const connection = { machineId: machineId ?? "", epoch, connectionId, processIdentity };
  const proof = { original: processIdentity, current: async () => connection };
  if (machineId)
    await kernelDb(raw)
      .insertInto("device_machines")
      .values({
        org_id: f.orgId,
        device_id: f.deviceId,
        account_id: f.accountId,
        id: machineId,
        name: "Test",
        os: "linux",
        arch: "arm64",
        credential_hash: randomUUID(),
        boot_id: bootId,
        consent_revision: 1,
        consent: JSON.stringify({ epoch, revision: 1, outsideSandbox: false, hostServices: false }),
      })
      .execute();
  const row = await kernelDb(raw)
    .insertInto("sandbox_operation_intents")
    .values({
      operation_id: randomUUID(),
      org_id: f.orgId,
      account_id: f.accountId,
      device_id: f.deviceId,
      root_conversation_id: f.conversationId,
      conversation_id: f.conversationId,
      run_id: null,
      call_id: null,
      ordinal: 0,
      method: "exec",
      input_hash: "a".repeat(64),
      tag: deviceExecTag(Date.now(), randomUUID()),
      input: "{}",
      rules: JSON.stringify({ publicNetwork: "open", privateHosts: [], writeRoots: "instance" }),
      epochs: JSON.stringify({ platform: 0, org: 0, device: 0, root: 0 }),
      provider,
      provider_version: "1",
      instance_created_at: created,
      instance_id: instanceId,
      instance_handle: JSON.stringify({ id: instanceId }),
      instance_machine_id: machineId,
      deadline: new Date(),
      retain_until: new Date(Date.now() + 60000),
      state: "revoked",
      execution_id: randomUUID(),
      holder_token: randomUUID(),
    })
    .returningAll()
    .executeTakeFirstOrThrow();
  if (machineId)
    await kernelDb(raw)
      .insertInto("device_work_bindings")
      .values({
        org_id: f.orgId,
        device_id: f.deviceId,
        account_id: f.accountId,
        instance_id: instanceId,
        id: bindingId,
        machine_id: machineId,
        epoch,
        tag: row.tag,
        required_scope: "{}",
        status: "stopping",
      })
      .execute();
  const allocation = machineId
    ? null
    : await kernelDb(raw)
        .insertInto("device_provider_allocations")
        .values({
          org_id: f.orgId,
          device_id: f.deviceId,
          provider,
          allocation_id: randomUUID(),
          instance_generation: randomUUID(),
          engine_id: "engine",
          deployment_id: "deployment",
          resource_role: "instance",
          profile_digest: "a".repeat(64),
          fence: 7,
          engine_resource_id: instanceId,
          credential_origin: "platform",
          cleanup_credential_ref: (
            await seedCloudVersion(raw, { provider: provider as "device-docker" })
          ).version,
          state: "bound",
        })
        .returningAll()
        .executeTakeFirstOrThrow();
  const evidence = await kernelDb(raw)
    .insertInto("device_provider_stop_evidence")
    .values({
      org_id: f.orgId,
      device_id: f.deviceId,
      source_kind: "operation",
      source_id: row.operation_id,
      target_kind: "tag",
      target_id: row.tag,
      allocation_id: allocation?.allocation_id ?? null,
      machine_id: machineId,
      epoch: machineId ? epoch : null,
      stop_owed_at: new Date(Date.now() - age),
    })
    .returningAll()
    .executeTakeFirstOrThrow();
  const stop = vi.fn(async (target: StopTarget, _signal: AbortSignal) => {
    if (currentStore()) throw new Error("Transport inside a transaction");
    return verified(target);
  });
  const route = allocation
    ? {
        orgId: f.orgId,
        deviceId: f.deviceId,
        provider,
        allocationId: allocation.allocation_id,
        resourceId: instanceId,
        generation: allocation.instance_generation,
        role: allocation.resource_role,
        engineId: allocation.engine_id,
        deploymentId: allocation.deployment_id,
        fence: allocation.fence,
        cleanupCredentialRef: allocation.cleanup_credential_ref ?? "",
        profileDigest: allocation.profile_digest,
      }
    : null;
  const host: CommandStopBinding = {
    transport: { stop },
    ...(route ? { cloud: route } : { local: proof }),
  };
  const observe = vi.fn<NonNullable<DeviceStopHost["observe"]>>();
  function bind(replica: TestKernel, route: CommandStopBinding = host) {
    const bindings = replica.app.get(DeviceStopHost);
    bindings.isolated = (provider) => provider === row.provider;
    bindings.operation = (id) => (id === row.operation_id ? route : undefined);
    bindings.observe = observe;
  }
  bind(kernel);
  const run = (replica: TestKernel = kernel) =>
    withOrgScope(f.orgId, () =>
      replica.app.get(SandboxOperationReconcileJob).revoke(row.operation_id, undefined, f.orgId),
    );
  const state = async () => ({
    acknowledged: (
      await kernelDb(raw)
        .selectFrom("sandbox_operation_intents")
        .selectAll()
        .where("operation_id", "=", row.operation_id)
        .executeTakeFirstOrThrow()
    ).revoke_acknowledged,
    settled:
      (
        await kernelDb(raw)
          .selectFrom("device_provider_stop_evidence")
          .selectAll()
          .where("obligation_id", "=", evidence.obligation_id)
          .executeTakeFirstOrThrow()
      ).settled_at !== null,
  });
  return {
    ...f,
    stop,
    host,
    route,
    observe,
    bind,
    row,
    machineId,
    proof,
    connection,
    epoch,
    bootId,
    bindingId,
    allocation,
    evidence,
    run,
    state,
  };
}
