import { myRole, type OrgRole, roleAtLeast } from "./members";
import { routeWithin } from "./routes";
import type { Me } from "./session";

export const PLATFORM_CAPABILITY_SECTIONS = [
  { id: "models", href: "/admin/capabilities/models" },
  { id: "channels", href: "/admin/capabilities/channels" },
  { id: "webTools", href: "/admin/capabilities/web-tools" },
  { id: "devices", href: "/admin/capabilities/devices" },
  { id: "loginMethods", href: "/admin/capabilities/login-methods" },
  { id: "directory", href: "/admin/capabilities/directory" },
  { id: "filePreviews", href: "/admin/capabilities/file-previews" },
  { id: "context", href: "/admin/capabilities/context" },
  { id: "localAgents", href: "/admin/capabilities/local-agents" },
  { id: "triggerSources", href: "/admin/capabilities/trigger-sources" },
] as const;

export const PLATFORM_MARKETPLACE_TABS = [
  { id: "browse", href: "/admin/marketplace" },
  { id: "sources", href: "/admin/marketplace/sources" },
] as const;

export const ORG_CUSTOMIZE_RESOURCES = [
  { id: "marketplace", href: "/marketplace", min: "admin" },
  { id: "plugins", href: "/plugins", min: "member" },
  { id: "extensions", href: "/plugins/extensions", min: "member" },
  { id: "skills", href: "/skills", min: "member" },
  { id: "connectors", href: "/connectors", min: "member" },
] as const;

export const ORG_CAPABILITY_SECTIONS = [
  { id: "channels", href: "/channels", min: "member" },
  { id: "models", href: "/capabilities/models", min: "admin" },
  { id: "webTools", href: "/capabilities/web-tools", min: "admin" },
  { id: "filePreviews", href: "/capabilities/file-previews", min: "member" },
  { id: "context", href: "/capabilities/context", min: "admin" },
  { id: "triggerSources", href: "/capabilities/trigger-sources", min: "admin" },
] as const;

/** Use the most specific section when a resource sits under another resource's route. */
export function activeCapabilitySection<T extends { href: string }>(
  path: string,
  sections: readonly T[],
): T | undefined {
  return sections.reduce<T | undefined>((active, section) => {
    if (!routeWithin(path, section.href)) return active;
    return active === undefined || section.href.length > active.href.length ? section : active;
  }, undefined);
}

/** The prefetch gate for a view using useWorkspace with the same minimum role. */
export function canReadOrgSurface(
  me: Me | null,
  orgId: string | null,
  min: OrgRole,
): orgId is string {
  return me !== null && orgId !== null && me.currentOrgId === orgId && roleAtLeast(myRole(me), min);
}
