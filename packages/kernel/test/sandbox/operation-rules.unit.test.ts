import {
  OPERATION_RULES_MAX_PRIVATE_HOSTS,
  OPERATION_RULES_MAX_WRITE_ROOTS,
} from "@capybara-hq/plugin-sdk";
import { describe, expect, it } from "vitest";
import {
  effectiveDeviceSandbox,
  ownerDeviceSandbox,
  providerLayerOf,
} from "../../src/sandbox/device-sandbox.js";
import { operationRulesFor } from "../../src/sandbox/operation-authority.js";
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

const free = (over: Partial<OwnerWriteFacts> = {}): OwnerWriteFacts => ({
  deviceId: "device-1",
  place: { workingRoot: WORKSPACE, projectRoot: null, workspace: WORKSPACE, home: HOME },
  directories: [],
  ...over,
});

const project = (path: string, over: Partial<OwnerWriteFacts> = {}): OwnerWriteFacts => ({
  deviceId: "device-1",
  place: { workingRoot: path, projectRoot: path, workspace: WORKSPACE, home: HOME },
  directories: [],
  ...over,
});

const network = { kind: "open-public" as const, hosts: [] };
const owner = {
  owner: true,
  outsideSandbox: true,
  privateHosts: true,
  hostServices: false,
  egressAllowlist: false,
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

  it("only current, valid directory approvals are added", () => {
    const directories = [
      { path: "/Users/me/code/lib" },
      // a malformed row never reaches the rules (the device would refuse the whole operation)
      { path: "/Users/me/code/../etc" },
    ];
    expect(ownerWriteRoots(project("/Users/me/code/app", { directories }))).toEqual([
      WORKSPACE,
      "/Users/me/code/app",
      "/Users/me/code/lib",
    ]);
    expect(ownerWriteRoots(project("/Users/me/code/app", { directories: [] }))).toEqual([
      WORKSPACE,
      "/Users/me/code/app",
    ]);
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
      providerLayerOf(),
    );
    expect(ownerless).toMatchObject({ outsideSandbox: false, networkMode: "allowlist" });
    // a device with an owner reads no platform, org or device layer at all
    const box = ownerDeviceSandbox(owner);
    expect(box).toMatchObject({
      outsideSandbox: true,
      networkMode: "open",
      perCallHosts: false,
      layer: { network: null, outsideSandbox: null },
    });
    expect(box).not.toHaveProperty("projectReach");
    const writeRoots = ownerWriteRoots(free());
    const scope = operationRulesFor(
      owner,
      network,
      writeRoots,
      ownerPrivateHosts(["db.corp:5432"], []),
    );
    expect(scope).toEqual({
      writeRoots: [WORKSPACE],
      privateHosts: ["db.corp:5432"],
      publicNetwork: "open",
    });
    expect(scope).not.toHaveProperty("filesystem");
    // an approved escalation of one call runs it outside the sandbox, the rules otherwise kept
    const escalated = operationRulesFor(owner, network, writeRoots, [], true);
    expect(escalated).toMatchObject({
      outsideSandbox: true,
      writeRoots: [WORKSPACE],
    });
  });

  it("a per-call grant past what one operation's rules carry is a clear refusal, never a parse failure", () => {
    const unsupported = { ...owner, privateHosts: false, outsideSandbox: false };
    expect(
      operationRulesFor(unsupported, network, [WORKSPACE], ["10.0.0.1:5432"]).privateHosts,
    ).toEqual([]);
    expect(() => operationRulesFor(unsupported, network, [WORKSPACE], [], true)).toThrow(
      /outside the sandbox/,
    );
    const roots = Array.from(
      { length: OPERATION_RULES_MAX_WRITE_ROOTS + 1 },
      (_, i) => `${HOME}/d${i}`,
    );
    expect(() => operationRulesFor(owner, network, roots, [])).toThrow(
      expect.objectContaining({ code: "forbidden", message: WRITE_ROOTS_FULL_TEXT }),
    );
    const hosts = Array.from(
      { length: OPERATION_RULES_MAX_PRIVATE_HOSTS + 1 },
      (_, i) => `10.2.${Math.floor(i / 200)}.${(i % 200) + 1}`,
    );
    expect(() => operationRulesFor(owner, network, [WORKSPACE], hosts)).toThrow(
      expect.objectContaining({ code: "forbidden", message: PRIVATE_HOSTS_FULL_TEXT }),
    );
    expect(PRIVATE_HOSTS_FULL_TEXT).toContain("revoke some on the device page");
    // at the caps exactly the rules are built
    expect(
      operationRulesFor(owner, network, roots.slice(1), hosts.slice(1)).writeRoots,
    ).toHaveLength(OPERATION_RULES_MAX_WRITE_ROOTS);
  });

  it("never names a root the machine refuses: a project at /etc", () => {
    expect(ownerRootRefusal("/etc", HOME, WORKSPACE)).toBe("system");
    // the project is dropped (admission and the context then refuse its working root); the
    // workspace, the connection's own directory, stays
    expect(ownerWriteRoots(project("/etc"))).toEqual([WORKSPACE]);
    // an approved directory the machine refuses is dropped too
    const directories = [
      { path: `${HOME}/.ssh` },
      { path: "/opt/homebrew" },
      { path: `${HOME}/code/lib` },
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
    const directories = [{ path: `${HOME}/.capybara/workspace/device-2` }];
    expect(ownerWriteRoots(free({ directories }))).toEqual([WORKSPACE]);
  });

  it("with no known home only the workspace is named: no project or approved root unchecked", () => {
    const place = {
      workingRoot: "/srv/app",
      projectRoot: "/srv/app",
      workspace: WORKSPACE,
      home: null,
    };
    const directories = [{ path: "/srv/lib" }];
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

import type { DeviceProvider, DeviceProviderDeclarations } from "@capybara-hq/plugin-sdk";
import type { KernelConfig } from "../../src/config/schema.js";
import type { KernelDb } from "../../src/infra/database/kernel-db.js";
import { PermissionFacts } from "../../src/sandbox/permission-facts.js";

const instance = { ...owner, owner: false, outsideSandbox: false, egressAllowlist: true };

function permissionReader(
  declarations: DeviceProviderDeclarations | undefined,
  platform: unknown,
  org: unknown,
  configured: KernelConfig["devices"]["network"] = {},
  evidence?: unknown,
) {
  const selectFrom = (table: string) => {
    const query = {
      select(fields: string | string[]) {
        if (table === "devices") {
          for (const field of [fields].flat())
            if (!["provider", "report", "mode", "owner_account_id"].includes(field))
              throw new Error("Device permission read requires a retired column");
        }
        return query;
      },
      where: () => query,
      innerJoin: () => query,
      executeTakeFirst: async () => {
        if (table === "devices")
          return { provider: "fake", owner_account_id: "creator", mode: "auto", report: null };
        if (table === "device_instances") {
          const roots = { workspace: "/work", skills: "/skills", tmp: "/tmp" };
          return {
            provider: "fake",
            status: "running",
            handle: { id: "instance", roots },
            permission_roots: roots,
            created_at: new Date(1),
            generation: 2,
            instance_limits: evidence,
          };
        }
        if (table === "orgs") return { settings: org };
        if (table === "device_machines as m") return undefined;
        throw new Error("Unexpected permission read");
      },
      execute: async () => {
        if (table === "permission_authority_epochs") return [];
        if (table === "deployment_settings")
          return platform === undefined ? [] : [{ key: "devicesNetwork", value: platform }];
        throw new Error("Unexpected permission read");
      },
    };
    return query;
  };
  return new PermissionFacts(
    { selectFrom, db: { selectFrom } } as unknown as KernelDb,
    {
      get: () => ({ devices: { network: configured }, sandbox: { limits: {} } }) as KernelConfig,
      fieldSource: (path) =>
        path === "devices.network.mode" && configured.mode !== undefined ? "file" : undefined,
    },
    {
      forDevice: () =>
        declarations
          ? { plugin: "fake", version: "1", impl: { declarations } as DeviceProvider }
          : undefined,
    },
    { usable: async () => ({ id: "d", provider: "fake" }) },
  );
}

describe("permission reads before an operation", () => {
  const open = { mode: "open", hosts: [] };
  const platform = { mode: "allowlist", hosts: ["*.example.com"] };
  const org = { deviceNetwork: { hosts: ["api.example.com", "other.example"] } };
  it("uses the same public intersection for an ownerless creator's preview, lifecycle and standing grants", async () => {
    const facts = permissionReader(instance, platform, org);
    const preview = await facts.preview("org", "creator", "d");
    const expected = { kind: "allowlist", hosts: ["api.example.com"] };
    expect(preview).toMatchObject({
      owner: false,
      sandbox: {
        boundary: "instance",
        networkMode: "allowlist",
        hosts: expected.hosts,
        outsideSandbox: false,
        loopbackPorts: false,
        perCallHosts: false,
      },
    });
    expect(await facts.devicePolicy({ orgId: "org", deviceId: "d" })).toMatchObject({
      network: expected,
      mode: "sandbox",
    });
    expect(await facts.devicePolicy({ orgId: "org" })).toMatchObject({ network: expected });
    expect(await facts.orgHostGrantCeiling("org")).toEqual({
      kind: "hosts",
      hosts: expected.hosts,
    });
    const read = await facts.readDevice("org", "d");
    expect(read.hostCeiling).toEqual({ kind: "hosts", hosts: [] });
    expect(operationRulesFor(instance, read.policy.network, [WORKSPACE], ["db.corp:5432"])).toEqual(
      { writeRoots: "instance", publicNetwork: { allowlist: expected.hosts }, privateHosts: [] },
    );
  });
  it("keeps owner public access independent and requires current consent for loopback", async () => {
    const facts = permissionReader(owner, platform, org);
    const read = await facts.readDevice("org", "d");
    expect(read).toMatchObject({
      owner: true,
      policy: { network },
      sandbox: {
        boundary: "operation",
        networkMode: "open",
        outsideSandbox: true,
        loopbackPorts: false,
      },
    });
  });
  it.each([
    ["default", undefined, {}, {}],
    ["explicit empty", open, { deviceNetwork: { hosts: [] } }, {}],
    ["invalid org", open, { deviceNetwork: { hosts: ["bad.local"] } }, {}],
    ["invalid org container", open, [], {}],
    ["invalid platform", { mode: "open", hosts: ["bad.local"] }, {}, { mode: "open" }],
  ] as const)("denies public access on %s", async (_name, pg, settings, config) => {
    const facts = permissionReader(instance, pg, settings, config);
    expect((await facts.readDevice("org", "d")).policy.network).toEqual({
      kind: "allowlist",
      hosts: [],
    });
  });
  it("overrides mode independently of PG hosts and honors explicit org follow", async () => {
    const facts = permissionReader(
      instance,
      { ...platform, mode: "open" },
      { deviceNetwork: null },
      { mode: "allowlist" },
    );
    expect((await facts.readDevice("org", "d")).policy.network).toEqual({
      kind: "allowlist",
      hosts: platform.hosts,
    });
    expect(
      (await permissionReader(instance, open, { deviceNetwork: null }).readDevice("org", "d"))
        .policy.network,
    ).toEqual(network);
  });
  it("rejects an unknown provider instead of inferring capability from the creator", async () => {
    const facts = permissionReader(undefined, open, {});
    await expect(facts.readDevice("org", "d")).rejects.toMatchObject({
      code: "device.unavailable",
    });
    await expect(facts.devicePolicy({ orgId: "org", deviceId: "d" })).rejects.toMatchObject({
      code: "device.unavailable",
    });
  });
  it("retains the empty target and refuses an incapable provider at the rules boundary", async () => {
    const incapable = { ...instance, egressAllowlist: false };
    const read = await permissionReader(incapable, undefined, {}).readDevice("org", "d");
    expect(read.policy.network).toEqual({ kind: "allowlist", hosts: [] });
    expect(() => operationRulesFor(incapable, read.policy.network, [], [])).toThrow(
      expect.objectContaining({ code: "device.provider_no_allowlist" }),
    );
  });
});

import { vi } from "vitest";
import { PermissionContextV2Schema } from "../../src/conversations/events.js";
import { TransactionHost } from "../../src/infra/database/transaction-host.js";
import { SandboxOperationAuthority } from "../../src/sandbox/operation-authority.js";
import { PermissionAuthorityLock } from "../../src/sandbox/permission-authority-lock.js";

describe("provider availability under operation authority", () => {
  const conversationId = "00000000-0000-4000-8000-000000000001";
  const deviceId = "00000000-0000-4000-8000-000000000002";
  const input = { conversationId, orgId: "org", accountId: "creator", runId: "run" };
  const ctx = { orgId: "org", deviceId, holderConversationId: conversationId, actor: input };
  const signal = new AbortController().signal;

  function fixture(facts: PermissionFacts, profile = "approve-for-me") {
    const tx = new TransactionHost(
      {
        transaction: () => ({ execute: (fn: (trx: object) => unknown) => fn({}) }),
      } as never,
      {} as never,
    );
    const query = {
      innerJoin: () => query,
      select: () => query,
      where: () => query,
      execute: async () => [{ payload: { content: [{ type: "tool_call", id: "call" }] } }],
      executeTakeFirst: async () => ({
        org_id: "org",
        conversation_id: conversationId,
        trigger_account_id: "creator",
        automation_run_id: null,
        status: "running",
      }),
    };
    const db = { selectFrom: () => query } as unknown as KernelDb;
    const locks = new PermissionAuthorityLock(db, tx, { shared: async () => {} } as never);
    const root = {
      id: conversationId,
      device_id: deviceId,
      permission_profile: profile,
      permission_revision: 1,
      project_name: null,
      project_path: null,
      automation_id: null,
    };
    const epochs = { platform: 1, org: 1, device: 1, root: 1 };
    const publication = vi.fn(async () => locks.assertHeld("device", deviceId));
    const authority = new SandboxOperationAuthority(
      {} as never,
      { assertCurrent: publication } as never,
      db,
      tx,
      { readOwnedRoot: async () => root } as never,
      facts,
      { forExec: async () => undefined } as never,
      locks,
      { readLocked: async () => ({ ...epochs }) } as never,
      { workingPlace: async () => ({ workingRoot: "/work", projectRoot: null }) } as never,
    );
    const applied = vi.spyOn(facts, "readAppliedEnvironmentLocked");
    const context = () =>
      tx.run(async () => {
        await locks.acquire(
          { orgId: "org", deviceId, rootConversationId: conversationId },
          { kind: "admit" },
        );
        return authority.readContextLocked(input, signal);
      });
    return { authority, epochs, applied, context, publication };
  }

  it("keeps the resolved policy separate from grants and records only installed access", async () => {
    const policy = { mode: "allowlist", hosts: ["*.example.com"] };
    const f = fixture(permissionReader(instance, policy, {}));
    const applied = { kind: "allowlist" as const, hosts: ["api.example.com"] };
    f.applied.mockResolvedValue({
      revision: "revision",
      boundary: "instance",
      provider: "fake",
      instanceId: "instance",
      instanceGeneration: "1",
      roots: { workspace: "/work", skills: "/skills", tmp: "/tmp" },
      outerNetwork: applied,
    });
    const preview = await f.authority.previewCall(ctx, { runId: "run", callId: "call" }, signal);
    expect(preview.policy.network).toEqual({ kind: "allowlist", hosts: policy.hosts });
    expect(preview.hostCeiling).toEqual({ kind: "hosts", hosts: [] });
    expect(preview.baseHosts).toEqual(applied.hosts);
    expect((await f.authority.resolve(ctx, "exec", signal)).rules).toEqual({
      writeRoots: "instance",
      privateHosts: [],
      publicNetwork: { allowlist: applied.hosts },
    });
    expect((await f.context()).scope).toMatchObject({ network: applied, outerNetwork: applied });
  });

  const names = Array.from({ length: 101 }, (_, i) => `h${String(i).padStart(3, "0")}.example.com`);
  const first = ["*.example.com", ...names.slice(0, 99)];
  const second = ["*.example.com", ...names.slice(1, 100)];
  const limits = (hosts: string[]) => ({
    mode: "sandbox",
    network: { kind: "allowlist", hosts },
    networkGeneration: 1,
  });
  it.each([
    { label: "equal coverage with a 101-entry union", target: first, installed: second },
    { label: "reverse equal coverage", target: second, installed: first },
    {
      label: "redundant target over the wire limit",
      target: ["*.example.com", ...names],
      installed: first,
    },
    { label: "strictly narrower installation", target: names, installed: names.slice(0, 2) },
    { label: "empty installation", target: names, installed: [] },
  ])("uses exact verified evidence for $label", async ({ target, installed }) => {
    const evidence = limits([...installed]);
    const f = fixture(
      permissionReader(instance, { mode: "allowlist", hosts: target }, {}, {}, evidence),
    );
    const recorded = await f.context();
    const expected = installed.length ? { kind: "allowlist", hosts: installed } : { kind: "none" };
    expect(recorded.scope).toMatchObject({ network: expected, outerNetwork: expected });
    expect((await f.authority.resolve(ctx, "exec", signal)).rules.publicNetwork).toEqual({
      allowlist: installed,
    });
    expect(evidence).toEqual(limits(installed));
  });
  it.each([
    { label: "wider", target: names, evidence: limits(["*.example.com"]) },
    { label: "unknown", target: names, evidence: null },
    { label: "pending", target: first, evidence: { ...limits(second), pending: limits(first) } },
    {
      label: "future generation",
      target: first,
      evidence: { ...limits(second), networkGeneration: 3 },
    },
    { label: "over-limit", target: names, evidence: limits(names) },
  ])("withholds $label evidence before encoding provider rules", async ({ target, evidence }) => {
    const f = fixture(
      permissionReader(instance, { mode: "allowlist", hosts: target }, {}, {}, evidence),
    );
    expect(await f.context()).toMatchObject({
      availability: { state: "unprobed" },
      scope: null,
      sandbox: null,
    });
    await expect(f.authority.resolve(ctx, "exec", signal)).rejects.toMatchObject({
      code: "forbidden",
    });
  });

  it("records Full falling back to Request approval only with evidence of the restricted profiles", async () => {
    const allowedProfiles = ["request-approval", "full-access"];
    const facts = permissionReader(undefined, undefined, { allowedProfiles });
    const f = fixture(facts, "full-access");
    const recorded = await f.context();
    expect(recorded).toMatchObject({
      selectedProfile: "full-access",
      effectiveProfile: "request-approval",
      allowedProfiles,
      execution: "interactive",
      availability: { state: "unsupported" },
      scope: null,
      sandbox: null,
    });
    for (const change of [
      { allowedProfiles: undefined },
      { allowedProfiles: ["request-approval"] },
      { allowedProfiles: ["request-approval", "approve-for-me", "full-access"] },
      { selectedProfile: "approve-for-me" },
      { availability: { state: "unprobed", reason: "not installed" } },
      { allowedProfiles: ["full-access"] },
    ]) {
      expect(PermissionContextV2Schema.safeParse({ ...recorded, ...change }).success).toBe(false);
    }
    const ordinary = await fixture(
      permissionReader(undefined, undefined, {}),
      "full-access",
    ).context();
    expect(ordinary.effectiveProfile).toBe("approve-for-me");
    expect(PermissionContextV2Schema.parse(ordinary)).toEqual(ordinary);
    expect(PermissionContextV2Schema.parse(recorded)).toEqual(recorded);
    await expect(f.authority.resolve(ctx, "exec", signal)).rejects.toMatchObject({
      code: "device.unavailable",
    });
  });

  it("records an unavailable provider without a second scope lookup or any usable authority", async () => {
    const facts = permissionReader(undefined, undefined, {});
    const scope = vi.spyOn(facts, "scope");
    const f = fixture(facts);
    const first = await f.context();
    expect(scope).toHaveBeenCalledOnce();
    expect(first).toMatchObject({
      deviceId,
      availability: { state: "unsupported" },
      scope: null,
      sandbox: null,
    });
    expect(await f.context()).toEqual(first);
    f.epochs.device++;
    expect((await f.context()).authorityRevision).not.toEqual(first.authorityRevision);
    expect(f.applied).not.toHaveBeenCalled();
    await expect(f.authority.resolve(ctx, "exec", signal)).rejects.toMatchObject({
      code: "device.unavailable",
    });
  });

  it.each([[], ["api.example.com"], names].map((hosts) => ({ hosts })))(
    "refuses incapable provider admission for $hosts before relying on applied evidence",
    async ({ hosts }) => {
      const f = fixture(
        permissionReader({ ...instance, egressAllowlist: false }, { mode: "allowlist", hosts }, {}),
      );
      expect(await f.context()).toMatchObject({
        availability: { state: "unsupported" },
        scope: null,
        sandbox: null,
      });
      await expect(f.authority.resolve(ctx, "exec", signal)).rejects.toMatchObject({
        code: "device.provider_no_allowlist",
      });
      await expect(
        f.authority.resolveInvocation(ctx, "exec", { runId: "run", callId: "call" }, signal),
      ).rejects.toMatchObject({ code: "device.provider_no_allowlist" });
      expect(f.applied).not.toHaveBeenCalled();
      expect(f.publication).toHaveBeenCalledTimes(3);
    },
  );
});
