import {
  DeviceAccessError,
  type DeviceAccessScope,
  deviceServiceId,
  type SiteAccessAction,
  type SiteAccessAsk,
  type SiteGrantView,
  type ToolCallContext,
} from "@capybara-hq/plugin-sdk";
import { callScopeOf } from "../../tools/call-scope.js";
import { assertSiteAccessAction, siteAccessInstallActive } from "../site-access-request.js";
import type { SiteGrantScope } from "../site-grants.js";
import { assertCallOwner, assertSiteAccessCaller } from "./helpers.js";
import type { DeviceAccessCaller, DeviceAccessHost, ScopedDevice } from "./types.js";

/** Report the daemon's refusal in the currently executing, owner-bound tool scope. */
export function requestSiteAccess(
  caller: DeviceAccessCaller,
  call: ToolCallContext,
  ask: SiteAccessAsk,
): void {
  assertCallOwner(call);
  assertSiteAccessCaller(caller, ask?.service);
  assertSiteAccessAction(ask.action, ask.origin);
  if (typeof ask.detail !== "string" || ask.detail.length === 0 || ask.detail.length > 20_000) {
    throw new DeviceAccessError(
      "invalid_request",
      "Describe the site action within 20,000 characters.",
    );
  }
  const scope = callScopeOf(call);
  if (scope?.facts === undefined || scope.watch || scope.device === null) return;
  scope.siteAccess = {
    service: ask.service,
    serviceId: deviceServiceId(caller.extension, ask.service),
    extension: caller.extension,
    deviceId: scope.device,
    origin: ask.origin,
    action: ask.action,
    detail: ask.detail,
  };
}

export async function siteGrants(
  host: DeviceAccessHost,
  caller: DeviceAccessCaller,
  scope: DeviceAccessScope & { service: string },
): Promise<SiteGrantView[]> {
  const { d, key } = await siteGrantScope(host, caller, scope);
  if (
    (await host.unattendedTree(d)) ||
    !(await siteAccessInstallActive(host.db, caller.extension, caller.sha256 ?? null))
  )
    return [];
  return host.site.liveForRoot(key);
}

export async function revokeSiteGrant(
  host: DeviceAccessHost,
  caller: DeviceAccessCaller,
  scope: DeviceAccessScope & { service: string; origin: string; action: SiteAccessAction },
): Promise<void> {
  assertSiteAccessAction(scope.action, scope.origin);
  const { key } = await siteGrantScope(host, caller, scope);
  await host.site.revoke({ ...key, origin: scope.origin, action: scope.action }, scope.accountId);
}

async function siteGrantScope(
  host: DeviceAccessHost,
  caller: DeviceAccessCaller,
  scope: DeviceAccessScope & { service: string },
): Promise<{ d: ScopedDevice; key: SiteGrantScope }> {
  assertSiteAccessCaller(caller, scope.service);
  const d = await host.scopedDevice(caller, scope);
  return {
    d,
    key: {
      orgId: d.orgId,
      deviceId: d.deviceId,
      rootConversationId: d.rootConversationId,
      serviceId: deviceServiceId(caller.extension, scope.service),
    },
  };
}
