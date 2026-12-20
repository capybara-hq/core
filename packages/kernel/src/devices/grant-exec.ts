import type { OperationRules } from "@capybara-hq/plugin-sdk";
import { type Selectable, sql } from "kysely";
import type { KernelSchemaDb, SandboxOperationIntentsTable } from "../db/kernel-schema.js";
import { UNKNOWN_ENROLLMENT } from "./enrollment-debt.js";
import { bindWork, type Dependency } from "./grant-lifecycle.js";
import type { LiveDelegation } from "./live-delegation.js";
import { recordCloudCommand, recordStop, tagStopTarget } from "./stop-evidence.js";

type Intent = Selectable<SandboxOperationIntentsTable>;
export async function bindExec(
  db: KernelSchemaDb,
  row: Intent,
  rules: OperationRules,
  source: {
    authoritySource: "auto" | "once";
    grant: LiveDelegation | undefined;
    unattended: boolean;
    outside: boolean;
    directories: string[];
    hosts: string[];
  },
): Promise<void> {
  const {
    org_id: orgId,
    device_id: deviceId,
    account_id: accountId,
    conversation_id: conversationId,
    instance_id: instanceId,
    tag,
  } = row;
  if (!accountId || !conversationId || !instanceId || !tag)
    throw new Error("Missing device work identity");
  const extra: Dependency[] = [];
  const { grant, unattended, outside } = source;
  const hosts = new Set(source.hosts.filter((h) => rules.privateHosts.includes(h)));
  const directories = new Set(
    source.directories.filter(
      (d) => rules.writeRoots === "instance" || rules.writeRoots.includes(d),
    ),
  );
  // Bind each remembered host in the final rules even when the conversation originated
  // in an automation and the current run is attended.
  if (rules.privateHosts.length) {
    const remembered = await db
      .selectFrom("device_private_hosts")
      .select(["id", "host"])
      .where("org_id", "=", orgId)
      .where("device_id", "=", deviceId)
      .where("granted_by", "=", accountId)
      .where("revoked_at", "is", null)
      .where("host", "in", rules.privateHosts)
      .execute();
    for (const h of remembered) extra.push({ kind: "private-host", id: h.id, revision: 1 });
  }
  for (const host of grant?.scope.hosts ?? [])
    if (rules.privateHosts.includes(host)) hosts.add(host);
  const roots = await db
    .selectFrom("conversation_device_directories")
    .select(["id", "path"])
    .where("org_id", "=", orgId)
    .where("device_id", "=", deviceId)
    .where("root_conversation_id", "=", row.root_conversation_id)
    .where("revoked_at", "is", null)
    .execute();
  for (const d of roots)
    if (rules.writeRoots !== "instance" && rules.writeRoots.includes(d.path)) {
      extra.push({ kind: "directory", id: d.id, revision: 1 });
      if (unattended) directories.add(d.path);
    }
  if (rules.outsideSandbox) {
    const consent = await db
      .selectFrom("device_owner_consents")
      .select(["id", "revision"])
      .where("org_id", "=", orgId)
      .where("device_id", "=", deviceId)
      .where("account_id", "=", accountId)
      .where("machine_id", "=", row.instance_machine_id)
      .where("kind", "=", "outsideSandbox")
      .where("revoked_at", "is", null)
      .executeTakeFirstOrThrow();
    extra.push({ kind: "outside", ...consent });
  }
  // A baseline auto command still depends on the exact grant. A person decision may
  // independently use delegated hosts in the published rules, so bind those as well.
  if (source.authoritySource === "auto" && !grant)
    throw new Error("Missing automatic device grant");
  const delegated =
    source.authoritySource === "auto" || outside || hosts.size || directories.size
      ? grant
      : undefined;
  if (!delegated && !extra.length) return;
  await bindWork(
    db,
    { orgId, deviceId, accountId, conversationId, instanceId },
    { tag },
    { outside, hosts: [...hosts], directories: [...directories] },
    delegated,
    extra,
  );
}

export async function trackExec(
  db: KernelSchemaDb,
  row: Intent,
  status: "started-or-unknown" | "background-running" | "stopped" | "stopping",
) {
  if (!row.tag || !row.instance_id || row.legacy) return;
  if (status === "stopping") await recordCloudCommand(db, row);
  let q = db
    .updateTable("device_work_bindings")
    .set({
      status,
      updated_at: sql`clock_timestamp()`,
      ...(status === "stopped" && { stopped_at: sql<Date>`clock_timestamp()` }),
    })
    .where("org_id", "=", row.org_id)
    .where("device_id", "=", row.device_id)
    .where("instance_id", "=", row.instance_id)
    .where("tag", "=", row.tag)
    .where("status", "!=", "stopped");
  if (status !== "stopped") q = q.where("status", "!=", "stopping");
  const changed = await q
    .returning(["id", "org_id", "device_id", "machine_id", "epoch"])
    .executeTakeFirst();
  if (status === "stopping" && changed) await recordStop(db, tagStopTarget(changed, row));
  if (status === "stopped" && changed)
    await db
      .deleteFrom("device_work_dependencies")
      .where("org_id", "=", row.org_id)
      .where("binding_id", "=", changed.id)
      .execute();
  if (
    status === "stopped" &&
    !changed &&
    row.instance_machine_id &&
    row.instance_machine_id !== UNKNOWN_ENROLLMENT &&
    row.state === "revoked" &&
    row.revoke_acknowledged
  )
    await db
      .deleteFrom("device_enrollment_debts")
      .where("org_id", "=", row.org_id)
      .where("device_id", "=", row.device_id)
      .where("machine_id", "=", row.instance_machine_id)
      .where("instance_id", "=", row.instance_id)
      .where("tag", "=", row.tag)
      .execute();
  return changed;
}
