import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type Directory,
  type PluginExtensionSection,
  type SetupCheckDefinition,
  staticPermissionDeclarations,
  type ToolHandler,
  type ToolSpec,
  type WebSearchProvider,
} from "@capybara-hq/plugin-sdk";
import { beforeEach, expect, it, vi } from "vitest";
import type { KernelExtensionContext } from "../../src/ctx/create-ctx.js";
import type { ExtensionDbCredentials } from "../../src/db/extension-db-pool.js";
import { isolatedConfigFingerprint } from "../../src/extensions/effective-config.js";
import type { IsolatedInvocationGrant } from "../../src/extensions/isolated/authorization.js";
import { createChildSession } from "../../src/extensions/isolated/child-session.js";
import type { TriggerSourceWithDeadline } from "../../src/extensions/isolated/codecs/trigger-source.js";
import type { OrgAdmissionPolicy } from "../../src/extensions/isolated/fair-queue.js";
import { IsolatedLaneConfig } from "../../src/extensions/isolated/lane-config.js";
import type {
  BrokerCall,
  Invocation,
  IsolatedLaneOptions,
  ServingRole,
} from "../../src/extensions/isolated/lanes.js";
import { IsolatedExtensionQuota } from "../../src/extensions/isolated/lanes.js";
import { isolatedRevision } from "../../src/extensions/isolated/revision.js";
import { RpcByteChunk } from "../../src/extensions/isolated/rpc.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { createLogger } from "../../src/log.js";
import { withJobContext, withLogContext } from "../../src/log-context.js";
import { toolCallDeadlines } from "../../src/tools/call-deadline.js";
import { attachCallScope } from "../../src/tools/call-scope.js";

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
  config: { token: "config-sek" },
  signal: new AbortController().signal,
};

async function fixture(
  roles: ServingRole[] = ["api", "worker"],
  credentials?: ExtensionDbCredentials,
  authorize?: () => Promise<IsolatedInvocationGrant | undefined>,
  readOrgAdmissionPolicy?: (orgId: string) => Promise<OrgAdmissionPolicy | undefined>,
) {
  let current = true;
  let handler: ToolHandler | undefined;
  let registered: ToolSpec | undefined;
  let setupCheck: SetupCheckDefinition | undefined;
  let queue: ((data: unknown) => unknown) | undefined;
  const providers = new Map<string, unknown>();
  let source: TriggerSourceWithDeadline | undefined;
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
    provide(point: string, impl: TriggerSourceWithDeadline) {
      providers.set(point, impl);
      source = impl;
    },
  } as unknown as KernelExtensionContext;
  const adapter = await isolatedRevision({
    manifest: {
      name: section.manifest.name,
      version: section.manifest.version,
      sdk: section.manifest.sdk,
      provides: [],
      permissions: staticPermissionDeclarations(section.manifest).permissions,
      setup() {},
    },
    revision: "reviewed-digest",
    section,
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
    readOrgAdmissionPolicy,
    authorize:
      authorize ??
      (async () => (current ? { signal: new AbortController().signal, release() {} } : undefined)),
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
    providers,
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

it.each([
  { unattended: false, accountId: "acting-account" },
  { unattended: true, accountId: "automation-owner" },
])("uses trusted dispatch facts to schedule a tool with unattended=$unattended", async (test) => {
  const adapter = await fixture();
  await adapter.setup();
  const meta = {
    ...call,
    accountId: "acting-account",
    ownerAccountId: "automation-owner",
    conversationId: "sub-agent-conversation",
    rootConversationId: "root-conversation",
  };
  const deadlineAt = performance.now() + 25;
  attachCallScope(meta, {
    runId: "sub-agent-run",
    rootConversationId: "root-conversation",
    step: 1,
    agentVersion: 1,
    unattended: test.unattended,
    deadlineAt,
  });

  await adapter.tool(meta);
  expect(transport.invoke).toHaveBeenCalledExactlyOnceWith(
    "tool:check",
    expect.any(Array),
    expect.objectContaining({
      orgId: "org-a",
      admission: { accountId: test.accountId, conversationId: "root-conversation" },
      deadline: deadlineAt,
    }),
  );
});

it("leaves non-tool callbacks in the org service bucket", async () => {
  transport.register.mockResolvedValue([{ kind: "queue", id: "queue:job", name: "job" }]);
  const adapter = await fixture();
  await adapter.setup();
  await adapter.queue();
  expect(transport.invoke).toHaveBeenCalledExactlyOnceWith(
    "queue:job",
    [{ job: "id" }],
    expect.objectContaining({ orgId: "org-a", admission: undefined, deadline: undefined }),
  );
});

it("passes the current org admission override to serving calls", async () => {
  const initial = { weight: 2, maxShare: 0.25 };
  const updated = { weight: 4, maxShare: 0.5 };
  const read = vi
    .fn<(orgId: string) => Promise<OrgAdmissionPolicy>>()
    .mockResolvedValueOnce(initial)
    .mockResolvedValueOnce(updated);
  const adapter = await fixture(undefined, undefined, undefined, read);
  await adapter.setup();

  await adapter.tool();
  expect(transport.invoke.mock.lastCall?.[2].orgAdmissionPolicy).toEqual(initial);
  await adapter.tool();
  expect(transport.invoke.mock.lastCall?.[2].orgAdmissionPolicy).toEqual(updated);
  expect(read.mock.calls).toEqual([["org-a"], ["org-a"]]);

  adapter.replace();
  await expect(adapter.tool()).rejects.toMatchObject({ code: "refused" });
  expect(read).toHaveBeenCalledTimes(2);
});

it("uses the admission defaults when reading an org override fails", async () => {
  const read = vi
    .fn<(orgId: string) => Promise<OrgAdmissionPolicy>>()
    .mockRejectedValueOnce(new Error("Capacity storage unavailable"));
  const adapter = await fixture(undefined, undefined, undefined, read);
  await adapter.setup();

  await adapter.tool();
  expect(read).toHaveBeenCalledExactlyOnceWith("org-a");
  expect(transport.invoke.mock.lastCall?.[2].orgAdmissionPolicy).toBeUndefined();
});

it("uses the admission defaults after a slow capacity read reaches its time limit", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  const read = vi.fn(() => new Promise<OrgAdmissionPolicy>(() => {}));
  const adapter = await fixture(undefined, undefined, undefined, read);
  await adapter.setup();

  const dispatch = adapter.tool();
  try {
    await vi.advanceTimersByTimeAsync(0);
    expect(read).toHaveBeenCalledExactlyOnceWith("org-a");
    await vi.advanceTimersByTimeAsync(199);
    expect(transport.invoke).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(transport.invoke).toHaveBeenCalledTimes(1);
    await dispatch;
    expect(transport.invoke.mock.lastCall?.[2].orgAdmissionPolicy).toBeUndefined();
  } finally {
    vi.useRealTimers();
  }
});

it("refuses a synchronous org callback that has no resolved config", async () => {
  const adapter = await fixture();
  await adapter.setup();
  const { config: _, ...missing } = call;
  await expect(adapter.tool(missing)).rejects.toMatchObject({ code: "refused" });
  expect(adapter.effective).not.toHaveBeenCalled();
  expect(transport.invoke).not.toHaveBeenCalled();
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
  expect(adapter.effective).not.toHaveBeenCalled();
  expect(transport.invoke).toHaveBeenCalledWith(
    "trigger-source.subjectLink",
    [{ orgId: "org-b", subject }],
    expect.objectContaining({ config: undefined }),
  );
  for (const id of ["trigger-source.visible", "trigger-source.subjectLink"]) {
    expect(transport.invoke).toHaveBeenCalledWith(
      id,
      expect.any(Array),
      expect.objectContaining({ mode: "org", orgId: "org-b" }),
    );
  }
});

it("binds worker callbacks to the worker role even on an API-only replica", async () => {
  transport.register.mockResolvedValue([tool, { kind: "queue", id: "queue:job", name: "job" }]);
  const both = await fixture();
  await both.setup();
  await both.queue();
  expect(both.effective).toHaveBeenCalledExactlyOnceWith("org-a");
  expect(transport.invoke).toHaveBeenCalledWith(
    "queue:job",
    [{ job: "id" }],
    expect.objectContaining({ role: "worker", orgId: "org-a", config: { token: "config-sek" } }),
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
    expect.objectContaining({ role: "worker", orgId: "org-a", config: { token: "config-sek" } }),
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
    [
      {
        orgId: null,
        locale: "en",
        mode: null,
        target: { kind: "extension-deployment", plugin: "isolated" },
      },
    ],
    expect.objectContaining({ role: "api", mode: "setupCheck", config: {} }),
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

it("keeps the kernel's redaction snapshot independent of config mutations by the child", async () => {
  const adapter = await fixture();
  await adapter.setup();
  const root = await mkdtemp(join(tmpdir(), "cap-isolated-config-log-"));
  const requests: Promise<unknown>[] = [];
  let invocation: Invocation | undefined;
  const child = createChildSession(
    root,
    async (method, frame, { signal }) => {
      if (frame instanceof RpcByteChunk || invocation === undefined)
        throw new Error("Unexpected broker frame");
      const task = transport.broker?.(method, frame.args, invocation, signal);
      if (task !== undefined) requests.push(task);
      return task;
    },
    { postgresDir: "/gate" },
  );
  try {
    await writeFile(
      join(root, "index.mjs"),
      `
      export default {
        name: "isolated", version: "1.0.0", sdk: "*", provides: [],
        permissions: { tools: ["check"] },
        setup(ctx) {
          ctx.tools.register({name: "check", description: "Check", inputSchema: {}}, (_input, call) => {
            const original = call.config.token;
            call.config.token = "changed by the child";
            ctx.log.info("Status: " + original);
            return { content: [] };
          });
        },
      };
    `,
    );
    await child.handle(
      "initialize",
      { entry: "index.mjs", nonce: "nonce", mode: "deployment" },
      call.signal,
    );
    const peer = {
      call: (method: string, payload: unknown) =>
        child.handle(method, structuredClone(payload), call.signal),
      close: () => void child.close(),
    };
    const lane = new IsolatedLaneConfig(peer, undefined);
    let version = "";
    transport.invoke.mockImplementationOnce(async (callback, args, scope) => {
      invocation = scope;
      await lane.withVersion(scope.config, call.signal, async (configVersion) => {
        version = configVersion;
        await peer.call("invoke", { callback, invocation: "call", args, configVersion });
      });
      return { content: [] };
    });
    const config = { token: "original-private-token" };
    await adapter.tool({ ...call, config });
    await Promise.all(requests);
    expect(config.token).toBe("original-private-token");
    expect(JSON.parse(adapter.logs[0] ?? "{}")).toMatchObject({
      extensionMessage: "Status: [REDACTED]",
    });
    const telemetry = adapter.logs.join("\n");
    expect(telemetry).not.toContain(config.token);
    expect(telemetry).not.toContain(version);
    expect(telemetry).not.toContain(isolatedConfigFingerprint(undefined, JSON.stringify(config)));
  } finally {
    await child.close();
    await rm(root, { force: true, recursive: true });
  }
});

it("shares one deadline across all trigger visibility batches", async () => {
  transport.register.mockResolvedValue([
    {
      kind: "trigger-source",
      id: "trigger-source",
      events: [],
      visibleId: "trigger-source.visible",
    },
  ]);
  transport.invoke.mockResolvedValueOnce(["account-0"] as never);
  transport.invoke.mockResolvedValueOnce(["account-256"] as never);
  const adapter = await fixture(["worker"]);
  await adapter.setup();
  const deadline = performance.now() + 1_000;
  try {
    const answer = await adapter.source()?.visible(
      {
        orgId: "org-b",
        accountIds: Array.from({ length: 260 }, (_, index) => `account-${index}`),
        subject: { kind: "item", id: "item-1", title: "Item" },
        config: {},
      },
      deadline,
    );
    expect(answer).toEqual(["account-0", "account-256"]);
    expect(transport.invoke).toHaveBeenCalledTimes(2);
    for (const [id, , invocation] of transport.invoke.mock.calls) {
      expect(id).toBe("trigger-source.visible");
      expect(invocation.deadline).toBe(deadline);
    }
  } finally {
    await adapter.dispose();
  }
});

it("releases a grant returned after the codec deadline without admitting the call", async () => {
  transport.register.mockResolvedValue([
    {
      kind: "trigger-source",
      id: "trigger-source",
      events: [],
      visibleId: "trigger-source.visible",
    },
  ]);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  let releaseGrant!: (grant: IsolatedInvocationGrant) => void;
  let enterGrant!: () => void;
  const release = vi.fn();
  const entered = new Promise<void>((resolve) => {
    enterGrant = resolve;
  });
  const grant = new Promise<IsolatedInvocationGrant>((resolve) => {
    releaseGrant = resolve;
  });
  const adapter = await fixture(["worker"], undefined, () => {
    enterGrant();
    return grant;
  });
  try {
    await adapter.setup();
    const pending = adapter.source()?.visible(
      {
        orgId: "org-b",
        accountIds: ["account"],
        subject: { kind: "item", id: "item-1", title: "Item" },
        config: {},
      },
      performance.now() + 25,
    );
    const checked = expect(pending).rejects.toMatchObject({ code: "deadline" });
    await entered;
    await vi.advanceTimersByTimeAsync(25);
    await checked;
    releaseGrant({ release, signal: new AbortController().signal });
    await vi.advanceTimersByTimeAsync(0);
    expect(release).toHaveBeenCalledOnce();
    expect(transport.invoke).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
    await adapter.dispose();
  }
});

it("adapts configuration probes without sending credential values or allowing egress", async () => {
  transport.register.mockResolvedValue([{ kind: "directory", id: "directory", configured: true }]);
  transport.invoke.mockResolvedValueOnce(true as never);
  const adapter = await fixture(["api"]);
  try {
    await adapter.setup();
    const provider = adapter.providers.get("directory@1") as Directory;
    await expect(
      withOrgScope("org-a", () => provider.configured?.({ token: "secret canary" })),
    ).resolves.toBe(true);
    const [id, args, invocation] = transport.invoke.mock.calls[0] ?? [];
    expect(id).toBe("directory.configured");
    expect(args).toEqual([{ config: {}, credentialPresent: { token: true } }]);
    expect(invocation).toMatchObject({
      orgId: "org-a",
      role: "api",
      mode: "org",
      config: {},
      providerProbe: true,
    });
    expect(JSON.stringify(invocation)).not.toContain("secret canary");
  } finally {
    await adapter.dispose();
  }
});

it("dispatches isolated search with the caller's absolute deadline and suppresses only that invocation's logs", async () => {
  transport.register.mockResolvedValue([
    { kind: "web-search", id: "web-search", configured: false },
  ]);
  transport.invoke.mockImplementationOnce(async (_id, args, scope) => {
    const codec = scope.codec;
    if (!codec) throw new Error("Search did not have a codec");
    codec.bindLane({ ...codec.scope, lane: "test-lane" });
    const build = args as unknown as () => unknown[];
    expect(build()).toEqual([
      {
        query: "query canary",
        maxResults: 1,
        orgId: "org-a",
        config: {},
        credentialPresent: { token: true },
      },
    ]);
    expect(scope.config).toEqual({});
    return { results: [] } as never;
  });
  const adapter = await fixture(["worker"]);
  try {
    await adapter.setup();
    const search = adapter.providers.get("web-search@1") as WebSearchProvider;
    const signal = new AbortController().signal;
    const deadline = performance.now() + 1_000;
    toolCallDeadlines.set(signal, deadline);
    await expect(
      search.search({ orgId: "org-a", config: {}, maxResults: 1, query: "query canary", signal }),
    ).resolves.toEqual({ results: [] });
    expect(transport.invoke).toHaveBeenCalledWith(
      "web-search.search",
      expect.any(Function),
      expect.objectContaining({ deadline, orgId: "org-a", role: "worker", privateSearch: true }),
    );
  } finally {
    await adapter.dispose();
  }
});
