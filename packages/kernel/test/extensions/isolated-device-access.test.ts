import type { DeviceAccessCtx, PluginExtensionSection } from "@capybara-hq/plugin-sdk";
import { expect, it } from "vitest";
import { assertIsolatedSection } from "../../src/extensions/isolated/admission.js";

it("requires trusted execution when an otherwise admissible section declares device access", () => {
  const section: PluginExtensionSection = {
    entry: "./dist/index.mjs",
    manifest: {
      name: "device-test",
      version: "1.0.0",
      sdk: "^0.1.0-rc.0",
      provides: [],
      requires: [],
      optional: [],
      permissions: {},
      config: { deployment: [] },
    },
  };
  expect(() => assertIsolatedSection(section)).not.toThrow();
  section.manifest.permissions = { deviceAccess: { services: ["browser"] } };
  expect(() => assertIsolatedSection(section)).toThrow(
    /^This extension declares a capability that requires trusted execution$/,
  );
});

it("accounts for every SDK method, wrapper check, backend scope and SDK completion", async () => {
  const { deviceAccessInventory } = await import(
    "../../src/extensions/isolated/codecs/device-access.js"
  );
  expect(deviceAccessInventory).toStrictEqual({
    ensureService: ["named-service", "owner-tool", "promise", "reviewed-files"],
    request: ["named-service", "owner-tool", "promise", "bytes"],
    ensureHostService: ["named-host", "tool-or-person", "promise", "reviewed-files"],
    hostRequest: ["named-host", "tool-or-person", "promise", "bytes"],
    stopHostService: ["withdrawal", "tool-or-person-declared-host", "promise", "stop"],
    onServiceEvent: ["named-host-at-dispatch", "setup", "void", "disposable-callback"],
    personalDevices: ["any-service", "org-account", "promise", "read"],
    reportBlockedHosts: ["any-service", "tool", "void", "observation"],
    streamTicket: ["any-service", "viewer", "promise", "single-use-ticket"],
    addNetworkHosts: ["any-service", "owner", "promise", "refused"],
    answerHandoff: ["any-service", "owner-pending-handoff", "promise", "answer"],
    grantLoopbackPort: ["loopback", "attended-owner-panel-service-port", "promise", "grant"],
    loopbackPorts: ["loopback", "owner-service", "promise", "read"],
    revokeLoopbackPort: ["withdrawal", "owner-loopback-service-port", "promise", "revoke"],
    requestSiteAccess: ["site", "owner-tool", "promise", "handoff"],
    siteGrants: ["site", "owner-service", "promise", "read"],
    revokeSiteGrant: ["withdrawal", "owner-site-service-origin-action", "promise", "revoke"],
  } satisfies Record<keyof DeviceAccessCtx, string[]>);
});
