import {
  DeviceAccessError,
  type DeviceAccessScope,
  type LoopbackGrantView,
} from "@capybara-hq/plugin-sdk";
import { ApiError } from "../../errors.js";
import { currentExecutionClaim } from "../../runtime/run-execution.js";
import { ancestryOf } from "../../runtime/subagents/child.js";
import type { LoopbackGrantRow } from "../../sandbox/loopback-grants.js";
import { LOOPBACK_UNATTENDED_WHY } from "../../sandbox/review/review.service.js";
import { viewOf } from "./helpers.js";
import type { DeviceAccessCaller, DeviceAccessHost } from "./types.js";

/**
 * Grants the scope conversation's root a local port of its device for one service (the owner's
 * click in the panel, source `owner-panel`): owner only, refused with `loopback_unavailable`
 * when the device's outside-sandbox ceilings or its provider do not allow it now
 * (`loopbackRefusal`). The record is written in its own transaction
 * (`LoopbackGrants.grantIn`, which owes the refresh); the running service then gets the live set
 * at once, best effort (the owed refresh job is the backstop).
 */
export async function grantLoopbackPort(
  host: DeviceAccessHost,
  caller: DeviceAccessCaller,
  scope: DeviceAccessScope & { service: string; port: number },
): Promise<LoopbackGrantView> {
  const { d, key } = await host.loopbackKey(caller, scope, scope.port);
  const unavailable = (why: string) =>
    new DeviceAccessError(
      "loopback_unavailable",
      `Port ${scope.port} on the device cannot be opened to the device service ${scope.service}: ${why}.`,
    );
  // a panel click never happens inside a run's execution: a tool step granting itself a port
  // as the owner's panel is refused (its refusal reported with reportBlockedHosts asks instead)
  if (currentExecutionClaim() !== undefined)
    throw unavailable(
      "a tool call cannot grant a local port as the owner's panel; report the refused port with ctx.deviceAccess.reportBlockedHosts so the conversation's permission profile decides",
    );
  // the kernel's own record of the tree's origin: an automation's conversation, or a run of an
  // automation active in it now, has no one to grant a port (the ask's unattended refusal)
  if (await host.unattendedTree(d)) throw unavailable(LOOPBACK_UNATTENDED_WHY);
  // the ceilings previewCall gives an attended call, read before the grant's transaction
  // (`LoopbackGrants.refusalNow`: a ceiling switched off meanwhile is revoked by the refresh)
  const why = await host.loopback.refusalNow(d.orgId, d.deviceId);
  if (why !== null) throw unavailable(why);
  let row: LoopbackGrantRow;
  try {
    row = await host.grantInTx(key, scope.accountId);
  } catch (e) {
    // the conversation was deleted meanwhile
    if (e instanceof ApiError && e.code === "conversation.not_found")
      throw new DeviceAccessError("no_device", "The conversation does not exist.", { cause: e });
    throw e;
  }
  await host.refreshLoopback(d, key.serviceId, caller, scope);
  // the agent's pending ask for the same port is the owner's decision now: its call runs again
  try {
    const { failed } = await host.approvals.settleLoopbackAsks(d.orgId, scope.accountId, key);
    for (const f of failed)
      host.log.warn("a pending loopback ask not settled after a panel grant", {
        deviceId: d.deviceId,
        serviceId: key.serviceId,
        approvalId: f.approvalId,
        err: f.err,
      });
  } catch (err) {
    host.log.warn("pending loopback asks not settled after a panel grant", {
      deviceId: d.deviceId,
      serviceId: key.serviceId,
      err,
    });
  }
  return viewOf(row);
}

/**
 * Revokes the scope conversation root's grant of the port to the service (owner only); nothing
 * to revoke succeeds. The running service then gets the live set at once, best effort (the
 * owed refresh job is the backstop).
 */
export async function revokeLoopbackPort(
  host: DeviceAccessHost,
  caller: DeviceAccessCaller,
  scope: DeviceAccessScope & { service: string; port: number },
): Promise<void> {
  const { d, key } = await host.loopbackKey(caller, scope, scope.port);
  if (await host.loopback.revoke(key, scope.accountId))
    await host.refreshLoopback(d, key.serviceId, caller, scope);
}

/**
 * The live grants of the service held by the scope conversation's root (owner only), by port.
 * None while the tree is unattended (`unattendedTree`): a grant the person made is never an
 * unattended run's, so the browser's per-tab check refuses that tab (the grants stay live).
 */
export async function loopbackPorts(
  host: DeviceAccessHost,
  caller: DeviceAccessCaller,
  scope: DeviceAccessScope & { service: string },
): Promise<LoopbackGrantView[]> {
  const { d, key } = await host.loopbackKey(caller, scope, null);
  if (await host.unattendedTree(d)) return [];
  const rows = await host.loopback.liveForRoot(
    d.orgId,
    d.deviceId,
    key.serviceId,
    d.rootConversationId,
  );
  return rows.map(viewOf);
}

/**
 * The keys a listing's change history reads (5.1e PR 3a): the conversation chain from the scope
 * up to the root, and the bound device's provider (null when the device is gone or has none).
 */
export async function listingHistoryScope(
  host: DeviceAccessHost,
  binding: {
    orgId: string;
    conversationId: string;
    deviceId: string;
  },
): Promise<{ chain: string[]; provider: string | null }> {
  const chain = await ancestryOf(host.db, binding.conversationId);
  const device = await host.db
    .selectFrom("devices")
    .select("provider")
    .where("id", "=", binding.deviceId)
    .where("org_id", "=", binding.orgId)
    .executeTakeFirst();
  return { chain, provider: device?.provider ?? null };
}
