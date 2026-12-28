import { isDeepStrictEqual } from "node:util";
import { deviceExecTagTime } from "@capybara-hq/plugin-sdk";
import { IsolatedRpcError } from "../extensions/isolated/rpc-frame.js";
import type { KernelDb } from "../infra/database/kernel-db.js";
import { currentScope } from "../infra/database/org-scope.js";
import type { OperationIntent, SandboxOperationIntents } from "./operation-intents.js";
import { assertDockerStopIdentity, readCommandStop } from "./provider-dispatch.js";
import type {
  DockerStopIdentity,
  StopEvidence,
  StopTarget,
  StopTransport,
} from "./provider-transports/contracts.js";

export type HostKey = {
  orgId: string;
  deviceId: string;
  extension: string;
  service: string;
  placementId: string;
};

export type StopRoute = DockerStopIdentity & {
  profileDigest: string;
  cleanupCredentialRef: string;
};

export type StopCause =
  | "unavailable"
  | "disabled"
  | "revoked"
  | "deadline"
  | "capacity"
  | "refused"
  | "crash";

export type StopEvent =
  | { kind: "direct"; cause: StopCause; overdueMs: number }
  | { kind: "busy" | "overdue" | "late" | "settled" | "unverified" };

export type StopControl = {
  withdrawn: AbortSignal;
  // A child receipt alone is insufficient. The host must also verify the effect.
  deliver(
    target: StopTarget,
    deadline: number,
    signal: AbortSignal,
  ): Promise<{ reply: unknown; proof: StopEvidence }>;
};

export type DockerExitVerifier = (
  target: StopTarget,
  signal: AbortSignal,
) => Promise<{
  inspection: Parameters<typeof assertDockerStopIdentity>[2] & {
    State: { Status: string; Running: boolean };
  };
  proof: StopEvidence;
} | null>;

export interface CommandStopBinding {
  readonly transport: StopTransport;
  readonly local?: NonNullable<Parameters<typeof readCommandStop>[3]>;
  readonly cloud?: StopRoute;
  readonly control?: StopControl;
  readonly unavailable?: "disabled" | "revoked";
  readonly exited?: DockerExitVerifier;
}

export interface StopDebtRow {
  obligation_id: string;
  allocation_id: string | null;
  machine_id: string | null;
  epoch: string | null;
  stop_owed_at: Date;
}

export function requireStop(value: unknown): asserts value {
  if (!value) throw new Error("Unverified device stop");
}

export function verifyStopProof(target: StopTarget, proof: StopEvidence) {
  requireStop(
    proof.target === target && proof.admissionFenced === true && proof.descendantsExited === true,
  );
}

export function classifyControlFailure(
  withdrawn: boolean,
  timedOut: boolean,
  error: unknown,
): StopCause {
  if (withdrawn) return "revoked";
  if (timedOut) return "deadline";
  if (error instanceof IsolatedRpcError) {
    if (error.code === "overloaded") return "capacity";
    if (error.code === "deadline") return "deadline";
    return "crash";
  }
  return "refused";
}

/** An exited container has no supervisor to answer. Only a separate authenticated
 * inspection plus host proof for this lifecycle can discharge a scoped stop. */
export async function verifiedDockerExit(
  target: StopTarget,
  route: StopRoute,
  exited: DockerExitVerifier,
  signal: AbortSignal,
) {
  const t = target.transport;
  requireStop(
    t.kind === "docker" &&
      target.provider === "device-docker" &&
      route.role === "instance" &&
      (target.obligation.kind === "kill" || target.obligation.kind === "stopService"),
  );
  await target.check();
  signal.throwIfAborted();
  const result = await exited(target, signal);
  signal.throwIfAborted();
  if (result === null) return false;
  const { inspection, proof } = result;
  requireStop(
    inspection.State.Status === "exited" &&
      inspection.State.Running === false &&
      target.instanceId === t.resourceId &&
      t.cleanupCredentialRef === route.cleanupCredentialRef,
  );
  assertDockerStopIdentity(
    route,
    {
      ...route,
      ...t,
      orgId: target.orgId,
      provider: target.provider,
      deviceId: target.deviceId,
      generation: target.generation,
    },
    inspection,
  );
  verifyStopProof(target, proof);
  await target.check();
  return true;
}

export function queryOpenOperationEvidence(db: KernelDb, row: OperationIntent) {
  const scope = currentScope();
  requireStop(scope?.kind === "org" && scope.orgId === row.org_id);
  return db
    .selectFrom("device_provider_stop_evidence")
    .where("org_id", "=", row.org_id)
    .where("device_id", "=", row.device_id)
    .where("source_kind", "=", "operation")
    .where("source_id", "=", row.operation_id)
    .where("target_kind", "=", "tag")
    .where("target_id", "=", row.tag)
    .where("settled_at", "is", null)
    .where("retired_at", "is", null);
}

export async function verifyAllocationRoute(
  db: KernelDb,
  row: OperationIntent,
  allocationId: string | null,
  route: StopRoute,
  lock: boolean,
) {
  // StopTarget and the authenticated transport require a versioned
  // credential reference. Keyless Docker is not enabled on this seam.
  requireStop(
    allocationId &&
      !row.instance_machine_id &&
      route.cleanupCredentialRef &&
      (row.provider === "device-docker" || row.provider === "device-e2b"),
  );
  const q = db
    .selectFrom("device_provider_allocations")
    .selectAll()
    .where("org_id", "=", row.org_id)
    .where("device_id", "=", row.device_id)
    .where("provider", "=", row.provider)
    .where("allocation_id", "=", allocationId)
    .where("resource_role", "=", "instance")
    .where("state", "in", ["bound", "retiring"]);
  const a = await (lock ? q.forShare() : q).executeTakeFirstOrThrow();
  requireStop(
    a.engine_resource_id === row.instance_id &&
      isDeepStrictEqual(route, {
        orgId: a.org_id,
        deviceId: a.device_id,
        provider: a.provider,
        allocationId: a.allocation_id,
        resourceId: a.engine_resource_id,
        generation: a.instance_generation,
        role: a.resource_role,
        engineId: a.engine_id,
        deploymentId: a.deployment_id,
        fence: a.fence,
        cleanupCredentialRef: a.cleanup_credential_ref,
        profileDigest: a.profile_digest,
      }),
  );
}

export async function verifyOperationSource(
  db: KernelDb,
  intents: SandboxOperationIntents,
  row: OperationIntent,
  obligationId: string,
) {
  await queryOpenOperationEvidence(db, row)
    .where("obligation_id", "=", obligationId)
    .select("obligation_id")
    .executeTakeFirstOrThrow();
  const live = await intents.read(row.operation_id);
  requireStop(
    live.state === "revoked" &&
      !live.revoke_acknowledged &&
      !live.owner_acknowledged_uncertain &&
      !live.legacy &&
      live.org_id === row.org_id &&
      live.device_id === row.device_id &&
      live.account_id === row.account_id &&
      live.provider === row.provider &&
      live.execution_id === row.execution_id &&
      live.tag === row.tag &&
      live.method === row.method &&
      live.instance_machine_id === row.instance_machine_id &&
      live.instance_id === row.instance_id &&
      live.instance_created_at?.getTime() === row.instance_created_at?.getTime() &&
      live.instance_handle?.id === row.instance_id,
  );
}

export async function buildStopTarget(
  db: KernelDb,
  intents: SandboxOperationIntents,
  row: OperationIntent,
  debt: StopDebtRow,
  host: CommandStopBinding,
  active: () => void,
) {
  const { instance_id: instanceId } = row;
  requireStop(
    instanceId &&
      row.instance_created_at &&
      row.instance_handle?.id === instanceId &&
      (row.method === "exec" || row.method === "background") &&
      deviceExecTagTime(row.tag) !== null,
  );
  active();
  await verifyOperationSource(db, intents, row, debt.obligation_id);
  active();
  const local = debt.machine_id
    ? await readCommandStop(db, intents, row.operation_id, host.local)
    : undefined;
  const cloud = host.cloud;
  let transport: StopTarget["transport"];
  let generation: string;
  if (local) {
    requireStop(local.machineId === debt.machine_id && local.epoch === debt.epoch && !cloud);
    const { machineId, epoch, connectionId, processIdentity } = local;
    transport = { kind: "local", machineId, epoch, connectionId, processIdentity };
    generation = local.generation;
  } else {
    requireStop(cloud);
    const { allocationId, engineId, deploymentId, resourceId, cleanupCredentialRef } = cloud;
    transport = {
      kind: row.provider === "device-docker" ? "docker" : "e2b",
      allocationId,
      engineId,
      deploymentId,
      resourceId,
      cleanupCredentialRef,
    };
    generation = cloud.generation;
  }
  const target: StopTarget = Object.freeze({
    orgId: row.org_id,
    deviceId: row.device_id,
    provider: row.provider,
    instanceId,
    generation,
    transport: Object.freeze(transport),
    owedAtMs: debt.stop_owed_at.getTime(),
    obligation: Object.freeze({
      kind: "kill" as const,
      operationId: row.operation_id,
      executionId: row.execution_id,
      tag: row.tag,
    }),
    check: async () => {
      active();
      if (local) await local.check();
      if (cloud) await verifyAllocationRoute(db, row, debt.allocation_id, cloud, false);
      await verifyOperationSource(db, intents, row, debt.obligation_id);
      active();
    },
  });
  await target.check();
  return { target, bindingId: local?.bindingId };
}

export async function isE2bAllocationDestroyed(
  db: KernelDb,
  org: string,
  device: string,
  id: string,
  instance: string,
) {
  return !!(await db
    .selectFrom("device_create_intents as i")
    .innerJoin("device_provider_allocations as a", "a.allocation_id", "i.allocation_id")
    .select("a.allocation_id")
    .where("i.org_id", "=", org)
    .where("a.org_id", "=", org)
    .where("a.device_id", "=", device)
    .where("a.provider", "=", "device-e2b")
    .where("a.state", "=", "retired")
    .where("i.phase", "=", "deleted")
    .where("i.allocation_id", "=", id)
    .where("i.engine_resource_id", "=", instance)
    .where("a.engine_resource_id", "=", instance)
    .executeTakeFirst());
}
