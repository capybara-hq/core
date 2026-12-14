import { randomUUID } from "node:crypto";
import { DEFAULT_SANDBOX_ROOTS, rootsOf, type SandboxRoots } from "@capybara-hq/plugin-sdk";
import type { Kysely } from "kysely";
import { type KernelSchemaDb, kernelDb } from "../../src/db/kernel-schema.js";
import { KernelDb } from "../../src/infra/database/kernel-db.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { TransactionHost } from "../../src/infra/database/transaction-host.js";
import { type AppliedLimits, readInstanceLimits } from "../../src/sandbox/modes.js";
import { PermissionAuthorityLock } from "../../src/sandbox/permission-authority-lock.js";
import { PermissionFacts } from "../../src/sandbox/permission-facts.js";

import type { TestKernel } from "./runs.js";

/** Seed committed roots and the applied network publication. */
export async function seedInstalledEvidence(
  k: TestKernel,
  raw: Kysely<unknown>,
  input: {
    orgId: string;
    deviceId: string;
    provider: string;
    version: string;
  },
): Promise<{ generation: string }> {
  // biome-ignore lint/suspicious/noExplicitAny: the test pool carries no schema types
  const db = kernelDb(raw as Kysely<any>);
  const instance = await db
    .selectFrom("device_instances")
    .select(["created_at", "handle", "instance_limits"])
    .where("device_id", "=", input.deviceId)
    .executeTakeFirstOrThrow();
  const generation = String(instance.created_at.getTime());
  const roots = (instance.handle as { roots?: SandboxRoots } | null)?.roots;
  if (!roots) throw new Error("The device instance needs a handle with roots");
  const applied = readInstanceLimits(instance.instance_limits).applied;
  if (applied === null) {
    const policy = await withOrgScope(input.orgId, () =>
      k.app.get(PermissionFacts).devicePolicy({ orgId: input.orgId, deviceId: input.deviceId }),
    );
    await db
      .updateTable("device_instances")
      .set({
        instance_limits: JSON.stringify({
          networkGeneration: 0,
          mode: policy.mode,
          network: { kind: policy.network.kind, hosts: [...policy.network.hosts] },
        }),
      })
      .where("device_id", "=", input.deviceId)
      .execute();
  } else if (
    !(
      instance.instance_limits &&
      typeof instance.instance_limits === "object" &&
      "networkGeneration" in instance.instance_limits
    )
  ) {
    await db
      .updateTable("device_instances")
      .set({
        instance_limits: JSON.stringify({
          ...(instance.instance_limits as object),
          networkGeneration: 0,
        }),
      })
      .where("device_id", "=", input.deviceId)
      .execute();
  }
  await seedCloudEvidence(k, input);
  return { generation };
}

export async function seedCloudEvidence(
  k: TestKernel,
  input: {
    orgId: string;
    deviceId: string;
    provider: string;
    version: string;
  },
): Promise<void> {
  await withOrgScope(input.orgId, () =>
    k.app.get(TransactionHost).run(async () => {
      await k.app
        .get(PermissionAuthorityLock)
        .acquire(
          { orgId: input.orgId, deviceId: input.deviceId },
          { kind: "write", level: "device" },
        );
      // the roots `commitHandle` commits with the handle
      const db = k.app.get(KernelDb);
      const instance = await db
        .selectFrom("device_instances")
        .select("handle")
        .where("device_id", "=", input.deviceId)
        .executeTakeFirstOrThrow();
      if (!instance.handle) throw new Error("The cloud instance needs a handle");
      await db
        .updateTable("device_instances")
        .set({ permission_roots: JSON.stringify(rootsOf(instance.handle)) })
        .where("device_id", "=", input.deviceId)
        .execute();
    }),
  );
}

/**
 * Provisions a device's instance as the lifecycle's create does (B-15): a running instance
 * on the default roots whose recorded applied limits are `applied` (default: what the device's
 * effective policy wants now), then its cloud evidence. Replaces any instance row it had.
 */
export async function seedCloudInstance(
  k: TestKernel,
  input: {
    orgId: string;
    deviceId: string;
    provider: string;
    version: string;
    applied?: AppliedLimits;
  },
): Promise<void> {
  await withOrgScope(input.orgId, async () => {
    const db = k.app.get(KernelDb);
    const policy = await k.app
      .get(PermissionFacts)
      .devicePolicy({ orgId: input.orgId, deviceId: input.deviceId });
    const applied = input.applied ?? {
      mode: policy.mode,
      network: { kind: policy.network.kind, hosts: [...policy.network.hosts] },
    };
    const row = {
      org_id: input.orgId,
      provider: input.provider,
      status: "running" as const,
      handle: JSON.stringify({ id: input.deviceId, roots: DEFAULT_SANDBOX_ROOTS }),
      permission_roots: JSON.stringify(DEFAULT_SANDBOX_ROOTS),
      fs_status: "ready" as const,
      fs_handle: JSON.stringify({ id: `fs-${input.deviceId}` }),
      had_instance: true,
      instance_limits: JSON.stringify({ ...applied, networkGeneration: 0 }),
    };
    await db
      .insertInto("device_instances")
      .values({ device_id: input.deviceId, ...row })
      .onConflict((oc) => oc.column("device_id").doUpdateSet(row))
      .execute();
    await seedCloudEvidence(k, input);
  });
}

/** Enroll a fresh owner device and record its outside-sandbox switch. */
export async function seedOutsideConsent(
  db: KernelSchemaDb,
  { orgId, deviceId, accountId }: { orgId: string; deviceId: string; accountId: string },
  enrolledMachineId?: string,
) {
  const machineId = enrolledMachineId ?? randomUUID(),
    epoch = randomUUID();
  const subject = { org_id: orgId, device_id: deviceId, account_id: accountId };
  const consent = {
    consent: JSON.stringify({ epoch, revision: 1, outsideSandbox: true, hostServices: false }),
    consent_revision: 1,
  };
  if (enrolledMachineId) {
    await db
      .updateTable("device_machines")
      .set(consent)
      .where("id", "=", machineId)
      .where("device_id", "=", deviceId)
      .where("org_id", "=", orgId)
      .where("account_id", "=", accountId)
      .returning("id")
      .executeTakeFirstOrThrow();
  } else
    await db
      .insertInto("device_machines")
      .values({
        ...subject,
        id: machineId,
        credential_hash: randomUUID(),
        name: "Laptop",
        os: "linux",
        arch: "x64",
        ...consent,
      })
      .execute();
  await db
    .insertInto("device_owner_consents")
    .values({
      ...subject,
      id: randomUUID(),
      machine_id: machineId,
      epoch,
      kind: "outsideSandbox",
      decision: JSON.stringify({ accountId }),
    })
    .execute();
  return { machineId, epoch };
}
