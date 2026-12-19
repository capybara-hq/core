import { getEventListeners } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type CounterProvider,
  configJsonSchema,
  type Directory,
  type ExtensionPointRef,
  type IdentitySource,
  identityPolicySchema,
  type PluginExtensionSection,
  type SetupCheckDefinition,
  secret,
  staticManifestOf,
  staticPermissionDeclarations,
  ToolError,
  type ToolHandler,
  type ToolSpec,
  type WebFetchProvider,
  type WebSearchProvider,
} from "@capybara-hq/plugin-sdk";
import type { Redis } from "ioredis";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { STANDARD_CAPACITY } from "../../src/config/capacity-presets.js";
import { KernelConfigSchema } from "../../src/config/schema.js";
import type { KernelExtensionContext } from "../../src/ctx/create-ctx.js";
import type { ExtensionDbCredentials } from "../../src/db/extension-db-pool.js";
import { withServiceEventAttempt } from "../../src/device-access/service-event-attempt.js";
import { ApiError } from "../../src/errors.js";
import { isolatedConfigFingerprint } from "../../src/extensions/effective-config.js";
import { assertIsolatedSection } from "../../src/extensions/isolated/admission.js";
import {
  IsolatedGrantUncertain,
  type IsolatedInvocationGrant,
} from "../../src/extensions/isolated/authorization.js";
import { InvalidOrgCapacityOverride } from "../../src/extensions/isolated/capacity-overrides.js";
import { createChildSession } from "../../src/extensions/isolated/child-session.js";
import { counterCodec } from "../../src/extensions/isolated/codecs/counter.js";
import { identitySourceCodec } from "../../src/extensions/isolated/codecs/identity-source.js";
import { SERVICE_EVENT_CODEC_MS } from "../../src/extensions/isolated/codecs/target-wire.js";
import type { TriggerSourceWithDeadline } from "../../src/extensions/isolated/codecs/trigger-source.js";
import {
  IsolatedLaneColdStart,
  isolatedCallBudget,
  LANE_COLD_START_BUDGET_MS,
} from "../../src/extensions/isolated/cold-start.js";
import {
  ANONYMOUS_IDENTITY_PRINCIPAL,
  fairnessKey,
  type OrgAdmissionPolicy,
} from "../../src/extensions/isolated/fair-queue.js";
import { IsolatedLaneConfig } from "../../src/extensions/isolated/lane-config.js";
import type {
  BrokerCall,
  Invocation,
  IsolatedLaneOptions,
  ServingRole,
} from "../../src/extensions/isolated/lanes.js";
import { IsolatedExtensionQuota } from "../../src/extensions/isolated/lanes.js";
import { IsolationObserver } from "../../src/extensions/isolated/metrics.js";
import {
  gatewayReopenDelay,
  isolatedRevision,
  MAX_GATEWAY_GRANT_REOPENS,
} from "../../src/extensions/isolated/revision.js";
import { IsolatedRpcError, RpcByteChunk } from "../../src/extensions/isolated/rpc.js";
import { ExternalIdentities } from "../../src/identity/external.js";
import { LoginSourcesService } from "../../src/identity/login-sources.js";
import type { SessionStepUp } from "../../src/identity/session-step-up.js";
import { SsoFlow } from "../../src/identity/sso.js";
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
    // a search provider whose key the kernel places (3.3a): its secret `token` is brokered, so
    // the revision fits the isolated tier, and no config version carries the token
    provides: ["web-search@1"],
    requires: [],
    optional: [],
    permissions: {
      tools: ["check"],
      setupChecks: ["check"],
      credentialPlacements: [
        {
          id: "search",
          operation: "web-search.search",
          scheme: "bearer",
          field: "token",
          destination: { kind: "origin", origin: "https://vendor.example" },
          pathPrefix: "/",
          method: "GET",
          placement: { kind: "bearer" },
          purpose: { en: "Place the key", zh: "放置密钥" },
        },
      ],
    },
    config: {
      deployment: [
        { path: "token", secret: true, hot: false },
        { path: "region", secret: false, hot: false },
      ],
    },
  },
  configSchemas: {
    deployment: {
      type: "object",
      properties: { token: { type: "string", "x-secret": true }, region: { type: "string" } },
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
  config: { token: "config-sek", region: "eu" },
  signal: new AbortController().signal,
};

/** The revision's grant admission; `onCheck` marks a cold admission (#2308). */
type Authorize = (
  orgId?: string,
  storage?: { signal: AbortSignal | undefined },
  onCheck?: () => void,
) => Promise<IsolatedInvocationGrant | undefined>;

async function fixture(
  roles: ServingRole[] = ["api", "worker"],
  credentials?: ExtensionDbCredentials,
  authorize?: Authorize,
  readOrgAdmissionPolicy?: (orgId: string) => Promise<OrgAdmissionPolicy | undefined>,
  identity?: {
    section: PluginExtensionSection;
    context: Pick<KernelExtensionContext, "net" | "identityExchangeGrant">;
    network: (url: URL) => Promise<boolean>;
    /** Further test-only admission flags (a conversation target, 5.1e PR 4e). */
    grant?: { conversationTargetFixture: true };
  },
  /** The revision's quota, for tests that bound its preflight slots (#2308). */
  quota: IsolatedExtensionQuota = new IsolatedExtensionQuota(),
) {
  const reviewedSection = identity?.section ?? section;
  let current = true;
  let handler: ToolHandler | undefined;
  let registered: ToolSpec | undefined;
  let setupCheck: SetupCheckDefinition | undefined;
  let queue: ((data: unknown) => unknown) | undefined;
  const providers = new Map<string, unknown>();
  let source: TriggerSourceWithDeadline | undefined;
  let identitySource: IdentitySource | undefined;
  const logs: string[] = [];
  const effective = vi.fn(async () => ({
    ok: true as const,
    config: { token: "config-sek", region: "eu" },
    // where the config came from: a revision with credential placements requires it
    source: "platform" as const,
  }));
  const draining = new AbortController();
  const ctx = {
    signal: new AbortController().signal,
    draining: draining.signal,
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
    provide(point: string, impl: TriggerSourceWithDeadline | IdentitySource) {
      providers.set(point, impl);
      if (point === "identity-source@1") identitySource = impl as IdentitySource;
      else source = impl as TriggerSourceWithDeadline;
    },
    // the credential broker of the fixture's placement holds it; no test sends a request
    net: { fetch: vi.fn() },
    ...identity?.context,
  } as unknown as KernelExtensionContext;
  const observer = new IsolationObserver(
    reviewedSection.manifest.name,
    "reviewed-digest",
    () => "other",
  );
  const policyFailure = vi.spyOn(observer, "capacityOverrideReadFailed");
  const adapter = await isolatedRevision({
    ...(readOrgAdmissionPolicy && { observer }),
    manifest: {
      name: reviewedSection.manifest.name,
      version: reviewedSection.manifest.version,
      sdk: reviewedSection.manifest.sdk,
      provides: staticPermissionDeclarations(reviewedSection.manifest)
        .provides as ExtensionPointRef[],
      permissions: staticPermissionDeclarations(reviewedSection.manifest).permissions,
      setup() {},
    },
    revision: "reviewed-digest",
    section: reviewedSection,
    ...(identity && {
      grant: { identitySourceFixture: true, channelFixture: true, ...identity.grant },
    }),
    identity: {
      login: "extension_login",
      url: "postgresql://extension_login:dedicated-password@localhost/db",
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
    quota,
    cleanupFault() {},
    rls: "enforce",
    databaseTimeouts: { statementMs: 60_000, idleInTransactionMs: 30_000 },
    roles,
    effective,
    readOrgAdmissionPolicy,
    authorize:
      authorize ??
      (async () => (current ? { signal: new AbortController().signal, release() {} } : undefined)),
    broker: {
      plugin: "isolated",
      current: () => current,
      network: identity?.network ?? (async () => false),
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
    /** The instance begins to be disposed (`ctx.beginDispose`): its drain starts. */
    drain: () => draining.abort(),
    tool: (meta = call) => handler?.({}, meta),
    registered: () => registered,
    effective,
    queue: () => withOrgScope("org-a", () => queue?.({ job: "id" })),
    source: () => source,
    providers,
    identitySource: () => identitySource,
    setupCheck: (
      config: unknown = {},
      target?: SetupCheckDefinition extends {
        run(args: infer A): unknown;
      }
        ? A extends { target: infer T }
          ? T
          : never
        : never,
    ) =>
      setupCheck?.run({
        orgId: null,
        config,
        target: target ?? { kind: "extension-deployment", plugin: "isolated", config },
        mode: null,
        locale: "en",
        signal: call.signal,
      }),
    logs,
    policyFailure,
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

it.each([
  { config: { token: "resolved-by-kernel", region: "eu" }, child: { region: "eu" } },
  { config: undefined, child: undefined },
])(
  "passes the caller's resolved config $config without another lookup, without its secrets",
  async ({ config, child }) => {
    const adapter = await fixture();
    await adapter.setup();
    await expect(adapter.tool({ ...call, config })).resolves.toEqual({ content: [] });
    expect(adapter.effective).not.toHaveBeenCalled();
    const [, args, scope] = transport.invoke.mock.lastCall ?? [];
    expect(args?.[1]).not.toHaveProperty("config");
    // the isolated tier hands an extension no secret value (3.3a): the token stays with the kernel
    expect(scope?.config).toEqual(child);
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

it("refuses dispatch on an invalid saved capacity policy and admits a later repaired read", async () => {
  const read = vi
    .fn<(orgId: string) => Promise<OrgAdmissionPolicy>>()
    .mockRejectedValueOnce(
      new ApiError("extension.admission_refused", "Invalid org capacity override"),
    )
    .mockResolvedValueOnce({ weight: 2, maxShare: 0.25 });
  const release = vi.fn();
  const adapter = await fixture(
    undefined,
    undefined,
    async () => ({ signal: new AbortController().signal, release }),
    read,
  );
  await adapter.setup();
  await expect(adapter.tool()).rejects.toMatchObject({ code: "refused" });
  expect(release).toHaveBeenCalledTimes(1);
  expect(adapter.policyFailure).not.toHaveBeenCalled();
  expect(transport.invoke).not.toHaveBeenCalled();
  await adapter.tool();
  expect(transport.invoke.mock.lastCall?.[2].orgAdmissionPolicy).toEqual({
    weight: 2,
    maxShare: 0.25,
  });
});

it("refuses a failed policy read and inherits only after a successful absent read", async () => {
  const release = vi.fn();
  const read = vi
    .fn<() => Promise<OrgAdmissionPolicy | undefined>>()
    .mockRejectedValueOnce(new Error("private-storage-error"))
    .mockResolvedValueOnce(undefined);
  const adapter = await fixture(
    undefined,
    undefined,
    async () => ({ signal: new AbortController().signal, release }),
    read,
  );
  await adapter.setup();
  await expect(adapter.tool()).rejects.toMatchObject({ code: "overloaded" });
  expect(transport.invoke).not.toHaveBeenCalled();
  expect(release).toHaveBeenCalledTimes(1);
  expect(adapter.policyFailure).toHaveBeenCalledExactlyOnceWith("error");
  expect(JSON.parse(adapter.logs[0] ?? "{}")).toMatchObject({
    plugin: "isolated",
    reason: "error",
  });
  expect(adapter.logs.join("")).not.toContain("private-storage-error");
  await adapter.tool();
  expect(transport.invoke).toHaveBeenCalledTimes(1);
  expect(transport.invoke.mock.lastCall?.[2].orgAdmissionPolicy).toBeUndefined();
  expect(release).toHaveBeenCalledTimes(2);
});

it.each(["timeout", "cancelled", "deadline"] as const)(
  "ends a pending policy read on %s without dispatch or late admission",
  async (reason) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    try {
      let resolveLate!: (policy: OrgAdmissionPolicy) => void;
      const late = new Promise<OrgAdmissionPolicy>((resolve) => {
        resolveLate = resolve;
      });
      const saved = { weight: 2, maxShare: 0.25 };
      const release = vi.fn();
      const read = vi
        .fn<() => Promise<OrgAdmissionPolicy>>()
        .mockReturnValueOnce(late)
        .mockResolvedValueOnce(saved);
      const adapter = await fixture(
        undefined,
        undefined,
        async () => ({ signal: new AbortController().signal, release }),
        read,
      );
      await adapter.setup();
      const caller = new AbortController();
      const meta = { ...call, signal: caller.signal };
      if (reason === "deadline")
        attachCallScope(meta, {
          runId: "run",
          rootConversationId: "root",
          step: 1,
          agentVersion: 1,
          unattended: false,
          deadlineAt: performance.now() + 50,
        });
      const dispatch = Promise.resolve(adapter.tool(meta)).catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(reason === "deadline" ? 49 : 199);
      expect(read).toHaveBeenCalledExactlyOnceWith("org-a");
      expect(transport.invoke).not.toHaveBeenCalled();
      expect(release).not.toHaveBeenCalled();
      if (reason === "cancelled") caller.abort();
      await vi.advanceTimersByTimeAsync(1);
      expect(await dispatch).toMatchObject({ code: reason === "timeout" ? "overloaded" : reason });
      expect(release).toHaveBeenCalledTimes(1);
      expect(transport.invoke).not.toHaveBeenCalled();
      if (reason === "timeout") {
        expect(adapter.policyFailure).toHaveBeenCalledExactlyOnceWith("timeout");
        expect(JSON.parse(adapter.logs[0] ?? "{}")).toMatchObject({
          plugin: "isolated",
          reason: "timeout",
        });
      } else {
        expect(adapter.policyFailure).not.toHaveBeenCalled();
        expect(adapter.logs).toEqual([]);
      }
      resolveLate({ weight: 1, maxShare: 1 });
      await vi.advanceTimersByTimeAsync(0);
      expect(transport.invoke).not.toHaveBeenCalled();
      await adapter.tool();
      expect(transport.invoke).toHaveBeenCalledTimes(1);
      expect(transport.invoke.mock.lastCall?.[2].orgAdmissionPolicy).toEqual(saved);
      expect(release).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  },
);

/** A promise and its resolver. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

const coldGrant = (): IsolatedInvocationGrant => ({
  signal: new AbortController().signal,
  release() {},
});

describe("a cold admission's policy read (#2308)", () => {
  /** A grant check that goes to the database (`onCheck`) and is then decided by the test. */
  const coldCheck = () => {
    const decided = deferred<IsolatedInvocationGrant | undefined>();
    const authorize: Authorize = (_org, _storage, onCheck) => {
      onCheck?.();
      return decided.promise;
    };
    return { decided, authorize };
  };
  /** A quota with one preflight slot per org. */
  const oneSlot = () =>
    new IsolatedExtensionQuota(() => ({ ...STANDARD_CAPACITY, preflightsPerOrg: 1 }));

  it("starts with the database grant check and applies only after the grant passes", async () => {
    const { decided, authorize } = coldCheck();
    const saved = { weight: 2, maxShare: 0.25 };
    const read = vi.fn(async () => saved);
    const adapter = await fixture(undefined, undefined, authorize, read);
    await adapter.setup();
    const dispatch = Promise.resolve(adapter.tool());
    await vi.waitFor(() => expect(read).toHaveBeenCalledExactlyOnceWith("org-a"));
    expect(transport.invoke).not.toHaveBeenCalled();
    decided.resolve(coldGrant());
    await dispatch;
    expect(read).toHaveBeenCalledTimes(1);
    expect(transport.invoke.mock.lastCall?.[2].orgAdmissionPolicy).toEqual(saved);
  });

  it("reads after a cached grant as before, so a warm admission still reads once", async () => {
    const order: string[] = [];
    const read = vi.fn(async () => {
      order.push("read");
      return undefined;
    });
    const adapter = await fixture(
      undefined,
      undefined,
      async () => {
        order.push("grant");
        return coldGrant();
      },
      read,
    );
    await adapter.setup();
    await adapter.tool();
    expect(order).toEqual(["grant", "read"]);
  });

  it("starts no read for a warm call whose caller left during its grant check", async () => {
    const caller = new AbortController();
    const read = vi.fn(async () => undefined);
    const adapter = await fixture(
      undefined,
      undefined,
      async () => {
        caller.abort();
        return coldGrant();
      },
      read,
    );
    await adapter.setup();
    await expect(adapter.tool({ ...call, signal: caller.signal })).rejects.toMatchObject({
      code: "cancelled",
    });
    expect(read).not.toHaveBeenCalled();
    expect(transport.invoke).not.toHaveBeenCalled();
  });

  it.each([
    ["denied", () => Promise.resolve(undefined)],
    [
      "unconfirmed",
      () => Promise.reject(new IsolatedGrantUncertain("epoch_unconfirmed", "admission")),
    ],
  ] as const)(
    "never applies, logs or counts a read whose grant is %s mid-flight",
    async (_name, decide) => {
      for (const outcome of ["policy", "invalid", "failed"] as const) {
        transport.invoke.mockClear();
        const grant = deferred<void>();
        const report = vi.fn();
        const read = vi.fn(async (): Promise<OrgAdmissionPolicy> => {
          if (outcome === "invalid") throw new InvalidOrgCapacityOverride(report);
          if (outcome === "failed") throw new Error("private-storage-error");
          return { weight: 9, maxShare: 1 };
        });
        const adapter = await fixture(
          undefined,
          undefined,
          async (_org, _storage, onCheck) => {
            onCheck?.();
            await grant.promise;
            return decide();
          },
          read,
        );
        await adapter.setup();
        const dispatch = Promise.resolve(adapter.tool()).catch((error: unknown) => error);
        // the read settles first; the grant is decided against the call afterwards
        await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(1));
        await Promise.resolve();
        grant.resolve();
        expect(await dispatch).toMatchObject({ code: "refused" });
        expect(transport.invoke).not.toHaveBeenCalled();
        expect(report).not.toHaveBeenCalled();
        expect(adapter.policyFailure).not.toHaveBeenCalled();
        expect(adapter.logs).toEqual([]);
      }
    },
  );

  it("reports a corrupt stored override only once the grant passed", async () => {
    const report = vi.fn();
    const { decided, authorize } = coldCheck();
    const read = vi.fn(async () => {
      throw new InvalidOrgCapacityOverride(report);
    });
    const adapter = await fixture(undefined, undefined, authorize, read);
    await adapter.setup();
    const dispatch = Promise.resolve(adapter.tool()).catch((error: unknown) => error);
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(1));
    await new Promise((resolve) => setImmediate(resolve));
    expect(report).not.toHaveBeenCalled();
    decided.resolve(coldGrant());
    expect(await dispatch).toMatchObject({ code: "refused" });
    expect(report).toHaveBeenCalledTimes(1);
    expect(transport.invoke).not.toHaveBeenCalled();
  });

  it.each(["refused", "passed"] as const)(
    "ends a call whose caller leaves during its early read at once, holding its slot until the read settles (grant %s)",
    async (decision) => {
      const pending = deferred<OrgAdmissionPolicy | undefined>();
      const read = vi.fn(() => pending.promise);
      const checks = vi.fn();
      const first = coldCheck();
      const authorize: Authorize = (org, storage, onCheck) => {
        checks();
        return checks.mock.calls.length === 1
          ? first.authorize(org, storage, onCheck)
          : Promise.resolve(coldGrant());
      };
      const adapter = await fixture(undefined, undefined, authorize, read, undefined, oneSlot());
      await adapter.setup();
      const caller = new AbortController();
      const leaving = Promise.resolve(adapter.tool({ ...call, signal: caller.signal })).catch(
        (error: unknown) => error,
      );
      await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(1));
      caller.abort();
      first.decided.resolve(decision === "passed" ? coldGrant() : undefined);
      expect(await leaving).toMatchObject({
        code: decision === "passed" ? "cancelled" : "refused",
      });
      // the next call of the org waits for the slot the unsettled read holds
      const next = Promise.resolve(adapter.tool({ ...call, signal: new AbortController().signal }));
      await new Promise((resolve) => setImmediate(resolve));
      expect(checks).toHaveBeenCalledTimes(1);
      pending.resolve({ weight: 9, maxShare: 1 });
      await next;
      expect(checks).toHaveBeenCalledTimes(2);
      expect(transport.invoke).toHaveBeenCalledTimes(1);
      // the leaving call's read was never applied: the next call read its own policy
      expect(read).toHaveBeenCalledTimes(2);
    },
  );

  it("never has more early reads in flight than the org's preflight slots", async () => {
    const waiting: Array<() => void> = [];
    let most = 0;
    const read = vi.fn(async () => {
      await new Promise<void>((resolve) => waiting.push(resolve));
      return undefined;
    });
    // every call checks the database and is denied: the hammering a revoked grant sees
    const adapter = await fixture(
      undefined,
      undefined,
      async (_org, _storage, onCheck) => {
        onCheck?.();
        return undefined;
      },
      read,
    );
    await adapter.setup();
    let done = 0;
    const calls = Array.from({ length: 64 }, () =>
      Promise.resolve(adapter.tool())
        .catch((error: unknown) => error)
        .finally(() => {
          done += 1;
        }),
    );
    // let the reads pile up, then settle the ones in flight, until every call has ended and
    // every read has settled
    while (done < calls.length || waiting.length > 0) {
      await vi.waitFor(() => expect(waiting.length > 0 || done === calls.length).toBe(true));
      most = Math.max(most, waiting.length);
      for (const resolve of waiting.splice(0)) resolve();
      await new Promise((resolve) => setImmediate(resolve));
    }
    for (const outcome of await Promise.all(calls))
      expect((outcome as { code?: string }).code).toMatch(/^(refused|overloaded)$/);
    const slots = new IsolatedExtensionQuota().limits().preflightsPerOrg;
    expect(read.mock.calls.length).toBeGreaterThan(0);
    expect(most).toBeGreaterThan(0);
    expect(most).toBeLessThanOrEqual(slots);
  });

  describe("the 200 ms limit counts from the read's start", () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    it("admits a read that settled in time during a grant check longer than the limit", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
      const { decided, authorize } = coldCheck();
      const saved = { weight: 3, maxShare: 0.5 };
      const pending = deferred<OrgAdmissionPolicy>();
      const read = vi.fn(() => pending.promise);
      const adapter = await fixture(undefined, undefined, authorize, read);
      await adapter.setup();
      const dispatch = Promise.resolve(adapter.tool());
      // the read settles 50 ms in; the grant check takes 300 ms
      await vi.advanceTimersByTimeAsync(50);
      expect(read).toHaveBeenCalledTimes(1);
      pending.resolve(saved);
      await vi.advanceTimersByTimeAsync(250);
      decided.resolve(coldGrant());
      await vi.advanceTimersByTimeAsync(0);
      await dispatch;
      expect(transport.invoke.mock.lastCall?.[2].orgAdmissionPolicy).toEqual(saved);
      expect(adapter.policyFailure).not.toHaveBeenCalled();
    });

    it("times out at once a read still pending past the limit when the grant passes", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
      const { decided, authorize } = coldCheck();
      const read = vi.fn(() => new Promise<OrgAdmissionPolicy>(() => {}));
      const adapter = await fixture(undefined, undefined, authorize, read);
      await adapter.setup();
      const dispatch = Promise.resolve(adapter.tool()).catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(250);
      decided.resolve(coldGrant());
      await vi.advanceTimersByTimeAsync(0);
      expect(await dispatch).toMatchObject({ code: "overloaded" });
      expect(adapter.policyFailure).toHaveBeenCalledExactlyOnceWith("timeout");
      expect(transport.invoke).not.toHaveBeenCalled();
    });
  });
});

it("links an invocation to its grant and caller only while it runs (plan 2.7a-4)", async () => {
  const listeners = (signal: AbortSignal) => getEventListeners(signal, "abort").length;
  const grantAbort = new AbortController();
  const adapter = await fixture(undefined, undefined, async () => ({
    signal: grantAbort.signal,
    release() {},
  }));
  await adapter.setup();
  const caller = new AbortController();
  let scope: Invocation | undefined;
  let finish = () => {};
  transport.invoke.mockImplementationOnce(async (_id, _args, invocation) => {
    scope = invocation;
    await new Promise<void>((resolve) => {
      finish = resolve;
    });
    return { content: [] };
  });
  const running = adapter.tool({ ...call, signal: caller.signal });
  await vi.waitFor(() => expect(scope).toBeDefined());
  expect([listeners(grantAbort.signal), listeners(caller.signal)]).toEqual([1, 1]);
  finish();
  await running;
  expect([listeners(grantAbort.signal), listeners(caller.signal)]).toEqual([0, 0]);

  // a revocation of the grant reaches a running invocation at once
  transport.invoke.mockImplementationOnce(async (_id, _args, invocation) => {
    scope = invocation;
    await new Promise<void>((resolve) => {
      finish = resolve;
    });
    return { content: [] };
  });
  scope = undefined;
  const second = adapter.tool({ ...call, signal: new AbortController().signal });
  await vi.waitFor(() => expect(scope).toBeDefined());
  grantAbort.abort(new Error("revoked"));
  expect((scope as Invocation | undefined)?.signal?.reason).toMatchObject({ message: "revoked" });
  finish();
  await second;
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
    expect.objectContaining({ role: "worker", orgId: "org-a", config: { region: "eu" } }),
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
    expect.objectContaining({ role: "worker", orgId: "org-a", config: { region: "eu" } }),
  );
});

async function identitySetupCheckFixture(
  place = "extension-deployment",
  authorize?: () => Promise<IsolatedInvocationGrant | undefined>,
) {
  const platform = { platformOnly: true, description: "Fixture" };
  const schema = z.object({
    clientId: z.string().meta(platform),
    secret: secret(z.string()).meta({ ...platform, secret: true }),
    allowed: z.array(z.string()).meta(platform),
    unlisted: z.string().meta(platform),
  });
  const policy = identityPolicySchema.parse({
    label: { en: "Identity", zh: "身份" },
    authorizeUrl: "https://identity.example/authorize",
    tokenUrl: "https://identity.example/token",
    body: "form",
    clientIdField: "clientId",
    clientSecretField: "secret",
    publicFields: [],
    allowedTenantsField: "allowed",
    pkce: true,
    purpose: { en: "Verify sign-in.", zh: "验证登录。" },
    verification: {
      kind: "oidc",
      issuers: ["https://identity.example"],
      jwksUrl: "https://identity.example/keys",
      algorithms: ["RS256"],
      requiredClaims: [],
    },
    mapping: { subject: "sub", tenant: { kind: "claim", field: "hd" } },
  });
  const manifest = {
    name: "isolated",
    version: "1.0.0",
    sdk: "*",
    provides: ["identity-source@1" as const],
    permissions: { identityPolicy: policy, network: ["identity.example"], setupChecks: ["check"] },
    config: { deployment: schema },
    setup() {},
  };
  transport.register.mockResolvedValue([
    {
      kind: "identity-source",
      id: "identity-source.authorizeUrl",
      callbackId: "identity-source.callback",
    },
    { kind: "setup.check", id: "setup:check", target: "check", place },
  ]);
  const adapter = await fixture(["api"], undefined, authorize, undefined, {
    section: {
      entry: "./index.mjs",
      manifest: staticManifestOf(manifest),
      configSchemas: { deployment: configJsonSchema(schema) },
    },
    context: { net: { fetch: vi.fn() }, identityExchangeGrant: vi.fn() },
    network: async () => false,
  });
  return { ...adapter, policy };
}

describe("an isolated call's method limit starts at its lane (#1519)", () => {
  const METHOD_MS = identitySourceCodec.methods.authorizeUrl.maxTimeoutMs;
  const config = { clientId: "client", secret: "s", allowed: [], unlisted: "u" };
  const args = (signal: AbortSignal) => ({
    signal,
    config,
    redirectUri: "https://capybara.example/callback",
    state: "state-value",
    nonce: "nonce-value",
    codeChallenge: "challenge-value",
    codeChallengeMethod: "S256" as const,
  });

  /** A grant check that answers only when released (a slow first grant read after startup). */
  function slowGrant() {
    let release: () => void = () => {};
    let checking: () => void = () => {};
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const called = new Promise<void>((resolve) => {
      checking = resolve;
    });
    const authorize = vi.fn(async () => {
      checking();
      await released;
      return { signal: new AbortController().signal, release() {} };
    });
    return { authorize, release, called };
  }

  /** As lanes.invoke: the lane is ready, the codec is bound, and the child answers at once. */
  function laneAnswers(policy: { authorizeUrl: string }, seen: { remainingMs?: number }) {
    transport.invoke.mockImplementation((async (
      _callback: string,
      sent: readonly unknown[] | (() => readonly unknown[]),
      scope: Invocation,
    ) => {
      const codec = scope.codec;
      if (!codec) throw new Error("Missing codec admission");
      codec.laneReady();
      codec.bindLane({ ...codec.scope, lane: "test-api-lane" });
      seen.remainingMs = codec.remainingMs();
      const [request] = (typeof sent === "function" ? sent() : sent) as [
        { redirectUri: string; state: string; nonce: string; codeChallenge: string },
      ];
      const url = new URL(policy.authorizeUrl);
      url.search = new URLSearchParams({
        response_type: "code",
        client_id: "client",
        redirect_uri: request.redirectUri,
        state: request.state,
        nonce: request.nonce,
        code_challenge: request.codeChallenge,
        code_challenge_method: "S256",
      }).toString();
      return url.href;
    }) as unknown as Parameters<typeof transport.invoke.mockImplementation>[0]);
  }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
  });
  afterEach(() => {
    vi.useRealTimers();
    transport.invoke.mockImplementation(async () => ({ content: [] }));
  });

  it("answers after a grant check slower than the method limit, and the plugin gets the full limit", async () => {
    const grant = slowGrant();
    const adapter = await identitySetupCheckFixture(undefined, grant.authorize);
    await adapter.setup();
    const seen: { remainingMs?: number } = {};
    laneAnswers(adapter.policy, seen);
    const source = adapter.identitySource();
    if (!source) throw new Error("Identity source is unavailable");
    const pending = Promise.resolve(source.authorizeUrl(args(new AbortController().signal)));
    const outcome = pending.then(
      (url: string) => ({ url }),
      (error: unknown) => ({ error }),
    );
    await grant.called;
    // The kernel's own grant check outlasts the method limit before any lane is involved.
    await vi.advanceTimersByTimeAsync(METHOD_MS + 1);
    grant.release();
    const result = await outcome;
    expect(result).toEqual({ url: expect.stringContaining("https://identity.example/authorize?") });
    // The plugin's limit starts at its lane: no time was banked from the pre-lane phase.
    expect(seen.remainingMs).toBe(METHOD_MS);
  });

  it("ends the pre-lane phase at the lane start budget with a cold start error", async () => {
    const grant = slowGrant();
    const adapter = await identitySetupCheckFixture(undefined, grant.authorize);
    await adapter.setup();
    laneAnswers(adapter.policy, {});
    const source = adapter.identitySource();
    if (!source) throw new Error("Identity source is unavailable");
    let settled = false;
    const outcome = Promise.resolve(source.authorizeUrl(args(new AbortController().signal))).then(
      (url: string) => ({ url }),
      (error: unknown) => ({ error }),
    );
    void outcome.finally(() => {
      settled = true;
    });
    await grant.called;
    await vi.advanceTimersByTimeAsync(LANE_COLD_START_BUDGET_MS - 1);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const { error } = (await outcome) as { error: unknown };
    expect(error).toBeInstanceOf(IsolatedLaneColdStart);
    expect(error).toMatchObject({ code: "deadline", reason: "lane_cold_start" });
    grant.release();
    await vi.advanceTimersByTimeAsync(0);
    // The call never reached a lane.
    expect(transport.invoke).not.toHaveBeenCalled();
  });

  it("still ends at once when the caller aborts during the pre-lane phase", async () => {
    const grant = slowGrant();
    const adapter = await identitySetupCheckFixture(undefined, grant.authorize);
    await adapter.setup();
    laneAnswers(adapter.policy, {});
    const source = adapter.identitySource();
    if (!source) throw new Error("Identity source is unavailable");
    const caller = new AbortController();
    let settled = false;
    const outcome = Promise.resolve(source.authorizeUrl(args(caller.signal))).then(
      (url: string) => ({ url }),
      (error: unknown) => ({ error }),
    );
    void outcome.finally(() => {
      settled = true;
    });
    await grant.called;
    await vi.advanceTimersByTimeAsync(METHOD_MS);
    expect(settled).toBe(false);
    caller.abort();
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(true);
    expect(await outcome).toEqual({ error: expect.objectContaining({ code: "cancelled" }) });
    grant.release();
  });
});

it("gives an isolated identity source's setup checks the policy projection, never a secret", async () => {
  const adapter = await identitySetupCheckFixture();
  await adapter.setup();
  await adapter.setupCheck({
    clientId: "client",
    secret: "host-client-secret",
    allowed: ["team.example"],
    unlisted: "raw-only",
  });
  const [callback, args, scope] = transport.invoke.mock.calls.at(-1) ?? [];
  expect(callback).toBe("setup:check");
  const projection = { clientId: "client", allowed: ["team.example"] };
  // The child reads the config from the call's scope (`ctx.config` and the check's `config`).
  expect(args).toEqual([
    {
      orgId: null,
      locale: "en",
      mode: null,
      target: { kind: "extension-deployment", plugin: "isolated" },
    },
  ]);
  expect(scope).toMatchObject({ mode: "setupCheck", config: projection });
  const sent = JSON.stringify([args, { ...scope, signal: undefined, authoritySignal: undefined }]);
  expect(sent).not.toContain("host-client-secret");
  expect(sent).not.toContain("host-probe-key");
  expect(sent).not.toContain("raw-only");
});

it("registers an isolated identity source's setup checks on the extension page only", async () => {
  const adapter = await identitySetupCheckFixture("channel-connection");
  await expect(adapter.setup()).rejects.toMatchObject({ code: "refused" });
});

it("never forwards a target's config for an isolated identity source, whatever its kind", async () => {
  const adapter = await identitySetupCheckFixture();
  await adapter.setup();
  await adapter.setupCheck(
    { clientId: "client", secret: "host-client-secret", allowed: [], unlisted: "u" },
    { kind: "channel-connection", connectionId: "c1", config: { botToken: "host-bot-token" } },
  );
  const [, args] = transport.invoke.mock.calls.at(-1) ?? [];
  expect(args).toEqual([
    expect.objectContaining({ target: { kind: "channel-connection", connectionId: "c1" } }),
  ]);
  expect(JSON.stringify(args)).not.toContain("host-bot-token");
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

it("never hands an isolated tool a secret config value, and keeps the kernel's copy from the child's mutations", async () => {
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
            ctx.log.info("Status: " + JSON.stringify(call.config));
            call.config.region = "changed by the child";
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
    const config = { token: "original-private-token", region: "eu" };
    await adapter.tool({ ...call, config });
    await Promise.all(requests);
    expect(config).toEqual({ token: "original-private-token", region: "eu" });
    // the child saw the public field only (3.3a): no secret value to leak, redacted or not
    expect(JSON.parse(adapter.logs[0] ?? "{}")).toMatchObject({
      extensionMessage: 'Status: {"region":"eu"}',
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
    // Kernel callers add the lane start budget for the kernel-built isolated point.
    expect(isolatedCallBudget(provider, 2_000)).toBe(2_000 + LANE_COLD_START_BUDGET_MS);
    expect(isolatedCallBudget({ ...provider }, 2_000)).toBe(2_000);
    // membership is by identity: a Proxy whose `has` trap claims every key gets no extra budget
    expect(isolatedCallBudget(new Proxy({}, { has: () => true }), 2_000)).toBe(2_000);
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

it("adapts an isolated counter: observations read on the org lane, probes with presence flags only", async () => {
  const signal = new AbortController().signal;
  transport.register.mockResolvedValue([
    { kind: "counter", id: "counter", readId: "counter.readUsageCounters", configured: true },
  ]);
  const adapter = await fixture(["api"]);
  try {
    await adapter.setup();
    const counter = adapter.providers.get("counter@1") as CounterProvider;
    // only the methods the child registered
    expect(counter.report).toBeUndefined();
    // configured: the projection carries presence flags, never a secret value
    transport.invoke.mockResolvedValueOnce(true as never);
    await expect(
      withOrgScope("org-a", () =>
        (counter.configured as (c: unknown, p?: unknown, o?: string) => Promise<boolean>)(
          { token: "secret canary" },
          undefined,
          "org-a",
        ),
      ),
    ).resolves.toBe(true);
    const [probeId, probeArgs, probe] = transport.invoke.mock.calls.at(-1) ?? [];
    expect(probeId).toBe("counter.configured");
    expect(probeArgs).toEqual([{ config: {}, credentialPresent: { token: true } }]);
    expect(probe).toMatchObject({ orgId: "org-a", providerProbe: true, config: {} });
    expect(JSON.stringify([probeArgs, probe])).not.toContain("secret canary");
    // readUsageCounters: the days cross Control, the org's config is bound by the host
    const days = [
      { day: "2026-12-10", from: "2026-12-10T00:00:00.000Z", to: "2026-12-11T00:00:00.000Z" },
    ];
    const row = {
      day: "2026-12-10",
      metric: "messages",
      unit: "count",
      count: 3,
      observedAt: "2026-12-10T01:00:00.000Z",
    };
    transport.invoke.mockResolvedValueOnce([row] as never);
    const read = counter.readUsageCounters;
    if (!read) throw new Error("readUsageCounters was not adapted");
    await expect(
      read({ orgId: "org-a", tz: "UTC", days, config: { region: "eu" }, signal }),
    ).resolves.toEqual([row]);
    const [readId, readArgs, invocation] = transport.invoke.mock.calls.at(-1) ?? [];
    expect(readId).toBe("counter.readUsageCounters");
    expect(readArgs).toEqual([{ orgId: "org-a", tz: "UTC", days }]);
    expect(invocation).toMatchObject({ orgId: "org-a", role: "api", config: { region: "eu" } });
    // more observations than USAGE_COUNTER_MAX_OBSERVATIONS, or a malformed row: invalid
    transport.invoke.mockResolvedValueOnce(Array.from({ length: 129 }, () => row) as never);
    await expect(
      read({ orgId: "org-a", tz: "UTC", days, config: {}, signal }),
    ).rejects.toMatchObject({ code: "invalid" });
    transport.invoke.mockResolvedValueOnce([{ ...row, metric: "Bad Metric" }] as never);
    await expect(
      read({ orgId: "org-a", tz: "UTC", days, config: {}, signal }),
    ).rejects.toMatchObject({ code: "invalid" });
  } finally {
    await adapter.dispose();
  }
});

it("starts an isolated counter read's method limit at its lane, not before its grant check (#1519)", async () => {
  vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
  try {
    const methodMs = counterCodec.methods.readUsageCounters.maxTimeoutMs;
    let release: () => void = () => {};
    let checking: () => void = () => {};
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const called = new Promise<void>((resolve) => {
      checking = resolve;
    });
    transport.register.mockResolvedValue([
      { kind: "counter", id: "counter", readId: "counter.readUsageCounters", configured: true },
    ]);
    const adapter = await fixture(["api"], undefined, async () => {
      checking();
      await released;
      return { signal: new AbortController().signal, release() {} };
    });
    let remainingMs: number | undefined;
    transport.invoke.mockImplementation((async (
      _callback: string,
      _args: unknown,
      scope: Invocation,
    ) => {
      const codec = scope.codec;
      if (!codec) throw new Error("Missing codec admission");
      codec.laneReady();
      codec.bindLane({ ...codec.scope, lane: "test-api-lane" });
      remainingMs = codec.remainingMs();
      return [];
    }) as unknown as Parameters<typeof transport.invoke.mockImplementation>[0]);
    try {
      await adapter.setup();
      const read = (adapter.providers.get("counter@1") as CounterProvider).readUsageCounters;
      if (!read) throw new Error("readUsageCounters was not adapted");
      const outcome = Promise.resolve(
        read({
          orgId: "org-a",
          tz: "UTC",
          days: [
            { day: "2026-12-10", from: "2026-12-10T00:00:00.000Z", to: "2026-12-11T00:00:00.000Z" },
          ],
          config: {},
          signal: new AbortController().signal,
        }),
      ).then(
        (observations) => ({ observations }),
        (error: unknown) => ({ error }),
      );
      const early = await Promise.race([called.then(() => undefined), outcome]);
      expect(early).toBeUndefined();
      // the kernel's grant check outlasts the read's method limit before any lane is involved
      await vi.advanceTimersByTimeAsync(methodMs + 1);
      release();
      expect(await outcome).toEqual({ observations: [] });
      expect(remainingMs).toBe(methodMs);
    } finally {
      await adapter.dispose();
    }
  } finally {
    vi.useRealTimers();
    transport.invoke.mockImplementation(async () => ({ content: [] }));
  }
});

it("refuses a counter descriptor with neither a read nor a report", async () => {
  transport.register.mockResolvedValue([{ kind: "counter", id: "counter", configured: false }]);
  const adapter = await fixture(["api"]);
  try {
    await expect(adapter.setup()).rejects.toThrow();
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
        config: { region: "eu" },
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

describe("isolated web fetch (3.2e)", () => {
  const page = "héllo ".repeat(20_000);

  it("leases the fetch in a stream slot, gives the provider the org's public config and reads the page from the sink", async () => {
    transport.register.mockResolvedValue([
      { kind: "web-fetch", id: "web-fetch", configured: false },
    ]);
    transport.invoke.mockImplementationOnce(async (_id, args, scope) => {
      const codec = scope.codec;
      if (!codec) throw new Error("Fetch did not have a codec");
      codec.bindLane({ ...codec.scope, lane: "test-lane" });
      // the org's effective config, resolved by the kernel: public fields and the key's presence
      // only (3.3a prerequisite (a)); the key reaches the request through its placement
      expect((args as unknown as () => unknown[])()).toEqual([
        {
          url: "https://example.test/page",
          orgId: "org-a",
          maxChars: 400_000,
          config: { region: "eu" },
          credentialPresent: { token: true },
        },
      ]);
      expect(scope.config).toEqual({});
      expect(scope.work).toBe("stream");
      expect(scope.lease).toEqual({ hardMs: 610_000 });
      // two phases: the lane start budget before the lane is ready, then the method limit (600 s)
      // from the ready lane, capped by the caller's deadline, never by the 60 s unary ceiling
      expect(codec.deadline).toBeLessThanOrEqual(performance.now() + 10_000);
      codec.laneReady();
      expect(codec.deadline).toBe(deadline);
      const bytes = Buffer.from(page, "utf8");
      for (let at = 0; at < bytes.byteLength; at += 64 * 1024)
        codec.sink?.write(bytes.subarray(at, at + 64 * 1024));
      return { finalUrl: "https://example.test/final", chars: [...page].length } as never;
    });
    const adapter = await fixture(["worker"]);
    const signal = new AbortController().signal;
    const deadline = performance.now() + 300_000;
    toolCallDeadlines.set(signal, deadline);
    try {
      await adapter.setup();
      const provider = adapter.providers.get("web-fetch@1") as WebFetchProvider;
      await expect(
        provider.fetch({
          url: "https://example.test/page",
          orgId: "org-a",
          config: { token: "fetch-sek" },
          signal,
        }),
      ).resolves.toEqual({ finalUrl: "https://example.test/final", markdown: page });
      expect(transport.invoke).toHaveBeenCalledWith(
        "web-fetch.fetch",
        expect.any(Function),
        expect.objectContaining({ orgId: "org-a", role: "worker" }),
      );
    } finally {
      await adapter.dispose();
    }
  });

  it("ends a leased fetch as soon as its revision starts to drain, a unary call only at its own end (L2)", async () => {
    transport.register.mockResolvedValue([
      { kind: "web-fetch", id: "web-fetch", configured: true },
    ]);
    const original = transport.invoke.getMockImplementation();
    const started = { fetch: false, configured: false };
    let finishConfigured: (() => void) | undefined;
    transport.invoke.mockImplementation(async (id, _args, scope) => {
      if (id === "web-fetch.configured") {
        started.configured = true;
        await new Promise<void>((resolve) => {
          finishConfigured = resolve;
        });
        return true as never;
      }
      started.fetch = true;
      // a slow provider: it answers only when its call is aborted
      await new Promise<void>((_resolve, reject) =>
        scope.signal?.addEventListener("abort", () => reject(scope.signal?.reason), {
          once: true,
        }),
      );
      return undefined as never;
    });
    const adapter = await fixture(["api", "worker"]);
    try {
      await adapter.setup();
      const provider = adapter.providers.get("web-fetch@1") as WebFetchProvider;
      const fetching = provider
        .fetch({
          url: "https://example.test/slow",
          orgId: "org-a",
          config: {},
          signal: new AbortController().signal,
        })
        .catch((error: unknown) => error);
      const probing = (
        provider as unknown as { configured(config: unknown, p: unknown, orgId: string): unknown }
      ).configured({}, undefined, "org-a");
      await vi.waitFor(() => expect(started).toEqual({ fetch: true, configured: true }));
      adapter.drain();
      expect(await fetching).toBeInstanceOf(Error);
      // the unary probe keeps the drain's time: it is not cut by the drain's start
      finishConfigured?.();
      await expect(probing).resolves.toBe(true);
    } finally {
      if (original) transport.invoke.mockImplementation(original);
      await adapter.dispose();
    }
  });

  it.each([
    { child: "answers unavailable", outcome: () => ({ error: "unavailable" }) },
    {
      // the real tier: a provider that does not catch the refused request fails the invocation
      child: "fails with the broker's refusal",
      outcome: () => {
        throw new IsolatedRpcError("refused");
      },
    },
  ])(
    "reports a fetch past its request bound as an actionable tool error when the child $child",
    async ({ outcome }) => {
      transport.register.mockResolvedValue([
        { kind: "web-fetch", id: "web-fetch", configured: false },
      ]);
      transport.invoke.mockImplementationOnce(async (_id, _args, scope) => {
        const codec = scope.codec;
        if (!codec) throw new Error("Fetch did not have a codec");
        for (let hop = 0; hop < 11; hop++) codec.takeNetFetch();
        return outcome() as never;
      });
      const adapter = await fixture(["worker"]);
      try {
        await adapter.setup();
        const provider = adapter.providers.get("web-fetch@1") as WebFetchProvider;
        const fetching = provider.fetch({
          url: "https://example.test/loop",
          orgId: "org-a",
          config: {},
          signal: new AbortController().signal,
        });
        await expect(fetching).rejects.toBeInstanceOf(ToolError);
        await expect(fetching).rejects.toThrow(/more than 10 network requests/);
      } finally {
        await adapter.dispose();
      }
    },
  );
});

it("fails a fetch whose page did not fit the replica's sink budget as unavailable, whatever the child does (L1)", async () => {
  transport.register.mockResolvedValue([{ kind: "web-fetch", id: "web-fetch", configured: false }]);
  transport.invoke.mockImplementationOnce(async (_id, _args, scope) => {
    const codec = scope.codec;
    if (!codec?.sink) throw new Error("Fetch did not have a sink");
    // the sink refuses a write once the budget is spent
    codec.sink.overloaded = true;
    throw new IsolatedRpcError("overloaded");
  });
  const adapter = await fixture(["worker"]);
  try {
    await adapter.setup();
    const provider = adapter.providers.get("web-fetch@1") as WebFetchProvider;
    await expect(
      provider.fetch({
        url: "https://example.test/big",
        orgId: "org-a",
        config: {},
        signal: new AbortController().signal,
      }),
    ).rejects.toMatchObject({ kind: "unavailable" });
  } finally {
    await adapter.dispose();
  }
});

const authorizeVariants = {
  origin: (url: URL) => {
    url.hostname = "elsewhere.example";
  },
  path: (url: URL) => {
    url.pathname = "/unreviewed";
  },
  http: (url: URL) => {
    url.protocol = "http:";
  },
  extraParameter: (url: URL) => {
    url.searchParams.set("extra", "unreviewed");
  },
  missingState: (url: URL) => {
    url.searchParams.delete("state");
  },
  missingNonce: (url: URL) => {
    url.searchParams.delete("nonce");
  },
  missingChallenge: (url: URL) => {
    url.searchParams.delete("code_challenge");
  },
  wrongClient: (url: URL) => {
    url.searchParams.set("client_id", "another");
  },
  tooLong: (url: URL) => {
    url.searchParams.set("state", "a".repeat(8192));
  },
  hash: (url: URL) => {
    url.hash = "unreviewed";
  },
  userinfo: (url: URL) => {
    url.username = "unreviewed";
  },
};
const oidcCases = [
  "missingNonce",
  "consumer",
  "stringEmailVerified",
  "missingEmailVerified",
  "missingKid",
  "disallowedAlgorithm",
  "expired",
  "wrongAzp",
  "jwksNetworkDenied",
];
const unverifiedEmailCases = ["consumer", "stringEmailVerified", "missingEmailVerified"];
const exchangeErrors = ["exchangeFailure", "exchangeRedirect", "exchangeOversize"];
/** Refusals by policy: the kernel's allowed tenants, or the plugin's closed refusal. */
const accountRefusals = [
  "disallowedTenant",
  "disallowedTenantSwallowed",
  "childRefused",
  "childRefusedAfterEvidence",
];
/** A child trying to send anything but the closed refusal: a provider error. */
const forgedRefusals = ["childRefusedText", "childRefusedExtra"];
/** Text a hostile or careless plugin puts in its refusal: it never reaches a response or a log. */
const REFUSAL_TEXT = "custom refusal <b>text</b>";

it.each([
  "success",
  "revisionChanged",
  "configChanged",
  "wrongTenant",
  "disallowedTenant",
  "disallowedTenantSwallowed",
  "childRefused",
  "childRefusedAfterEvidence",
  ...forgedRefusals,
  "revokedDuringExchange",
  "revokedBeforeEvidence",
  "exchangeNetworkDenied",
  "profileNetworkDenied",
  ...exchangeErrors,
  ...Object.keys(authorizeVariants),
  ...oidcCases.filter((kind) => kind !== "missingNonce"),
])("enforces isolated SSO for %s", async (scenario) => {
  const root = await mkdtemp(join(tmpdir(), "cap-isolated-identity-"));
  const key = "host-client-secret";
  const issuer = "https://identity.example";
  const oidc = oidcCases.includes(scenario);
  const rsa = oidc ? await generateKeyPair("RS256") : undefined;
  const jwksUrl = `${issuer}/jwks`;
  const profileUrl = `${issuer}/profile`;
  let nonce = "";
  const policy = identityPolicySchema.parse({
    label: { en: "Identity", zh: "身份" },
    tenant: { label: { en: "Tenant", zh: "租户" }, neverTrusted: ["consumer"] },
    ...((scenario === "disallowedTenant" || scenario === "disallowedTenantSwallowed") && {
      allowedTenantsField: "allowed",
    }),
    authorizeUrl: "https://identity.example/authorize",
    tokenUrl: "https://identity.example/token",
    body: "json",
    clientIdField: "clientId",
    clientSecretField: "secret",
    publicFields: ["forge"],
    pkce: true,
    purpose: { en: "Verify sign-in.", zh: "验证登录。" },
    verification: oidc
      ? { kind: "oidc", issuers: [issuer], jwksUrl, algorithms: ["RS256"], requiredClaims: [] }
      : {
          kind: "profile",
          profileUrl,
          envelope: "data",
          expectedTenantField: "tenant",
          requiredClaims: ["id", "tenant"],
        },
    mapping: oidc
      ? {
          subject: "sub",
          tenant: { kind: "claim", field: "hd", fallback: "consumer" },
          email: "email",
          emailVerified: "email_verified",
        }
      : { subject: "id", tenant: { kind: "claim", field: "tenant" } },
  });
  const platform = { platformOnly: true, description: "Fixture" };
  const schema = z.object({
    clientId: z.string().meta(platform),
    secret: secret(z.string()).meta({ ...platform, secret: true }),
    tenant: z.string().meta(platform),
    forge: z.boolean().meta(platform),
    allowed: z.array(z.string()).meta(platform),
  });
  const manifest = {
    name: "isolated",
    version: "1.0.0",
    sdk: "*",
    provides: ["identity-source@1" as const],
    permissions: { identityPolicy: policy },
    config: { deployment: schema },
    setup() {},
  };
  const config = {
    clientId: "client",
    secret: key,
    tenant: "team",
    forge: false,
    allowed: ["other"],
  };
  const expectedToken = "host-access-token";
  const recordedVerifiers: string[] = [];
  const grant = new AbortController();
  const network = vi.fn(
    async (url: URL) =>
      !(
        (scenario === "exchangeNetworkDenied" && url.href === policy.tokenUrl) ||
        (scenario === "profileNetworkDenied" && url.href === profileUrl) ||
        (scenario === "jwksNetworkDenied" && url.href === jwksUrl)
      ),
  );
  const request = vi.fn<KernelExtensionContext["net"]["fetch"]>(async (destination, init) => {
    if (destination === policy.tokenUrl) {
      expect(init?.redirect).toBe("error");
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      expect(body).toMatchObject({ code: "host-code", client_secret: key });
      expect(body.code_verifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
      recordedVerifiers.push(String(body.code_verifier));
      if (scenario === "revokedDuringExchange") grant.abort();
      if (scenario === "exchangeFailure") return new Response(key, { status: 502 });
      if (scenario === "exchangeRedirect")
        return new Response(key, {
          status: 302,
          headers: { location: `${issuer}/unreviewed` },
        });
      if (scenario === "exchangeOversize") return new Response(key.repeat(8_192));
      if (rsa) {
        const claims = {
          nonce,
          ...(scenario !== "consumer" && { hd: "team" }),
          email: "known@example.com",
          ...(scenario !== "missingEmailVerified" && {
            email_verified: scenario === "stringEmailVerified" ? "true" : true,
          }),
          ...(scenario === "wrongAzp" && { azp: "another-client" }),
        };
        const algorithm = scenario === "disallowedAlgorithm" ? "HS256" : "RS256";
        const jwt = await new SignJWT(claims)
          .setProtectedHeader({
            alg: algorithm,
            kid: scenario === "missingKid" ? "other" : "active",
          })
          .setSubject("verified")
          .setIssuer(issuer)
          .setAudience("client")
          .setIssuedAt()
          .setExpirationTime(scenario === "expired" ? "1 minute ago" : "2m")
          .sign(algorithm === "RS256" ? rsa.privateKey : new Uint8Array(32));
        return Response.json({ id_token: jwt });
      }
      return Response.json({ access_token: expectedToken, token_type: "Bearer" });
    }
    if (destination === jwksUrl && rsa) {
      return Response.json({ keys: [{ ...(await exportJWK(rsa.publicKey)), kid: "active" }] });
    }
    expect(destination).toBe(profileUrl);
    expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${expectedToken}`);
    return Response.json({
      data: { id: "verified", tenant: scenario === "wrongTenant" ? "other" : "team" },
    });
  });
  const identityExchangeGrant = vi.fn(async () => grant.signal);
  const adapter = await fixture(["api"], undefined, undefined, undefined, {
    section: {
      entry: "./index.mjs",
      manifest: staticManifestOf(manifest),
      configSchemas: { deployment: configJsonSchema(schema) },
    },
    context: { net: { fetch: request }, identityExchangeGrant },
    network,
  });
  let bound: Invocation | undefined;
  const brokerReplies: unknown[] = [];
  const brokerErrors: unknown[] = [];
  const calls: unknown[] = [];
  const callbackReplies: unknown[] = [];
  const child = createChildSession(root, async (method, frame, { signal }) => {
    if (!bound || frame instanceof RpcByteChunk || !transport.broker) {
      throw new Error("Unexpected broker frame");
    }
    try {
      const result = await transport.broker(method, frame.args, bound, signal);
      brokerReplies.push(result);
      if (scenario === "revokedBeforeEvidence") grant.abort();
      return structuredClone(result);
    } catch (error) {
      brokerErrors.push(error);
      throw error;
    }
  });
  try {
    await writeFile(
      join(root, "index.mjs"),
      `
      export default {
        name: "isolated", version: "1.0.0", sdk: "*", provides: ["identity-source@1"],
        permissions: { identityPolicy: ${JSON.stringify(policy)} },
        setup(ctx) {
          ctx.provide("identity-source@1", {
            label: { en: "Worker label", zh: "子进程标签" },
            async authorizeUrl({config, redirectUri, state, nonce, codeChallenge, codeChallengeMethod}) {
              const url = new URL("https://identity.example/authorize");
              url.search = new URLSearchParams({response_type: "code", client_id: config.clientId,
                redirect_uri: redirectUri, state, code_challenge: codeChallenge,
                code_challenge_method: codeChallengeMethod,
                ...(${oidc} && {nonce})}).toString();
              return url.href;
            },
            async callback({exchange, config}) {
              const scenario = ${JSON.stringify(scenario)};
              const refusal = () => {
                const error = new Error(${JSON.stringify(REFUSAL_TEXT)});
                error.name = "IdentitySourceRefused";
                return error;
              };
              if (scenario === "childRefused") throw refusal();
              let evidence;
              try {
                ({ evidence } = await ctx.net.exchangeIdentity(exchange));
              } catch (error) {
                if (scenario === "disallowedTenantSwallowed") return { evidence: "0".repeat(32) };
                throw error;
              }
              if (scenario === "childRefusedAfterEvidence") throw refusal();
              if (scenario === "childRefusedText") return { refused: ${JSON.stringify(REFUSAL_TEXT)} };
              if (scenario === "childRefusedExtra") {
                return { refused: "account_not_allowed", message: ${JSON.stringify(REFUSAL_TEXT)} };
              }
              if (config.forge) return { source: "isolated:team", tenantId: "team", externalId: "forged" };
              return { evidence };
            },
          });
        },
      };
    `,
    );
    const initialized = (await child.handle(
      "initialize",
      {
        entry: "index.mjs",
        nonce: "start",
        mode: "deployment",
      },
      call.signal,
    )) as { callbacks: unknown };
    transport.register.mockResolvedValue(initialized.callbacks);
    transport.invoke.mockImplementation((async (
      callback,
      arg: readonly unknown[] | (() => readonly unknown[]),
      scope,
    ) => {
      const codec = scope.codec;
      if (!codec) throw new Error("Missing codec admission");
      const deadline = scope.deadline;
      expect(deadline).toBe(codec.deadline);
      expect(scope.config).toBeUndefined();
      // start and callback queue under the sign-in principal, never the deployment's service one
      expect(fairnessKey(undefined, scope.admission).principal).toBe(ANONYMOUS_IDENTITY_PRINCIPAL);
      codec.bindLane({ ...codec.scope, lane: "test-api-lane" });
      bound = scope;
      try {
        const args = typeof arg === "function" ? arg() : arg;
        calls.push(args);
        const reply = await child.handle(
          "invoke",
          {
            callback,
            invocation: codec.scope.invocation,
            args: structuredClone(args),
          },
          call.signal,
        );
        if (callback === "identity-source.callback") callbackReplies.push(reply);
        if (
          callback === "identity-source.authorizeUrl" &&
          Object.hasOwn(authorizeVariants, scenario)
        ) {
          const url = new URL(String(reply));
          authorizeVariants[scenario as keyof typeof authorizeVariants](url);
          return url.href;
        }
        return reply;
      } finally {
        bound = undefined;
      }
    }) as Parameters<typeof transport.invoke.mockImplementation>[0]);
    await adapter.setup();
    const source = adapter.identitySource();
    if (!source) throw new Error("Identity source is unavailable");
    expect(source.label).toEqual(policy.label);
    const states = new Map<string, string>();
    const redis = {
      async set(key: string, value: string) {
        states.set(key, value);
      },
      async getdel(key: string) {
        const value = states.get(key);
        states.delete(key);
        return value ?? null;
      },
    } as unknown as Redis;
    const kernel = KernelConfigSchema.parse({
      db: { url: "postgresql://fixture@localhost/db" },
      redis: { url: "redis://localhost" },
      masterKey: Buffer.alloc(32, 7).toString("base64"),
      http: { publicUrl: "https://capybara.example" },
      marketplaces: { official: { enabled: false } },
    });
    const active = { sha256: "reviewed-digest", configHash: "current-config" };
    const current = () =>
      active as ReturnType<import("../../src/extensions/registry.js").ExtensionRegistry["current"]>;
    const decideSignIn = vi.fn(async (identity: unknown) => ({
      identity,
      decision: { kind: "signin", accountId: "verified-account" },
    }));
    const verifySso = vi.fn();
    const createLinkTicket = vi.fn(async () => "password-link-ticket");
    const ssoLogs: string[] = [];
    const logger = createLogger("warn", { write: (line: string) => ssoLogs.push(line) });
    const emailCheck = unverifiedEmailCases.includes(scenario);
    const settings = {
      plugin: "isolated",
      enabled: true,
      signUp: emailCheck ? ("link" as const) : ("create" as const),
      trustedTenants: ["consumer", "team"],
    };
    const selectFrom = vi.fn((table: string) => {
      if (table !== "identities") throw new Error("Untrusted email reached the account lookup");
      return {
        select: () => ({
          where: () => ({ where: () => ({ executeTakeFirst: async () => undefined }) }),
        }),
      };
    });
    const insertInto = vi.fn();
    const db = { selectFrom, insertInto } as unknown as ConstructorParameters<
      typeof ExternalIdentities
    >[0];
    const tx = { run: (run: () => Promise<unknown>) => run() } as ConstructorParameters<
      typeof ExternalIdentities
    >[1];
    const identityLock = { lock: async () => {} } as unknown as ConstructorParameters<
      typeof ExternalIdentities
    >[2];
    const loginSources = new LoginSourcesService(
      db,
      tx,
      {
        current,
        declared: () => undefined,
        list: () => [{ plugin: "isolated", capability: "identity-source@1", impl: source }],
      } as unknown as ConstructorParameters<typeof LoginSourcesService>[2],
      { get: () => kernel },
      logger,
    );
    vi.spyOn(loginSources, "get").mockResolvedValue(settings);
    const external = emailCheck
      ? new ExternalIdentities(db, tx, identityLock, loginSources)
      : ({ decideSignIn } as unknown as ExternalIdentities);
    const flow = () =>
      new SsoFlow(
        redis,
        { get: () => kernel },
        { current, deploymentConfig: () => config },
        {
          enabled: async () => [
            {
              plugin: "isolated",
              source,
              settings,
            },
          ],
        },
        external,
        { create: createLinkTicket },
        logger,
        { verifySso } as unknown as SessionStepUp,
      );
    const first = flow();
    const sibling = flow();
    const binding = "browser-binding";
    const expectNoIdentityEffects = () => {
      expect(decideSignIn).not.toHaveBeenCalled();
      expect(createLinkTicket).not.toHaveBeenCalled();
      expect(verifySso).not.toHaveBeenCalled();
      expect(insertInto).not.toHaveBeenCalled();
    };
    const authorize = async () => {
      const url = new URL(await first.start("isolated", "/", binding));
      nonce = url.searchParams.get("nonce") ?? "";
      return url.searchParams.get("state") ?? "";
    };
    if (Object.hasOwn(authorizeVariants, scenario)) {
      expect(await first.start("isolated", "/", binding)).toContain("error=sso.unavailable");
      expect(states.size).toBe(0);
      expect(request).not.toHaveBeenCalled();
      expectNoIdentityEffects();
      return;
    }
    const state = await authorize();
    expect(state).toMatch(/^[A-Za-z0-9_-]{43}$/);
    if (scenario !== "success") {
      if (scenario === "revisionChanged") active.sha256 = "other-revision";
      if (scenario === "configChanged") active.configHash = "other-config";
      const response = await sibling.callback("isolated", { state, code: "host-code" }, binding);
      if (emailCheck) {
        expect(response).toEqual({ ok: true, kind: "link_page", ticket: "password-link-ticket" });
        expect(createLinkTicket).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            identity: expect.objectContaining(
              scenario === "consumer" ? { tenantId: "consumer" } : { emailVerified: false },
            ),
          }),
        );
        expect(selectFrom).toHaveBeenCalledExactlyOnceWith("identities");
        expect(insertInto).not.toHaveBeenCalled();
        expect(verifySso).not.toHaveBeenCalled();
      } else {
        const bindingChanged = scenario === "revisionChanged" || scenario === "configChanged";
        expect(response).toMatchObject({
          ok: false,
          error: bindingChanged
            ? "sso.state_invalid"
            : accountRefusals.includes(scenario)
              ? "sso.account_not_allowed"
              : "sso.provider_error",
        });
        // a refusal's text crosses neither the RPC reply, the response nor the logs
        expect(
          JSON.stringify({ response, brokerReplies, callbackReplies, logs: adapter.logs, ssoLogs }),
        ).not.toContain(REFUSAL_TEXT);
        // the SSO log names who refused, with a closed value
        if (accountRefusals.includes(scenario)) {
          const by = scenario.startsWith("disallowedTenant") ? "allowed_tenants" : "plugin";
          expect(ssoLogs.join("\n")).toContain(`"by":"${by}"`);
        }
        // the plugin's refusal crosses as the one closed reply; a forged one never leaves the child
        if (scenario === "childRefused" || scenario === "childRefusedAfterEvidence") {
          expect(callbackReplies).toEqual([{ refused: "account_not_allowed" }]);
        }
        if (forgedRefusals.includes(scenario)) expect(callbackReplies).toEqual([]);
        if (bindingChanged || scenario === "exchangeNetworkDenied") {
          expect(request).not.toHaveBeenCalled();
        }
        if (scenario === "profileNetworkDenied" || scenario === "jwksNetworkDenied") {
          const destination = scenario === "profileNetworkDenied" ? profileUrl : jwksUrl;
          expect(network).toHaveBeenCalledWith(new URL(destination));
          expect(request.mock.calls.map(([url]) => url)).toEqual([policy.tokenUrl]);
        }
        if (exchangeErrors.includes(scenario)) {
          expect(request).toHaveBeenCalledTimes(1);
          expect(brokerReplies).toEqual([]);
          expect(brokerErrors).toEqual([expect.objectContaining({ code: "refused" })]);
          expect(String(brokerErrors[0])).not.toContain(key);
          expect(adapter.logs).toHaveLength(1);
          expect(adapter.logs[0]).toContain('"stage":"exchange"');
          expect(adapter.logs[0]).not.toContain(key);
        }
        if (scenario === "missingKid") {
          expect(request.mock.calls.filter(([url]) => url === jwksUrl)).toHaveLength(2);
        }
        expectNoIdentityEffects();
      }
      return;
    }
    await expect(
      sibling.callback("isolated", { state, code: "host-code" }, binding),
    ).resolves.toMatchObject({
      ok: true,
      kind: "signin",
      accountId: "verified-account",
    });
    expect(decideSignIn).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ externalId: "verified", source: "isolated:team" }),
      { intent: "signin", signUp: "create" },
    );
    decideSignIn.mockClear();
    await expect(
      first.callback("isolated", { state, code: "host-code" }, binding),
    ).resolves.toEqual({
      ok: false,
      error: "sso.state_invalid",
    });
    expect(decideSignIn).not.toHaveBeenCalled();
    expect(createLinkTicket).not.toHaveBeenCalled();
    expect(verifySso).not.toHaveBeenCalled();

    config.forge = true;
    const hostileState = await authorize();
    await expect(
      sibling.callback("isolated", { state: hostileState, code: "host-code" }, binding),
    ).resolves.toMatchObject({ ok: false, error: "sso.provider_error" });
    expect(decideSignIn).not.toHaveBeenCalled();
    expect(createLinkTicket).not.toHaveBeenCalled();
    expect(verifySso).not.toHaveBeenCalled();
    expect(request).toHaveBeenCalledTimes(4);
    expect(network.mock.calls.map(([url]) => url.href)).toEqual([
      policy.tokenUrl,
      profileUrl,
      policy.tokenUrl,
      profileUrl,
    ]);
    const exposed = JSON.stringify({ calls, brokerReplies });
    expect(exposed).not.toMatch(/host-client-secret|host-access-token|host-code/);
    expect(recordedVerifiers).toHaveLength(2);
    for (const verifier of recordedVerifiers) expect(exposed).not.toContain(verifier);
  } finally {
    await child.close();
    await adapter.dispose();
    await rm(root, { force: true, recursive: true });
  }
});

async function channelAdapter(
  role: ServingRole,
  authorize: () => Promise<IsolatedInvocationGrant | undefined> = async () => ({
    signal: new AbortController().signal,
    confirm: async () => true,
    release() {},
  }),
  readOrgAdmissionPolicy?: (orgId: string) => Promise<OrgAdmissionPolicy | undefined>,
) {
  const connectionSchema = z.object({});
  const schema = configJsonSchema(connectionSchema);
  transport.register.mockResolvedValue([
    {
      kind: "channel",
      id: "channel",
      schema,
      features: { cards: false, threads: false, edit: false },
      webhook: false,
      sendFile: false,
    },
  ]);
  const adapter = await fixture([role], undefined, authorize, readOrgAdmissionPolicy, {
    section: {
      entry: "./index.mjs",
      manifest: staticManifestOf({
        name: "isolated",
        sdk: "*",
        version: "1.0.0",
        provides: ["channel@1"],
        channelConnectionSchema: connectionSchema,
        setup() {},
      }),
      configSchemas: { channel: schema },
    },
    context: { net: { fetch: vi.fn() }, identityExchangeGrant: vi.fn() },
    network: async () => false,
  });
  return adapter;
}
it.each(["api", "gateway"] as const)(
  "leases a channel connection only on a gateway (local role %s)",
  async (role) => {
    const adapter = await channelAdapter(role);
    try {
      await adapter.setup();
      const provider = adapter.providers.get(
        "channel@1",
      ) as import("@capybara-hq/plugin-sdk").Channel;
      // Even on the gateway a premature return must fail and release the lease.
      await expect(
        withOrgScope("org-a", () =>
          provider.connect({
            config: {},
            connectionId: "one",
            signal: new AbortController().signal,
            onEvent: async () => {},
          }),
        ),
      ).rejects.toThrow();
      if (role === "api") expect(transport.invoke).not.toHaveBeenCalled();
      else
        expect(transport.invoke.mock.lastCall?.[2]).toMatchObject({
          role: "gateway",
          orgId: "org-a",
          work: "stream",
          lease: { hardMs: expect.any(Number) },
        });
    } finally {
      await adapter.dispose();
    }
  },
);

it.each(["deadline", "budget"])(
  "waits for the previous gateway term to settle before renewal on %s",
  async (cause) => {
    const adapter = await channelAdapter("gateway");
    await adapter.setup();
    const channel = adapter.providers.get("channel@1") as import("@capybara-hq/plugin-sdk").Channel;
    const holder = new AbortController();
    let release!: () => void;
    const cleanup = new Promise<void>((resolve) => {
      release = resolve;
    });
    const active: string[] = [];
    let overlap = false;
    const request = vi.fn(async () => Response.json({ ok: true }));
    const api = {
      configVersion: "one",
      credentialPresent: {},
      request,
      upload: vi.fn(),
      openSocket: vi.fn(),
    };
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const invoke = async (_id: string, _args: readonly unknown[], scope: Invocation) => {
      if (active.length) overlap = true;
      if (!scope.codec || !scope.signal) throw new Error("Missing term");
      active.push(scope.codec.scope.invocation);
      await new Promise<void>((resolve) =>
        scope.signal?.addEventListener("abort", () => resolve(), { once: true }),
      );
      await cleanup;
      active.pop();
      throw new Error("term ended");
    };
    transport.invoke.mockImplementationOnce(invoke).mockImplementationOnce(invoke);
    const running = withOrgScope("org-a", () =>
      channel.connect({
        signal: holder.signal,
        connectionId: "one",
        config: {},
        broker: api,
        onEvent: async () => {},
      }),
    );
    try {
      await vi.advanceTimersByTimeAsync(0);
      const first = transport.invoke.mock.lastCall?.[2];
      if (!first?.codec || !first.signal) throw new Error("Missing initial term");
      const codec = first.codec;
      const sender = { ...codec.scope, lane: "lane" };
      codec.laneReady();
      codec.bindLane(sender);
      if (cause === "deadline") {
        await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1000 - 60001);
        expect(first.signal.aborted).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
      } else {
        const broker = transport.broker;
        if (!broker) throw new Error("Missing broker");
        const call = (source: typeof sender) =>
          broker(
            "broker.channel.request",
            [{ platform: "telegram", method: "getUpdates" }, null],
            first,
            holder.signal,
            source,
          );
        await expect(call({ ...sender, orgId: "foreign" })).rejects.toThrow();
        await expect(call({ ...sender, role: "api" })).rejects.toThrow();
        expect(codec.netFetchCount.count).toBe(0);
        for (let n = 0; n < 65535; n++) codec.takeNetFetch();
        expect(first.signal.aborted).toBe(false);
        await expect(call(sender)).rejects.toThrow();
        expect(codec.netFetchCount.count).toBe(65536);
        expect(request).not.toHaveBeenCalled();
      }
      expect(first.signal.aborted).toBe(true);
      await vi.advanceTimersByTimeAsync(0);
      expect(transport.invoke).toHaveBeenCalledTimes(1);
      release();
      await vi.advanceTimersByTimeAsync(0);
      expect(transport.invoke).toHaveBeenCalledTimes(2);
      expect(overlap).toBe(false);
      const next = transport.invoke.mock.lastCall?.[2];
      if (!next?.codec) throw new Error("Missing replacement term");
      expect(next.codec.scope.invocation).not.toBe(sender.invocation);
      expect(next.codec.netFetchCount.count).toBe(0);
    } finally {
      release();
      holder.abort();
      vi.useRealTimers();
      await running;
      await adapter.dispose();
    }
  },
);

it.each(["invalid event", "first confirmation", "second confirmation", "deadline check"])(
  "renews a consumed gateway callback after a failed %s and accepts a valid event",
  async (cause) => {
    const adapter = await channelAdapter("gateway");
    await adapter.setup();
    const channel = adapter.providers.get("channel@1") as import("@capybara-hq/plugin-sdk").Channel;
    const holder = new AbortController();
    const received: string[] = [];
    const event = { type: "directory_changed", tenantId: "valid" };
    const invoke = async (_id: string, _args: readonly unknown[], scope: Invocation) => {
      const { codec, channel: exchange, signal } = scope;
      if (!codec || !exchange || !signal) throw new Error("Missing channel");
      const sender = { ...codec.scope, lane: "gateway" };
      codec.laneReady();
      codec.bindLane(sender);
      const key = exchange.request(codec).callback;
      if (transport.invoke.mock.calls.length === 1) {
        let checks = 0;
        const confirm = async () => {
          checks++;
          if (cause === "deadline check" && checks === 2) codec.close();
          return !(
            (cause === "first confirmation" && checks === 1) ||
            (cause === "second confirmation" && checks === 2)
          );
        };
        await expect(
          exchange.accept(
            codec,
            sender,
            key,
            cause === "invalid event" ? {} : { ...event, tenantId: "initial" },
            signal,
            confirm,
          ),
        ).rejects.toThrow();
        throw new Error("Term ended");
      }
      await exchange.accept(codec, sender, key, event, signal, async () => true);
      holder.abort();
      throw new Error("Done");
    };
    transport.invoke.mockImplementationOnce(invoke).mockImplementationOnce(invoke);
    try {
      await withOrgScope("org-a", () =>
        channel.connect({
          config: {},
          connectionId: "one",
          signal: holder.signal,
          onEvent: async (event) => {
            if (event.type === "directory_changed") received.push(event.tenantId);
          },
        }),
      );
      expect(received.at(-1)).toBe("valid");
      expect(transport.invoke).toHaveBeenCalledTimes(2);
    } finally {
      holder.abort();
      transport.invoke.mockReset();
      await adapter.dispose();
    }
  },
);

it.each([false, true])(
  "caps failed gateway renewals and resets after progress (%s)",
  async (progress) => {
    const adapter = await channelAdapter("gateway");
    await adapter.setup();
    const provider = adapter.providers.get(
      "channel@1",
    ) as import("@capybara-hq/plugin-sdk").Channel;
    const holder = new AbortController();
    const invoke = async (_id: string, _args: readonly unknown[], scope: Invocation) => {
      const { codec, channel, signal } = scope;
      if (!codec || !channel || !signal) throw new Error("Missing channel");
      const sender = { ...codec.scope, lane: "gateway" };
      codec.laneReady();
      codec.bindLane(sender);
      let key = channel.request(codec).callback;
      const submit = (tenantId: string) =>
        channel.accept(
          codec,
          sender,
          key,
          { type: "directory_changed", tenantId },
          signal,
          async () => true,
        );
      if (progress && transport.invoke.mock.calls.length === 3) key = await submit("accepted");
      await submit("unavailable");
      throw new Error("Unexpected success");
    };
    // Supply a finite number of failing calls even if the cap regresses.
    for (let i = 0; i < 9; i++) transport.invoke.mockImplementationOnce(invoke);
    try {
      await expect(
        withOrgScope("org-a", () =>
          provider.connect({
            config: {},
            connectionId: "one",
            signal: holder.signal,
            onEvent: async (event) => {
              if (event.type !== "directory_changed" || event.tenantId !== "accepted")
                throw new Error("Queue unavailable");
            },
          }),
        ),
      ).rejects.toThrow();
      expect(transport.invoke).toHaveBeenCalledTimes(progress ? 7 : 4);
    } finally {
      holder.abort();
      transport.invoke.mockReset();
      await adapter.dispose();
    }
  },
);

const granted = (): IsolatedInvocationGrant => ({
  signal: new AbortController().signal,
  confirm: async () => true,
  release() {},
});

/** Opens a gateway connection on fake timers, the reopen delay at its bound; `ended` reports how connect ended. */
async function gateway(
  authorize: () => Promise<IsolatedInvocationGrant | undefined>,
  readOrgAdmissionPolicy?: (orgId: string) => Promise<OrgAdmissionPolicy | undefined>,
) {
  const adapter = await channelAdapter("gateway", authorize, readOrgAdmissionPolicy);
  await adapter.setup();
  const provider = adapter.providers.get("channel@1") as import("@capybara-hq/plugin-sdk").Channel;
  const holder = new AbortController();
  const random = vi.spyOn(Math, "random").mockReturnValue(1);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  let ended: { ok: true } | { ok: false; error: unknown } | undefined;
  const running = withOrgScope("org-a", () =>
    provider.connect({
      config: {},
      connectionId: "one",
      signal: holder.signal,
      onEvent: async () => {},
    }),
  ).then(
    () => {
      ended = { ok: true };
    },
    (error: unknown) => {
      ended = { ok: false, error };
    },
  );
  return {
    adapter,
    holder,
    ended: () => ended,
    async close() {
      holder.abort();
      vi.useRealTimers();
      random.mockRestore();
      await running;
      transport.invoke.mockReset();
      await adapter.dispose();
    },
  };
}

/** A term that serves until its signal aborts. */
const serving = async (_id: string, _args: readonly unknown[], scope: Invocation) => {
  await new Promise<void>((resolve) =>
    scope.signal?.addEventListener("abort", () => resolve(), { once: true }),
  );
  throw new Error("Term ended");
};

it("jitters a gateway reopen between half its doubling bound and the bound, capped at 8 s", () => {
  expect([1, 2, 3, 4, 5, 6].map((n) => gatewayReopenDelay(n, () => 1))).toEqual([
    500, 1_000, 2_000, 4_000, 8_000, 8_000,
  ]);
  expect([1, 5].map((n) => gatewayReopenDelay(n, () => 0))).toEqual([250, 4_000]);
});

it.each(["recheck_failed", "recheck_deadline", "epoch_expired"] as const)(
  "stops a gateway term whose grant is unconfirmed (%s) and reopens it after a fresh check (#2195)",
  async (reason) => {
    const authorize = vi.fn(async () => granted());
    transport.invoke
      .mockImplementationOnce(async () => {
        throw new IsolatedGrantUncertain(reason, "in_flight");
      })
      .mockImplementationOnce(serving);
    const run = await gateway(authorize);
    try {
      await vi.advanceTimersByTimeAsync(0);
      // The fenced term stopped; nothing serves until a new admission checks the grant again.
      expect(transport.invoke).toHaveBeenCalledTimes(1);
      expect(authorize).toHaveBeenCalledTimes(1);
      expect(run.ended()).toBeUndefined();
      await vi.advanceTimersByTimeAsync(gatewayReopenDelay(1) - 1);
      expect(authorize).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(authorize).toHaveBeenCalledTimes(2);
      expect(transport.invoke).toHaveBeenCalledTimes(2);
      expect(run.ended()).toBeUndefined();
      const reopened = run.adapter.logs.find((line) => line.includes("reopening"));
      expect(reopened).toContain(`"reason":"${reason}"`);
      expect(reopened).toContain('"phase":"in_flight"');
    } finally {
      await run.close();
    }
    expect(run.ended()).toEqual({ ok: true });
  },
);

it.each(["before dispatch", "racing the term's renewal"])(
  "backs off a gateway term whose grant fence lands %s (#2195)",
  async (when) => {
    const authority = new AbortController();
    const authorize = vi.fn(
      async (): Promise<IsolatedInvocationGrant | undefined> => ({
        ...granted(),
        authoritySignal: authority.signal,
      }),
    );
    transport.invoke
      .mockImplementationOnce(async (_id, _args, scope) => {
        authority.abort(new IsolatedGrantUncertain("recheck_failed", "in_flight"));
        if (when === "before dispatch") throw new IsolatedRpcError("cancelled");
        // An event's own confirmation failed: the exchange renews the term at the same time.
        scope.channel?.renew?.();
        throw new IsolatedRpcError("refused");
      })
      .mockImplementationOnce(serving);
    authorize.mockResolvedValueOnce({ ...granted(), authoritySignal: authority.signal });
    authorize.mockResolvedValueOnce(granted());
    const run = await gateway(authorize);
    try {
      await vi.advanceTimersByTimeAsync(gatewayReopenDelay(1) - 1);
      // Not a renewal and not the end: the connection waits out its backoff.
      expect(authorize).toHaveBeenCalledTimes(1);
      expect(run.ended()).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      expect(authorize).toHaveBeenCalledTimes(2);
      expect(transport.invoke).toHaveBeenCalledTimes(2);
      expect(run.adapter.logs.find((line) => line.includes("reopening"))).toContain(
        '"connectionId":"one"',
      );
    } finally {
      await run.close();
    }
  },
);

it("backs off a gateway term whose grant fence lands during the admission policy read (#2195)", async () => {
  const authority = new AbortController();
  const authorize = vi.fn(async (): Promise<IsolatedInvocationGrant | undefined> => granted());
  // The first admission's grant follows the authority, as a cached grant entry does.
  authorize.mockResolvedValueOnce({
    signal: authority.signal,
    authoritySignal: authority.signal,
    confirm: async () => true,
    release() {},
  });
  const readPolicy = vi.fn(async (): Promise<OrgAdmissionPolicy | undefined> => undefined);
  readPolicy.mockImplementationOnce(() => {
    authority.abort(new IsolatedGrantUncertain("recheck_failed", "in_flight"));
    return new Promise(() => {});
  });
  transport.invoke.mockImplementation(serving);
  const run = await gateway(authorize, readPolicy);
  try {
    await vi.advanceTimersByTimeAsync(gatewayReopenDelay(1) - 1);
    // Not `cancelled`: the connection waits out its backoff instead of ending.
    expect(run.ended()).toBeUndefined();
    expect(authorize).toHaveBeenCalledTimes(1);
    expect(transport.invoke).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(authorize).toHaveBeenCalledTimes(2);
    expect(transport.invoke).toHaveBeenCalledTimes(1);
    expect(run.ended()).toBeUndefined();
  } finally {
    await run.close();
  }
});

it("returns at once when the connection is released during a reopen backoff (#2195)", async () => {
  transport.invoke.mockImplementationOnce(async () => {
    throw new IsolatedGrantUncertain("recheck_deadline", "in_flight");
  });
  const authorize = vi.fn(async () => granted());
  const run = await gateway(authorize);
  try {
    await vi.advanceTimersByTimeAsync(1);
    run.holder.abort();
    await vi.advanceTimersByTimeAsync(0);
    expect(run.ended()).toEqual({ ok: true });
    expect(authorize).toHaveBeenCalledTimes(1);
  } finally {
    await run.close();
  }
});

it.each(["in flight", "at the reopen"])(
  "never reopens a gateway whose grant was revoked %s (#2195)",
  async (when) => {
    const authorize = vi.fn(async (): Promise<IsolatedInvocationGrant | undefined> => granted());
    if (when === "at the reopen") {
      transport.invoke.mockImplementationOnce(async () => {
        throw new IsolatedGrantUncertain("recheck_failed", "in_flight");
      });
      // the fresh admission's check denies: the grant is gone
      authorize.mockResolvedValueOnce(granted()).mockResolvedValueOnce(undefined);
    } else {
      transport.invoke.mockImplementationOnce(async () => {
        throw new IsolatedRpcError("refused");
      });
    }
    transport.invoke.mockImplementation(serving);
    const run = await gateway(authorize);
    try {
      await vi.advanceTimersByTimeAsync(60_000);
      const ended = run.ended();
      expect(ended).toMatchObject({ ok: false, error: { code: "refused" } });
      expect(ended && !ended.ok && ended.error).not.toBeInstanceOf(IsolatedGrantUncertain);
      expect(authorize).toHaveBeenCalledTimes(when === "at the reopen" ? 2 : 1);
      expect(transport.invoke).toHaveBeenCalledTimes(1);
    } finally {
      await run.close();
    }
  },
);

it("backs off repeated inconclusive grant checks, then ends the gateway connection (#2195)", async () => {
  const authorize = vi.fn(async (): Promise<IsolatedInvocationGrant | undefined> => {
    throw new IsolatedGrantUncertain("recheck_failed", "admission");
  });
  authorize.mockResolvedValueOnce(granted());
  transport.invoke.mockImplementationOnce(async () => {
    throw new IsolatedGrantUncertain("recheck_failed", "in_flight");
  });
  transport.invoke.mockImplementation(serving);
  const run = await gateway(authorize);
  try {
    await vi.advanceTimersByTimeAsync(0);
    for (let attempt = 1; attempt <= MAX_GATEWAY_GRANT_REOPENS; attempt++) {
      const delay = gatewayReopenDelay(attempt);
      expect(delay).toBe(Math.min(500 * 2 ** (attempt - 1), 8_000));
      // Closed while it backs off: no admission and no term before the delay.
      await vi.advanceTimersByTimeAsync(delay - 1);
      expect(authorize).toHaveBeenCalledTimes(attempt);
      expect(run.ended()).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      expect(authorize).toHaveBeenCalledTimes(attempt + 1);
    }
    expect(run.ended()).toMatchObject({
      ok: false,
      error: { code: "refused", reason: "recheck_failed", phase: "admission" },
    });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(authorize).toHaveBeenCalledTimes(MAX_GATEWAY_GRANT_REOPENS + 1);
    expect(transport.invoke).toHaveBeenCalledTimes(1);
    expect(run.adapter.logs.some((line) => line.includes("grant still unconfirmed"))).toBe(true);
  } finally {
    await run.close();
  }
});

it.each([true, false])(
  "bounds gateway cleanup when the child ignores cancellation (lane retires within grace %s)",
  async (retires) => {
    const adapter = await channelAdapter("gateway");
    await adapter.setup();
    const channel = adapter.providers.get("channel@1") as import("@capybara-hq/plugin-sdk").Channel;
    const holder = new AbortController();
    let release!: () => void;
    const stuck = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    transport.invoke.mockImplementationOnce(async () => {
      await stuck;
      throw new Error("Late cancellation");
    });
    if (retires)
      transport.invoke.mockImplementationOnce(async () => {
        holder.abort();
        throw new Error("Replacement opened");
      });
    const failed = vi.fn();
    const running = withOrgScope("org-a", () =>
      channel.connect({
        config: {},
        connectionId: "one",
        signal: holder.signal,
        onEvent: async () => {},
      }),
    ).catch(failed);
    try {
      await vi.advanceTimersByTimeAsync(0);
      const first = transport.invoke.mock.lastCall?.[2];
      if (!first?.channel) throw new Error("Missing channel");
      first.channel.renew?.();
      await vi.advanceTimersByTimeAsync(250);
      expect(failed).not.toHaveBeenCalled();
      expect(transport.invoke).toHaveBeenCalledTimes(1);
      if (retires) release();
      await vi.advanceTimersByTimeAsync(100);
      if (retires) {
        expect(failed).not.toHaveBeenCalled();
        expect(transport.invoke).toHaveBeenCalledTimes(2);
      } else {
        expect(failed).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ code: "deadline" }),
        );
        expect(transport.invoke).toHaveBeenCalledTimes(1);
      }
    } finally {
      holder.abort();
      release();
      vi.useRealTimers();
      await running;
      await adapter.dispose();
    }
  },
);

it("checks the compiled field level at isolated admission even for fixed origins", () => {
  const changed = structuredClone(section);
  const schema = changed.configSchemas?.deployment as {
    properties: { token: Record<string, unknown> };
  };
  schema.properties.token["x-platform-only"] = true;
  expect(() => assertIsolatedSection(changed)).toThrow(/override-level/);
});

describe("an isolated onServiceEvent registration (5.1e PR 4e)", () => {
  const descriptor = { kind: "service.event", id: "service.event:agents", service: "agents" };
  function serviceFixture(provides: string[], confirmed = true, granted = () => true) {
    let delivered: ((event: unknown) => Promise<void>) | undefined;
    const onServiceEvent = vi.fn((_service: string, run: (event: unknown) => Promise<void>) => {
      delivered = run;
    });
    const targetSection = {
      ...section,
      manifest: { ...section.manifest, provides },
    } as PluginExtensionSection;
    return {
      onServiceEvent,
      deliver: (event: unknown) => delivered?.(event),
      adapter: () =>
        fixture(
          ["api", "worker"],
          undefined,
          // a target call's result counts only once its grant is confirmed after the call
          async () =>
            granted()
              ? {
                  signal: new AbortController().signal,
                  release() {},
                  confirm: async () => confirmed,
                }
              : undefined,
          undefined,
          {
            section: targetSection,
            context: { deviceAccess: { onServiceEvent } } as never,
            network: async () => false,
            grant: { conversationTargetFixture: true },
          },
        ),
    };
  }

  it("registers through the revision's own ctx.deviceAccess and dispatches on the worker role", async () => {
    transport.register.mockResolvedValue([descriptor]);
    const service = serviceFixture(["web-search@1", "conversation-target@1"]);
    const adapter = await service.adapter();
    await adapter.setup();
    expect(service.onServiceEvent).toHaveBeenCalledExactlyOnceWith("agents", expect.any(Function));
    transport.invoke.mockResolvedValueOnce(null as never);
    await service.deliver({
      orgId: "org-a",
      accountId: "owner",
      deviceId: "dev-1",
      seq: 1,
      body: new Uint8Array([1]),
    });
    expect(transport.invoke).toHaveBeenCalledWith(
      "service.event:agents",
      expect.anything(),
      expect.objectContaining({ role: "worker", orgId: "org-a", config: { region: "eu" } }),
    );
    expect(adapter.effective).toHaveBeenCalledWith("org-a");
  });

  it("fails a delivery whose grant is not confirmed after the call, so the job retries it", async () => {
    transport.register.mockResolvedValue([descriptor]);
    const service = serviceFixture(["web-search@1", "conversation-target@1"], false);
    await (await service.adapter()).setup();
    transport.invoke.mockResolvedValueOnce(null as never);
    await expect(
      service.deliver({
        orgId: "org-a",
        accountId: "owner",
        deviceId: "dev-1",
        seq: 1,
        body: new Uint8Array([1]),
      }),
    ).rejects.toMatchObject({ code: "refused" });
  });

  it("refuses a delivery once the revision's grant is revoked, before the child runs (L3)", async () => {
    transport.register.mockResolvedValue([descriptor]);
    let live = true;
    const service = serviceFixture(["web-search@1", "conversation-target@1"], true, () => live);
    await (await service.adapter()).setup();
    live = false;
    await expect(
      service.deliver({
        orgId: "org-a",
        accountId: "owner",
        deviceId: "dev-1",
        seq: 1,
        body: new Uint8Array([1]),
      }),
    ).rejects.toMatchObject({ code: "refused" });
    expect(transport.invoke).not.toHaveBeenCalled();
  });

  it("ends the child's call with its delivery attempt and within the attempt's limit (#2281 L1)", async () => {
    transport.register.mockResolvedValue([descriptor]);
    const service = serviceFixture(["web-search@1", "conversation-target@1"]);
    await (await service.adapter()).setup();
    const event = {
      orgId: "org-a",
      accountId: "owner",
      deviceId: "dev-1",
      seq: 1,
      body: new Uint8Array([1]),
    };
    // an attempt that already ended reaches no child
    const ended = new AbortController();
    ended.abort();
    await expect(
      withServiceEventAttempt(ended.signal, () => service.deliver(event)),
    ).rejects.toMatchObject({ code: "refused" });
    expect(transport.invoke).not.toHaveBeenCalled();
    // a live attempt: the child's call is bound by its deadline and ends when the attempt does
    const attempt = new AbortController();
    let seen: Invocation | undefined;
    transport.invoke.mockImplementationOnce(async (_id, _args, scope) => {
      seen = scope;
      attempt.abort();
      return null as never;
    });
    const before = performance.now();
    await expect(
      withServiceEventAttempt(attempt.signal, () => service.deliver(event)),
    ).rejects.toThrow();
    // the whole call, its pre-lane phase included, not only the child's method limit
    const { parentDeadline } = (seen?.codec ?? {}) as unknown as { parentDeadline: number };
    expect(parentDeadline).toBeLessThanOrEqual(performance.now() + SERVICE_EVENT_CODEC_MS);
    expect(parentDeadline).toBeGreaterThanOrEqual(before);
    expect(seen?.signal?.aborted).toBe(true);
  });

  it("fails a delivery whose child answers anything but null", async () => {
    transport.register.mockResolvedValue([descriptor]);
    const service = serviceFixture(["web-search@1", "conversation-target@1"]);
    await (await service.adapter()).setup();
    transport.invoke.mockResolvedValueOnce({ content: [] });
    await expect(
      service.deliver({
        orgId: "org-a",
        accountId: "owner",
        deviceId: "dev-1",
        seq: 1,
        body: new Uint8Array([1]),
      }),
    ).rejects.toMatchObject({ code: "invalid" });
  });

  it("refuses it for a revision that provides no conversation target, or a mismatched id", async () => {
    transport.register.mockResolvedValue([descriptor]);
    const none = serviceFixture(["web-search@1"]);
    await expect((await none.adapter()).setup()).rejects.toMatchObject({ code: "refused" });
    expect(none.onServiceEvent).not.toHaveBeenCalled();
    transport.register.mockResolvedValue([{ ...descriptor, id: "service.event:other" }]);
    const mismatched = serviceFixture(["web-search@1", "conversation-target@1"]);
    await expect((await mismatched.adapter()).setup()).rejects.toMatchObject({ code: "refused" });
    expect(mismatched.onServiceEvent).not.toHaveBeenCalled();
  });
});
