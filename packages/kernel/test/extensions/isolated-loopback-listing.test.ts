// Phase 5.1e (#1519): the private loopbackPorts listing component, driven only by synthetic host
// calls. Spec: docs/superpowers/specs/2026-12-18-isolated-browser-device-listing-design.md.
// Nothing here reaches a real caller, resolver, broker or child.
import {
  DEVICE_LOOPBACK_PORTS_KEY,
  DEVICE_SITE_ACCESS_KEY,
  DeviceAccessError,
  type PluginExtensionSection,
  type RouteCaller,
} from "@capybara-hq/plugin-sdk";
import { expect, it } from "vitest";
import { assertIsolatedSection } from "../../src/extensions/isolated/admission.js";
import {
  parseLoopbackPortsRequest,
  parseLoopbackPortsResult,
} from "../../src/extensions/isolated/codecs/device-access.js";
import {
  type ListingActual,
  type ListingCall,
  type ListingEmbedCaller,
  type ListingExpectation,
  type ListingFacts,
  type ListingHistory,
  type ListingHost,
  type ListingOutcome,
  type ListingSource,
  LoopbackListing,
} from "../../src/extensions/isolated/loopback-listing.js";
import { IsolatedRpcError } from "../../src/extensions/isolated/rpc-frame.js";

// One injected manual wall clock (epoch ms) drives every deadline and expiry check; nothing here
// reads performance.now().
const START = Date.UTC(2026, 11, 18, 12);
function manualClock(start = START) {
  let now = start;
  return {
    now: () => now,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

// The refusal evidence of the design, counted separately for each invocation.
function counters() {
  return {
    allocations: 0,
    entryRefusals: 0,
    resolverCalls: 0,
    lookupMismatches: 0,
    discards: 0,
    deliveries: 0,
    outstanding: 0,
  };
}

const ORG = "org-1";
const OWNER = "account-owner";
const ROOT = "conv-root";
const CONVERSATION = "conv-child";
const DEVICE = "device-1";
const EXTENSION = "browser";
const SERVICE = "browser";

type PortRow = { port: number; source: "owner-panel" | "human"; expiresAt: number };

// The independent store of scoped devices, permissions and port rows the fake resolver reads.
function store() {
  return {
    conversations: new Map([
      [ROOT, { orgId: ORG, accountId: OWNER, root: ROOT }],
      [CONVERSATION, { orgId: ORG, accountId: OWNER, root: ROOT }],
    ]),
    roots: new Map([[ROOT, { deviceId: DEVICE as string | null, unattended: false }]]),
    permissions: new Set([DEVICE_LOOPBACK_PORTS_KEY, DEVICE_SITE_ACCESS_KEY]),
    declared: new Set([SERVICE]),
    // keyed by org, root, device and qualified service
    ports: new Map<string, PortRow[]>([
      [
        `${ORG}/${ROOT}/${DEVICE}/${EXTENSION}:${SERVICE}`,
        [{ port: 3000, source: "owner-panel", expiresAt: START + 60_000 }],
      ],
    ]),
    revision: "browser@1.0.0+sha512-test" as string | undefined,
    loopbackDeclared: true,
    // a credential the host holds; it must never reach a request, result or error
    credential: "cred-canary-7f3a",
    bindingChanges: 0,
    permissionChanges: 0,
    rowChanges: 0,
    // the qualified service the backend resolves, and wrong actual key fields to inject behind an
    // unchanged host snapshot
    serviceId: `${EXTENSION}.${SERVICE}`,
    inject: {} as Partial<Record<string, string>>,
    // a non-boolean unattended flag the backend could return
    unattendedValue: undefined as unknown,
    // a whole resolveKey answer to return instead, and history counters to override
    answer: undefined as unknown,
    historyOverride: {} as Record<string, unknown>,
    // the host's synchronous in-process check (revision live, provider loaded); a function throws
    current: true as boolean | (() => boolean),
  };
}

// The two host sources, before serialization and without a CodecInvocation: the original tool
// call identity, and the verified exchange of a conversation-scoped org embed's unary route.
function toolSource() {
  return {
    kind: "tool" as const,
    toolCall: {
      orgId: ORG,
      accountId: OWNER,
      ownerAccountId: OWNER,
      agentId: "agent-1",
      conversationId: CONVERSATION,
      rootConversationId: ROOT,
      callId: "call-1",
    },
  };
}

function embedSource() {
  const caller: RouteCaller = {
    access: "embed",
    scope: "org",
    orgId: ORG,
    accountId: OWNER,
    role: "member",
    contribution: "browser-panel",
    conversationId: CONVERSATION,
    exp: Math.floor((START + 300_000) / 1000),
    config: {},
  };
  return { kind: "unary-embed" as const, exchange: "exchange-1", caller };
}

const reference = "fedcba9876543210".repeat(2);

it("parses an unbound reference and an expired view without binding, lookup or delivery", () => {
  const clock = manualClock();
  const count = counters();
  const data = store();
  const request = { method: "loopbackPorts", reference, service: SERVICE };
  expect(parseLoopbackPortsRequest(request)).toStrictEqual(request);
  const [row] = data.ports.values().next().value ?? [];
  clock.advance(120_000);
  expect(row && row.expiresAt < clock.now()).toBe(true);
  // a valid expiry string says nothing about current access
  const view = [
    {
      port: row?.port,
      source: row?.source,
      expiresAt: new Date(row?.expiresAt ?? 0).toISOString(),
      database: false,
    },
  ];
  expect(parseLoopbackPortsResult(view)).toStrictEqual(view);
  expect(count).toStrictEqual(counters());
});

it("refuses malformed references, identity fields from either source and invalid results", () => {
  const count = counters();
  const listing = { method: "loopbackPorts", reference, service: SERVICE };
  for (const bad of ["", reference.slice(2), reference.toUpperCase(), `${reference}0`, 1])
    expect(() => parseLoopbackPortsRequest({ ...listing, reference: bad })).toThrow(
      IsolatedRpcError,
    );
  const tool = toolSource();
  const embed = embedSource();
  const identity = {
    ...tool.toolCall,
    ...embed.caller,
    exchange: embed.exchange,
    deviceId: DEVICE,
    credential: "secret",
  };
  for (const [field, value] of Object.entries(identity))
    expect(() => parseLoopbackPortsRequest({ ...listing, [field]: value })).toThrow(
      IsolatedRpcError,
    );
  const view = { port: 3000, source: "owner-panel", expiresAt: new Date(START).toISOString() };
  for (const result of [
    [{ ...view }],
    [{ ...view, database: false, deviceId: DEVICE }],
    [{ ...view, database: false, expiresAt: START }],
    { ports: [] },
    null,
  ])
    expect(() => parseLoopbackPortsResult(result)).toThrow(IsolatedRpcError);
  expect(count).toStrictEqual(counters());
});

it("admits loopback listing in isolation while a host service needs device authority", () => {
  const section: PluginExtensionSection = {
    entry: "./dist/index.mjs",
    manifest: {
      name: "listing-test",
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
  section.manifest.permissions = { deviceAccess: { services: [SERVICE], loopbackPorts: true } };
  expect(() => assertIsolatedSection(section)).not.toThrow();
  section.manifest.permissions = { deviceAccess: { services: [SERVICE], hostServices: [SERVICE] } };
  expect(() => assertIsolatedSection(section)).toThrow(
    /^This extension declares a capability that requires trusted execution$/,
  );
});

// ---- Task 2: bind a verified source ----

// Reads through the synchronous publish callback; the views, or the published failure thrown.
async function views(
  listing: LoopbackListing,
  input: unknown,
  call: ListingCall,
  abort: AbortSignal,
): Promise<unknown[]> {
  let outcome: ListingOutcome | undefined;
  await listing.read(input, call, abort, (published) => {
    outcome = published;
  });
  if (outcome === undefined) throw new Error("nothing published");
  if (!outcome.ok) throw outcome.error;
  return outcome.views;
}

type Store = ReturnType<typeof store>;

// The synthetic host: live facts and the fake resolver read only the independent store.
function host(data: Store, clock = manualClock()) {
  const calls = { live: 0, resolve: 0, rows: 0, expected: [] as ListingExpectation[] };
  // test hooks run inside the host calls: advance the clock, abort or fail
  const hooks: {
    live?: () => void | Promise<void>;
    history?: () => void;
    now?: () => void;
    resolve?: (signal: AbortSignal) => void | Promise<void>;
    rows?: (signal: AbortSignal) => void | Promise<void>;
    afterRows?: () => void | Promise<void>;
  } = {};
  const listingHost: ListingHost = {
    now: () => {
      hooks.now?.();
      return clock.now();
    },
    live: async ({ extension, conversationId, rootConversationId }) => {
      calls.live++;
      await hooks.live?.();
      const conversation = data.conversations.get(conversationId);
      const root = data.roots.get(rootConversationId);
      const rootOwner = data.conversations.get(rootConversationId)?.accountId;
      return {
        revision: extension === EXTENSION ? data.revision : undefined,
        services: [...data.declared],
        loopbackDeclared: data.loopbackDeclared,
        permissions: [...data.permissions],
        conversation: conversation && {
          orgId: conversation.orgId,
          accountId: conversation.accountId,
          rootConversationId: conversation.root,
        },
        root:
          root && rootOwner !== undefined
            ? { accountId: rootOwner, deviceId: root.deviceId }
            : undefined,
        unattended: root?.unattended ?? false,
      };
    },
    current: () => (typeof data.current === "function" ? data.current() : data.current),
    history: async () => {
      hooks.history?.();
      return {
        binding: String(data.bindingChanges),
        permission: String(data.permissionChanges),
        rows: String(data.rowChanges),
        ...data.historyOverride,
      } as ListingHistory;
    },
    // resolves the actual key from the store alone; the expectation only names the conversation
    resolveKey: async (expected, signal) => {
      calls.resolve++;
      calls.expected.push(expected);
      await hooks.resolve?.(signal);
      if (data.answer !== undefined) return data.answer as ListingActual;
      const conversation = data.conversations.get(expected.conversationId);
      if (conversation === undefined)
        throw new DeviceAccessError("no_device", "The conversation does not exist.");
      const root = data.roots.get(conversation.root);
      const rootOwner = data.conversations.get(conversation.root)?.accountId;
      return {
        key: {
          orgId: conversation.orgId,
          ownerAccountId:
            rootOwner === conversation.accountId ? conversation.accountId : "owner-mismatch",
          conversationId: expected.conversationId,
          rootConversationId: conversation.root,
          deviceId: root?.deviceId ?? "no-device",
          serviceId: data.serviceId,
          ...data.inject,
        },
        unattended: (data.unattendedValue ?? root?.unattended ?? false) as boolean,
      };
    },
    readRows: async (key, signal) => {
      calls.rows++;
      await hooks.rows?.(signal);
      const rows =
        data.ports.get(
          `${key.orgId}/${key.rootConversationId}/${key.deviceId}/${key.serviceId.replace(".", ":")}`,
        ) ?? [];
      const views = rows.map((row) => ({
        port: row.port,
        source: row.source,
        expiresAt: new Date(row.expiresAt).toISOString(),
        database: false,
      }));
      // after the lookup, before publication
      await hooks.afterRows?.();
      return views;
    },
  };
  return { listingHost, calls, clock, hooks };
}

const REVISION = "browser@1.0.0+sha512-test";

function toolFacts(source: { toolCall: object }, patch: Partial<ListingFacts> = {}): ListingFacts {
  return {
    entry: "tool",
    origin: source.toolCall,
    invocation: "invocation-1",
    lane: "lane-1",
    role: "worker",
    mode: "org",
    extension: EXTENSION,
    revision: REVISION,
    orgId: ORG,
    accountId: OWNER,
    ownerAccountId: OWNER,
    conversationId: CONVERSATION,
    rootConversationId: ROOT,
    deviceId: DEVICE,
    service: SERVICE,
    action: "loopbackPorts",
    deadline: START + 30_000,
    ...patch,
  };
}

function embedFacts(origin: object, patch: Partial<ListingFacts> = {}): ListingFacts {
  return {
    ...toolFacts({ toolCall: origin }),
    entry: "http-unary",
    role: "api",
    contribution: "browser-panel",
    viewerRole: "member",
    viewerExpiresAt: START + 300_000,
    ...patch,
  };
}

// The listing sources built from the two host fixtures above.
function tool() {
  const { toolCall } = toolSource();
  const call = {
    orgId: toolCall.orgId,
    accountId: toolCall.accountId,
    conversationId: toolCall.conversationId,
    rootConversationId: toolCall.rootConversationId,
  };
  return { source: { kind: "tool" as const, origin: call, toolCall: call }, origin: call };
}

function embed() {
  const { caller } = embedSource();
  const { config: _config, ...rest } = caller as RouteCaller & { config: unknown };
  const exchange = { verified: true };
  return {
    source: { kind: "embed" as const, origin: exchange, caller: rest as ListingEmbedCaller },
    origin: exchange,
  };
}

const sources = {
  tool: () => {
    const { source, origin } = tool();
    return {
      source,
      facts: (patch?: Partial<ListingFacts>) => toolFacts({ toolCall: origin }, patch),
    };
  },
  embed: () => {
    const { source, origin } = embed();
    return { source, facts: (patch?: Partial<ListingFacts>) => embedFacts(origin, patch) };
  },
};

const signal = () => new AbortController().signal;
const request = (reference: string) => ({ method: "loopbackPorts", reference, service: SERVICE });

for (const [name, make] of Object.entries(sources)) {
  it(`binds a valid ${name} source once and keeps the original binding fixed`, async () => {
    const data = store();
    const { listingHost, calls } = host(data);
    const { source, facts } = make();
    const call = facts();
    const listing = new LoopbackListing(listingHost, call);
    const reference = await listing.bind(source);
    expect(reference).toMatch(/^[0-9a-f]{32}$/);
    // a second binding, even of the same valid source, cannot replace the first
    await expect(listing.bind(source)).rejects.toThrow(IsolatedRpcError);
    // mutate the public copy after binding
    if (source.kind === "tool")
      Object.assign(source.toolCall, { conversationId: ROOT, accountId: "account-other" });
    else Object.assign(source.caller, { conversationId: ROOT, accountId: "account-other" });
    await expect(listing.bind(source)).rejects.toThrow(IsolatedRpcError);
    const listed = await views(listing, request(reference), call, signal());
    expect(listed).toStrictEqual([
      {
        port: 3000,
        source: "owner-panel",
        expiresAt: new Date(START + 60_000).toISOString(),
        database: false,
      },
    ]);
    expect(calls.expected).toStrictEqual([
      {
        orgId: ORG,
        ownerAccountId: OWNER,
        conversationId: CONVERSATION,
        rootConversationId: ROOT,
        deviceId: DEVICE,
        serviceId: `${EXTENSION}.${SERVICE}`,
      },
    ]);
    expect(listing.counts).toMatchObject({
      allocations: 1,
      entryRefusals: 2,
      resolverCalls: 1,
      deliveries: 1,
    });
  });
}

async function refusedAtBind(
  listing: LoopbackListing,
  source: unknown,
  calls: { resolve: number },
) {
  await expect(listing.bind(source as ListingSource)).rejects.toThrow(IsolatedRpcError);
  expect(listing.counts).toMatchObject({
    allocations: 0,
    entryRefusals: 1,
    resolverCalls: 0,
    deliveries: 0,
  });
  expect(calls.resolve).toBe(0);
}

it("refuses sources that are not an original tool call or a verified unary embed exchange", async () => {
  const cases: [string, () => { source: unknown; facts: ListingFacts }][] = [
    [
      "scheduling-only identity (unattended owner, other acting account)",
      () => {
        const { source, origin } = tool();
        Object.assign(origin, { accountId: "account-other" });
        return { source, facts: toolFacts({ toolCall: origin }, { accountId: "account-other" }) };
      },
    ],
    [
      "synthetic panel call through a route",
      () => {
        const { source } = tool();
        const { origin } = embed();
        return { source: { ...source, origin }, facts: embedFacts(origin) };
      },
    ],
    [
      "child fields",
      () => {
        const { source, origin } = tool();
        Object.assign(origin, { parentConversationId: ROOT });
        return { source, facts: toolFacts({ toolCall: origin }) };
      },
    ],
    [
      "watched wait with only dispatchCall",
      () => {
        const { origin } = tool();
        return {
          source: { kind: "tool", origin, dispatchCall: origin },
          facts: toolFacts({ toolCall: origin }, { entry: "watch" }),
        };
      },
    ],
    [
      "missing conversation",
      () => {
        const { source, origin } = embed();
        const { conversationId: _c, ...caller } = source.caller;
        return { source: { ...source, caller }, facts: embedFacts(origin) };
      },
    ],
    [
      "another exchange",
      () => {
        const { source } = embed();
        return { source, facts: embedFacts({ verified: true }) };
      },
    ],
    [
      "copied caller",
      () => {
        const { source, origin } = embed();
        return { source: { ...source, origin: { ...origin } }, facts: embedFacts(origin) };
      },
    ],
    [
      "platform embed",
      () => {
        const { source, origin } = embed();
        return {
          source: { ...source, caller: { ...source.caller, scope: "platform" } },
          facts: embedFacts(origin),
        };
      },
    ],
    [
      "org caller that is not an embed",
      () => {
        const { source, origin } = embed();
        return {
          source: { ...source, caller: { ...source.caller, access: "session" } },
          facts: embedFacts(origin),
        };
      },
    ],
    ...(["http-stream", "socket", "ui-action", "ui-query", "tool"] as const).map(
      (entry): [string, () => { source: unknown; facts: ListingFacts }] => [
        `embed on a ${entry} entry`,
        () => {
          const { source, origin } = embed();
          return { source, facts: embedFacts(origin, { entry }) };
        },
      ],
    ),
    ...["person", "target", "mirror"].map(
      (kind): [string, () => { source: unknown; facts: ListingFacts }] => [
        `${kind} handle`,
        () => {
          const { source, origin } = tool();
          return { source: { ...source, kind }, facts: toolFacts({ toolCall: origin }) };
        },
      ],
    ),
  ];
  for (const [, make] of cases) {
    const { listingHost, calls } = host(store());
    const { source, facts } = make();
    await refusedAtBind(new LoopbackListing(listingHost, facts), source, calls);
  }
});

for (const [name, make] of Object.entries(sources)) {
  it(`refuses each changed ${name} binding field, scope fact, declaration and permission`, async () => {
    const facts: Partial<ListingFacts>[] = [
      { invocation: "" },
      { lane: "" },
      { role: "gateway" as "worker" },
      { mode: "deployment" },
      { extension: "other" },
      { revision: "browser@0.9.0" },
      { orgId: "org-2" },
      { accountId: "account-other" },
      { ownerAccountId: "account-other" },
      // the exact conversation within the root
      { conversationId: ROOT },
      { rootConversationId: CONVERSATION },
      { deviceId: "device-2" },
      { deviceId: "" },
      { service: "other" },
      { service: "Browser" },
      { action: "grantLoopbackPort" },
      { entry: name === "tool" ? "http-unary" : "tool" },
      { deadline: Number.NaN },
      { deadline: START },
    ];
    for (const patch of facts) {
      const { listingHost, calls } = host(store());
      const { source, facts: build } = make();
      await refusedAtBind(new LoopbackListing(listingHost, build(patch)), source, calls);
    }
    const scope: ((data: Store) => void)[] = [
      (data) => data.declared.clear(),
      (data) => {
        data.loopbackDeclared = false;
      },
      (data) => data.permissions.delete(DEVICE_LOOPBACK_PORTS_KEY),
      (data) => {
        data.revision = undefined;
      },
      (data) => data.roots.set(ROOT, { deviceId: null, unattended: false }),
      (data) => data.roots.set(ROOT, { deviceId: "device-2", unattended: false }),
      (data) =>
        data.conversations.set(CONVERSATION, {
          orgId: ORG,
          accountId: "account-other",
          root: ROOT,
        }),
      (data) =>
        data.conversations.set(ROOT, { orgId: ORG, accountId: "account-other", root: ROOT }),
      (data) => data.conversations.delete(CONVERSATION),
    ];
    for (const change of scope) {
      const data = store();
      change(data);
      const { listingHost, calls } = host(data);
      const { source, facts: build } = make();
      await refusedAtBind(new LoopbackListing(listingHost, build()), source, calls);
    }
  });

  it(`refuses forged, foreign and withdrawn ${name} requests before any lookup`, async () => {
    const data = store();
    const { listingHost, calls } = host(data);
    const first = make();
    const call = first.facts();
    const listing = new LoopbackListing(listingHost, call);
    const reference = await listing.bind(first.source);
    const second = make();
    const otherCall = second.facts();
    const other = new LoopbackListing(listingHost, otherCall);
    const otherReference = await other.bind(second.source);
    // identical public fields in another invocation confer nothing
    for (const bad of [
      request(otherReference),
      request("0".repeat(32)),
      { ...request(reference), service: "other" },
      { ...request(reference), method: "grantLoopbackPort" },
      { ...request(reference), deviceId: DEVICE },
    ])
      await expect(views(listing, bad, call, signal())).rejects.toThrow(IsolatedRpcError);
    await expect(views(other, request(reference), otherCall, signal())).rejects.toThrow(
      IsolatedRpcError,
    );
    // a matching reference carried by a changed invocation, lane, role, mode, revision, org,
    // account or entry kind, or by another invocation's original source
    const changed: Partial<ListingCall>[] = [
      { origin: otherCall.origin },
      { invocation: "invocation-2" },
      { lane: "lane-2" },
      { role: call.role === "api" ? "worker" : "api" },
      { mode: "deployment" },
      { extension: "other" },
      { revision: "browser@0.9.0" },
      { orgId: "org-2" },
      { accountId: "account-other" },
      { entry: call.entry === "tool" ? "http-unary" : "tool" },
    ];
    for (const patch of changed)
      await expect(
        views(listing, request(reference), { ...call, ...patch }, signal()),
      ).rejects.toThrow(IsolatedRpcError);
    data.permissions.delete(DEVICE_LOOPBACK_PORTS_KEY);
    await expect(views(listing, request(reference), call, signal())).rejects.toThrow(
      IsolatedRpcError,
    );
    expect(calls.resolve).toBe(0);
    expect(listing.counts).toMatchObject({
      allocations: 1,
      entryRefusals: 16,
      resolverCalls: 0,
      deliveries: 0,
    });
  });

  it(`keeps credentials, the device and private facts out of ${name} requests, results and errors`, async () => {
    const data = store();
    const { listingHost } = host(data);
    const { source, facts } = make();
    const call = facts();
    const listing = new LoopbackListing(listingHost, call);
    const reference = await listing.bind(source);
    const result = await views(listing, request(reference), call, signal());
    let error: unknown;
    try {
      await views(listing, request("0".repeat(32)), call, signal());
    } catch (e) {
      error = e;
    }
    const text = JSON.stringify([request(reference), result, String(error), listing.counts]);
    for (const canary of [
      DEVICE,
      OWNER,
      ORG,
      ROOT,
      CONVERSATION,
      "invocation-1",
      "lane-1",
      REVISION,
      data.credential,
    ])
      expect(text).not.toContain(canary);
  });

  it(`returns only a fixed ${name} error when the host or resolver fails with private details`, async () => {
    const data = store();
    const canaries = [DEVICE, OWNER, data.credential];
    class HostError extends IsolatedRpcError {
      readonly device = DEVICE;
      readonly owner = OWNER;
      readonly secret = data.credential;
      constructor() {
        super("refused");
        this.message = `${DEVICE} ${OWNER} ${data.credential}`;
      }
    }
    const failures = [
      () => new Error(`${DEVICE} ${OWNER} ${data.credential}`, { cause: data.credential }),
      () => new HostError(),
    ];
    const errors: unknown[] = [];
    const capture = async (promise: Promise<unknown>) => {
      try {
        await promise;
      } catch (error) {
        errors.push(error);
      }
    };
    for (const failure of failures) {
      // at bind
      let built = host(data);
      let { source, facts } = make();
      built.hooks.live = () => {
        throw failure();
      };
      await capture(new LoopbackListing(built.listingHost, facts()).bind(source));
      // at read, in the live check and in the resolver
      for (const stage of ["live", "resolve"] as const) {
        built = host(data);
        ({ source, facts } = make());
        const call = facts();
        const listing = new LoopbackListing(built.listingHost, call);
        const reference = await listing.bind(source);
        built.hooks[stage] = () => {
          throw failure();
        };
        await capture(views(listing, request(reference), call, signal()));
      }
    }
    expect(errors).toHaveLength(6);
    for (const error of errors) {
      expect(error).toBeInstanceOf(IsolatedRpcError);
      expect((error as Error).constructor).toBe(IsolatedRpcError);
      expect((error as Error).message).toBe("Isolated RPC call refused");
      expect((error as Error).cause).toBeUndefined();
      const text = JSON.stringify([String(error), { ...(error as object) }]);
      for (const canary of canaries) expect(text).not.toContain(canary);
    }
  });

  it(`refuses a ${name} viewer or parent that expires or aborts around each await`, async () => {
    // the viewer (deadline later) or the parent deadline expires: between bind and read, and
    // during the bind's live check
    const expiries: [Partial<ListingFacts>, number][] = [[{}, 30_000]];
    if (name === "embed") expiries.push([{ deadline: START + 600_000 }, 300_000]);
    for (const [patch, ms] of expiries) {
      const built = host(store());
      const { source, facts } = make();
      const call = facts(patch);
      const listing = new LoopbackListing(built.listingHost, call);
      const reference = await listing.bind(source);
      built.clock.advance(ms);
      await expect(views(listing, request(reference), call, signal())).rejects.toThrow(
        IsolatedRpcError,
      );
      // refused before the live check, not only after it
      expect(built.calls).toMatchObject({ live: 1, resolve: 0 });
      const late = host(store());
      const again = make();
      late.clock.advance(ms);
      await refusedAtBind(
        new LoopbackListing(late.listingHost, again.facts(patch)),
        again.source,
        late.calls,
      );
      expect(late.calls.live).toBe(0);
      const during = host(store());
      const next = make();
      const pending = new LoopbackListing(during.listingHost, next.facts(patch));
      during.hooks.live = () => during.clock.advance(ms);
      await refusedAtBind(pending, next.source, during.calls);
    }
    // deadline, viewer expiry or abort during the read's live check
    for (const change of ["deadline", "viewer", "abort"] as const) {
      if (change === "viewer" && name !== "embed") continue;
      const built = host(store());
      const { source, facts } = make();
      const call = facts(change === "viewer" ? { deadline: START + 600_000 } : {});
      const listing = new LoopbackListing(built.listingHost, call);
      const reference = await listing.bind(source);
      const controller = new AbortController();
      built.hooks.live = () => {
        if (change === "abort") controller.abort();
        else built.clock.advance(change === "viewer" ? 300_000 : 30_000);
      };
      await expect(views(listing, request(reference), call, controller.signal)).rejects.toThrow(
        IsolatedRpcError,
      );
      expect(built.calls.resolve).toBe(0);
    }
    // an aborted signal at the read
    const built = host(store());
    const { source, facts } = make();
    const call = facts();
    const listing = new LoopbackListing(built.listingHost, call);
    const reference = await listing.bind(source);
    const controller = new AbortController();
    controller.abort();
    await expect(views(listing, request(reference), call, controller.signal)).rejects.toThrow(
      IsolatedRpcError,
    );
    expect(built.calls).toMatchObject({ live: 1, resolve: 0 });
  });

  it(`allocates once when two ${name} bindings race`, async () => {
    const { listingHost, calls } = host(store());
    const { source, facts } = make();
    const listing = new LoopbackListing(listingHost, facts());
    const results = await Promise.allSettled([listing.bind(source), listing.bind(source)]);
    expect(results.map((r) => r.status)).toStrictEqual(["fulfilled", "rejected"]);
    expect(listing.counts).toMatchObject({ allocations: 1, entryRefusals: 1 });
    expect(calls.live).toBe(1);
  });

  it(`refuses a ${name} origin that is not a host object, compared by identity`, async () => {
    for (const origin of [undefined, null, "exchange-1", 1]) {
      const { listingHost, calls } = host(store());
      const { source, facts } = make();
      const listing = new LoopbackListing(
        listingHost,
        facts({ origin: origin as unknown as object }),
      );
      await refusedAtBind(listing, { ...source, origin }, calls);
    }
    // a read whose call carries a primitive or missing origin
    const { listingHost, calls } = host(store());
    const { source, facts } = make();
    const call = facts();
    const listing = new LoopbackListing(listingHost, call);
    const reference = await listing.bind(source);
    for (const origin of [undefined, null, "exchange-1", 1, { ...call.origin }])
      await expect(
        views(
          listing,
          request(reference),
          { ...call, origin: origin as unknown as object },
          signal(),
        ),
      ).rejects.toThrow(IsolatedRpcError);
    expect(calls.resolve).toBe(0);
  });
}

// One case per remaining check in checkSource and checkLive, each changing a single value
// while everything else stays valid.
it("refuses each single embed, tool, shape and live scope check on its own", async () => {
  const embedCases: [string, (s: ReturnType<typeof embed>) => [unknown, ListingFacts, Store?]][] = [
    [
      "caller access",
      ({ source, origin }) => [
        { ...source, caller: { ...source.caller, access: "session" } },
        embedFacts(origin),
      ],
    ],
    [
      "caller contribution",
      ({ source, origin }) => [
        { ...source, caller: { ...source.caller, contribution: "other-panel" } },
        embedFacts(origin),
      ],
    ],
    [
      "empty contribution on both sides",
      ({ source, origin }) => [
        { ...source, caller: { ...source.caller, contribution: "" } },
        embedFacts(origin, { contribution: "" }),
      ],
    ],
    [
      "caller role",
      ({ source, origin }) => [
        { ...source, caller: { ...source.caller, role: "admin" } },
        embedFacts(origin),
      ],
    ],
    [
      "missing viewer role on both sides",
      ({ source, origin }) => [
        { ...source, caller: { ...source.caller, role: undefined } },
        (({ viewerRole: _role, ...facts }) => facts)(embedFacts(origin)),
      ],
    ],
    [
      "caller expiry one second off",
      ({ source, origin }) => [
        { ...source, caller: { ...source.caller, exp: source.caller.exp + 1 } },
        embedFacts(origin),
      ],
    ],
    [
      "viewer expiry reached",
      ({ source, origin }) => [
        { ...source, caller: { ...source.caller, exp: START / 1000 } },
        embedFacts(origin, { viewerExpiresAt: START }),
      ],
    ],
    [
      "viewer expiry infinite",
      ({ source, origin }) => [
        { ...source, caller: { ...source.caller, exp: Number.POSITIVE_INFINITY } },
        embedFacts(origin, { viewerExpiresAt: Number.POSITIVE_INFINITY }),
      ],
    ],
    [
      "viewer expiry NaN",
      ({ source, origin }) => [source, embedFacts(origin, { viewerExpiresAt: Number.NaN })],
    ],
    [
      "caller org",
      ({ source, origin }) => [
        { ...source, caller: { ...source.caller, orgId: "org-2" } },
        embedFacts(origin),
      ],
    ],
    [
      "caller account",
      ({ source, origin }) => [
        { ...source, caller: { ...source.caller, accountId: "account-other" } },
        embedFacts(origin),
      ],
    ],
    [
      "caller conversation",
      ({ source, origin }) => [
        { ...source, caller: { ...source.caller, conversationId: ROOT } },
        embedFacts(origin),
      ],
    ],
    [
      "fourth source key",
      ({ source, origin }) => [{ ...source, toolCall: {} }, embedFacts(origin)],
    ],
    [
      "ninth caller key",
      ({ source, origin }) => [
        { ...source, caller: { ...source.caller, config: {} } },
        embedFacts(origin),
      ],
    ],
    ["null caller", ({ source, origin }) => [{ ...source, caller: null }, embedFacts(origin)]],
    [
      "valid caller under another kind",
      ({ source, origin }) => [{ ...source, kind: "person" }, embedFacts(origin)],
    ],
    [
      "embed facts on a tool entry",
      ({ source, origin }) => [source, embedFacts(origin, { entry: "tool" })],
    ],
  ];
  const toolCases: [string, (s: ReturnType<typeof tool>) => [unknown, ListingFacts, Store?]][] = [
    [
      "tool facts with a contribution",
      ({ source, origin }) => [
        source,
        toolFacts({ toolCall: origin }, { contribution: "browser-panel" }),
      ],
    ],
    [
      "tool facts with a viewer role",
      ({ source, origin }) => [source, toolFacts({ toolCall: origin }, { viewerRole: "member" })],
    ],
    [
      "tool facts with a viewer expiry",
      ({ source, origin }) => [
        source,
        toolFacts({ toolCall: origin }, { viewerExpiresAt: START + 300_000 }),
      ],
    ],
    [
      "fourth source key",
      ({ source, origin }) => [{ ...source, caller: {} }, toolFacts({ toolCall: origin })],
    ],
    [
      "null tool call",
      ({ source, origin }) => [{ ...source, toolCall: null }, toolFacts({ toolCall: origin })],
    ],
    [
      "tool call org",
      ({ source, origin }) => [
        { ...source, toolCall: { ...source.toolCall, orgId: "org-2" } },
        toolFacts({ toolCall: origin }),
      ],
    ],
    [
      "tool call account",
      ({ source, origin }) => [
        { ...source, toolCall: { ...source.toolCall, accountId: "account-other" } },
        toolFacts({ toolCall: origin }),
      ],
    ],
    [
      "tool call root",
      ({ source, origin }) => [
        { ...source, toolCall: { ...source.toolCall, rootConversationId: CONVERSATION } },
        toolFacts({ toolCall: origin }),
      ],
    ],
    [
      "tool on a watch entry",
      ({ source, origin }) => [source, toolFacts({ toolCall: origin }, { entry: "watch" })],
    ],
    [
      "infinite deadline",
      ({ source, origin }) => [
        source,
        toolFacts({ toolCall: origin }, { deadline: Number.POSITIVE_INFINITY }),
      ],
    ],
    ["null source", ({ origin }) => [null, toolFacts({ toolCall: origin })]],
    [
      "live conversation in another org",
      ({ source, origin }) => {
        const data = store();
        data.conversations.set(CONVERSATION, { orgId: "org-2", accountId: OWNER, root: ROOT });
        return [source, toolFacts({ toolCall: origin }), data];
      },
    ],
    [
      "live conversation under another root of the same owner",
      ({ source, origin }) => {
        const data = store();
        data.conversations.set("conv-root-2", {
          orgId: ORG,
          accountId: OWNER,
          root: "conv-root-2",
        });
        data.roots.set("conv-root-2", { deviceId: DEVICE, unattended: false });
        data.conversations.set(CONVERSATION, { orgId: ORG, accountId: OWNER, root: "conv-root-2" });
        return [source, toolFacts({ toolCall: origin }), data];
      },
    ],
  ];
  const run = async ([source, facts, data]: [unknown, ListingFacts, Store?]) => {
    const { listingHost, calls } = host(data ?? store());
    await refusedAtBind(new LoopbackListing(listingHost, facts), source, calls);
  };
  for (const [, make] of embedCases) await run(make(embed()));
  for (const [, make] of toolCases) await run(make(tool()));
});

// ---- Task 3: bound reads and retire the invocation ----

// A controllable promise; the work it gates ignores abort, like a stuck backend call.
function deferred() {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((ok, fail) => {
    resolve = ok;
    reject = fail;
  });
  return { promise, resolve, reject };
}

async function bound(name: keyof typeof sources, parent?: AbortSignal) {
  const data = store();
  const built = host(data);
  const { source, facts } = sources[name]();
  const call = facts();
  const listing = new LoopbackListing(built.listingHost, call, parent);
  const reference = await listing.bind(source);
  const read = () => views(listing, request(reference), call, signal());
  return { ...built, data, listing, read, reference, call };
}

// Lets pending host callbacks run up to their gate.
const settle = () => new Promise<void>((done) => setImmediate(done));

for (const name of ["tool", "embed"] as const) {
  it(`refuses absent, non-finite, past and exactly reached ${name} deadlines`, async () => {
    for (const deadline of [undefined, Number.NaN, Number.POSITIVE_INFINITY, START - 1, START]) {
      const { listingHost, calls } = host(store());
      const { source, facts } = sources[name]();
      const listing = new LoopbackListing(
        listingHost,
        facts({ deadline: deadline as unknown as number }),
      );
      await refusedAtBind(listing, source, calls);
      expect(calls.live).toBe(0);
    }
  });

  for (const stage of ["live", "resolve"] as const) {
    it(`refuses an overlapping ${name} read at once while the first is held in ${stage}`, async () => {
      const t = await bound(name);
      const gate = deferred();
      t.hooks[stage] = () => gate.promise;
      const first = t.read();
      await settle();
      const before = { ...t.calls };
      // the second attempt fails immediately, without any host call: one entry refusal
      const counted = t.listing.counts;
      await expect(t.read()).rejects.toThrow(IsolatedRpcError);
      expect(t.listing.counts).toMatchObject({
        entryRefusals: counted.entryRefusals + 1,
        discards: counted.discards,
      });
      expect(t.calls).toMatchObject({ live: before.live, resolve: before.resolve });
      expect(t.listing.counts.outstanding).toBe(1);
      gate.resolve();
      expect(await first).toHaveLength(1);
      expect(t.listing.counts).toMatchObject({ outstanding: 0, deliveries: 1 });
      // a fresh sequential read repeats every check under the original deadline and sees new data
      delete t.hooks[stage];
      t.data.ports.set(`${ORG}/${ROOT}/${DEVICE}/${EXTENSION}:${SERVICE}`, [
        { port: 3000, source: "owner-panel", expiresAt: START + 60_000 },
        { port: 8080, source: "human", expiresAt: START + 60_000 },
      ]);
      t.clock.advance(10_000);
      expect(await t.read()).toHaveLength(2);
      expect(t.calls.resolve).toBe(2);
      expect(t.listing.counts).toMatchObject({ outstanding: 0, deliveries: 2, discards: 0 });
    });
  }

  for (const end of ["success", "error", "abort", "expiry"] as const) {
    for (const outcome of ["resolve", "reject"] as const) {
      it(`retires a ${name} invocation ended by ${end} while a read is blocked (${outcome})`, async () => {
        const parent = new AbortController();
        const t = await bound(name, parent.signal);
        const gate = deferred();
        let resolverSignal: AbortSignal | undefined;
        t.hooks.resolve = (signal) => {
          resolverSignal = signal;
          return gate.promise;
        };
        const pending = t.read();
        await settle();
        expect(t.listing.counts.outstanding).toBe(1);
        if (end === "abort") parent.abort();
        else if (end === "expiry") {
          t.clock.advance(30_000);
          // the host's expiry seals; a read noticing the deadline would seal the same way
          t.listing.seal();
        } else t.listing.seal();
        // sealed synchronously, before any disposal: the pending work is told to stop
        expect(resolverSignal?.aborted).toBe(true);
        // disposal paused: replay the reference, seal again and try to bind again
        const counted = t.listing.counts;
        await expect(t.read()).rejects.toThrow(IsolatedRpcError);
        expect(t.listing.counts).toMatchObject({
          entryRefusals: counted.entryRefusals + 1,
          discards: counted.discards,
        });
        t.listing.seal();
        const { source } = sources[name]();
        await expect(t.listing.bind(source)).rejects.toThrow(IsolatedRpcError);
        // the stuck read stays charged until it settles
        expect(t.listing.counts).toMatchObject({ outstanding: 1, deliveries: 0 });
        if (outcome === "resolve") gate.resolve();
        else gate.reject(new Error(`${DEVICE} late failure`));
        await expect(pending).rejects.toThrow(/^Isolated RPC call refused$/);
        expect(t.listing.counts).toMatchObject({ outstanding: 0, discards: 1, deliveries: 0 });
        // settlement cannot reopen the invocation or hand its slot on
        await expect(t.read()).rejects.toThrow(IsolatedRpcError);
        expect(t.calls.resolve).toBe(1);
        expect(t.listing.counts.outstanding).toBe(0);
      });
    }
  }

  it(`notices a reached ${name} deadline at delivery and seals`, async () => {
    const t = await bound(name);
    const gate = deferred();
    t.hooks.resolve = () => gate.promise;
    const pending = t.read();
    await settle();
    t.clock.advance(30_000);
    gate.resolve();
    await expect(pending).rejects.toThrow(IsolatedRpcError);
    expect(t.listing.counts).toMatchObject({ outstanding: 0, discards: 1, deliveries: 0 });
    t.clock.advance(-30_000);
    // sealed: turning the clock back does not reopen it
    await expect(t.read()).rejects.toThrow(IsolatedRpcError);
    expect(t.calls.resolve).toBe(1);
  });

  it(`discards a ${name} read whose own signal aborts while pending, without sealing`, async () => {
    const t = await bound(name);
    const gate = deferred();
    let resolverSignal: AbortSignal | undefined;
    t.hooks.resolve = (signal) => {
      resolverSignal = signal;
      return gate.promise;
    };
    const controller = new AbortController();
    const pending = views(t.listing, request(t.reference), t.call, controller.signal);
    await settle();
    controller.abort();
    expect(resolverSignal?.aborted).toBe(true);
    // a stuck read stays charged after cancellation and holds the only slot
    expect(t.listing.counts.outstanding).toBe(1);
    await expect(t.read()).rejects.toThrow(IsolatedRpcError);
    gate.resolve();
    await expect(pending).rejects.toThrow(IsolatedRpcError);
    expect(t.listing.counts).toMatchObject({ outstanding: 0, discards: 1, deliveries: 0 });
    delete t.hooks.resolve;
    expect(await t.read()).toHaveLength(1);
  });

  it(`settles a ${name} refresh started before retirement late and starts none after it`, async () => {
    // Browser's unawaited refresh after streamTicket (routes.ts 163-173); no ticket is issued
    const before = await bound(name);
    const gate = deferred();
    before.hooks.resolve = () => gate.promise;
    const refresh = before.read();
    refresh.catch(() => undefined);
    await settle();
    before.listing.seal();
    expect(before.listing.counts.outstanding).toBe(1);
    gate.resolve();
    await expect(refresh).rejects.toThrow(IsolatedRpcError);
    expect(before.listing.counts).toMatchObject({ outstanding: 0, discards: 1, deliveries: 0 });
    const after = await bound(name);
    after.listing.seal();
    const counted = after.listing.counts;
    const attempt = after.read();
    // refused before the slot: a sealed invocation never charges or transfers capacity
    expect(after.listing.counts.outstanding).toBe(0);
    await expect(attempt).rejects.toThrow(IsolatedRpcError);
    expect(after.listing.counts).toMatchObject({
      entryRefusals: counted.entryRefusals + 1,
      discards: counted.discards,
    });
    expect(after.calls).toMatchObject({ live: 1, resolve: 0 });
    expect(after.listing.counts).toMatchObject({ outstanding: 0, resolverCalls: 0 });
  });

  it(`refuses a ${name} binding sealed during its live check`, async () => {
    const { listingHost, calls, hooks } = host(store());
    const { source, facts } = sources[name]();
    const listing = new LoopbackListing(listingHost, facts());
    hooks.live = () => listing.seal();
    await refusedAtBind(listing, source, calls);
    const parent = new AbortController();
    parent.abort();
    const early = host(store());
    const next = sources[name]();
    await refusedAtBind(
      new LoopbackListing(early.listingHost, next.facts(), parent.signal),
      next.source,
      early.calls,
    );
    expect(early.calls.live).toBe(0);
  });

  it(`refuses a non-string ${name} service before any host call`, async () => {
    const { listingHost, calls } = host(store());
    const { source, facts } = sources[name]();
    const listing = new LoopbackListing(
      listingHost,
      facts({ service: [SERVICE] as unknown as string }),
    );
    await refusedAtBind(listing, source, calls);
    expect(calls.live).toBe(0);
  });
}

// Counts listener registrations on a signal, to prove cleanup ran.
function counting(target: AbortSignal) {
  const count = { added: 0, removed: 0 };
  const add = target.addEventListener.bind(target);
  const remove = target.removeEventListener.bind(target);
  target.addEventListener = ((...args: Parameters<typeof add>) => {
    count.added++;
    add(...args);
  }) as typeof target.addEventListener;
  target.removeEventListener = ((...args: Parameters<typeof remove>) => {
    count.removed++;
    remove(...args);
  }) as typeof target.removeEventListener;
  return count;
}

for (const name of ["tool", "embed"] as const) {
  it(`never publishes a ${name} result after seal() returned, at any microtask depth`, async () => {
    const outcomes = new Set<string>();
    for (let depth = 0; depth <= 8; depth++) {
      const t = await bound(name);
      const gate = deferred();
      t.hooks.resolve = () => gate.promise;
      let sealed = false;
      const published: boolean[] = [];
      const pending = t.listing.read(request(t.reference), t.call, signal(), () => {
        published.push(sealed);
      });
      pending.catch(() => undefined);
      await settle();
      gate.resolve();
      let chain = Promise.resolve();
      for (let i = 0; i < depth; i++) chain = chain.then(() => undefined);
      await chain.then(() => {
        sealed = true;
        t.listing.seal();
      });
      await pending.catch(() => undefined);
      // publication, when it happened, came before the seal
      expect(published.every((afterSeal) => !afterSeal)).toBe(true);
      expect(published.length).toBeLessThanOrEqual(1);
      expect(t.listing.counts).toMatchObject(
        published.length === 1 ? { deliveries: 1, discards: 0 } : { deliveries: 0, discards: 1 },
      );
      outcomes.add(published.length === 1 ? "published" : "discarded");
    }
    // the sweep crossed the final check: both sides of the window were exercised
    expect([...outcomes].sort()).toStrictEqual(["discarded", "published"]);
  });

  it(`releases every ${name} listener on the caller's and the parent's signal`, async () => {
    const cases: [
      string,
      (t: Awaited<ReturnType<typeof bound>>, abort: AbortController) => void,
    ][] = [
      ["delivered", () => undefined],
      [
        "resolver failure",
        (t) => {
          t.hooks.resolve = () => {
            throw new Error("backend");
          };
        },
      ],
      [
        "discarded",
        (t, abort) => {
          t.hooks.resolve = () => abort.abort();
        },
      ],
    ];
    for (const [, prepare] of cases) {
      const t = await bound(name);
      const abort = new AbortController();
      const count = counting(abort.signal);
      prepare(t, abort);
      await t.listing
        .read(request(t.reference), t.call, abort.signal, () => undefined)
        .catch(() => undefined);
      expect(count.added).toBe(1);
      expect(count.removed).toBe(count.added);
    }
    // a read refused before the resolver links nothing
    const refusedRead = await bound(name);
    const abort = new AbortController();
    const count = counting(abort.signal);
    refusedRead.data.permissions.delete(DEVICE_LOOPBACK_PORTS_KEY);
    await expect(
      refusedRead.listing.read(
        request(refusedRead.reference),
        refusedRead.call,
        abort.signal,
        () => undefined,
      ),
    ).rejects.toThrow(IsolatedRpcError);
    expect(count).toStrictEqual({ added: 0, removed: 0 });
    // the parent's listener goes with the seal, whatever ends the parent
    for (const end of ["seal", "abort"] as const) {
      const parent = new AbortController();
      const parentCount = counting(parent.signal);
      const t = await bound(name, parent.signal);
      if (end === "seal") t.listing.seal();
      else parent.abort();
      expect(parentCount.added).toBe(1);
      expect(parentCount.removed).toBe(1);
    }
  });
}

// ---- Task 4: compare the actual lookup and guard delivery ----

for (const name of ["tool", "embed"] as const) {
  it(`refuses a ${name} publish that is not a function or throws, without its error`, async () => {
    for (const publish of [undefined, "publish", {}]) {
      const t = await bound(name);
      const counted = t.listing.counts;
      await expect(
        t.listing.read(
          request(t.reference),
          t.call,
          signal(),
          publish as unknown as (outcome: ListingOutcome) => void,
        ),
      ).rejects.toThrow(/^Isolated RPC call refused$/);
      expect(t.listing.counts).toMatchObject({
        entryRefusals: counted.entryRefusals + 1,
        outstanding: 0,
      });
      expect(t.calls).toMatchObject({ live: 1, resolve: 0 });
    }
    const t = await bound(name);
    let error: unknown;
    try {
      await t.listing.read(request(t.reference), t.call, signal(), () => {
        throw new Error(`${DEVICE} ${t.data.credential}`);
      });
    } catch (e) {
      error = e;
    }
    expect((error as Error).constructor).toBe(IsolatedRpcError);
    expect((error as Error).cause).toBeUndefined();
    expect(String(error)).not.toContain(DEVICE);
    expect(t.listing.counts).toMatchObject({ deliveries: 0, failures: 0, outstanding: 0 });
  });

  it(`counts a published ${name} resolver failure apart from deliveries`, async () => {
    const t = await bound(name);
    t.hooks.rows = () => {
      throw new Error("backend");
    };
    await expect(views(t.listing, request(t.reference), t.call, signal())).rejects.toThrow(
      IsolatedRpcError,
    );
    expect(t.listing.counts).toMatchObject({ deliveries: 0, failures: 1, discards: 0 });
  });
}

const PORTS_KEY = `${ORG}/${ROOT}/${DEVICE}/${EXTENSION}:${SERVICE}`;

// Binds one listing in a given store, for a conversation and root of the owner.
async function boundIn(
  name: "tool" | "embed",
  data: Store,
  at: { conversationId: string; rootConversationId: string } = {
    conversationId: CONVERSATION,
    rootConversationId: ROOT,
  },
  patch: Partial<ListingFacts> = {},
) {
  const built = host(data);
  let source: ListingSource;
  let facts: ListingFacts;
  if (name === "tool") {
    const made = tool();
    Object.assign(made.origin, at);
    source = made.source;
    facts = toolFacts({ toolCall: made.origin }, { ...at, ...patch });
  } else {
    const made = embed();
    Object.assign(made.source.caller, { conversationId: at.conversationId });
    source = made.source;
    facts = embedFacts(made.origin, { ...at, ...patch });
  }
  const listing = new LoopbackListing(built.listingHost, facts);
  const reference = await listing.bind(source);
  return { ...built, data, listing, reference, call: facts };
}

type Bound = Awaited<ReturnType<typeof boundIn>>;

// One read; what was published and how the read settled.
async function attempt(t: Bound, reference = t.reference) {
  const outcomes: ListingOutcome[] = [];
  let error: unknown;
  await t.listing
    .read(request(reference), t.call, signal(), (outcome) => outcomes.push(outcome))
    .catch((e: unknown) => {
      error = e;
    });
  return { outcome: outcomes[0], published: outcomes.length, error };
}

function replaceDevice(data: Store, deviceId: string) {
  data.roots.set(ROOT, { deviceId, unattended: false });
  data.bindingChanges++;
}

// A narrowing within one live grant generation that the live check cannot see.
function narrow(data: Store) {
  data.permissionChanges++;
}

function delivered(result: Awaited<ReturnType<typeof attempt>>) {
  return result.outcome?.ok === true ? result.outcome.views : undefined;
}

for (const name of ["tool", "embed"] as const) {
  it(`refuses a ${name} device replacement known before the lookup, even after restoration`, async () => {
    // before the first read
    let t = await boundIn(name, store());
    replaceDevice(t.data, DEVICE);
    expect((await attempt(t)).error).toBeInstanceOf(IsolatedRpcError);
    // refused before the entry's live check, as well as after it
    expect(t.calls).toMatchObject({ live: 1, resolve: 0 });
    // a replacement during the entry's live check refuses before the lookup
    t = await boundIn(name, store());
    t.hooks.live = () => replaceDevice(t.data, DEVICE);
    expect((await attempt(t)).error).toBeInstanceOf(IsolatedRpcError);
    expect(t.calls.resolve).toBe(0);
    // and during the bind's own live check, nothing is allocated
    const bindingData = store();
    const binding = host(bindingData);
    const made = sources[name]();
    binding.hooks.live = () => {
      delete binding.hooks.live;
      narrow(bindingData);
    };
    await refusedAtBind(
      new LoopbackListing(binding.listingHost, made.facts()),
      made.source,
      binding.calls,
    );
    // between reads: away and back
    t = await boundIn(name, store());
    expect(delivered(await attempt(t))).toHaveLength(1);
    replaceDevice(t.data, "device-2");
    replaceDevice(t.data, DEVICE);
    const counted = t.listing.counts;
    expect((await attempt(t)).error).toBeInstanceOf(IsolatedRpcError);
    expect(t.calls.resolve).toBe(1);
    expect(t.listing.counts).toMatchObject({
      entryRefusals: counted.entryRefusals + 1,
      resolverCalls: 1,
      deliveries: 1,
    });
  });

  it(`refuses a ${name} mismatch first visible inside the lookup`, async () => {
    const t = await boundIn(name, store());
    t.hooks.resolve = () => replaceDevice(t.data, "device-2");
    const result = await attempt(t);
    expect(result).toMatchObject({ published: 0 });
    expect(result.error).toBeInstanceOf(IsolatedRpcError);
    expect(t.calls).toMatchObject({ resolve: 1, rows: 0 });
    expect(t.listing.counts).toMatchObject({
      resolverCalls: 1,
      lookupMismatches: 1,
      deliveries: 0,
    });
  });

  it(`refuses each wrong actual ${name} key field behind an unchanged host snapshot`, async () => {
    const wrong: Record<string, string> = {
      orgId: "org-2",
      ownerAccountId: "account-other",
      conversationId: ROOT,
      rootConversationId: "conv-root-2",
      deviceId: "device-2",
      serviceId: `${EXTENSION}.other`,
    };
    for (const [field, value] of Object.entries(wrong)) {
      const data = store();
      const t = await boundIn(name, data);
      data.inject = { [field]: value };
      const result = await attempt(t);
      expect(result.published).toBe(0);
      expect(t.calls.rows).toBe(0);
      expect(t.listing.counts).toMatchObject({ lookupMismatches: 1, deliveries: 0, failures: 0 });
    }
    // a non-boolean unattended flag is a mismatch
    for (const value of ["yes", 1, 0]) {
      const odd = store();
      const t = await boundIn(name, odd);
      odd.unattendedValue = value;
      expect((await attempt(t)).published).toBe(0);
      expect(t.listing.counts.lookupMismatches).toBe(1);
    }
    // even an unattended tree compares first
    const data = store();
    const t = await boundIn(name, data);
    data.roots.set(ROOT, { deviceId: DEVICE, unattended: true });
    data.inject = { deviceId: "device-2" };
    expect((await attempt(t)).published).toBe(0);
    expect(t.listing.counts.lookupMismatches).toBe(1);
  });

  it(`discards a ${name} result invalidated in flight, even after restoration`, async () => {
    const pauses: [string, (t: Bound) => void, Partial<ListingFacts>?][] = [
      [
        "device away and back",
        (t) => {
          replaceDevice(t.data, "device-2");
          replaceDevice(t.data, DEVICE);
        },
      ],
      ["permission narrowed in one generation", (t) => narrow(t.data)],
      [
        "permission lost and restored",
        (t) => {
          t.data.permissions.delete(DEVICE_LOOPBACK_PORTS_KEY);
          narrow(t.data);
          t.data.permissions.add(DEVICE_LOOPBACK_PORTS_KEY);
        },
      ],
      [
        "permission revoked",
        (t) => {
          t.data.permissions.delete(DEVICE_LOOPBACK_PORTS_KEY);
          narrow(t.data);
        },
      ],
      [
        "port withdrawn",
        (t) => {
          t.data.ports.set(PORTS_KEY, []);
          t.data.rowChanges++;
        },
      ],
      ["parent expired", (t) => t.clock.advance(30_000)],
      // seen only by the live recheck: no history counter moves
      ["service declaration withdrawn", (t) => t.data.declared.clear()],
    ];
    if (name === "embed")
      pauses.push([
        "viewer expired",
        (t) => t.clock.advance(300_000),
        { deadline: START + 600_000 },
      ]);
    for (const [, change, patch] of pauses) {
      for (const control of [false, true]) {
        const t = await boundIn(name, store(), undefined, patch);
        // the unrelated permission stays approved throughout
        expect(t.data.permissions.has(DEVICE_SITE_ACCESS_KEY)).toBe(true);
        t.hooks.afterRows = () => {
          if (!control) change(t);
        };
        const result = await attempt(t);
        if (control) {
          expect(delivered(result)).toHaveLength(1);
          expect(t.listing.counts).toMatchObject({ deliveries: 1, discards: 0 });
        } else {
          expect(result.published).toBe(0);
          expect(t.listing.counts).toMatchObject({ deliveries: 0, discards: 1, resolverCalls: 1 });
        }
      }
    }
  });

  it(`discards the whole ${name} list when one of two ports expires while pending`, async () => {
    for (const control of [false, true]) {
      const data = store();
      data.ports.set(PORTS_KEY, [
        { port: 3000, source: "owner-panel", expiresAt: START + 5_000 },
        { port: 8080, source: "human", expiresAt: START + 60_000 },
      ]);
      const t = await boundIn(name, data);
      t.hooks.afterRows = () => t.clock.advance(control ? 1_000 : 6_000);
      const result = await attempt(t);
      if (control) expect(delivered(result)).toHaveLength(2);
      else expect(t.listing.counts).toMatchObject({ deliveries: 0, discards: 1 });
    }
  });

  it(`shows ${name} list changes between valid reads, including a panel refresh`, async () => {
    const t = await boundIn(name, store());
    expect(delivered(await attempt(t))).toStrictEqual([
      {
        port: 3000,
        source: "owner-panel",
        expiresAt: new Date(START + 60_000).toISOString(),
        database: false,
      },
    ]);
    // a simulated grant through the panel (routes.ts 240-254); the listing runs no mutation
    t.data.ports.set(PORTS_KEY, [
      { port: 3000, source: "owner-panel", expiresAt: START + 60_000 },
      { port: 5173, source: "owner-panel", expiresAt: START + 90_000 },
    ]);
    t.data.rowChanges++;
    expect(delivered(await attempt(t))?.map((view) => view.port)).toStrictEqual([3000, 5173]);
    expect(t.calls).toMatchObject({ resolve: 2, rows: 2 });
  });

  it(`keeps ${name} unattended empty success, refusal and backend errors distinct`, async () => {
    // an unattended tree whose acting account owns the conversation and root: []
    const data = store();
    data.roots.set(ROOT, { deviceId: DEVICE, unattended: true });
    const unattended = await boundIn(name, data);
    expect(delivered(await attempt(unattended))).toStrictEqual([]);
    expect(unattended.calls.rows).toBe(0);
    expect(unattended.listing.counts).toMatchObject({ deliveries: 1, failures: 0 });
    // only ownerAccountId matches (revision.ts 1442), the acting account owns neither
    const scheduled = host(store());
    const { source, origin } = tool();
    Object.assign(origin, { accountId: "account-other" });
    await refusedAtBind(
      new LoopbackListing(
        scheduled.listingHost,
        toolFacts({ toolCall: origin }, { accountId: "account-other" }),
      ),
      source,
      scheduled.calls,
    );
    // a refusal is never an empty success
    const refusal = await boundIn(name, store());
    refusal.data.permissions.delete(DEVICE_LOOPBACK_PORTS_KEY);
    const refused = await attempt(refusal);
    expect(refused.published).toBe(0);
    expect(refused.error).toBeInstanceOf(IsolatedRpcError);
    // an authorized backend error keeps its code and message, rebuilt
    const failing = await boundIn(name, store());
    const backend = new DeviceAccessError("not_running", "The service is not running.");
    failing.hooks.rows = () => {
      throw backend;
    };
    const failed = await attempt(failing);
    expect(failed.outcome?.ok).toBe(false);
    const error = failed.outcome?.ok === false ? failed.outcome.error : undefined;
    expect(error).toBeInstanceOf(DeviceAccessError);
    expect(error).not.toBe(backend);
    expect(error).toMatchObject({ code: "not_running", message: "The service is not running." });
    expect(failing.listing.counts).toMatchObject({ failures: 1, deliveries: 0 });
  });

  it(`refuses malformed ${name} views and unsafe diagnostics`, async () => {
    const data = store();
    data.ports.set(PORTS_KEY, [{ port: 5432, source: "human", expiresAt: START + 60_000 }]);
    const malformed = await boundIn(name, data);
    // 5432 is a database port, but the fake marks every view database: false
    const result = await attempt(malformed);
    expect(result.published).toBe(0);
    expect((result.error as IsolatedRpcError).code).toBe("invalid");
    expect(malformed.listing.counts).toMatchObject({ deliveries: 0, failures: 0, malformed: 1 });
    // a malformed list whose read was sealed meanwhile is a discard, not invalid
    const sealedData = store();
    sealedData.ports.set(PORTS_KEY, [{ port: 5432, source: "human", expiresAt: START + 60_000 }]);
    const sealed = await boundIn(name, sealedData);
    sealed.hooks.afterRows = () => sealed.listing.seal();
    const sealedResult = await attempt(sealed);
    expect((sealedResult.error as IsolatedRpcError).code).toBe("refused");
    expect(sealed.listing.counts).toMatchObject({ discards: 1, malformed: 0 });
    for (const message of [`Bearer ${data.credential}`, "Failed\ntrace"]) {
      const unsafe = await boundIn(name, store());
      unsafe.hooks.rows = () => {
        throw new DeviceAccessError("not_owner", message);
      };
      const published = await attempt(unsafe);
      const error = published.outcome?.ok === false ? published.outcome.error : undefined;
      expect(error?.constructor).toBe(IsolatedRpcError);
      expect(String(error)).not.toContain(data.credential);
    }
  });

  it(`lets ${name} siblings share root grants and keeps other roots apart`, async () => {
    const data = store();
    data.conversations.set("conv-sibling", { orgId: ORG, accountId: OWNER, root: ROOT });
    data.conversations.set("conv-root-2", { orgId: ORG, accountId: OWNER, root: "conv-root-2" });
    data.roots.set("conv-root-2", { deviceId: DEVICE, unattended: false });
    data.ports.set(`${ORG}/conv-root-2/${DEVICE}/${EXTENSION}:${SERVICE}`, [
      { port: 9000, source: "human", expiresAt: START + 60_000 },
    ]);
    const first = await boundIn(name, data);
    const sibling = await boundIn(name, data, {
      conversationId: "conv-sibling",
      rootConversationId: ROOT,
    });
    const other = await boundIn(name, data, {
      conversationId: "conv-root-2",
      rootConversationId: "conv-root-2",
    });
    expect(delivered(await attempt(first))?.map((v) => v.port)).toStrictEqual([3000]);
    expect(delivered(await attempt(sibling))?.map((v) => v.port)).toStrictEqual([3000]);
    expect(delivered(await attempt(other))?.map((v) => v.port)).toStrictEqual([9000]);
    // swapped references fail before the lookup
    const resolved = first.calls.resolve + sibling.calls.resolve;
    expect((await attempt(first, sibling.reference)).error).toBeInstanceOf(IsolatedRpcError);
    expect((await attempt(sibling, first.reference)).error).toBeInstanceOf(IsolatedRpcError);
    expect(first.calls.resolve + sibling.calls.resolve).toBe(resolved);
  });
}

// Pauses after the lookup and before publication: the change runs in the delivery recheck.
function afterLookup(t: Bound, change: () => void) {
  t.hooks.resolve = () => {
    t.hooks.live = change;
  };
}

function setUnattended(data: Store, unattended: boolean, count = true) {
  data.roots.set(ROOT, { deviceId: DEVICE, unattended });
  if (count) data.bindingChanges++;
}

async function refusedRead(t: Bound) {
  const result = await attempt(t);
  expect(result.published).toBe(0);
  expect(result.error).toBeInstanceOf(IsolatedRpcError);
  return result;
}

for (const name of ["tool", "embed"] as const) {
  it(`discards a ${name} result when the tree's attended state changes in flight`, async () => {
    const cases: [boolean, (data: Store) => void][] = [
      [false, (data) => setUnattended(data, true)],
      // seen only by the live recheck
      [false, (data) => setUnattended(data, true, false)],
      // away and back: seen only by the history
      [
        false,
        (data) => {
          setUnattended(data, true);
          setUnattended(data, false);
        },
      ],
      [true, (data) => setUnattended(data, false, false)],
    ];
    for (const [startUnattended, change] of cases) {
      for (const control of [false, true]) {
        const data = store();
        setUnattended(data, startUnattended, false);
        const t = await boundIn(name, data);
        afterLookup(t, () => {
          if (!control) change(data);
        });
        const result = await attempt(t);
        if (control) {
          expect(delivered(result)).toHaveLength(startUnattended ? 0 : 1);
        } else {
          expect(result.published).toBe(0);
          expect(t.listing.counts).toMatchObject({ discards: 1, deliveries: 0 });
        }
      }
    }
  });

  it(`refuses missing, null, numeric, empty, oversize and malformed ${name} history values`, async () => {
    for (const field of ["binding", "permission", "rows"]) {
      for (const value of [undefined, null, 1, "", "a".repeat(129), "A1", "1 "]) {
        // at bind: nothing allocated
        const atBind = store();
        atBind.historyOverride = { [field]: value };
        const built = host(atBind);
        const made = sources[name]();
        await refusedAtBind(
          new LoopbackListing(built.listingHost, made.facts()),
          made.source,
          built.calls,
        );
        // at read: no resolver call
        const atRead = store();
        const t = await boundIn(name, atRead);
        atRead.historyOverride = { [field]: value };
        await refusedRead(t);
        expect(t.calls.resolve).toBe(0);
        // at delivery: discarded
        const atDelivery = store();
        const late = await boundIn(name, atDelivery);
        late.hooks.afterRows = () => {
          atDelivery.historyOverride = { [field]: value };
        };
        await refusedRead(late);
        expect(late.listing.counts).toMatchObject({ discards: 1, deliveries: 0 });
      }
    }
    // a counter that went backwards
    const data = store();
    data.bindingChanges = 5;
    const t = await boundIn(name, data);
    data.bindingChanges = 4;
    await refusedRead(t);
    expect(t.calls.resolve).toBe(0);
  });

  it(`reads the ${name} history last before delivery (routes design, async history)`, async () => {
    const t = await boundIn(name, store());
    const order: string[] = [];
    t.hooks.afterRows = () => {
      t.hooks.live = () => {
        order.push("live");
      };
      t.hooks.history = () => {
        order.push("history");
      };
    };
    const result = await attempt(t);
    expect(result.published).toBe(1);
    // the live recheck, then the history read, then only synchronous checks and the publish
    expect(order).toEqual(["live", "history"]);
    // a change committed during the final live recheck is caught by the history read after it
    const data = store();
    const late = await boundIn(name, data);
    late.hooks.afterRows = () => {
      late.hooks.live = () => {
        data.bindingChanges += 1;
      };
    };
    await refusedRead(late);
    expect(late.listing.counts).toMatchObject({ discards: 1, deliveries: 0 });
  });

  it(`refuses a ${name} read when the revision is replaced after the last history read (#2271 F1)`, async () => {
    // replaced in the window between the final history read and the publish: only the
    // synchronous in-process check sees it
    const data = store();
    const t = await boundIn(name, data);
    t.hooks.afterRows = () => {
      t.hooks.history = () => {
        data.current = false;
      };
    };
    await refusedRead(t);
    expect(t.listing.counts).toMatchObject({ discards: 1, deliveries: 0 });
    // a check that throws discards too
    const thrown = store();
    const u = await boundIn(name, thrown);
    thrown.current = () => {
      throw new Error("registry gone");
    };
    await refusedRead(u);
    expect(u.listing.counts).toMatchObject({ discards: 1, deliveries: 0 });
  });

  it(`publishes no ${name} failure raised before the comparison`, async () => {
    const thrown = await boundIn(name, store());
    thrown.hooks.resolve = () => {
      throw new DeviceAccessError("not_owner", "The account does not own the conversation.");
    };
    await refusedRead(thrown);
    expect(thrown.listing.counts).toMatchObject({ lookupMismatches: 1, failures: 0 });
    const answers: unknown[] = [
      null,
      "key",
      { unattended: false },
      { key: null, unattended: false },
      {
        get key(): never {
          throw new Error(DEVICE);
        },
        unattended: false,
      },
    ];
    for (const answer of answers) {
      const data = store();
      const t = await boundIn(name, data);
      data.answer = answer;
      const result = await refusedRead(t);
      expect(String(result.error)).not.toContain(DEVICE);
      expect(t.calls.rows).toBe(0);
      expect(t.listing.counts).toMatchObject({ lookupMismatches: 1, failures: 0, deliveries: 0 });
    }
  });

  it(`turns a throwing ${name} history or clock into the fixed refusal`, async () => {
    const canary = "cred-canary-7f3a";
    const fail = () => {
      throw Object.assign(new Error(`${DEVICE} ${canary}`), { secret: canary });
    };
    const check = (error: unknown) => {
      expect((error as Error).constructor).toBe(IsolatedRpcError);
      expect((error as Error).message).toBe("Isolated RPC call refused");
      expect(JSON.stringify([String(error), { ...(error as object) }])).not.toContain(canary);
    };
    // history at bind
    const built = host(store());
    built.hooks.history = fail;
    const made = sources[name]();
    const listing = new LoopbackListing(built.listingHost, made.facts());
    await listing.bind(made.source).catch(check);
    expect(listing.counts.allocations).toBe(0);
    for (const stage of ["entry", "delivery"] as const) {
      for (const hook of ["history", "now"] as const) {
        const t = await boundIn(name, store());
        if (stage === "entry") t.hooks[hook] = fail;
        else
          t.hooks.afterRows = () => {
            t.hooks[hook] = fail;
          };
        const result = await attempt(t);
        expect(result.published).toBe(0);
        check(result.error);
        expect(t.listing.counts.outstanding).toBe(0);
        if (stage === "delivery") expect(t.listing.counts.discards).toBe(1);
        else expect(t.calls.resolve).toBe(0);
      }
    }
  });

  it(`refuses ${name} permission narrowing before, between and during reads`, async () => {
    // before the first read
    let t = await boundIn(name, store());
    narrow(t.data);
    await refusedRead(t);
    expect(t.calls.resolve).toBe(0);
    // between reads
    t = await boundIn(name, store());
    expect(delivered(await attempt(t))).toHaveLength(1);
    narrow(t.data);
    await refusedRead(t);
    expect(t.listing.counts).toMatchObject({ deliveries: 1, resolverCalls: 1 });
    // during the lookup: the key still matches and rows are read, then the result is discarded
    t = await boundIn(name, store());
    t.hooks.resolve = () => narrow(t.data);
    await refusedRead(t);
    expect(t.calls.rows).toBe(1);
    expect(t.listing.counts).toMatchObject({ discards: 1, deliveries: 0, lookupMismatches: 0 });
    // the unrelated permission stayed approved throughout
    expect(t.data.permissions.has(DEVICE_SITE_ACCESS_KEY)).toBe(true);
  });
}
