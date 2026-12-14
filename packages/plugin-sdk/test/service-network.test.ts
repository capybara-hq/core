import { expect, it } from "vitest";
import {
  decodeServiceNetworkAck,
  encodeServiceNetworkAck,
  encodeServiceNetworkEnvelope,
  encodeServiceRequestEnvelope,
  parseServiceControlEnvelope,
  parseServiceNetworkAck,
  parseServiceNetworkEnvelope,
  parseServiceNetworkSnapshot,
  parseServiceRequestEnvelope,
  type ServiceNetworkEnvelope,
} from "../src/index.js";

const ack = { service: "browser.browser", epoch: "login", revision: 42 };
const route = { conversationId: "conv", scopeId: "44ff9411-743e-4e40-b648-493cad44a26b" };
const scope = { ...route, hosts: ["10.0.0.1:9080", "nas:80", "[fd00::1]:443"] };
const snapshot = { ...ack, expiresAt: 1900000000000, scopes: [scope] };
const proxy = { server: "http://127.0.0.1:3000", username: "user", password: "a".repeat(32) };
const binding = { ...route, proxy };
const envelope: ServiceNetworkEnvelope = { ...snapshot, kind: "network", scopes: [binding] };
const json = (o: unknown) => new TextEncoder().encode(JSON.stringify(o));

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
      Array(65).fill(scope),
      [binding],
      [{ ...scope, proxy }],
      [{ ...scope, hosts: [] }],
      [{ ...scope, hosts: Array(65).fill("nas:80") }],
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
