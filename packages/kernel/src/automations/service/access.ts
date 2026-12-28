import { CHANNEL_EXTENSION_POINT, type Channel } from "@capybara-hq/plugin-sdk";
import { liveDelegation } from "../../devices/live-delegation.js";
import { ApiError } from "../../errors.js";
import { can, type OrgRole } from "../../orgs/roles.js";
import { invalidateDeviceGrant } from "../device-grant.js";
import { automationForbidden, automationNotFound } from "../errors.js";
import type { Automation, AutomationMode } from "../types.js";
import type { AutomationsHost } from "./host.js";

/** The live role of a member of the org; not a member -> `automation.not_found`. */
export async function liveRole(
  host: AutomationsHost,
  orgId: string,
  accountId: string,
): Promise<OrgRole> {
  const m = await host.db
    .selectFrom("memberships")
    .innerJoin("orgs", "orgs.id", "memberships.org_id")
    .select("memberships.role")
    .where("memberships.org_id", "=", orgId)
    .where("memberships.account_id", "=", accountId)
    .where("orgs.deleted_at", "is", null)
    .executeTakeFirst();
  if (!m) throw automationNotFound();
  return m.role;
}

/** The actor's own task, row-locked; another's: `automation.forbidden` for an admin, else 404. */
export async function lockOwn(
  host: AutomationsHost,
  orgId: string,
  accountId: string,
  role: OrgRole,
  id: string,
): Promise<Automation> {
  const task = await host.store.lockTask(host.db, orgId, id);
  if (!task) throw automationNotFound();
  if (task.accountId !== accountId) {
    throw can(role, "automations.manage") ? automationForbidden() : automationNotFound();
  }
  return task;
}

/**
 * A task the actor may pause, resume or delete, row-locked under the org lock: their own (with
 * `creatorAction`), or any as an org admin (`automations.manage`); otherwise `automation.not_found`.
 */
export async function lockManaged(
  host: AutomationsHost,
  orgId: string,
  accountId: string,
  id: string,
  creatorAction: "org.read" | "automations.use",
): Promise<{ task: Automation; byAdmin: boolean }> {
  const { role } = await host.orgLock.lockAndAuthorize(orgId, accountId, "org.read");
  const task = await host.store.lockTask(host.db, orgId, id);
  if (!task) throw automationNotFound();
  if (task.accountId === accountId) {
    if (!can(role, creatorAction)) {
      throw new ApiError("forbidden", "Insufficient organization role");
    }
    return { task, byAdmin: false };
  }
  if (!can(role, "automations.manage")) throw automationNotFound();
  return { task, byAdmin: true };
}

/** The channel's declared features; undefined when its extension is not loaded here. */
export function channelFeatures(
  host: AutomationsHost,
  plugin: string,
): Channel["features"] | undefined {
  const entry = host.extensions
    .list("channel")
    .find((e) => e.plugin === plugin && e.capability === CHANNEL_EXTENSION_POINT);
  return (entry?.impl as Channel | undefined)?.features;
}

/** Invalidates the automation's device grant, if any, within the current transaction. */
export async function invalidateTaskDeviceGrant(
  host: AutomationsHost,
  orgId: string,
  taskId: string,
  actorAccountId: string,
): Promise<boolean> {
  return invalidateDeviceGrant(host.db, host.outbox, host.networks, orgId, taskId, actorAccountId);
}

/** Requires a live device delegation when the task's device needs owner confirmation. */
export async function requireDelegation(
  host: AutomationsHost,
  orgId: string,
  task: Automation,
): Promise<void> {
  const deviceId = await host.taskDeviceOf(orgId, task);
  if (
    deviceId &&
    (await host.devices.needsOwnerDecision(orgId, deviceId)) &&
    !(await liveDelegation(host.db, {
      orgId,
      accountId: task.accountId,
      deviceId,
      taskId: task.id,
    }))
  ) {
    throw new ApiError(
      "delegation_required",
      "Confirm device access for this automation before enabling it.",
      [{ deviceId }],
    );
  }
}

/**
 * The device a task's runs use, as far as the task tells: a `new` task's own device, a
 * `conversation` task's conversation's device (in the org); null when none is chosen, and for a
 * chat task: its IM conversation's device is not known until it runs.
 */
export async function taskDeviceOf(
  host: AutomationsHost,
  orgId: string,
  task: {
    mode: AutomationMode;
    deviceId: string | null;
    conversationId: string | null;
  },
): Promise<string | null> {
  if (task.mode === "new") return task.deviceId;
  if (task.mode !== "conversation" || task.conversationId === null) return null;
  const c = await host.db
    .selectFrom("conversations")
    .select("device_id")
    .where("id", "=", task.conversationId)
    .where("org_id", "=", orgId)
    .executeTakeFirst();
  return c?.device_id ?? null;
}
