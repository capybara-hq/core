import {
  type PluginExtensionSection,
  type SetupCheckDefinition,
  staticPermissionDeclarations,
  type ToolHandler,
  type ToolSpec,
  type TriggerSource,
  type UsageCounterProvider,
} from "@capybara-hq/plugin-sdk";
import { beforeEach, expect, it, vi } from "vitest";
import type { KernelExtensionContext } from "../../src/ctx/create-ctx.js";
import type { ExtensionDbCredentials } from "../../src/db/extension-db-pool.js";
import { ChildRegistrationLedger } from "../../src/extensions/isolated/child-registration.js";
import type {
  BrokerCall,
  Invocation,
  IsolatedLaneOptions,
  ServingRole,
} from "../../src/extensions/isolated/lanes.js";
import { IsolatedExtensionQuota } from "../../src/extensions/isolated/lanes.js";
import { isolatedRevision } from "../../src/extensions/isolated/revision.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { createLogger } from "../../src/log.js";
import { withJobContext, withLogContext } from "../../src/log-context.js";

const transport = vi.hoisted(() => ({
  invoke: vi.fn(async (_id: string, _args: readonly unknown[], _scope: Invocation) => ({
    content: [],
  })),
  register: vi.fn<() => Promise<unknown>>(),
  broker: undefined as BrokerCall | undefined,
  options: undefined as IsolatedLaneOptions | undefined,
}));

vi.mock("pg", () => ({
  default: {
    Client: class {
      async connect() {}
      async query() {}
      async end() {}
    },
  },
}));
vi.mock(import("../../src/db/extension-db.js"), async (original) => ({
  ...(await original()),
  assertExtensionSchemaOwner: async () => {},
  assertExtensionSession: async () => {},
}));
vi.mock(import("../../src/db/migrator.js"), async (original) => ({
  ...(await original()),
  assertSameMigrationDatabase: async () => {},
}));
vi.mock(import("../../src/extensions/isolated/lanes.js"), async (original) => {
  const module = await original();
  return {
    ...module,
    IsolatedLanes: class extends module.IsolatedLanes {
      constructor(options: IsolatedLaneOptions) {
        super(options);
        transport.broker = options.broker;
        transport.options = options;
      }

      override register = transport.register;
      override invoke = transport.invoke;
    },
  };
});

const section: PluginExtensionSection = {
  entry: "./index.mjs",
  manifest: {
    name: "isolated",
    sdk: "*",
    version: "1.0.0",
    provides: [],
    requires: [],
    optional: [],
    permissions: { tools: ["check"], setupChecks: ["check"] },
    config: { deployment: [] },
  },
  configSchemas: {
    deployment: {
      type: "object",
      properties: { token: { type: "string", "x-secret": true } },
    },
  },
};
const spec: ToolSpec = {
  name: "check",
  description: "Check the integration.",
  inputSchema: { type: "object" },
};
const tool = { kind: "tool", id: "tool:check", spec };
const call: Parameters<ToolHandler>[1] = {
  orgId: "org-a",
  accountId: "person",
  agentId: "agent",
  conversationId: "conversation",
  rootConversationId: "conversation",
  callId: "call",
  signal: new AbortController().signal,
};

async function fixture(
  roles: ServingRole[] = ["api", "worker"],
  credentials?: ExtensionDbCredentials,
  counter = false,
) {
  let current = true;
  let handler: ToolHandler | undefined;
  let registered: ToolSpec | undefined;
  let setupCheck: SetupCheckDefinition | undefined;
  let queue: ((data: unknown) => unknown) | undefined;
  let source: TriggerSource | undefined;
  let usage: UsageCounterProvider | undefined;
  const logs: string[] = [];
  const effective = vi.fn(async () => ({ ok: true as const, config: { token: "config-sek" } }));
  const ctx = {
    signal: new AbortController().signal,
    log: createLogger("info", { write: (line) => logs.push(line) }),
    ledger: { add: () => {} },
    tools: {
      register(tool: ToolSpec, run: ToolHandler) {
        registered = tool;
        handler = run;
      },
    },
    setup: {
      check(_name: string, definition: SetupCheckDefinition) {
        setupCheck = definition;
      },
    },
    queue: {
      define(_name: string, run: (data: unknown) => unknown) {
        queue = run;
      },
    },
    provide(point: string, impl: unknown) {
      if (point === "counter@1") usage = impl as UsageCounterProvider;
      else source = impl as TriggerSource;
    },
  } as unknown as KernelExtensionContext;
  const adapter = await isolatedRevision({
    manifest: {
      name: section.manifest.name,
      version: section.manifest.version,
      sdk: section.manifest.sdk,
      provides: counter ? ["counter@1"] : [],
      permissions: staticPermissionDeclarations(section.manifest).permissions,
      setup() {},
    },
    revision: "reviewed-digest",
    section: counter
      ? { ...section, manifest: { ...section.manifest, provides: ["counter@1"] } }
      : section,
    identity: {
      login: "extension_login",
      url: "postgresql://extension_login:dedicated-password@localhost/db",
      separate: true,
      dedicated: true,
    },
    sandbox: {
      postgresSocket: "/tmp/.s.PGSQL.5432",
      engineUrl: "http://engine-proxy",
      image: "sandbox",
      packageRoot: "/package",
    },
    runtimeUrl: "postgresql://runtime:runtime-password@localhost/db",
    credentials,
    socketDir: "/socket",
    signal: new AbortController().signal,
    quota: new IsolatedExtensionQuota(),
    cleanupFault() {},
    rls: "enforce",
    roles,
    effective,
    authorize: async () =>
      current ? { signal: new AbortController().signal, release() {} } : undefined,
    broker: {
      plugin: "isolated",
      current: () => current,
      network: async () => false,
      effects: () => {
        throw new Error("No effects available");
      },
      keys: () => {
        throw new Error("No keyring available");
      },
    },
  });
  return {
    setup: () => adapter.setup(ctx),
    dispose: () => adapter.dispose?.(ctx),
    replace: () => {
      current = false;
    },
    tool: (meta = call) => handler?.({}, meta),
    registered: () => registered,
    effective,
    queue: () => withOrgScope("org-a", () => queue?.({ job: "id" })),
    source: () => source,
    usage: () => usage,
    setupCheck: () =>
      setupCheck?.run({
        orgId: null,
        config: {},
        target: { kind: "extension-deployment", plugin: "isolated", config: {} },
        mode: null,
        locale: "en",
        signal: call.signal,
      }),
    logs,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  transport.register.mockResolvedValue([tool]);
});

it.each([
  { change: { name: "unreviewed" }, rule: "tool not in permissions.tools" },
  { change: { annotations: { readOnlyHint: "false" } }, rule: "schema spec.annotations" },
  { change: { annotations: { unknownHint: true } }, rule: "schema spec.annotations" },
  { change: { defaultPolicy: "not-a-policy" }, rule: "schema spec.defaultPolicy" },
  { change: { inputSchema: { type: "string" } }, rule: "input schema outside the isolated subset" },
])(
  "refuses unreviewed or invalid tool metadata $change and logs the rule",
  async ({ change, rule }) => {
    transport.register.mockResolvedValue([{ ...tool, spec: { ...spec, ...change } }]);
    const adapter = await fixture();
    await expect(adapter.setup()).rejects.toMatchObject({ code: "refused" });
    const line = adapter.logs.find((entry) => entry.includes("registration refused"));
    expect(JSON.parse(line ?? "{}")).toMatchObject({
      plugin: "isolated",
      descriptor: "#0 tool",
      rule: expect.stringContaining(rule),
    });
    // nothing the child chose is logged: not the tool name, not the callback id
    expect(line).not.toContain("tool:check");
  },
);

it("names a descriptor of an unknown kind by its index only", async () => {
  transport.register.mockResolvedValue([tool, { kind: "secret-kind-org-a", id: "org-a-data" }]);
  const adapter = await fixture();
  await expect(adapter.setup()).rejects.toMatchObject({ code: "refused" });
  const line = adapter.logs.find((entry) => entry.includes("registration refused")) ?? "";
  expect(JSON.parse(line)).toMatchObject({ descriptor: "#1 unknown" });
  expect(line).not.toContain("org-a");
});

it.each([
  { defaultPolicy: "allow" },
  { defaultPolicy: "allow", annotations: { readOnlyHint: true } },
  { annotations: { readOnlyHint: true } },
])("preserves a tool's requested default and annotations for the registry: %j", async (change) => {
  const callbackSpec = { ...spec, ...change };
  transport.register.mockResolvedValue([{ ...tool, spec: callbackSpec }]);
  const adapter = await fixture();
  await adapter.setup();
  expect(adapter.registered()).toEqual(callbackSpec);
  await expect(adapter.tool()).resolves.toEqual({ content: [] });
});

it("keeps reviewed read-only hints when the tool explicitly requires approval", async () => {
  transport.register.mockResolvedValue([
    { ...tool, spec: { ...spec, annotations: { readOnlyHint: true }, defaultPolicy: "ask" } },
  ]);
  const adapter = await fixture();
  await adapter.setup();
  await expect(adapter.tool()).resolves.toEqual({ content: [] });
});

it.each([{ token: "resolved-by-kernel" }, undefined])(
  "passes the caller's resolved config %j without another lookup",
  async (config) => {
    const adapter = await fixture();
    await adapter.setup();
    await expect(adapter.tool({ ...call, config })).resolves.toEqual({ content: [] });
    expect(adapter.effective).not.toHaveBeenCalled();
    const [, args, scope] = transport.invoke.mock.lastCall ?? [];
    expect(args?.[1]).not.toHaveProperty("config");
    expect(scope).toMatchObject({ config });
  },
);

it("resolves org config when the caller has not supplied one", async () => {
  const adapter = await fixture();
  await adapter.setup();
  await expect(adapter.tool()).resolves.toEqual({ content: [] });
  expect(adapter.effective).toHaveBeenCalledExactlyOnceWith("org-a");
  expect(transport.invoke.mock.lastCall?.[2].config).toEqual({ token: "config-sek" });
});

it("fences an adapter captured before its revision was replaced", async () => {
  const adapter = await fixture();
  await adapter.setup();
  await expect(adapter.tool()).resolves.toEqual({ content: [] });
  adapter.replace();
  await expect(adapter.tool()).rejects.toMatchObject({ code: "refused" });
  await expect(
    transport.broker?.(
      "broker.log.info",
      ["late message"],
      {
        mode: "org",
        orgId: "org-a",
      },
      call.signal,
    ),
  ).rejects.toMatchObject({ code: "refused" });
  expect(adapter.logs).toEqual([]);
  expect(transport.invoke).toHaveBeenCalledTimes(1);
});

// collab's trigger source queries ctx.db: only an org lane has a database endpoint
it("sends trigger source visibility and subject links to the caller's org lane", async () => {
  transport.register.mockResolvedValue([
    tool,
    {
      kind: "trigger-source",
      id: "trigger-source",
      events: [],
      visibleId: "trigger-source.visible",
      subjectLinkId: "trigger-source.subjectLink",
    },
  ]);
  transport.invoke.mockResolvedValueOnce(["account-a"] as never);
  transport.invoke.mockResolvedValueOnce(null as never);
  const adapter = await fixture(["worker"]);
  await adapter.setup();
  const source = adapter.source();
  const subject = { kind: "item", id: "item-1", title: "Item" };
  await expect(
    source?.visible({ orgId: "org-b", accountIds: ["account-a"], subject, config: {} }),
  ).resolves.toEqual(["account-a"]);
  await source?.subjectLink?.({ orgId: "org-b", subject });
  for (const id of ["trigger-source.visible", "trigger-source.subjectLink"]) {
    expect(transport.invoke).toHaveBeenCalledWith(
      id,
      expect.any(Array),
      expect.objectContaining({ mode: "org", orgId: "org-b" }),
    );
  }
});

const counterDay = {
  day: "2026-12-08",
  from: "2026-12-08T00:00:00.000Z",
  to: "2026-12-09T00:00:00.000Z",
};

it("isolated counter callbacks require the selected org scope and use the lane's effective config", async () => {
  transport.register.mockResolvedValue([{ kind: "usage-counter", id: "usage-counter.read" }]);
  transport.invoke.mockResolvedValueOnce([] as never);
  const adapter = await fixture(["api"], undefined, true);
  await adapter.setup();
  const provider = adapter.usage();
  expect(provider).toBeDefined();
  const req = {
    orgId: "org-b",
    tz: "UTC",
    days: [counterDay],
    config: { token: "untrusted-argument" },
    signal: call.signal,
  };
  await expect(withOrgScope("org-a", () => provider?.readUsageCounters(req))).rejects.toMatchObject(
    { code: "refused" },
  );
  expect(transport.invoke).not.toHaveBeenCalled();
  await expect(withOrgScope("org-b", () => provider?.readUsageCounters(req))).resolves.toEqual([]);
  expect(transport.invoke).toHaveBeenCalledWith(
    "usage-counter.read",
    [{ orgId: "org-b", tz: "UTC", days: [counterDay] }],
    expect.objectContaining({ orgId: "org-b", mode: "org", config: { token: "config-sek" } }),
  );
  transport.invoke.mockResolvedValueOnce([{ ...counterDay, orgId: "org-a" }] as never);
  await expect(withOrgScope("org-b", () => provider?.readUsageCounters(req))).rejects.toThrow(
    "Invalid usage counter observations",
  );
});

it("the counter registration ledger binds the child signal and config without transporting functions", async () => {
  const ledger = new ChildRegistrationLedger();
  const readUsageCounters = vi.fn(async () => []);
  ledger.runners().provide("counter@1", { readUsageCounters });
  expect(ledger.declarations).toEqual([{ kind: "usage-counter", id: "usage-counter.read" }]);
  const req = { orgId: "org-a", tz: "UTC", days: [counterDay] };
  await ledger.handler("usage-counter.read")([req], call.signal, { test: "config" });
  expect(readUsageCounters).toHaveBeenCalledWith({
    ...req,
    signal: call.signal,
    config: { test: "config" },
  });
});

it("binds worker callbacks to the worker role even on an API-only replica", async () => {
  transport.register.mockResolvedValue([tool, { kind: "queue", id: "queue:job", name: "job" }]);
  const both = await fixture();
  await both.setup();
  await both.queue();
  expect(transport.invoke).toHaveBeenCalledWith(
    "queue:job",
    [{ job: "id" }],
    expect.objectContaining({ role: "worker", orgId: "org-a" }),
  );
  const api = await fixture(["api"]);
  await api.setup();
  await expect(api.queue()).rejects.toMatchObject({ code: "refused" });
  await api.tool();
  expect(transport.invoke).toHaveBeenLastCalledWith(
    "tool:check",
    expect.any(Array),
    expect.objectContaining({ role: "api", orgId: "org-a" }),
  );
});

it("keeps API and worker invocations of the same callback on distinct roles", async () => {
  const adapter = await fixture();
  await adapter.setup();
  await withLogContext({ reqId: "request" }, () => adapter.tool());
  expect(transport.invoke).toHaveBeenLastCalledWith(
    "tool:check",
    expect.any(Array),
    expect.objectContaining({ role: "api", orgId: "org-a" }),
  );
  await withJobContext("test", { id: "job" }, async () => adapter.tool());
  expect(transport.invoke).toHaveBeenLastCalledWith(
    "tool:check",
    expect.any(Array),
    expect.objectContaining({ role: "worker", orgId: "org-a" }),
  );
});

it("binds setup checks to the API role on a replica serving both roles", async () => {
  transport.register.mockResolvedValue([
    { kind: "setup.check", id: "setup:check", target: "check", place: "extension-deployment" },
  ]);
  const both = await fixture();
  await both.setup();
  await both.setupCheck();
  expect(transport.invoke).toHaveBeenLastCalledWith(
    "setup:check",
    expect.any(Array),
    expect.objectContaining({ role: "api", mode: "setupCheck" }),
  );
  const workerOnly = await fixture(["worker"]);
  await workerOnly.setup();
  await expect(workerOnly.setupCheck()).rejects.toMatchObject({ code: "refused" });
});

it("hands the lanes a password-free child endpoint and keeps the password for the gate", async () => {
  const { setup } = await fixture();
  await setup();
  const credential = transport.options?.credential;
  expect(credential?.url).toBe(
    "postgresql://extension_login@localhost:5432/db?host=%2Frun%2Fextension-postgres",
  );
  expect(JSON.stringify({ ...credential, source: undefined })).not.toContain("dedicated-password");
  expect(credential?.source.current().password).toBe("dedicated-password");
});

it("tracks the revision's gate credential for rotation hints until it is disposed", async () => {
  const untrack = vi.fn();
  const track = vi.fn<NonNullable<ExtensionDbCredentials["track"]>>(() => untrack);
  const candidates = vi.fn(async () => [
    {
      login: "extension_login",
      url: "postgresql://extension_login:rotated-password@localhost/db",
      separate: true,
      dedicated: true as const,
      revision: 2,
    },
  ]);
  const { setup, dispose } = await fixture(["api", "worker"], { candidates, track });
  await setup();
  expect(track).toHaveBeenCalledTimes(1);
  const control = track.mock.calls[0]?.[0];
  // the hint's refresh reaches the credential the lanes' gates read
  await control?.refresh(2);
  expect(control?.revision).toBe(2);
  expect(transport.options?.credential.source.current().password).toBe("rotated-password");
  expect(untrack).not.toHaveBeenCalled();
  await dispose();
  expect(untrack).toHaveBeenCalledTimes(1);
});

it("redacts isolated config and dedicated login credentials before logging", async () => {
  const adapter = await fixture();
  await adapter.setup();
  await transport.broker?.(
    "broker.log.info",
    ["Status: config-sek dedicated-password"],
    { mode: "org", orgId: "org-a", config: { token: "config-sek" } },
    call.signal,
  );
  expect(JSON.parse(adapter.logs[0] ?? "{}")).toMatchObject({
    extensionMessage: "Status: [REDACTED] [REDACTED]",
  });
});
