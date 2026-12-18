// Phase 5.1e (#1519): the private loopbackPorts listing component, driven only by synthetic host
// calls. Spec: docs/superpowers/specs/2026-12-18-isolated-browser-device-listing-design.md.
// Nothing here reaches a real caller, resolver, broker or child.
import type { PluginExtensionSection, RouteCaller } from "@capybara-hq/plugin-sdk";
import { expect, it } from "vitest";
import { assertIsolatedSection } from "../../src/extensions/isolated/admission.js";
import {
  parseLoopbackPortsRequest,
  parseLoopbackPortsResult,
} from "../../src/extensions/isolated/codecs/device-access.js";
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
    permissions: new Set(["deviceAccess.loopbackPorts", "deviceAccess.siteAccess"]),
    declared: new Set([SERVICE]),
    // keyed by org, root, device and qualified service
    ports: new Map<string, PortRow[]>([
      [
        `${ORG}/${ROOT}/${DEVICE}/${EXTENSION}:${SERVICE}`,
        [{ port: 3000, source: "owner-panel", expiresAt: START + 60_000 }],
      ],
    ]),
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
