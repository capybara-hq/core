import type { DeviceAccessCtx } from "@capybara-hq/plugin-sdk";

type Inventory = {
  [Method in keyof DeviceAccessCtx]: readonly [
    wrapper:
      | "named-service"
      | "named-host"
      | "named-host-at-dispatch"
      | "any-service"
      | "loopback"
      | "site"
      | "withdrawal",
    scope: string,
    completion: ReturnType<DeviceAccessCtx[Method]> extends Promise<unknown>
      ? "promise"
      : ReturnType<DeviceAccessCtx[Method]> extends void
        ? "void"
        : never,
    operation: string,
  ];
};

// Descriptive only. Every method needs the declared group and its backend checks.
// Withdrawal remains possible after the live permission is lost.
export const deviceAccessInventory = {
  ensureService: ["named-service", "owner-tool", "promise", "reviewed-files"],
  request: ["named-service", "owner-tool", "promise", "bytes"],
  reportBlockedHosts: ["any-service", "tool", "void", "observation"],
  streamTicket: ["any-service", "viewer", "promise", "single-use-ticket"],
  addNetworkHosts: ["any-service", "owner", "promise", "refused"],
  answerHandoff: ["any-service", "owner-pending-handoff", "promise", "answer"],
  grantLoopbackPort: ["loopback", "attended-owner-panel-service-port", "promise", "grant"],
  revokeLoopbackPort: ["withdrawal", "owner-loopback-service-port", "promise", "revoke"],
  loopbackPorts: ["loopback", "owner-service", "promise", "read"],
  requestSiteAccess: ["site", "owner-tool", "promise", "handoff"],
  siteGrants: ["site", "owner-service", "promise", "read"],
  revokeSiteGrant: ["withdrawal", "owner-site-service-origin-action", "promise", "revoke"],
  ensureHostService: ["named-host", "tool-or-person", "promise", "reviewed-files"],
  hostRequest: ["named-host", "tool-or-person", "promise", "bytes"],
  stopHostService: ["withdrawal", "tool-or-person-declared-host", "promise", "stop"],
  personalDevices: ["any-service", "org-account", "promise", "read"],
  onServiceEvent: ["named-host-at-dispatch", "setup", "void", "disposable-callback"],
} as const satisfies Inventory;
