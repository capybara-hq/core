import { sql } from "kysely";
import type { KernelSchemaDb } from "../db/kernel-schema.js";
import { audit } from "../identity/audit.js";
import type { OutboxService } from "../infra/outbox/outbox.service.js";
import {
  PRIVATE_HOST_REVOKE_JOB,
  type PrivateHostRevokeData,
  privateHostRevokeJobId,
} from "../sandbox/private-hosts.js";

/**
 * Caller holds the device and authority locks, invalidates networks and publishes the
 * authority change in this transaction. Capture kill tags before revoking the commands.
 * Never rewrite prior stop rows or let a replacement inherit a shell permission.
 */
export async function revokeEnrollmentPermissions(
  db: KernelSchemaDb,
  outbox: Pick<OutboxService, "add">,
  orgId: string,
  deviceId: string,
) {
  const directories = await db
    .updateTable("conversation_device_directories")
    .set({ revoked_at: sql<Date>`clock_timestamp()` })
    .where("org_id", "=", orgId)
    .where("device_id", "=", deviceId)
    .where("revoked_at", "is", null)
    .returning(["id", "root_conversation_id", "path"])
    .execute();
  for (const directory of directories)
    await audit(db, {
      orgId,
      action: "device.directory_revoked",
      target: deviceId,
      detail: {
        directoryId: directory.id,
        rootConversationId: directory.root_conversation_id,
        reason: "enrollment_changed",
      },
    });
  const hosts = await db
    .selectFrom("device_private_hosts")
    .select(["id", "host", "kill_tags"])
    .where("org_id", "=", orgId)
    .where("device_id", "=", deviceId)
    .where("revoked_at", "is", null)
    .orderBy("id")
    .forUpdate()
    .execute();
  const hostTags = new Set<string>();
  const hostIds = hosts.map((host) => host.id);
  if (!hosts.length) return { directories, hostTags, hostIds };
  const commands = await db
    .selectFrom("sandbox_operation_intents")
    .select(["tag", "rules"])
    .where("org_id", "=", orgId)
    .where("device_id", "=", deviceId)
    .where("legacy", "=", false)
    .where("owner_acknowledged_uncertain", "=", false)
    .where("method", "in", ["exec", "background"])
    .where((eb) =>
      eb.or([
        eb("state", "in", ["admitted", "dispatching", "started-or-unknown", "background-running"]),
        eb.and([eb("state", "=", "revoked"), eb("revoke_acknowledged", "=", false)]),
      ]),
    )
    .orderBy("operation_id")
    .forUpdate()
    .execute();
  for (const row of hosts) {
    const tags = new Set(row.kill_tags ?? []);
    for (const command of commands) {
      const allowed = command.rules?.privateHosts;
      if (command.tag && (!Array.isArray(allowed) || allowed.includes(row.host)))
        tags.add(command.tag);
    }
    for (const tag of tags) hostTags.add(tag);
    await db
      .updateTable("device_private_hosts")
      .set({
        revoked_at: sql<Date>`clock_timestamp()`,
        kill_tags: [...tags].sort(),
        kill_acked_at: null,
      })
      .where("org_id", "=", orgId)
      .where("device_id", "=", deviceId)
      .where("id", "=", row.id)
      .where("revoked_at", "is", null)
      .returning("id")
      .executeTakeFirstOrThrow();
    await audit(db, {
      orgId,
      action: "device.private_host_revoked",
      target: deviceId,
      detail: {
        hostId: row.id,
        deviceId,
        host: row.host,
        reason: "enrollment_changed",
        killed: tags.size,
      },
    });
    await outbox.add({
      orgId,
      queue: "cap-kernel-maintenance",
      name: PRIVATE_HOST_REVOKE_JOB,
      jobId: privateHostRevokeJobId(row.id),
      data: { orgId, deviceId, hostId: row.id } satisfies PrivateHostRevokeData,
    });
  }
  return { directories, hostTags, hostIds };
}
