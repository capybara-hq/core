import { randomBytes, timingSafeEqual } from "node:crypto";
import {
  DeviceAccessError,
  type DeviceAccessScope,
  deviceServiceId,
} from "@capybara-hq/plugin-sdk";
import { DEVICE_ACCESS_NOT_OWNER_TEXT } from "../../extensions/isolated/codecs/device-access.js";
import { narrowerProjectReach } from "../../sandbox/device-sandbox.js";
import { BROWSER_SERVICE } from "../../sandbox/service-networks.js";
import { proofDigest, viewerBinding } from "../../ui/viewer-binding.js";
import { assertDeclared } from "./helpers.js";
import {
  DEVICE_STREAM_TICKET_PREFIX,
  DEVICE_STREAM_TICKET_TTL_SECONDS,
  type DeviceAccessCaller,
  type DeviceAccessHost,
  type DeviceStreamTicket,
} from "./types.js";

/** A single-use viewer ticket for the service (the person's panel opens `url`). */
export async function streamTicket(
  host: DeviceAccessHost,
  caller: DeviceAccessCaller,
  scope: DeviceAccessScope & { service: string },
): Promise<{ url: string; expiresAt: string }> {
  const { url, expiresAt } = await host.mintTicket(scope, scope.service, caller);
  return { url, expiresAt };
}

/**
 * Mints a viewer ticket: `capk:device-stream-ticket:<id>` for
 * {@link DEVICE_STREAM_TICKET_TTL_SECONDS} seconds, taken once ({@link takeTicket}). Refused
 * unless the account owns the conversation and its personal device, and the device's provider
 * can open streams.
 */
export async function mintTicket(
  host: DeviceAccessHost,
  scope: DeviceAccessScope,
  service: string,
  caller: DeviceAccessCaller,
): Promise<{ id: string; url: string; expiresAt: string }> {
  assertDeclared(caller, service);
  const d = await host.scopedDevice(caller, scope);
  if (!host.providers.forDevice(d.provider)?.impl.openStream)
    throw new DeviceAccessError(
      "capability_missing",
      "This device's provider cannot open streams to device services; choose a device on a provider that supports them.",
    );
  const id = randomBytes(24).toString("base64url");
  const projectReach = await host.services.projectReachCeiling(d.orgId, d.deviceId);
  const bound = await viewerBinding(host.redis, scope, caller.extension, caller.viewer);
  if (!bound || !(await host.liveViewer(bound.sessionId, scope.accountId)))
    throw new DeviceAccessError("not_owner", DEVICE_ACCESS_NOT_OWNER_TEXT);
  const now = Date.now();
  const expiresAt = Math.min(now + DEVICE_STREAM_TICKET_TTL_SECONDS * 1000, bound.proofExp * 1000);
  if (expiresAt <= now) throw new DeviceAccessError("not_owner", DEVICE_ACCESS_NOT_OWNER_TEXT);
  const route =
    deviceServiceId(caller.extension, service) === BROWSER_SERVICE && d.provider === "device-local"
      ? await host.services.checkBrowserViewer({
          orgId: d.orgId,
          deviceId: d.deviceId,
          accountId: scope.accountId,
          conversationId: d.conversationId,
        })
      : undefined;
  const record: DeviceStreamTicket = {
    ...(route && { browserScopeId: route.scopeId }),
    ...bound,
    orgId: d.orgId,
    accountId: scope.accountId,
    conversationId: d.conversationId,
    rootConversationId: d.rootConversationId,
    deviceId: d.deviceId,
    providerName: d.provider,
    ...(projectReach !== "machine" && { projectReach }),
    service,
    extension: caller.extension,
  };
  await host.redis.set(
    `${DEVICE_STREAM_TICKET_PREFIX}${id}`,
    JSON.stringify(record),
    "PXAT",
    expiresAt,
  );
  const base = (host.config.get().http.publicUrl ?? "").replace(/\/+$/, "");
  return {
    id,
    url: `${base}/device/stream?ticket=${id}`,
    expiresAt: new Date(expiresAt).toISOString(),
  };
}

/** Compare the signature pinned by the issuing kernel before consuming. A bad proof burns no ticket. */
export async function takeTicket(
  host: DeviceAccessHost,
  id: string,
  proof: string,
): Promise<DeviceStreamTicket | null> {
  if (!/^[A-Za-z0-9_-]{43}$/.test(proof)) return null;
  const key = DEVICE_STREAM_TICKET_PREFIX + id;
  const raw = await host.redis.get(key);
  if (!raw) return null;
  const r = JSON.parse(raw) as DeviceStreamTicket;
  if (
    !Number.isSafeInteger(r?.proofExp) ||
    r.proofExp * 1000 <= Date.now() ||
    typeof r.proofHash !== "string" ||
    !/^[a-f0-9]{64}$/.test(r.proofHash) ||
    !timingSafeEqual(Buffer.from(proofDigest(proof)), Buffer.from(r.proofHash)) ||
    !(await host.liveViewer(r.sessionId, r.accountId))
  )
    return null;
  // Concurrent upgrades may have checked the same record. Only one can remove that exact value.
  const taken = await host.redis.eval(
    "if redis.call('GET',KEYS[1]) == ARGV[1] then return redis.call('DEL',KEYS[1]) end return 0",
    1,
    key,
    raw,
  );
  return taken === 1 ? r : null;
}

/**
 * Whether a taken viewer ticket's record still stands when its viewer opens (the checks of
 * {@link mintTicket} again, binding nothing): the conversation live and owned by the record's
 * account, its current tree root the record's root, its device still the record's device on the
 * record's provider and the account's own, the record's extension still enabled in the org and its
 * approved manifest as loaded now (not the record's copy) still declaring the service in
 * `permissions.deviceAccess.services`. False when any of that no longer holds; other failures
 * (the database) are thrown.
 */
export async function ticketStands(
  host: DeviceAccessHost,
  t: DeviceStreamTicket,
): Promise<boolean> {
  return (await host.ticketCheck(t)) === "stands";
}

/**
 * {@link ticketStands} with the reason when it does not: `provider_off` when the device's
 * provider is no longer usable in the org (switched off, or no provider), `revoked` for
 * everything else (the conversation, its owner or device, the extension or its declared
 * services). An open viewer re-checks with it while it lives. Other failures are thrown.
 */
export async function ticketCheck(
  host: DeviceAccessHost,
  t: DeviceStreamTicket,
  activity = false,
): Promise<"stands" | "revoked" | "provider_off"> {
  if (!(await host.liveViewer(t.sessionId, t.accountId))) return "revoked";
  const declared =
    host.registry.current(t.extension)?.permissions.permissions.deviceAccess?.services ?? [];
  if (!declared.includes(t.service)) return "revoked";
  try {
    const d = await host.scopedDevice(
      { extension: t.extension, services: [t.service], loopbackPorts: false },
      { orgId: t.orgId, accountId: t.accountId, conversationId: t.conversationId },
    );
    if (
      d.orgId !== t.orgId ||
      d.rootConversationId !== t.rootConversationId ||
      d.deviceId !== t.deviceId ||
      d.provider !== t.providerName
    )
      return "revoked";
    const currentReach = await host.services.projectReachCeiling(d.orgId, d.deviceId);
    const ticketReach = t.projectReach ?? "machine";
    if (narrowerProjectReach(currentReach, ticketReach) !== ticketReach) return "revoked";
    if (
      deviceServiceId(t.extension, t.service) === BROWSER_SERVICE &&
      d.provider === "device-local"
    ) {
      const route = await host.services.checkBrowserViewer(t, t.browserScopeId, activity);
      if (route?.scopeId !== t.browserScopeId) return "revoked";
    }
    return "stands";
  } catch (e) {
    if (e instanceof DeviceAccessError)
      return e.code === "provider_unavailable" ? "provider_off" : "revoked";
    throw e;
  }
}
