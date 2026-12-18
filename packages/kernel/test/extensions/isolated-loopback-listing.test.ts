// Phase 5.1e (#1519): the private loopbackPorts listing component, driven only by synthetic host
// calls. Spec: docs/superpowers/specs/2026-12-18-isolated-browser-device-listing-design.md.
// Nothing here reaches a real caller, resolver, broker or child.
import {
  DEVICE_LOOPBACK_PORTS_KEY,
  DEVICE_SITE_ACCESS_KEY,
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
  type ListingCall,
  type ListingEmbedCaller,
  type ListingExpectation,
  type ListingFacts,
  type ListingHost,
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
    bindingChanges: 0,
    permissionChanges: 0,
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

it("keeps the matched admission control: device access still requires trusted execution", () => {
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
  expect(() => assertIsolatedSection(section)).toThrow(
    /^This extension declares a capability that requires trusted execution$/,
  );
});

// ---- Task 2: bind a verified source ----

type Store = ReturnType<typeof store>;

// The synthetic host: live facts and the fake resolver read only the independent store.
function host(data: Store, clock = manualClock()) {
  const calls = { live: 0, resolve: 0, expected: [] as ListingExpectation[] };
  const listingHost: ListingHost = {
    now: clock.now,
    live: async ({ extension, conversationId, rootConversationId }) => {
      calls.live++;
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
      };
    },
    resolve: async (expected) => {
      calls.resolve++;
      calls.expected.push(expected);
      const rows =
        data.ports.get(
          `${expected.orgId}/${expected.rootConversationId}/${expected.deviceId}/${expected.serviceId.replace(".", ":")}`,
        ) ?? [];
      return rows.map((row) => ({
        port: row.port,
        source: row.source,
        expiresAt: new Date(row.expiresAt).toISOString(),
        database: false,
      }));
    },
  };
  return { listingHost, calls, clock };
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
    const views = await listing.read(request(reference), call, signal());
    expect(views).toStrictEqual([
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
      "org-only access",
      () => {
        const { source, origin } = embed();
        return { source, facts: embedFacts(origin, { mode: "deployment" }) };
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
      await expect(listing.read(bad, call, signal())).rejects.toThrow(IsolatedRpcError);
    await expect(other.read(request(reference), otherCall, signal())).rejects.toThrow(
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
        listing.read(request(reference), { ...call, ...patch }, signal()),
      ).rejects.toThrow(IsolatedRpcError);
    data.permissions.delete(DEVICE_LOOPBACK_PORTS_KEY);
    await expect(listing.read(request(reference), call, signal())).rejects.toThrow(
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
    const result = await listing.read(request(reference), call, signal());
    let error: unknown;
    try {
      await listing.read(request("0".repeat(32)), call, signal());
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
      "exchange",
    ])
      expect(text).not.toContain(canary);
  });
}
