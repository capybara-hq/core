import { expect, it } from "vitest";
import { DeviceProtocolError, parseDeviceFrame } from "../src/device-protocol.js";
import {
  DialInProtocolError,
  decodeServiceNetworkAck,
  encodeServiceNetworkAck,
  encodeServiceNetworkEnvelope,
  encodeServiceRequestEnvelope,
  parseDialInKernelFrame,
  parseDialInMachineFrame,
  parseServiceControlEnvelope,
  parseServiceNetworkAccess,
  parseServiceNetworkAccessAck,
  parseServiceNetworkAck,
  parseServiceNetworkEnvelope,
  parseServiceNetworkSnapshot,
  parseServiceRequestEnvelope,
  type ServiceNetworkAccess,
  type ServiceNetworkEnvelope,
} from "../src/index.js";

const ack = { service: "browser.browser", epoch: "login", revision: 42 };
const route = { conversationId: "conv", scopeId: "44ff9411-743e-4e40-b648-493cad44a26b" };
const scope = {
  ...route,
  idleExpiresAt: 1900001800000,
  hosts: ["10.0.0.1:9080", "nas:80", "[fd00::1]:443"],
};
const snapshot = { ...ack, expiresAt: 1900000000000, scopes: [scope] };
const proxy = { server: "http://127.0.0.1:3000", username: "user", password: "a".repeat(32) };
const binding = { ...route, idleExpiresAt: scope.idleExpiresAt, proxy };
const envelope: ServiceNetworkEnvelope = { ...snapshot, kind: "network", scopes: [binding] };
const json = (o: unknown) => new TextEncoder().encode(JSON.stringify(o));

it("requires independent idle deadlines without checking the relay clock", () => {
  for (const idleExpiresAt of [1, Number.MAX_SAFE_INTEGER]) {
    const updated = { ...snapshot, scopes: [{ ...scope, idleExpiresAt }] };
    const socket = { ...envelope, scopes: [{ ...binding, idleExpiresAt }] };
    expect(parseServiceNetworkSnapshot(updated)).toEqual(updated);
    expect(parseServiceNetworkEnvelope(json(socket))).toEqual(socket);
  }
  for (const idleExpiresAt of [undefined, null, 0, -1, 1.5, 2 ** 53, "1"]) {
    expect(() =>
      parseServiceNetworkSnapshot({ ...snapshot, scopes: [{ ...scope, idleExpiresAt }] }),
    ).toThrow(TypeError);
    expect(
      parseServiceNetworkEnvelope(json({ ...envelope, scopes: [{ ...binding, idleExpiresAt }] })),
    ).toBeNull();
  }
  expect(
    parseServiceRequestEnvelope(json({ kind: "request", route: { ...route, idleExpiresAt: 1 } })),
  ).toBeNull();
});

it("keeps the full replacement separate from socket secrets and the route from plugin data", () => {
  const parsed = parseServiceNetworkSnapshot(snapshot);
  expect(parsed).toEqual(snapshot);
  expect(Object.isFrozen(parsed.scopes[0]?.hosts)).toBe(true);
  expect(parseServiceNetworkSnapshot({ ...snapshot, scopes: [] }).scopes).toEqual([]);
  const bytes = encodeServiceNetworkEnvelope(envelope);
  expect(parseServiceNetworkEnvelope(bytes)).toEqual(envelope);
  expect(parseServiceControlEnvelope(bytes)).toBeNull();
  expect(parseServiceRequestEnvelope(bytes)).toBeNull();
  const request = { kind: "request", route } as const;
  expect(parseServiceRequestEnvelope(encodeServiceRequestEnvelope(request))).toEqual(request);
  for (const bad of [
    scope,
    binding,
    { ...route, scopeId: "" },
    { ...route, conversationId: "../x" },
  ])
    expect(parseServiceRequestEnvelope(json({ ...request, route: bad }))).toBeNull();
});

it("refuses ambiguous, malformed or oversized snapshots without reading accessors", () => {
  const accessor = Object.defineProperty([], 0, {
    get() {
      throw Error("called");
    },
  });
  for (const bad of [
    { service: "browser" },
    { epoch: "" },
    { revision: 0 },
    { revision: 2 ** 53 },
    { expiresAt: -1 },
    { proxy },
    ...[
      Array(1),
      accessor,

      [binding],
      [{ ...scope, proxy }],
      [{ ...scope, hosts: [] }],

      [{ ...scope, hosts: ["nas:80", "nas:80"] }],
      [scope, { ...scope, conversationId: "other" }],
      [scope, { ...scope, scopeId: "44ff9411-743e-4e40-b648-493cad44a26c" }],
    ].map((scopes) => ({ scopes })),
  ])
    expect(() => parseServiceNetworkSnapshot({ ...snapshot, ...bad })).toThrow(TypeError);
});

it.each([
  "*",
  "*.example:80",
  "nas",
  "NAS:80",
  "nas:0",
  "nas:080",
  "nas:65536",
  "nas:8080/path",
  "localhost:80",
  "x.localhost:80",
  "127.0.0.1:80",
  "[::1]:80",
  "[::ffff:7f00:1]:80",
  "metadata.google.internal:443",
  "169.254.169.254:80",
  "169.254.0.1:443",
  "[fe80::1]:443",
  "[fd00:ec2::254]:80",
  "[fd00:0::1]:80",
  "fd00::1:80",
  "0x7f000001:80",
  "0177.0.0.1:80",
  "1.1.1.1:80",
])("denies %s", (host) => {
  expect(() =>
    parseServiceNetworkSnapshot({ ...snapshot, scopes: [{ ...scope, hosts: [host] }] }),
  ).toThrow(TypeError);
});

it("accepts only local proxy bindings on the dedicated first frame", () => {
  for (const bad of [
    snapshot,
    { ...envelope, kind: "request" },
    { ...envelope, admission: {} },
    ...[
      [scope],
      [binding, binding],
      [{ ...binding, hosts: scope.hosts }],
      ...[
        { server: "http://example:8080" },
        { server: "http://127.0.0.1:65536" },
        { password: "weak" },
        { username: "" },
      ].map((fields) => [{ ...binding, proxy: { ...proxy, ...fields } }]),
    ].map((scopes) => ({ ...envelope, scopes })),
  ])
    expect(parseServiceNetworkEnvelope(json(bad))).toBeNull();
});

it("correlates exact receipts at both boundaries and never echoes credentials or hosts", () => {
  expect(parseServiceNetworkAck(ack, snapshot)).toEqual(ack);
  expect(decodeServiceNetworkAck(encodeServiceNetworkAck(ack), envelope)).toEqual(ack);
  for (const bad of [
    snapshot,
    envelope,
    { ...ack, epoch: "old" },
    { ...ack, service: "another.service" },
    { ...ack, revision: 41 },
  ]) {
    expect(() => parseServiceNetworkAck(bad, snapshot)).toThrow(TypeError);
    expect(decodeServiceNetworkAck(json(bad), envelope)).toBeNull();
  }
});

it("rejects malformed bytes, duplicate keys and reused proxy bindings", () => {
  const bytes = (s: string) => new TextEncoder().encode(s);
  const routed = JSON.stringify({ kind: "request", route }).replace(
    '"conversationId"',
    '"conversationId":"foreign","conversationId"',
  );
  expect(parseServiceRequestEnvelope(bytes(routed))).toBeNull();
  const duplicate = JSON.stringify(ack).replace('"revision"', '"revis\\u0069on":1,"revision"');
  expect(decodeServiceNetworkAck(bytes(duplicate), ack)).toBeNull();
  const repeated = JSON.stringify(envelope).replace('"username"', '"username":"other","username"');
  expect(parseServiceNetworkEnvelope(bytes(repeated))).toBeNull();
  const other = {
    ...binding,
    conversationId: "other",
    scopeId: "44ff9411-743e-4e40-b648-493cad44a26d",
  };
  expect(parseServiceNetworkEnvelope(json({ ...envelope, scopes: [binding, other] }))).toBeNull();
  for (const bad of [new Uint8Array([255]), new Uint8Array(65537), bytes("{")]) {
    expect(parseServiceNetworkEnvelope(bad)).toBeNull();
    expect(decodeServiceNetworkAck(bad, ack)).toBeNull();
  }
});

it("checks limits independently of uniqueness and JSON syntax", () => {
  const scopes = Array.from({ length: 65 }, (_, i) => ({
    ...scope,
    conversationId: `c${i}`,
    scopeId: route.scopeId.slice(0, -2) + String(i).padStart(2, "0"),
  }));
  const hosts = scopes.map((_, i) => `nas:${i + 1}`);
  const ports = scopes.map((_, i) => ({ port: i + 1, expiresAt: snapshot.expiresAt + i }));
  for (const n of [64, 65]) {
    for (const items of [
      scopes.slice(0, n),
      [{ ...scope, hosts: hosts.slice(0, n) }],
      [{ ...scope, loopbackPorts: ports.slice(0, n) }],
    ]) {
      const read = () => parseServiceNetworkSnapshot({ ...snapshot, scopes: items });
      if (n === 64) expect(read().scopes).toEqual(items);
      else expect(read).toThrow(TypeError);
    }
  }
  for (const n of [65536, 65537]) {
    const body = new TextEncoder().encode(JSON.stringify(ack).padEnd(n));
    expect(decodeServiceNetworkAck(body, ack)).toEqual(n === 65536 ? ack : null);
  }
});

it("keeps independent port deadlines on existing private scopes only", () => {
  const entry = { port: 65535, expiresAt: snapshot.expiresAt + 1 };
  const parse = (loopbackPorts: unknown, hosts = scope.hosts) =>
    parseServiceNetworkSnapshot({ ...snapshot, scopes: [{ ...scope, hosts, loopbackPorts }] });
  const allowed = [entry, { port: 1, expiresAt: 1 }];
  const parsed = parse(allowed).scopes[0];
  expect(parsed?.loopbackPorts).toEqual(allowed);
  expect(Object.isFrozen(parsed?.loopbackPorts)).toBe(true);
  expect(Object.isFrozen(parsed?.loopbackPorts?.[0])).toBe(true);
  expect(() => parse([])).not.toThrow();
  expect(() => parse(allowed, [])).toThrow();
  for (const bad of [
    null,
    Array(1),
    [entry, { ...entry, expiresAt: 2 }],
    [{ ...entry, host: "localhost" }],
    ...[0, -1, 0.5, "80", null, undefined, 2 ** 53].flatMap((value) => [
      [{ ...entry, port: value }],
      [{ ...entry, expiresAt: value }],
    ]),
    [{ ...entry, port: 65536 }],
  ]) {
    expect(() => parse(bad)).toThrow(TypeError);
  }
  expect(
    parseServiceNetworkEnvelope(
      json({ ...envelope, scopes: [{ ...binding, loopbackPorts: allowed }] }),
    ),
  ).toBeNull();
  expect(
    parseServiceRequestEnvelope(
      json({ kind: "request", route: { ...route, loopbackPorts: allowed } }),
    ),
  ).toBeNull();
});

const event: ServiceNetworkAccess = {
  ...ack,
  type: "service.network.access",
  scopeId: route.scopeId,
  operationId: "019abcde-3456-7c2e-9f00-1234567890ab",
  hostIndex: 0,
};
const receipt = { ...event, type: "service.network.access.ack" } as const;
it("separates untrusted connection observations from direct kernel receipts", () => {
  const frame = { type: "event", body: event };
  expect(parseDialInMachineFrame(JSON.stringify(frame), 1024)).toEqual(frame);
  expect(parseDeviceFrame(event, "event")).toEqual(event);
  expect(Object.isFrozen(parseServiceNetworkAccess(event))).toBe(true);
  expect(parseServiceNetworkAccess({ ...event, hostIndex: 63 }).hostIndex).toBe(63);
  expect(parseDialInKernelFrame(JSON.stringify(receipt), 1024)).toEqual(receipt);
  expect(parseServiceNetworkAccessAck(receipt, event)).toEqual(receipt);
  expect(() => parseServiceNetworkAck(receipt, ack)).toThrow();
  expect(() => parseServiceNetworkAccessAck(ack, event)).toThrow();
  expect(() => parseDeviceFrame(receipt, "event")).toThrow(DeviceProtocolError);
  expect(() => parseDialInMachineFrame(JSON.stringify(receipt), 1024)).toThrow(DialInProtocolError);
  for (const changed of [
    { epoch: "other" },
    { revision: 43 },
    { service: "other.svc" },
    { scopeId: event.operationId },
    { operationId: event.scopeId },
    { hostIndex: 1 },
  ]) {
    expect(() => parseServiceNetworkAccessAck({ ...receipt, ...changed }, event)).toThrow(
      TypeError,
    );
  }
});

it("rejects extra data, bad references, malformed IDs and repeated audit fields", () => {
  for (const bad of [
    { url: "x" },
    { ip: "x" },
    { headers: {} },
    { credentials: "x" },
    { content: "x" },
    { toolCallId: "x" },
    { conversationId: "x" },
    { epoch: "" },
    { service: "browser" },
    { revision: 0 },
    { revision: 2 ** 53 },
    { scopeId: "bad" },
    { operationId: "" },
    { operationId: event.operationId.toUpperCase() },
    ...[-1, 64, 0.5, "0", null, undefined].map((hostIndex) => ({ hostIndex })),
  ]) {
    expect(() => parseServiceNetworkAccess({ ...event, ...bad })).toThrow(TypeError);
    expect(() => parseDeviceFrame({ ...event, ...bad }, "event")).toThrow(DeviceProtocolError);
    expect(() => parseDialInKernelFrame(JSON.stringify({ ...receipt, ...bad }), 1024)).toThrow(
      DialInProtocolError,
    );
  }
  const repeated = (o: unknown) =>
    JSON.stringify(o).replace('"hostIndex"', '"host\\u0049ndex":2,"hostIndex"');
  expect(() => parseDialInMachineFrame(repeated({ type: "event", body: event }), 1024)).toThrow(
    DialInProtocolError,
  );
  expect(() => parseDialInKernelFrame(repeated(receipt), 1024)).toThrow(DialInProtocolError);
});
