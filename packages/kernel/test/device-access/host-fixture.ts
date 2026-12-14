import { randomUUID } from "node:crypto";
import {
  DEFAULT_SANDBOX_ROOTS,
  type DeviceServiceSpec,
  deviceServiceFilesDigest,
} from "@capybara-hq/plugin-sdk";
import { fakeHostServiceHandler } from "@capybara-hq/testing";
import type { KernelSchemaDb } from "../../src/db/kernel-schema.js";
import { waitFor } from "../helpers/runs.js";

export const hostCeiling = {
  epoch: "epoch-1",
  revision: 1,
  outsideSandbox: false,
  hostServices: true,
};
export async function approveFixture(
  db: KernelSchemaDb,
  orgId: string,
  deviceId: string,
  accountId: string,
  service: string,
  spec: DeviceServiceSpec,
) {
  const machine = await waitFor(
    async () => {
      const m = await db
        .selectFrom("device_machines")
        .select(["id", "consent"])
        .where("org_id", "=", orgId)
        .where("device_id", "=", deviceId)
        .where("revoked_at", "is", null)
        .executeTakeFirst();
      return m?.consent ? m : null;
    },
    10000,
    "machine ceiling recorded",
  );
  const epoch = (machine.consent as { epoch: string }).epoch;
  for (const kind of ["hostServices", "service"] as const)
    await db
      .insertInto("device_owner_consents")
      .values({
        org_id: orgId,
        device_id: deviceId,
        account_id: accountId,
        id: randomUUID(),
        machine_id: machine.id,
        epoch,
        kind,
        decision: JSON.stringify({ accountId }),
        ...(kind === "service" && { service, files_digest: deviceServiceFilesDigest(spec.files) }),
      })
      .execute();
}

export function hostMachine(deviceId: string, machineId: string, extension: string) {
  return fakeHostServiceHandler(
    deviceId,
    extension,
    (body) => {
      const { op } = body as { op: string };
      if (op === "create")
        return {
          roots: {
            ...DEFAULT_SANDBOX_ROOTS,
            workspace: `/home/me/.capybara/workspace/${deviceId}`,
          },
        };
      if (op === "resume") return { state: "resumed" };
      return {};
    },
    machineId,
  );
}
