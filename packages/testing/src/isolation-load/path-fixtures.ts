import type { RpcFrame } from "@capybara-hq/kernel";

/**
 * The checked-in input frames of the `frame-coding` path benchmark (#1519 hardware-derived
 * expectations): the six frames of one warm call of the `isolation-load` connector fixture, in
 * its order (the invocation, the four callbacks `kv.get`, `net.fetch`, `net.read`, `kv.set`, and
 * the answer), with the fixture's method names and payload shapes. Fixed inputs, so a benchmark
 * result changes only with the coding code or the host.
 */
export const WARM_CALL_FRAMES: readonly RpcFrame[] = [
  {
    v: 1,
    id: 1,
    t: "request",
    method: "invoke",
    timeoutMs: 60_000,
    payload: {
      callId: "00000000-0000-4000-8000-000000000001",
      callback: "connector.callTool",
      orgId: "00000000-0000-4000-8000-0000000000aa",
      principal: { kind: "member", id: "00000000-0000-4000-8000-0000000000bb" },
      configVersion: 1,
      args: {
        session: "s-1",
        name: "echo",
        input: { url: "http://127.0.0.1:41000/mcp", key: "member-17", text: "warm call" },
      },
    },
  },
  {
    v: 1,
    id: 2,
    t: "request",
    method: "broker.kv.get",
    timeoutMs: 5_000,
    payload: { key: "isolation-load:member-17" },
  },
  {
    v: 1,
    id: 3,
    t: "request",
    method: "broker.net.fetch",
    timeoutMs: 30_000,
    payload: {
      url: "http://127.0.0.1:41000/mcp",
      method: "POST",
      headers: [
        ["content-type", "application/json"],
        ["accept", "application/json, text/event-stream"],
      ],
      body: '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"echo","arguments":{"text":"warm call"}}}',
    },
  },
  {
    v: 1,
    id: 4,
    t: "request",
    method: "broker.net.read",
    timeoutMs: 30_000,
    payload: { handle: 1, maxBytes: 65_536 },
  },
  {
    v: 1,
    id: 5,
    t: "request",
    method: "broker.kv.set",
    timeoutMs: 5_000,
    payload: { key: "isolation-load:member-17", value: { calls: 18 }, ttlSeconds: 300 },
  },
  {
    v: 1,
    id: 1,
    t: "reply",
    payload: {
      content: [{ type: "text", text: "warm call" }],
      isError: false,
      observation: { handlerMs: 1.25, upstream: { requests: 1, completed: 1 } },
    },
  },
];
