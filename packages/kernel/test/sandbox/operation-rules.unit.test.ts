import {
  OPERATION_RULES_MAX_PRIVATE_HOSTS,
  OPERATION_RULES_MAX_WRITE_ROOTS,
  type SandboxPermissionSupport,
} from "@capybara-hq/plugin-sdk";
import { describe, expect, it } from "vitest";
import {
  effectiveDeviceSandbox,
  ownerDeviceSandbox,
  providerLayerOf,
} from "../../src/sandbox/device-sandbox.js";
import { intersectPermissionScope } from "../../src/sandbox/operation-authority.js";
import {
  type OwnerWriteFacts,
  ownerOperationRules,
  ownerPrivateHosts,
  ownerRootRefusal,
  ownerWriteRoots,
} from "../../src/sandbox/operation-rules.js";
import { browserDestination } from "../../src/sandbox/private-destination.js";
import { PRIVATE_HOSTS_FULL_TEXT, WRITE_ROOTS_FULL_TEXT } from "../../src/sandbox/rule-caps.js";

/**
 * The one rule function of a device with an owner (device model simplification design, §5.2 and
 * §6.2): what an operation writes and reaches, built from the conversation and the device alone.
 */

const HOME = "/Users/me";
const WORKSPACE = "/Users/me/.capybara/workspace/device-1";
const NOW = new Date("2026-12-11T12:00:00Z");

const free = (over: Partial<OwnerWriteFacts> = {}): OwnerWriteFacts => ({
  deviceId: "device-1",
  place: { workingRoot: WORKSPACE, projectRoot: null, workspace: WORKSPACE, home: HOME },
  directories: [],
  now: NOW,
  ...over,
});

const project = (path: string, over: Partial<OwnerWriteFacts> = {}): OwnerWriteFacts => ({
  deviceId: "device-1",
  place: { workingRoot: path, projectRoot: path, workspace: WORKSPACE, home: HOME },
  directories: [],
  now: NOW,
  ...over,
});

const support: SandboxPermissionSupport = {
  version: 2,
  boundary: "operation",
  restricted: { filesystem: true, network: true, native: true, concurrentScopes: true },
  network: { openPublic: true, allowlist: true, perOperationHosts: true },
  outsideSandbox: true,
  background: true,
};

describe("owner operation rules", () => {
  it.each([
    "/tmp",
    "/Users/me/.capybara/workspace/device-2",
    `${WORKSPACE}/`,
    `${WORKSPACE}/child`,
    WORKSPACE.replace("/me/", "/other/"),
    WORKSPACE.slice(1),
    WORKSPACE.replace("/me/", "/me/./"),
    WORKSPACE.replace("/me/", "/me//"),
    WORKSPACE.replace("/me/", "/me/../"),
  ])("never admits an invalid workspace %s", (workspace) => {
    const place = { ...free().place, workingRoot: workspace, workspace };
    expect(ownerWriteRoots(free({ place }))).toEqual([]);
  });

  it("free mode writes only the reported workspace, not the home", () => {
    expect(ownerWriteRoots(free())).toEqual([WORKSPACE]);
    expect(ownerOperationRules({ ...free(), remembered: [], runGrants: [] })).toEqual({
      writeRoots: [WORKSPACE],
      privateHosts: [],
      publicNetwork: "open",
    });
    // no home reported yet: the workspace only, never a guessed root
    expect(
      ownerWriteRoots(
        free({
          place: { workingRoot: WORKSPACE, projectRoot: null, workspace: WORKSPACE, home: null },
        }),
      ),
    ).toEqual([WORKSPACE]);
  });

  it("sends remembered and granted private hosts only with a positive provider declaration", () => {
    const facts = { ...free(), remembered: ["db.corp"], runGrants: ["10.0.0.2"] };
    expect(ownerOperationRules(facts).privateHosts).toEqual([]);
    for (const privateHosts of [false, true]) {
      const declarations = {
        owner: true,
        privateHosts,
        egressAllowlist: false,
        hostServices: false,
        outsideSandbox: false,
      };
      expect(
        ownerOperationRules({ ...facts, place: { ...facts.place, declarations } }).privateHosts,
      ).toEqual(privateHosts ? ["10.0.0.2", "db.corp"] : []);
    }
  });

  it("project mode writes project plus workspace", () => {
    expect(ownerWriteRoots(project("/Users/me/code/app"))).toEqual([
      WORKSPACE,
      "/Users/me/code/app",
    ]);
    // a bound project that cannot be used works in the workspace: never the home
    const unusable = project("/Users/me/code/app", {
      place: { workingRoot: WORKSPACE, projectRoot: null, workspace: WORKSPACE, home: HOME },
    });
    expect(ownerWriteRoots(unusable)).toEqual([WORKSPACE]);
  });

  it("approved directories are added until expiry", () => {
    const directories = [
      { path: "/Users/me/code/lib", expiresAt: new Date(NOW.getTime() + 60_000) },
      { path: "/Users/me/code/old", expiresAt: new Date(NOW.getTime() - 1) },
      { path: "/Users/me/code/edge", expiresAt: NOW },
      // a malformed row never reaches the rules (the device would refuse the whole operation)
      { path: "/Users/me/code/../etc", expiresAt: new Date(NOW.getTime() + 60_000) },
    ];
    expect(ownerWriteRoots(project("/Users/me/code/app", { directories }))).toEqual([
      WORKSPACE,
      "/Users/me/code/app",
      "/Users/me/code/lib",
    ]);
    expect(
      ownerWriteRoots(project("/Users/me/code/app", { directories, now: new Date(8.64e15) })),
    ).toEqual([WORKSPACE, "/Users/me/code/app"]);
  });

  it("org outsideSandbox off does not change an owner device's rules", () => {
    const platform = {
      settings: {
        outsideSandbox: "allowed" as const,
        network: { default: "open" as const, ceiling: "open" as const },
      },
      allowHosts: [],
      orgHosts: "extend" as const,
      egress: "allowlist" as const,
    };
    const device = { networkMode: null, networkHosts: [] };
    // a device without an owner follows the org: running outside the sandbox is off
    const ownerless = effectiveDeviceSandbox(
      platform,
      { outsideSandbox: "off", projectReach: "workspace", deviceNetwork: { ceiling: "allowlist" } },
      device,
      providerLayerOf(support),
    );
    expect(ownerless).toMatchObject({ outsideSandbox: false, networkMode: "allowlist" });
    // a device with an owner reads no platform, org or device layer at all
    const box = ownerDeviceSandbox(support);
    expect(box).toMatchObject({
      outsideSandbox: true,
      networkMode: "open",
      perCallHosts: false,
      layer: { network: null, outsideSandbox: null },
    });
    expect(box).not.toHaveProperty("projectReach");
    const writeRoots = ownerWriteRoots(free());
    const scope = intersectPermissionScope({
      operationId: "op-1",
      admitBeforeMs: NOW.getTime() + 30_000,
      deviceId: "device-1",
      rootConversationId: "root-1",
      profileRevision: 1,
      ceilingRevision: "rev",
      profile: "approve-for-me",
      actor: { accountId: "a", conversationId: "root-1" },
      tag: "op-1",
      workingRoot: WORKSPACE,
      projectRoot: null,
      writeRoots,
      allowedHosts: [],
      network: "open-public",
      boundary: box.boundary,
      outsideSandboxCeiling: box.outsideSandbox,
      declarations: { outsideSandbox: true, privateHosts: true },
      owner: true,
      privateHosts: ownerPrivateHosts(["db.corp:5432"], []),
    });
    expect(scope.rules).toEqual({
      writeRoots: [WORKSPACE],
      privateHosts: ["db.corp:5432"],
      publicNetwork: "open",
    });
    expect(scope).not.toHaveProperty("filesystem");
    // an approved escalation of one call runs it outside the sandbox, the rules otherwise kept
    const escalated = intersectPermissionScope({
      operationId: "op-2",
      admitBeforeMs: NOW.getTime() + 30_000,
      deviceId: "device-1",
      rootConversationId: "root-1",
      profileRevision: 1,
      ceilingRevision: "rev",
      profile: "approve-for-me",
      actor: { accountId: "a", conversationId: "root-1" },
      tag: "op-2",
      workingRoot: WORKSPACE,
      projectRoot: null,
      writeRoots,
      allowedHosts: [],
      network: "open-public",
      boundary: box.boundary,
      outsideSandboxCeiling: box.outsideSandbox,
      declarations: { outsideSandbox: true, privateHosts: true },
      owner: true,
      privateHosts: [],
      escalated: true,
    });
    expect(escalated.rules).toMatchObject({
      outsideSandbox: true,
      writeRoots: [WORKSPACE],
    });
  });

  it("a per-call grant past what one operation's rules carry is a clear refusal, never a parse failure", () => {
    const facts = {
      operationId: "op-3",
      admitBeforeMs: NOW.getTime() + 30_000,
      deviceId: "device-1",
      rootConversationId: "root-1",
      profileRevision: 1,
      ceilingRevision: "rev",
      profile: "approve-for-me" as const,
      actor: { accountId: "a", conversationId: "root-1" },
      tag: "op-3",
      workingRoot: WORKSPACE,
      projectRoot: null,
      allowedHosts: [],
      network: "open-public" as const,
      boundary: "operation" as const,
      outsideSandboxCeiling: true,
      declarations: { outsideSandbox: true, privateHosts: true },
      owner: true as const,
    };
    const unsupported = {
      ...facts,
      declarations: { privateHosts: false, outsideSandbox: false },
      writeRoots: [WORKSPACE],
    };
    expect(
      intersectPermissionScope({ ...unsupported, privateHosts: ["10.0.0.1:5432"] }).rules
        .privateHosts,
    ).toEqual([]);
    expect(() => intersectPermissionScope({ ...unsupported, escalated: true })).toThrow(
      /outside-sandbox ceiling/,
    );
    const roots = Array.from(
      { length: OPERATION_RULES_MAX_WRITE_ROOTS + 1 },
      (_, i) => `${HOME}/d${i}`,
    );
    expect(() =>
      intersectPermissionScope({ ...facts, writeRoots: roots, privateHosts: [] }),
    ).toThrow(expect.objectContaining({ code: "forbidden", message: WRITE_ROOTS_FULL_TEXT }));
    const hosts = Array.from(
      { length: OPERATION_RULES_MAX_PRIVATE_HOSTS + 1 },
      (_, i) => `10.2.${Math.floor(i / 200)}.${(i % 200) + 1}`,
    );
    expect(() =>
      intersectPermissionScope({ ...facts, writeRoots: [WORKSPACE], privateHosts: hosts }),
    ).toThrow(expect.objectContaining({ code: "forbidden", message: PRIVATE_HOSTS_FULL_TEXT }));
    expect(PRIVATE_HOSTS_FULL_TEXT).toContain("revoke some on the device page");
    // at the caps exactly the rules are built
    expect(
      intersectPermissionScope({
        ...facts,
        writeRoots: roots.slice(1),
        privateHosts: hosts.slice(1),
      }).rules?.writeRoots,
    ).toHaveLength(OPERATION_RULES_MAX_WRITE_ROOTS);
  });

  it("never names a root the machine refuses: a project at /etc", () => {
    expect(ownerRootRefusal("/etc", HOME, WORKSPACE)).toBe("system");
    // the project is dropped (admission and the context then refuse its working root); the
    // workspace, the connection's own directory, stays
    expect(ownerWriteRoots(project("/etc"))).toEqual([WORKSPACE]);
    // an approved directory the machine refuses is dropped too
    const directories = [
      { path: `${HOME}/.ssh`, expiresAt: new Date(NOW.getTime() + 60_000) },
      { path: "/opt/homebrew", expiresAt: new Date(NOW.getTime() + 60_000) },
      { path: `${HOME}/code/lib`, expiresAt: new Date(NOW.getTime() + 60_000) },
    ];
    expect(ownerWriteRoots(free({ directories }))).toEqual([WORKSPACE, `${HOME}/code/lib`]);
  });

  it("never names a root the machine refuses: a free-mode home of /", () => {
    const rootHome = free({
      place: { workingRoot: "/work", projectRoot: null, workspace: "/work", home: "/" },
    });
    expect(ownerRootRefusal("/", "/", null)).toBe("root");
    expect(ownerWriteRoots(rootHome)).toEqual([]);
  });

  it("private hosts: remembered plus run grants, single private hosts only", () => {
    expect(
      ownerPrivateHosts(
        ["DB.corp:5432", "10.0.0.7"],
        ["*.example.com", "db.corp:5432", "169.254.169.254", "build.local"],
      ),
    ).toEqual(["10.0.0.7", "build.local", "db.corp:5432"]);
  });

  it("capybara-device's own tree is refused outside the reported workspace", () => {
    // the SDK refuses the tree outside the own free root the kernel passes (ownerRefusalOpts)
    expect(ownerRootRefusal(WORKSPACE, HOME, WORKSPACE)).toBeNull();
    expect(ownerRootRefusal(`${WORKSPACE}/notes`, HOME, WORKSPACE)).toBeNull();
    for (const path of [
      `${HOME}/.capybara`,
      `${HOME}/.capybara/device`,
      `${HOME}/.capybara/devices/device-1/state`,
      `${HOME}/.capybara/workspace`,
      `${HOME}/.capybara/workspace/device-2`,
      `${HOME}/.capybara/workspace/device-2/src`,
      `${HOME}/.Capybara/Workspace/Device-2`,
    ])
      expect(ownerRootRefusal(path, HOME, WORKSPACE), path).toBe("denied");
    // without a reported workspace the whole tree is refused
    expect(ownerRootRefusal(WORKSPACE, HOME, null)).toBe("denied");
    // an approved directory there is dropped from the rules
    const directories = [
      { path: `${HOME}/.capybara/workspace/device-2`, expiresAt: new Date(NOW.getTime() + 60_000) },
    ];
    expect(ownerWriteRoots(free({ directories }))).toEqual([WORKSPACE]);
  });

  it("with no known home only the workspace is named: no project or approved root unchecked", () => {
    const place = {
      workingRoot: "/srv/app",
      projectRoot: "/srv/app",
      workspace: WORKSPACE,
      home: null,
    };
    const directories = [{ path: "/srv/lib", expiresAt: new Date(NOW.getTime() + 60_000) }];
    expect(ownerWriteRoots(project("/srv/app", { place, directories }))).toEqual([WORKSPACE]);
  });

  it("passes an own free root only for one connection's directory under ~/.capybara/workspace", () => {
    // a reported workspace anywhere else never opens the tree (fail closed)
    expect(ownerRootRefusal(`${HOME}/.capybara/device`, HOME, `${HOME}/.capybara`)).toBe("denied");
    expect(ownerRootRefusal(`${HOME}/.capybara/x`, HOME, `${HOME}/.capybara/workspace`)).toBe(
      "denied",
    );
    expect(
      ownerRootRefusal(`${HOME}/.capybara/workspace/a/b`, HOME, `${HOME}/.capybara/workspace/a/b`),
    ).toBe("denied");
  });
});

it("keeps a Browser refusal's exact private destination and rejects forged address classes", () => {
  for (const [host, port, expected] of [
    ["DB.Example.", 5432, "db.example:5432"],
    ["10.2.3.4", 8443, "10.2.3.4:8443"],
    ["fd00::1", 80, "[fd00::1]:80"],
    ["127.0.0.1", 443, null],
    ["localhost", 443, null],
    ["a.localhost", 443, null],
    ["::1", 443, null],
    ["fe80::1", 443, null],
    ["169.254.169.254", 443, null],
    ["metadata.google.internal", 443, null],
    ["10.1.2.3:8443", 443, null],
    ["10.1.2.3", 0, null],
    ["0x7f000001", 443, null],
    ["2130706433", 443, null],
    ["8.8.8.8", 443, null],
  ] as const) {
    const result = browserDestination({ layer: "address", class: "private", host, port });
    expect(result?.destination ?? null, host).toBe(expected);
  }
  expect(
    browserDestination({ layer: "address", host: "internal.test", port: 4443 })?.destination,
  ).toBe("internal.test:4443");
  expect(
    browserDestination({ layer: "address", class: "metadata", host: "internal.test", port: 443 }),
  ).toBeUndefined();
  expect(
    browserDestination({ layer: "address", class: "private", host: "internal.test" }),
  ).toBeUndefined();
});
